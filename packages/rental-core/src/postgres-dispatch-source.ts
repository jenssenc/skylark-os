/** 三种运输原件的当前授权读取。只将必要的分配项与原时窗提交排程，联系方式和原文件保留在原单。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { requestFingerprint } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { assertAssetTransferAuthority } from "./postgres-asset-transfers";
import { readAssetTransfers } from "./postgres-asset-transfer-read";
import { shipmentBillingStage } from "./carrier-shipment";
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES } from "./contracts";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchItem, DispatchLocal, DispatchOrigin, DispatchSource } from "./transport-dispatch";

const instant = z.string().datetime({ offset: true });
const service = z.object({ occurrenceId: z.string().min(1), serviceId: id, workspaceId: id, serviceName: z.string().min(1),
  serviceType: z.literal("delivery"), serviceVersion: z.string().min(1), scheduledStartAt: instant, scheduledEndAt: instant,
  serviceLocationId: id, quantity: z.number().int().positive(), capacityQuantity: z.number().int().nonnegative(),
  requiresCapacity: z.boolean(), reservationKey: z.string().optional(), executionStatus: z.string() });
const address = z.object({ province: z.string().trim().min(1), city: z.string().trim().min(1), district: z.string().optional(),
  detail: z.string().trim().min(1), recipient: z.string().trim().min(1), phone: z.string().trim().min(1) });
export const dispatchMetadata = z.object({ reservationId: id.optional(), locationId: id.optional(),
  pickupReceipt: allocationPickupReceiptSchema.optional(), exchangeId: id.optional(),
  returnReceipt: z.object({ batchId: z.string().min(1), sourceAllocationId: id, orderLineId: id,
    returnedAt: instant, quantity: z.number().int().positive() }).optional() });
const notVisible = () => new NotFoundException("当前范围未找到运输原件");

export async function dispatchOrders(tx: DispatchTx, actor: DispatchActor, orderIds: readonly string[]) {
  if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("调度须具备原订单查看权限");
  const { tenantId, workspaceId } = actor;
  const ids = [...new Set(orderIds)];
  const rows = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids }, AND: [actor.orderWhere] },
    select: { id: true, status: true, categoryCode: true, fulfillmentMode: true, fulfillmentLocationId: true, returnLocationId: true,
      startAt: true, effectiveEndAt: true, endAt: true, serviceSnapshots: true, deliveryAddressSnapshot: true,
      allocations: { orderBy: { id: "asc" }, select: { id: true, status: true, orderLineId: true, itemGroupId: true,
        quantity: true, assetId: true, metadata: true } },
      reservations: { where: { tenantId, workspaceId }, orderBy: { id: "asc" }, select: { id: true, status: true, quantity: true,
        releasedQuantity: true, itemGroupId: true, locationId: true, orderLineId: true } },
      lines: { select: { id: true }, orderBy: { id: "asc" } },
      serviceReservations: { where: { tenantId, workspaceId }, select: { id: true, idempotencyKey: true, status: true, quantity: true,
        serviceId: true, capacity: { select: { id: true, tenantId: true, workspaceId: true, serviceId: true, status: true,
          locationId: true, windowStart: true, windowEnd: true, usedQuantity: true, reservedQuantity: true, totalCapacity: true } } } }
    } });
  if (rows.length !== ids.length) throw notVisible();
  for (const row of rows) {
    actor.site(row.fulfillmentLocationId);
    if (row.returnLocationId) actor.site(row.returnLocationId);
  }
  return new Map(rows.map(row => [row.id, row]));
}
export type DispatchOrder = Awaited<ReturnType<typeof dispatchOrders>> extends Map<string, infer T> ? T : never;

function serviceBasis(actor: DispatchActor, order: DispatchOrder, source: DispatchLocal, gaps: string[]) {
  const rows = order.serviceSnapshots ?? [];
  if (!Array.isArray(rows)) throw new ConflictException("原服务发生项缺少可核清单");
  const options = new Map<string, z.infer<typeof service>>();
  const keys = new Set<string>();
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.serviceType !== "string") {
      gaps.push("原服务发生项缺少有效类型"); continue;
    }
    if (value.serviceType !== "delivery" || value.executionStatus === "cancelled") continue;
    const item = service.safeParse(value).data;
    if (!item || item.workspaceId !== actor.workspaceId || options.has(item.occurrenceId)
      || Date.parse(item.scheduledStartAt) >= Date.parse(item.scheduledEndAt)) {
      gaps.push("原配送服务编号、时间窗或经营空间待核"); continue;
    }
    actor.site(item.serviceLocationId);
    if (item.requiresCapacity && (!item.reservationKey || keys.has(item.reservationKey))) gaps.push("原配送服务容量收据缺失或重复");
    if (item.reservationKey) keys.add(item.reservationKey);
    options.set(item.occurrenceId, item);
  }
  const chosen = source.occurrenceId === null ? undefined : options.get(source.occurrenceId);
  if (!chosen && (options.size || source.occurrenceId !== null)) gaps.push("须指定原单当前有效的配送发生项");
  if (chosen && !["not_started", "in_progress"].includes(chosen.executionStatus)) gaps.push("配送发生项已结束或状态待核");
  const reservation = chosen?.requiresCapacity && order.serviceReservations.find(row => row.idempotencyKey === chosen.reservationKey);
  if (chosen?.requiresCapacity) {
    const capacity = reservation && reservation.capacity;
    if (!reservation || !capacity || reservation.status !== "confirmed" || reservation.serviceId !== chosen.serviceId
      || reservation.quantity !== chosen.quantity || reservation.quantity !== chosen.capacityQuantity
      || capacity.tenantId !== actor.tenantId || capacity.workspaceId !== actor.workspaceId || capacity.serviceId !== chosen.serviceId
      || capacity.status !== "enabled" || capacity.locationId !== chosen.serviceLocationId
      || capacity.windowStart.getTime() > Date.parse(chosen.scheduledStartAt) || capacity.windowEnd.getTime() < Date.parse(chosen.scheduledEndAt)
      || capacity.reservedQuantity < 0 || capacity.usedQuantity < reservation.quantity
      || capacity.reservedQuantity + capacity.usedQuantity > capacity.totalCapacity) gaps.push("原配送服务容量未确认、已变更或不覆盖本次时段");
  }
  const occurrences = [...options.values()].map(item => ({ occurrenceId: item.occurrenceId, name: item.serviceName,
    startAt: item.scheduledStartAt, endAt: item.scheduledEndAt, locationId: item.serviceLocationId }));
  return { occurrences, chosen, reservationId: reservation ? reservation.id : null };
}

function allocatedGoods(order: DispatchOrder, outbound: boolean, gaps: string[]) {
  const items: DispatchItem[] = [], assets = new Set<string>(), lines = new Set(order.lines.map(line => line.id));
  const reservations = new Map(order.reservations.filter(r => r.status === (outbound ? "CONFIRMED" : "FULFILLED"))
    .map(r => [r.id, { ...r, left: r.quantity - r.releasedQuantity }]));
  // 原整单配货有些行没有 metadata，仅在同一原行与型号精确命中一份预占时按旧口径回读。
  const unique = new Map<string, string | null>();
  for (const row of reservations.values()) {
    const key = JSON.stringify([row.orderLineId, row.itemGroupId]);
    unique.set(key, unique.has(key) ? null : row.id);
  }
  for (const row of order.allocations) {
    if (row.status === "returned" || row.status === "released" || !outbound && row.status === "consumed") continue;
    const meta = dispatchMetadata.safeParse(row.metadata ?? {}).data;
    const key = meta?.reservationId ?? unique.get(JSON.stringify([row.orderLineId, row.itemGroupId]));
    const held = key && reservations.get(key);
    if (!meta || !held || !lines.has(row.orderLineId) || held.orderLineId !== row.orderLineId || held.itemGroupId !== row.itemGroupId
      || held.locationId !== order.fulfillmentLocationId || meta.locationId && meta.locationId !== held.locationId
      || meta.returnReceipt || row.quantity < 1 || row.quantity > held.left || row.assetId && (row.quantity !== 1 || assets.has(row.assetId))) {
      gaps.push("已配实物与原预占的数量、型号或地点不符"); continue;
    }
    const receipt = meta.pickupReceipt;
    if (outbound ? !["locked", "allocated"].includes(row.status) || !!receipt : !(row.status === "picked_up" || row.status === "locked" && meta.exchangeId)
      || !receipt || receipt.sourceAllocationId !== row.id || receipt.orderLineId !== row.orderLineId || receipt.quantity < row.quantity)
      gaps.push(outbound ? "原配货尚未锁定" : "回收缺少原领取或换入凭据");
    held.left -= row.quantity;
    if (row.assetId) assets.add(row.assetId);
    items.push({ allocationId: row.id, itemGroupId: held.itemGroupId, assetId: row.assetId, quantity: row.quantity });
  }
  if (!items.length || [...reservations.values()].some(row => row.left !== 0)) gaps.push("原配货或仍在客户处的数量待核");
  return items;
}

export function localDispatchOrigin(actor: DispatchActor, order: DispatchOrder, source: DispatchLocal) {
  if (source.orderId !== order.id || !["delivery", "onsite_delivery"].includes(order.fulfillmentMode)) throw notVisible();
  const gaps: string[] = [], outbound = source.direction === "outbound";
  const place = outbound ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId;
  const endpoint = (outbound ? order.startAt : order.effectiveEndAt ?? order.endAt).toISOString();
  if (order.status !== (outbound ? "READY_FOR_PICKUP" : "RENTING")) gaps.push(outbound ? "原订单尚不可装载" : "原订单当前不可上门回收");
  const { occurrences, chosen, reservationId } = serviceBasis(actor, order, source, gaps);
  if (chosen && chosen.serviceLocationId !== place) gaps.push("服务发生项地点与原交接地点不符");
  const destination = address.safeParse(order.deliveryAddressSnapshot).data;
  if (!destination) gaps.push("原配送目的地及联系人待核");
  const items = allocatedGoods(order, outbound, gaps);
  // 原履约方式只有约定时点时保留单点。不得把整段租期当成任意可送达时段。
  const windowStart = chosen?.scheduledStartAt ?? endpoint, windowEnd = chosen?.scheduledEndAt ?? endpoint;
  const sourceHash = requestFingerprint({ tenantId: actor.tenantId, workspaceId: actor.workspaceId, source, place, endpoint,
    mode: order.fulfillmentMode, category: order.categoryCode, address: order.deliveryAddressSnapshot, service: chosen ?? null,
    reservationId, items, reservations: order.reservations, allocations: order.allocations, status: order.status });
  const origin: DispatchOrigin = { source, sourceHash, status: order.status.toLowerCase(), windowStart, windowEnd,
    locationIds: [...new Set([order.fulfillmentLocationId, order.returnLocationId ?? order.fulfillmentLocationId])],
    items, occurrences, events: [], gaps: [...new Set(gaps)] };
  return { origin, destination, place };
}

export async function readDispatchOrigin(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, source: DispatchSource): Promise<DispatchOrigin> {
  const { tenantId, workspaceId } = actor;
  if (source.kind === "transfer") {
    assertAssetTransferAuthority(getRentalHumanRequestIdentity(), tenantId, workspaceId, "read");
    const visibility = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
    const asset = await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId, id: source.assetId,
      AND: [await visibility.assetWhere(source.assetId)] }, select: { id: true } });
    if (!asset) throw notVisible();
    const rows = await readAssetTransfers(tx, tenantId, workspaceId, [asset.id], false, new Date(0));
    const transfer = rows.find(row => row.id === source.transferId);
    if (!transfer) throw notVisible();
    actor.site(transfer.fromLocationId); actor.site(transfer.toLocationId);
    const events = [{ id: transfer.id, type: "dispatch", occurredAt: transfer.dispatchedAt, verified: true }];
    if (transfer.endedAt) events.push({ id: transfer.id, type: transfer.status, occurredAt: transfer.endedAt, verified: true });
    return { source, sourceHash: requestFingerprint(transfer), locationIds: [transfer.fromLocationId, transfer.toLocationId],
      status: transfer.status, windowStart: transfer.dispatchedAt, windowEnd: transfer.plannedArrivalAt ?? null,
      items: [], occurrences: [], events, gaps: [] };
  }
  if (source.kind === "local") {
    const orders = await dispatchOrders(tx, actor, [source.orderId]);
    return localDispatchOrigin(actor, orders.get(source.orderId)!, source).origin;
  }
  if (!actor.allowed("rental-os:order:view")) throw notVisible();
  const order = await tx.rentalOrder.findFirst({ where: { id: source.orderId, tenantId, workspaceId, fulfillmentMode: "carrier_shipping",
    AND: [actor.orderWhere] }, select: { fulfillmentLocationId: true, returnLocationId: true, actualRentalStartAt: true,
      carrierShipmentEvents: { where: { tenantId, workspaceId }, orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
        select: { id: true, orderId: true, type: true, occurredAt: true, evidenceFileAssetIds: true, trackingNumber: true, carrierName: true } } } });
  if (!order) throw notVisible();
  const locationIds = [...new Set([order.fulfillmentLocationId, order.returnLocationId ?? order.fulfillmentLocationId])];
  locationIds.forEach(actor.site);
  const rows = order.carrierShipmentEvents.map(row => ({ ...row, hasEvidence: !!row.trackingNumber.trim() && !!row.carrierName.trim()
    && z.array(id).min(1).max(50).safeParse(row.evidenceFileAssetIds).success }));
  const stage = shipmentBillingStage(rows, order.actualRentalStartAt?.toISOString());
  const verified = !!stage && rows.length <= RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.length && rows.every(row => row.hasEvidence
    && RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.some(type => type === row.type) && row.occurredAt.getTime() <= Date.now());
  return { source, sourceHash: requestFingerprint({ tenantId, workspaceId, source, actualStart: order.actualRentalStartAt?.toISOString(),
    rows: rows.map(row => ({ ...row, occurredAt: row.occurredAt.toISOString() })) }), locationIds,
    status: verified ? stage! : "unknown", windowStart: null, windowEnd: null, occurrences: [], items: [],
    events: rows.map(row => ({ id: row.id, type: row.type, occurredAt: row.occurredAt.toISOString(), verified })),
    gaps: verified ? [] : ["原承运单、里程碑或凭证不完整，请核对原单"] };
}
