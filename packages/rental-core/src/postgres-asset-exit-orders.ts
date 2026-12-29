/** 原交接及保证金的退出围栏。库存事务只用阻断结果，订单导航另由原订单范围裁定。 */
import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetExitRecord } from "./asset-exit";
import { RENTAL_OFFLINE_PAYMENT_METHOD_CODES } from "./contracts";
import { carrierBillableWindow, carrierShipmentInventoryMutationBlocked } from "./carrier-shipment";
import { pendingExtensionCountsAsDue } from "./extension-lifecycle";
import { assertActionApplies, deriveFundingLedgers, isRealFundingEvent, resolveOfflineFundingEvents } from "./funding-events";
import { hasOriginalRentalCurrency, sumMoney } from "./money";
import { postgresUtc } from "./postgres-utc";

const eventSchema = z.object({ id: z.string(), tenantId: z.string(), workspaceId: z.string(), orderId: z.string(),
  instrument: z.enum(["deposit", "preauthorization"]), action: z.enum(["initiate", "append", "capture", "refund", "release", "fail"]),
  amount: z.number().finite().nonnegative(), at: z.date(), provider: z.enum(["mock", "offline", "alipay", "wechat_pay", "stripe"]),
  paymentMethod: z.enum(RENTAL_OFFLINE_PAYMENT_METHOD_CODES).optional(), idempotencyKey: z.string().min(1) });

function securitySelection(tenantId: string, workspaceId: string) {
  const scope = { tenantId, workspaceId };
  const security = { ...scope, instrument: { not: "rental" } };
  const reference = { id: true, tenantId: true, workspaceId: true, orderId: true, instrument: true, amount: true, paymentMethod: true } as const;
  return {
    id: true, status: true, currency: true, legacyDepositUnverified: true, legacyDepositUnverifiedAmount: true, depositAmount: true, preAuthAmount: true,
    fulfillmentMode: true, actualRentalStartAt: true,
    carrierShipmentEvents: { where: scope, take: 5, select: { type: true, occurredAt: true, evidenceFileAssetIds: true } },
    fundingEvents: { where: security, take: 201, select: { ...reference, action: true, provider: true, idempotencyKey: true, at: true } },
    offlinePaymentRegistrations: { where: security, take: 201, select: { ...reference, status: true, fundingEventId: true,
      confirmedAt: true, confirmedBy: true, evidenceFileAssetId: true } },
    paymentIntents: { where: { ...security, status: { notIn: ["closed", "failed"] } }, take: 1, select: { id: true } },
    extensions: { where: { ...scope, status: { in: ["effective", "pending_payment"] } }, take: 201,
      select: { status: true, currency: true, depositDelta: true, preAuthDelta: true } }
  } satisfies Prisma.RentalOrderSelect;
}

type OrderSecurity = Prisma.RentalOrderGetPayload<{ select: ReturnType<typeof securitySelection> }>;

/** 承运交寄只停止计租。原仓库验收完成前，或补录的交接早于仓库验收，实物仍处在原单链上。 */
function unresolvedHandover(order: OrderSecurity, at: Date) {
  if (order.status === "RETURN_INSPECTION" || order.status === "READY_FOR_PICKUP") return true;
  const events = order.carrierShipmentEvents;
  if (!events.length) return order.fulfillmentMode === "carrier_shipping" && !!order.actualRentalStartAt;
  if (order.fulfillmentMode !== "carrier_shipping" || carrierShipmentInventoryMutationBlocked(events) || events.length !== 4) return true;
  if (events.some(({ evidenceFileAssetIds }) => !Array.isArray(evidenceFileAssetIds)
    || !evidenceFileAssetIds.some(id => typeof id === "string" && id.trim()))) return true;
  const times = new Map(events.map(row => [row.type, row.occurredAt]));
  const sent = times.get("outbound_dispatched"), signed = times.get("customer_signed");
  const handoff = times.get("customer_handoff"), received = times.get("warehouse_received");
  return !sent || !signed || !handoff || !received || signed.getTime() !== order.actualRentalStartAt?.getTime()
    || signed < sent || !carrierBillableWindow({ signedAt: signed, handoffAt: handoff }) || received < handoff || received > at;
}

