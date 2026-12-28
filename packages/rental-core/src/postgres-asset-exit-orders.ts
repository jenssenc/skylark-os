/** 原交接及保证金的退出围栏。库存事务只用阻断结果，订单导航另由原订单范围裁定。 */
import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetExitRecord } from "./asset-exit";
import { RENTAL_OFFLINE_PAYMENT_METHOD_CODES } from "./contracts";
import { pendingExtensionCountsAsDue } from "./extension-lifecycle";
import { assertActionApplies, deriveFundingLedgers, isRealFundingEvent, resolveOfflineFundingEvents } from "./funding-events";
import { hasOriginalRentalCurrency, sumMoney } from "./money";
import { postgresUtc } from "./postgres-utc";

const eventSchema = z.object({ id: z.string(), tenantId: z.string(), workspaceId: z.string(), orderId: z.string(),
  instrument: z.enum(["deposit", "preauthorization"]), action: z.enum(["initiate", "append", "capture", "refund", "release", "fail"]),
  amount: z.number().finite().nonnegative(), provider: z.enum(["mock", "offline", "alipay", "wechat_pay", "stripe"]),
  paymentMethod: z.enum(RENTAL_OFFLINE_PAYMENT_METHOD_CODES).optional(), idempotencyKey: z.string().min(1) });

function securitySelection(tenantId: string, workspaceId: string) {
  const scope = { tenantId, workspaceId };
  const security = { ...scope, instrument: { not: "rental" } };
  const reference = { id: true, tenantId: true, workspaceId: true, orderId: true, instrument: true, amount: true, paymentMethod: true } as const;
  return {
    id: true, status: true, currency: true, legacyDepositUnverified: true, legacyDepositUnverifiedAmount: true, depositAmount: true, preAuthAmount: true,
    fundingEvents: { where: security, take: 201, select: { ...reference, action: true, provider: true, idempotencyKey: true } },
    offlinePaymentRegistrations: { where: security, take: 201, select: { ...reference, status: true, fundingEventId: true,
      confirmedAt: true, confirmedBy: true } },
    paymentIntents: { where: { ...security, status: { notIn: ["closed", "failed"] } }, take: 1, select: { id: true } },
    extensions: { where: { ...scope, status: { in: ["effective", "pending_payment"] } }, take: 201,
      select: { status: true, currency: true, depositDelta: true, preAuthDelta: true } }
  } satisfies Prisma.RentalOrderSelect;
}

type OrderSecurity = Prisma.RentalOrderGetPayload<{ select: ReturnType<typeof securitySelection> }>;

function unresolvedSecurity(order: OrderSecurity) {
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
  if (offline.some(row => row.status !== "confirmed" || !row.confirmedAt || !row.confirmedBy || row.instrument !== "deposit"
    || !real.some(event => event.id === row.fundingEventId && event.provider === "offline" && event.instrument === "deposit"
      && ["initiate", "append"].includes(event.action) && event.amount === Number(row.amount) && event.paymentMethod === row.paymentMethod
      && event.idempotencyKey === `staff-offline:${row.id}`))) return true;
  if (resolved.some(event => event.provider === "mock" && (event.paymentMethod || event.idempotencyKey.startsWith("staff-offline:")))) return true;
  // 分开核对真实和演练余额，禁止用模拟退款抵消真实押金或用预授权释放抵消押金。
  const { deposit, preauthorization } = deriveFundingLedgers(real);
  const simulation = deriveFundingLedgers(resolved.filter(event => event.provider === "mock"));
  if (deposit.balance !== 0 || preauthorization.balance !== 0 || simulation.deposit.balance !== 0 || simulation.preauthorization.balance !== 0) return true;
  if (!["RENTING", "RETURN_INSPECTION", "SETTLING", "COMPLETED"].includes(order.status)) return false;
  const due = sumMoney([Number(order.depositAmount), ...applicable.map(row => Number(row.depositDelta))]);
  const authorization = sumMoney([Number(order.preAuthAmount), ...applicable.map(row => Number(row.preAuthDelta))]);
  return due > deposit.collected || authorization > preauthorization.frozen;
}

export async function linkedExitOrders(tx: RentalCoreFactTransaction, record: AssetExitRecord, lock: boolean) {
  const { tenantId, workspaceId, source: { target, itemGroupId, effectiveFrom } } = record;
  // 换机后原状态历史仍能定位原保证金。数量型只沿同型号同地点核对，已在批次生效前结束的订单不属于该批。
  const link = target.kind === "asset" ? sql`o.id IN (
    SELECT a."orderId" FROM rental_allocations a WHERE a."assetId"=${target.id} AND a.status<>'released'
    UNION SELECT h."sourceId" FROM rental_asset_status_history h WHERE h."tenantId"=${tenantId} AND h."workspaceId"=${workspaceId}
      AND h."assetId"=${target.id} AND h.source='order' AND h."sourceId" IS NOT NULL
    UNION SELECT d."orderId" FROM rental_stock_dispositions d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
      AND d."assetId"=${target.id})`
    : sql`o.id IN (SELECT r."orderId" FROM rental_reservations r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
        AND r."itemGroupId"=${itemGroupId} AND r."locationId"=${target.locationId})
      AND COALESCE(o."completedAt", o."cancelledAt", o."noShowAt", 'infinity'::timestamp)>${postgresUtc(new Date(effectiveFrom))}`;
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
  return orders.map(order => ({ id: order.id, deposit: unresolvedSecurity(order),
    handover: order.status === "RETURN_INSPECTION" || order.status === "READY_FOR_PICKUP" }));
}
