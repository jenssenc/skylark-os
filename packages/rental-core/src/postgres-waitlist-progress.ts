/** 本人候补原单的当前履约投影。只读原交付、分批归还和仓库实收，不从计划时刻、配货或结算推定取还。
 * 调用方先核完整候补成交来源；此处仍按原客户、租户和空间读取，不提供写入或恢复许可。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { RENTAL_PENDING_PAYMENT_TIMEOUT_REASON } from "./postgres-core-runtime";
import { requestFingerprint } from "./postgres-idempotency";
import { readWaitReductions } from "./postgres-waitlist-conversions";
import { waitId } from "./waitlist-validation";
import type { WaitActor, WaitTx } from "./waitlist-authority";
import type { WaitlistOrderProgress } from "./waitlist";

const returned = z.object({ batchId: waitId, returnedAt: z.string().datetime({ offset: true }),
  sourceAllocationId: waitId, orderLineId: waitId, quantity: z.number().int().positive().safe() }).strict();
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const instant = (value: Date | null) => value && Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
const limit = 400;

export async function waitOrderProgress(tx: WaitTx, actor: WaitActor, orderId: string): Promise<WaitlistOrderProgress> {
  if (!actor.client) throw new ForbiddenException("原单履约仅供本人读取");
  const { tenantId, workspaceId, actorId: customerId } = actor;
  const order = await tx.rentalOrder.findFirst({ where: { id: orderId, tenantId, workspaceId, customerId }, select: {
    orderNo: true, status: true, startAt: true, endAt: true, effectiveEndAt: true, fulfillmentMode: true, createdAt: true,
    actualRentalStartAt: true, carrierRentalDueAt: true, cancelledAt: true, cancellationReason: true, completedAt: true,
    allocations: { take: limit + 1, orderBy: { id: "asc" }, select: {
      id: true, orderLineId: true, itemGroupId: true, assetId: true, quantity: true, status: true, metadata: true,
      orderLine: { select: { orderId: true } } } },
    stockDispositions: { where: { tenantId, workspaceId }, take: limit + 1, orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      select: { id: true, itemGroupId: true, assetId: true, quantity: true, receivedAt: true, returnBatchKey: true, dedupeKey: true } }
  } });
  if (!order) throw new NotFoundException("未找到本人原订单");
  const [clock] = await tx.$queryRaw<{ at: Date }[]>(sql`SELECT date_trunc('milliseconds',clock_timestamp() AT TIME ZONE 'UTC') AS at`);
  if (!clock?.at || !Number.isFinite(clock.at.getTime())) throw new NotFoundException("原订单观察时点不可用");
  const cutoff = clock.at.getTime();
  const result: WaitlistOrderProgress = { observedAt: clock.at.toISOString(), orderNo: order.orderNo, status: order.status,
    startAt: order.startAt.toISOString(), endAt: order.endAt.toISOString(), effectiveEndAt: instant(order.effectiveEndAt),
    ...(order.fulfillmentMode === "carrier_shipping" ? { carrierRentalStartAt: instant(order.actualRentalStartAt),
      carrierRentalDueAt: instant(order.carrierRentalDueAt) } : {}),
    cancelledAt: instant(order.cancelledAt), completedAt: instant(order.completedAt),
    pickups: [], returns: [], warehouseReceipts: [],
    evidenceComplete: order.allocations.length > 0 && order.allocations.length <= limit && order.stockDispositions.length <= limit };
  // 分批拆分继承同一领取凭据，只列一次原领取。归还凭据则精确绑定本批拆出的数量。
  const pickups = new Map<string, { hash: string; allocated: number; value: WaitlistOrderProgress["pickups"][number] }>();
  const conflicted = new Set<string>();
  const sources = new Map(order.allocations.slice(0, limit).map(allocation => [allocation.id, allocation]));
  const warehouse = new Map(order.stockDispositions.slice(0, limit).map(row => [row.dedupeKey, row]));
  for (const allocation of order.allocations.slice(0, limit)) {
    const metadata = isObject(allocation.metadata) ? allocation.metadata : undefined;
    const pickup = allocationPickupReceiptSchema.safeParse(metadata?.pickupReceipt);
    const source = pickup.success ? sources.get(pickup.data.sourceAllocationId) : undefined;
    const sourceMetadata = source && isObject(source.metadata) ? source.metadata : undefined;
    const originalPickup = allocationPickupReceiptSchema.safeParse(sourceMetadata?.pickupReceipt);
    const coherentPickup = pickup.success && !!source && source.orderLine.orderId === orderId
      && source.orderLineId === allocation.orderLineId && originalPickup.success && originalPickup.data.sourceAllocationId === source.id
      && source.itemGroupId === allocation.itemGroupId && source.assetId === allocation.assetId
      && (source.id === allocation.id || (!source.assetId && !!source.itemGroupId
        && typeof sourceMetadata?.reservationId === "string" && sourceMetadata.reservationId === metadata?.reservationId))
      && requestFingerprint(pickup.data) === requestFingerprint(originalPickup.data);
    if (allocation.orderLine.orderId !== orderId || !Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0) {
      result.evidenceComplete = false;
      continue;
    }
    if (pickup.success && coherentPickup && pickup.data.orderLineId === allocation.orderLineId && pickup.data.quantity >= allocation.quantity
      && Date.parse(pickup.data.pickedUpAt) >= order.createdAt.getTime() && Date.parse(pickup.data.recordedAt) <= cutoff) {
      const { batchId, sourceAllocationId, orderLineId, quantity, pickedUpAt, recordedAt } = pickup.data;
      const key = JSON.stringify([sourceAllocationId, orderLineId]), digest = requestFingerprint(pickup.data);
      const previous = pickups.get(key), allocated = (previous?.allocated ?? 0) + allocation.quantity;
      if (previous && previous.hash !== digest || allocated > quantity) { conflicted.add(key); result.evidenceComplete = false; }
      else pickups.set(key, { hash: digest, allocated, value: { batchId, sourceAllocationId, orderLineId, quantity, pickedUpAt, recordedAt } });
    } else if (metadata?.pickupReceipt !== undefined || ["picked_up", "returned", "consumed"].includes(allocation.status)) {
      result.evidenceComplete = false;
    }
    const receipt = returned.safeParse(metadata?.returnReceipt);
    if (receipt.success && pickup.success && coherentPickup && allocation.status === "returned"
      && receipt.data.orderLineId === allocation.orderLineId
      && receipt.data.sourceAllocationId === pickup.data.sourceAllocationId && receipt.data.quantity === allocation.quantity
      && pickup.data.orderLineId === allocation.orderLineId && pickup.data.quantity >= allocation.quantity
      && Date.parse(pickup.data.pickedUpAt) >= order.createdAt.getTime()
      && Date.parse(pickup.data.recordedAt) <= cutoff && Date.parse(receipt.data.returnedAt) >= Date.parse(pickup.data.pickedUpAt)
      && Date.parse(receipt.data.returnedAt) <= cutoff) {
      // 只把同批、同预占和同一拆分对应的仓库原件算入完整性。缺仓库原件仍可单列已核归还，
      // 不从实收时间反推客户交接，也不能拿另一行相同数量的实收补齐。
      const stock = typeof metadata?.reservationId === "string"
        ? warehouse.get(`${receipt.data.batchId}:${metadata.reservationId}:${allocation.id}`) : undefined;
      if (!stock || stock.returnBatchKey !== receipt.data.batchId || stock.itemGroupId !== allocation.itemGroupId
        || stock.assetId !== allocation.assetId || stock.quantity !== allocation.quantity
        || stock.receivedAt.getTime() < Date.parse(receipt.data.returnedAt)) result.evidenceComplete = false;
      result.returns.push({ allocationId: allocation.id, batchId: receipt.data.batchId, sourceAllocationId: receipt.data.sourceAllocationId,
        orderLineId: allocation.orderLineId, quantity: allocation.quantity, returnedAt: receipt.data.returnedAt });
    } else if (metadata?.returnReceipt !== undefined || allocation.status === "returned"
      || pickup.success && pickup.data.sourceAllocationId !== allocation.id) result.evidenceComplete = false;
  }
  // 原领取数量 = 当前原分配余量 + 该分配拆出的全部归还量。少行或有界读取截断不能标为完整。
  for (const { allocated, value } of pickups.values()) if (allocated !== value.quantity) result.evidenceComplete = false;
  result.pickups = [...pickups].filter(([key]) => !conflicted.has(key)).map(([, entry]) => entry.value)
    .sort((a, b) => Date.parse(a.pickedUpAt) - Date.parse(b.pickedUpAt) || a.orderLineId.localeCompare(b.orderLineId));
  result.returns = result.returns.filter(receipt => !conflicted.has(JSON.stringify([receipt.sourceAllocationId, receipt.orderLineId])))
    .sort((a, b) => Date.parse(a.returnedAt) - Date.parse(b.returnedAt) || a.allocationId.localeCompare(b.allocationId));
  // 仓库实收不是客户归还或结算完成；整单/分批实收均保留自己的原数量和时点。
  for (const receipt of order.stockDispositions.slice(0, limit)) {
    const receivedAt = instant(receipt.receivedAt);
    if (!receivedAt || receipt.receivedAt < order.createdAt || receipt.receivedAt.getTime() > cutoff || !Number.isSafeInteger(receipt.quantity) || receipt.quantity <= 0) {
      result.evidenceComplete = false;
      continue;
    }
    result.warehouseReceipts.push({ receiptId: receipt.id, itemGroupId: receipt.itemGroupId, quantity: receipt.quantity, receivedAt });
  }
  // 客户原订单展示的是成交数量。撤行另按生效顺序列出，不能从后续实收、整单取消或最新价格推算。
  const changes = await readWaitReductions(tx, actor, [orderId], clock.at);
  if (changes) result.reductions = changes.get(orderId) ?? [];
  else result.evidenceComplete = false;
  if (order.cancelledAt) {
    const original = await tx.rentalOrderIdempotencyRecord.findMany({ where: { tenantId, workspaceId, orderId,
      action: "order.expire_pending", status: "succeeded" }, select: { requestHash: true, response: true }, take: 2 });
    const proof = original[0], response = proof && isObject(proof.response) ? proof.response : undefined;
    const timeout = order.cancellationReason === RENTAL_PENDING_PAYMENT_TIMEOUT_REASON && original.length === 1
      && response?.id === orderId && response.cancelledAt === result.cancelledAt
      && proof.requestHash === requestFingerprint({ orderId, reason: RENTAL_PENDING_PAYMENT_TIMEOUT_REASON });
    result.cancellation = timeout ? "payment_timeout" : original.length || order.cancellationReason === RENTAL_PENDING_PAYMENT_TIMEOUT_REASON
      ? "unknown" : "cancelled";
  }
  return result;
}