type DepositAudit = { action: string; detail: unknown };
const adjustmentProof = z.object({ fundingEventId: z.string().min(1), request: z.object({
  sourceEventId: z.string().min(1), evidenceFileAssetId: z.string().trim().min(1), idempotencyKey: z.string().min(1),
  amount: z.number().positive(), action: z.enum(["capture", "refund"]), paymentMethod: z.enum(RENTAL_OFFLINE_PAYMENT_METHOD_CODES).nullable()
}) });

/** 余额相抵仍须能追到每笔线下登记及其抵扣或退款的原操作。凭证标识只在事务内比对。 */
function verifiedDeposit(events: z.infer<typeof eventSchema>[], registrations: OrderSecurity["offlinePaymentRegistrations"], logs: DepositAudit[]) {
  const receipts = new Map(events.filter(event => event.action === "initiate" || event.action === "append").map(row => [row.id, row]));
  const debits = new Map(events.filter(event => event.action === "refund" || event.action === "capture").map(row => [row.id, row]));
  if (receipts.size !== registrations.length || debits.size !== logs.length) return false;
  const evidence = new Set(registrations.map(row => row.evidenceFileAssetId).filter(Boolean));
  const remaining = new Map<string, number>();
  for (const row of registrations) {
    const receipt = row.fundingEventId && receipts.get(row.fundingEventId);
    if (!receipt || remaining.has(receipt.id) || row.status !== "confirmed" || !row.confirmedAt || !row.confirmedBy
      || row.instrument !== "deposit" || receipt.amount !== Number(row.amount) || receipt.paymentMethod !== row.paymentMethod
      || receipt.idempotencyKey !== `staff-offline:${row.id}`) return false;
    remaining.set(receipt.id, receipt.amount);
  }
  for (const log of logs) {
    const proof = adjustmentProof.safeParse(log.detail);
    if (!proof.success) return false;
    const { fundingEventId, request } = proof.data;
    const source = receipts.get(request.sourceEventId), debit = debits.get(fundingEventId);
    if (!source || !debit || debit.at < source.at || debit.action !== request.action || log.action !== "deposit.offline." + debit.action
      || request.idempotencyKey !== debit.idempotencyKey || request.amount !== debit.amount || evidence.has(request.evidenceFileAssetId)
      || request.paymentMethod !== (debit.paymentMethod ?? null) || debit.action === "refund" && source.paymentMethod !== debit.paymentMethod) return false;
    debits.delete(debit.id);
    evidence.add(request.evidenceFileAssetId);
    remaining.set(source.id, sumMoney([remaining.get(source.id)!, -debit.amount]));
  }
  return [...remaining.values()].every(amount => amount === 0);
}

