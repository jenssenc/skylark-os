/** 联合经营只消费同一快照内的原查询、报价与已归属金额。缺件和整单分开，避免一张单按缺件数放大。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { isValidTimeZone } from "./business-day";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { sumMoney } from "./money";
import { periodAuthority } from "./postgres-asset-accounting";
import { postgresUtc } from "./postgres-utc";
import { waitOrderProof } from "./postgres-waitlist-order";
import { WAITLIST_ANALYZE, WAITLIST_VIEW, type WaitlistInsight, type WaitlistPeriod } from "./waitlist";
import { waitActor, type WaitActor, type WaitTx } from "./waitlist-authority";
import type { RentalHttpApplications } from "./http-applications";

export type InsightCore = Pick<RentalHttpApplications["core"], "orderAssetAccounting">;
type Range = { at: Date; base: ReturnType<typeof sql>; instant: ReturnType<typeof sql>; locations?: string };
type Demand = WaitlistInsight["demands"][number];
type Trade = WaitlistInsight["trades"][number];
type Selection = Pick<Trade,"intentId" | "kind" | "quoteId" | "currency" | "orderId"> & {
  customerId: string; operationId: string | null; quoted: string; taxRate: string;
};
const cannotVerify = () => new ConflictException("候补成交与原订单或原报价不一致，请先核对来源");
const narrow = () => new ConflictException("联合核对的原件较多，请缩短登记区间或选择地点和型号");
const iso = (at: Date | null) => at?.toISOString() ?? null;

async function readDemand(tx: WaitTx, actor: WaitActor, { base, at, locations }: Range): Promise<Demand[]> {
  // 按首次可证缺件查同一修订的首次原样恢复。替代、改期、仅预占释放均不能代替原样恢复。
  const rows = await tx.$queryRaw<Array<Pick<Demand,"intentId" | "revision" | "status" | "lines" | "shortages"> & {
    requestedAt: Date; lastCheckedAt: Date | null; missingAt: Date | null; recoveredAt: Date | null }>>(sql`${base}, observations AS (
      SELECT c.id,o."observedAt",o."demandKey",o.result,o.id AS observation FROM cohort c
      JOIN rental_waitlist_observations o ON o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
        AND o."customerId"=c."customerId" AND o."intentId"=c.id AND o."observedAt"<=${postgresUtc(at)}
        AND o.revision=CASE WHEN c.status='converted' THEN c.revision-1 ELSE c.revision END
        ${actor.locations ? sql`AND o.places <@ CAST(${locations} AS JSONB)` : sql``}
    ), deficits AS (
      SELECT DISTINCT ON (id) id,"observedAt","demandKey",result->'shortages' AS shortages FROM observations
      WHERE jsonb_array_length(result->'shortages')>0 ORDER BY id,"observedAt",observation
    ), restored AS (
      SELECT d.id,MIN(o."observedAt") AS recovered FROM deficits d JOIN observations o ON o.id=d.id
        AND o."demandKey"=d."demandKey" AND o."observedAt">d."observedAt"
        AND o.result->'candidates' @> '[{"kind":"original"}]'::jsonb GROUP BY d.id
    ) SELECT c.id AS "intentId",c.status,c.revision,c."createdAt" AS "requestedAt",l.at AS "lastCheckedAt",
        d."observedAt" AS "missingAt",r.recovered AS "recoveredAt",coalesce(d.shortages,'[]'::jsonb) AS shortages,
        jsonb_array_length(c.snapshot#>'{fields,demand,lines}') AS lines
      FROM cohort c LEFT JOIN deficits d ON d.id=c.id LEFT JOIN restored r ON r.id=c.id
      LEFT JOIN (SELECT id,MAX("observedAt") AS at FROM observations GROUP BY id) l ON l.id=c.id
      ORDER BY c."createdAt" DESC,c.id LIMIT 1001`);
  if (rows.length > 1000) throw narrow();
  // 预约结束时间不证明届时可出租，原供给没有承诺恢复时间时保留未知。
  return rows.map(row => ({ ...row, requestedAt: row.requestedAt.toISOString(), lastCheckedAt: iso(row.lastCheckedAt),
    missingAt: iso(row.missingAt), recoveredAt: iso(row.recoveredAt), expectedAt: null }));
}

async function selections(tx: WaitTx, actor: WaitActor, { base, at, instant, locations }: Range) {
  return tx.$queryRaw<Selection[]>(sql`${base} SELECT s."intentId",s."quoteId",s."customerId",s.candidate->>'kind' AS kind,
      q.currency,q."payableAmount"::text AS quoted,q."taxRate"::text AS "taxRate",
      CASE WHEN s."convertedAt"<=${postgresUtc(at)} THEN s."orderId" END AS "orderId",s."orderOperationId" AS "operationId"
    FROM rental_waitlist_selections s JOIN rental_waitlist_observations o ON o.id=s."observationId"
      AND o."tenantId"=s."tenantId" AND o."workspaceId"=s."workspaceId" AND o."customerId"=s."customerId"
      AND o."intentId" IS NOT DISTINCT FROM s."intentId" AND o.revision IS NOT DISTINCT FROM s.revision
      AND o.source='personal' AND o."actorId"=s."customerId" AND o.result->>'status'='available'
      AND o.result->'candidates' @> jsonb_build_array(s.candidate)
    JOIN rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
      AND q.request->>'customerId'=s."customerId" AND q."sourceSnapshot"->>'audience'='client'
      AND q."sourceSnapshot"->'actor'->>'id'=s."customerId" AND q.request->>'customerType'='personal'
      AND q."sourceSnapshot"->'actor'->>'kind'='customer' AND q."sourceSnapshot"->>'workspaceId'=s."workspaceId"
      AND q."sourceSnapshot"->>'tenantId'=s."tenantId"
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."createdAt"<=${postgresUtc(at)}
      AND (EXISTS (SELECT 1 FROM cohort c WHERE c.id=s."intentId" AND c."customerId"=s."customerId") OR s."observationId" IN (${instant}))
      ${actor.locations ? sql`AND o.places <@ CAST(${locations} AS JSONB)` : sql``}
    ORDER BY s."createdAt" DESC,s."quoteId" LIMIT 1001`);
}

function groupTrades(rows: Trade[]) {
  const groups = new Map<string, WaitlistInsight["groups"][number]>();
  for (const { source, currency, taxRate, quoted, ordered, cancelled } of rows) {
    const key = JSON.stringify([source,currency,taxRate]);
    const group = groups.get(key) ?? { source, currency, taxRate, quotes: 0, quoted: 0, orders: 0, ordered: null,
      cancelled: 0, cancelledAmount: null };
    group.quotes++;
    group.quoted = sumMoney([group.quoted, quoted]);
    if (ordered !== null) {
      group.orders++;
      group.ordered = sumMoney([group.ordered ?? 0, ordered]);
      if (cancelled) {
        group.cancelled++;
        group.cancelledAmount = sumMoney([group.cancelledAmount ?? 0, ordered]);
      }
    }
    groups.set(key, group);
  }
  return [...groups.values()];
}

export async function rentalInsight(tx: WaitTx, actor: WaitActor, period: WaitlistPeriod, range: Range,
  core: InsightCore, visible: (tx: WaitTx, actor: WaitActor, ids: string[]) => Promise<Set<string>>,
  entitlement: RentalIndustryEntitlement<WaitTx>): Promise<WaitlistInsight> {
  const { tenantId, workspaceId } = actor;
  const current = async () => {
    if (actor.client || actor.permission !== WAITLIST_ANALYZE || waitActor(undefined, WAITLIST_VIEW).actorId !== actor.actorId)
      throw new ForbiddenException("联合核对需要原候补查看权限");
    periodAuthority(getRequestIdentity(),tenantId,workspaceId,{ kind: "asset" });
    await entitlement(tx,actor,RENTAL_INDUSTRY_FEATURES.assetLifecycle);
  };
  await current();
  const [setting] = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone FROM rental_tenant_business_settings
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}`);
  if (!setting?.zone || !isValidTimeZone(setting.zone)) throw new ConflictException("联合核对需要有效的营业时区");
  const demands = await readDemand(tx, actor, range), chosen = await selections(tx, actor, range);
  const ids = chosen.flatMap(row => row.orderId ? [row.orderId] : []);
  // 必须在完整可核集合内汇总。超限要求缩小筛选，不能对截断页计算合计。
  if (chosen.length > 1000 || ids.length > 100) throw narrow();
  if (new Set(ids).size !== ids.length || new Set(chosen.map(s => s.quoteId)).size !== chosen.length) throw cannotVerify();
  if ((await visible(tx, actor, ids)).size !== ids.length) throw new ForbiddenException("联合核对超出原订单可见范围");
  const orders = new Map((await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids } },
    select: { id: true, quoteId: true, customerId: true, payableAmount: true, currency: true, taxRate: true, cancelledAt: true, updatedAt: true }
  })).map(row => [row.id, row]));
  const trades: Trade[] = [];
  for (const item of chosen) {
    const { quoteId, currency, intentId, kind, orderId, customerId, operationId } = item;
    const taxRate = Number(item.taxRate);
    if (!RENTAL_CURRENCY_CODES.includes(currency) || !Number.isFinite(taxRate)
      || !["original","substitute","location","reschedule"].includes(kind)) throw cannotVerify();
    const trade: Trade = { source: intentId ? "intent" : "instant", intentId, kind, quoteId, currency, taxRate, orderId,
      quoted: sumMoney([Number(item.quoted)]), ordered: null, cancelled: false, gaps: [], assets: [], attributedCash: null };
    trades.push(trade);
    if (!orderId) continue;
    const order = orders.get(orderId);
    const proof = operationId && await waitOrderProof(tx, actor, customerId, operationId);
    if (!order || !proof || proof.orderId !== orderId || proof.quoteId !== quoteId || proof.intentId !== intentId
      || proof.createdAt > range.at || order.quoteId !== quoteId || order.customerId !== customerId || order.currency !== currency
      || order.taxRate.toNumber() !== taxRate) throw cannotVerify();
    trade.ordered = sumMoney([order.payableAmount.toNumber()]);
    trade.cancelled = !!order.cancelledAt && order.cancelledAt <= range.at;
    // 后续履约改变了当前订单时，无从恢复当时的资产分配，不得把今天的明细倒填进历史。
    if (order.updatedAt > range.at) { trade.gaps.push("order_changed_after_cutoff"); continue; }
    const facts = await core.orderAssetAccounting(tenantId, orderId, tx);
    if (facts.currency !== currency || facts.timeZone !== setting.zone || facts.orderId !== orderId) throw cannotVerify();
    const gaps = new Set<string>(facts.issues);
    const assets = new Map<string,Trade["assets"][number]>();
    for (const line of facts.lines) {
      if (Date.parse(line.recordedAt) > range.at.getTime()) { gaps.add("later_attribution"); continue; }
      for (const { assetId, months } of line.assets) for (const { month, amount } of months) {
        const key = JSON.stringify([assetId,month]);
        assets.set(key, { assetId, month, rent: sumMoney([assets.get(key)?.rent ?? 0,amount]) });
      }
    }
    trade.assets = [...assets.values()];
    if (facts.cash && !gaps.has("later_attribution") && !gaps.has("cash_unassigned") && !gaps.has("cash_conflict")
      && !gaps.has("cash_unverified") && facts.cash.movements.length
      && facts.cash.movements.every(row => Date.parse(row.at) <= range.at.getTime())) trade.attributedCash = facts.cash.attributed.net;
    if (trade.attributedCash === null) gaps.add("cash_unverified");
    trade.gaps = [...gaps].sort();
  }
  await current();
  return { period, timeZone: setting.zone, demands, trades, groups: groupTrades(trades) };
}