function unresolvedSecurity(order: OrderSecurity, at: Date, logs: DepositAudit[]) {
  const { fundingEvents, offlinePaymentRegistrations: offline, extensions } = order;
  // 现有在线支付端口只核租金。单独出现的非租金支付意图缺少原域结清依据，不能按已收或已退放行。
  if (order.legacyDepositUnverified !== false || Number(order.legacyDepositUnverifiedAmount) !== 0 || order.paymentIntents.length
    || fundingEvents.length > 200 || offline.length > 200 || extensions.length > 200) return true;
  // 与原资金页一致，待补续租只在原订单仍可办理时计入，结算后遗留的待补行不追作新应收。
  const applicable = extensions.filter(row => row.status === "effective" || pendingExtensionCountsAsDue(order.status));
  if (applicable.some(row => (Number(row.depositDelta) || Number(row.preAuthDelta)) && !hasOriginalRentalCurrency(order.currency, row.currency)))
    return true;
  if (fundingEvents.length && !hasOriginalRentalCurrency(order.currency, order.currency)) return true;
  const events = [];
  for (const row of fundingEvents) {
    const parsed = eventSchema.safeParse({ ...row, amount: Number(row.amount), paymentMethod: row.paymentMethod ?? undefined });
    if (!parsed.success) return true;
    try { assertActionApplies(parsed.data.instrument, parsed.data.action); }
    catch (error) { if (error instanceof BadRequestException) return true; throw error; }
    events.push(parsed.data);
  }
  const resolved = resolveOfflineFundingEvents(events, offline);
  const real = resolved.filter(isRealFundingEvent);
  // 原服务的外部渠道只办理租金，保证金实款目前须有完整的线下登记和原凭证。
  if (real.some(event => event.provider !== "offline" || event.instrument !== "deposit" || event.amount <= 0)
    || !verifiedDeposit(real, offline, logs)) return true;
  if (resolved.some(event => event.provider === "mock" && (event.paymentMethod || event.idempotencyKey.startsWith("staff-offline:")))) return true;
  // 分开核对真实和演练余额，禁止用模拟退款抵消真实押金或用预授权释放抵消押金。
  const { deposit, preauthorization } = deriveFundingLedgers(real);
  const simulated = resolved.filter(event => event.provider === "mock");
  const simulation = deriveFundingLedgers(simulated);
  if (deposit.balance !== 0 || preauthorization.balance !== 0 || simulation.deposit.balance !== 0 || simulation.preauthorization.balance !== 0) return true;
  // 今日已清的保证金不能追溯放行到仍未清的时点。
  for (const ledger of [real, simulated]) {
    const then = deriveFundingLedgers(ledger.filter(event => event.at <= at));
    if (then.deposit.balance !== 0 || then.preauthorization.balance !== 0) return true;
  }
  if (!["RENTING", "RETURN_INSPECTION", "SETTLING", "COMPLETED"].includes(order.status)) return false;
  const due = sumMoney([Number(order.depositAmount), ...applicable.map(row => Number(row.depositDelta))]);
  const authorization = sumMoney([Number(order.preAuthAmount), ...applicable.map(row => Number(row.preAuthDelta))]);
  return due > deposit.collected || authorization > preauthorization.frozen;
}

/** 原履约预占已计入库存峰值，只找未被它覆盖的实领数量。旧分配没有 reservationId 时须能唯一回到原行。
 * 分批归还会拆出 returned 行，原 picked_up 行只剩未交回的数量。 */
export async function uncoveredLotPickups(tx: RentalCoreFactTransaction, record: AssetExitRecord) {
  const { tenantId, workspaceId, source: { itemGroupId, target: { locationId } } } = record;
  const observedAt = record.disposition ? new Date(record.disposition.recordedAt) : new Date();
  return tx.$queryRaw<Array<{ orderId: string }>>(sql`
    WITH pickups AS (
      SELECT a."orderId", a.quantity, r.id, r.quantity-r."releasedQuantity" AS remaining,
        COUNT(r.id) OVER (PARTITION BY a.id) AS matches
      FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
      LEFT JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
        AND r."orderId"=o.id AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=a."itemGroupId"
        AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
        AND r.status='fulfilled' AND (r."expiresAt" IS NULL OR r."expiresAt">=${postgresUtc(observedAt)})
      WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND a."assetId" IS NULL
        ${record.disposition ? sql`AND o."createdAt"<=${postgresUtc(observedAt)}` : sql``}
        AND a."itemGroupId"=${itemGroupId} AND a.status='picked_up'
        AND COALESCE(r."locationId",a.metadata->>'locationId',o."fulfillmentLocationId")=${locationId}
    )
    SELECT "orderId" FROM pickups GROUP BY "orderId",id,remaining
    HAVING BOOL_OR(matches<>1 OR quantity<=0) OR SUM(quantity)>remaining LIMIT 201`);
}

export async function linkedExitOrders(tx: RentalCoreFactTransaction, record: AssetExitRecord, at: Date, lock: boolean) {
  const { tenantId, workspaceId, source: { target, itemGroupId, effectiveFrom } } = record;
  // 换机后原状态历史仍能定位原保证金。数量型只沿同型号同地点核对，已在批次生效前结束的订单不属于该批。
  // 采购退回核的是已发生的交接。扣减之后新建的同池订单只使用余量，不属于这笔原交接。
  const link = target.kind === "asset" ? sql`o.id IN (
    SELECT a."orderId" FROM rental_allocations a WHERE a."assetId"=${target.id} AND a.status<>'released'
    UNION SELECT h."sourceId" FROM rental_asset_status_history h WHERE h."tenantId"=${tenantId} AND h."workspaceId"=${workspaceId}
      AND h."assetId"=${target.id} AND h.source='order' AND h."sourceId" IS NOT NULL
    UNION SELECT d."orderId" FROM rental_stock_dispositions d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
      AND d."assetId"=${target.id})`
    : sql`o.id IN (SELECT r."orderId" FROM rental_reservations r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
        AND r."itemGroupId"=${itemGroupId} AND r."locationId"=${target.locationId}
      UNION SELECT d."orderId" FROM rental_stock_dispositions d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
        AND d."assetId" IS NULL AND d."itemGroupId"=${itemGroupId} AND d."locationId"=${target.locationId})
      AND COALESCE(o."completedAt", o."cancelledAt", o."noShowAt", 'infinity'::timestamp)>${postgresUtc(new Date(effectiveFrom))}
      ${record.disposition ? sql`AND o."createdAt"<=${postgresUtc(new Date(record.disposition.recordedAt))}` : sql``}`;
  const refs = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT o.id FROM rental_orders o
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND ${link} ORDER BY o.id LIMIT 10001`);
  if (refs.length > 10_000) throw new ServiceUnavailableException("原订单关系超出一次可核范围，未确认退出");
  if (!refs.length) return [];
  const ids = refs.map(row => row.id);
  if (lock) {
    // 原订单先锁订单再拿资产。此处已持资产锁，遇在办原单直接拒绝，禁止等锁反转或跳过未核订单。
    const locked = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_orders WHERE "tenantId"=${tenantId}
      AND "workspaceId"=${workspaceId} AND id IN (${join(ids)}) ORDER BY id FOR UPDATE SKIP LOCKED`);
    if (locked.length !== refs.length) throw new ConflictException("关联订单正在办理，未能核全原交接和保证金");
  }
  const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids } },
    select: securitySelection(tenantId, workspaceId), orderBy: { id: "asc" } });
  if (orders.length !== refs.length) throw new ConflictException("原交接或保证金关系已变化");
  const audits = new Map<string, DepositAudit[]>();
  // 旧员工登记可能沿原确认凭证从 mock 还原为线下实收，核对时也要读其退款与抵扣审计。
  const deposits = orders.filter(order => order.offlinePaymentRegistrations.length
    || order.fundingEvents.some(row => row.provider === "offline" && row.instrument === "deposit"));
  if (deposits.length) {
    const limit = deposits.reduce((n, order) => n + order.fundingEvents.length, 0);
    const rows = await tx.operationLog.findMany({ where: { tenantId, workspaceId, rentalOrderId: { in: deposits.map(order => order.id) },
      action: { in: ["deposit.offline.refund", "deposit.offline.capture"] } }, take: limit + 1,
      select: { rentalOrderId: true, action: true, detail: true } });
    if (rows.length > limit) throw new ConflictException("原保证金处置记录超过可核资金流水，请核对原订单");
    for (const row of rows) {
      if (!row.rentalOrderId) throw new ConflictException("缺少原保证金处置关联订单");
      const group = audits.get(row.rentalOrderId) ?? [];
      group.push(row);
      audits.set(row.rentalOrderId, group);
    }
  }
  return orders.map(order => ({ id: order.id, deposit: unresolvedSecurity(order, at, audits.get(order.id) ?? []),
    handover: unresolvedHandover(order, at) }));
}
