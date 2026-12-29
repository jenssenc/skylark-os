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
import type { AssetAccounting } from "./asset-accounting";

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
  // 同一排队期内只合并清单完全相同的观察。修改联系偏好、暂停和转单保留已观察的缺件。
  type Pool = Demand["shortages"][number];
  type Entry = Pick<Demand,"intentId" | "revision" | "status" | "lines"> & {
    requestedAt: Date; lastCheckedAt: Date | null; missingAt: Date | null; recoveredAt: Date | null;
    firstPart: Pick<Pool, "lineId" | "itemGroupId" | "reason" | "missingQuantity"> | null;
    firstAt: Date | null; lastAt: Date | null; lastQuantity: number | null; restoredAt: Date | null;
  };
  const rows = await tx.$queryRaw<Entry[]>(sql`${base}, selected AS (
      SELECT * FROM cohort ORDER BY "createdAt" DESC,id LIMIT 1001
    ), observations AS (
      SELECT c.id,o."observedAt",o.id AS observation,o.result->'shortages' AS parts,
        o.result->>'status'='available' AND o.result->'candidates' @> '[{"kind":"original"}]'::jsonb AS original
      FROM selected c JOIN rental_waitlist_observations o ON o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
        AND o."customerId"=c."customerId" AND o."intentId"=c.id AND o."observedAt"<=${postgresUtc(at)} AND o.revision<=c.revision
        ${actor.locations ? sql`AND o.places <@ CAST(${locations} AS JSONB)` : sql``}
      JOIN rental_waitlist_revisions v ON v."tenantId"=o."tenantId" AND v."workspaceId"=o."workspaceId"
        AND v."intentId"=o."intentId" AND v.revision=o.revision AND v.snapshot->>'queuedAt'=c.snapshot->>'queuedAt'
        AND v.snapshot#>'{fields,demand}'=c.snapshot#>'{fields,demand}'
    ), checks AS (
      SELECT *,MIN("observedAt") FILTER (WHERE original) OVER (PARTITION BY id ORDER BY "observedAt"
        RANGE BETWEEN INTERVAL '1 millisecond' FOLLOWING AND UNBOUNDED FOLLOWING) AS restored
      FROM observations
    ), summary AS (
      SELECT id,MAX("observedAt") AS checked,MIN("observedAt") FILTER (WHERE jsonb_array_length(parts)>0) AS missing,
        MIN(restored) FILTER (WHERE jsonb_array_length(parts)>0) AS recovered FROM checks GROUP BY id
    ), deficits AS (
      SELECT id,"observedAt",observation,part,restored,part->>'itemGroupId' AS pool
      FROM checks CROSS JOIN LATERAL jsonb_array_elements(parts) part
    ), pools AS (
      SELECT DISTINCT ON (id,pool) id,pool,"observedAt" AS last_at,restored,(part->>'missingQuantity')::double precision AS quantity,
        first_value(part) OVER history AS first_part,first_value("observedAt") OVER history AS first_at
      FROM deficits WINDOW history AS (PARTITION BY id,pool ORDER BY "observedAt",observation)
      ORDER BY id,pool,"observedAt" DESC,observation DESC
    ) SELECT c.id AS "intentId",c.status,c.revision,c."createdAt" AS "requestedAt",s.checked AS "lastCheckedAt",
        s.missing AS "missingAt",s.recovered AS "recoveredAt",jsonb_array_length(c.snapshot#>'{fields,demand,lines}') AS lines,
        p.first_part AS "firstPart",p.first_at AS "firstAt",p.last_at AS "lastAt",p.quantity AS "lastQuantity",p.restored AS "restoredAt"
      FROM selected c LEFT JOIN summary s ON s.id=c.id LEFT JOIN pools p ON p.id=c.id
      ORDER BY c."createdAt" DESC,c.id,p.first_at,p.pool`);
  const demands = new Map<string, Demand>();
  for (const row of rows) {
    const { intentId, revision, status, lines, firstPart } = row;
    // 预约结束、预计修好和替代有货均不证明原清单届时能恢复。
    const demand: Demand = demands.get(intentId) ?? { intentId, revision, status, lines, shortages: [],
      requestedAt: row.requestedAt.toISOString(), lastCheckedAt: iso(row.lastCheckedAt),
      missingAt: iso(row.missingAt), recoveredAt: iso(row.recoveredAt), expectedAt: null };
    if (firstPart && row.firstAt && row.lastAt) demand.shortages.push({ lineId: firstPart.lineId,
      itemGroupId: firstPart.itemGroupId, reason: firstPart.reason, missingQuantity: firstPart.missingQuantity,
      firstMissingAt: row.firstAt.toISOString(), lastMissingAt: row.lastAt.toISOString(),
      lastMissingQuantity: row.lastQuantity, recoveredAt: iso(row.restoredAt) });
    demands.set(intentId, demand);
  }
  if (demands.size > 1000) throw narrow();
  return [...demands.values()];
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

// 服务月、交接次数和缺件数都不能放大现金。逐件份额由原订单核定，此处只核截至时点及守恒。
function verifiedCash(facts: AssetAccounting, cutoff: number, gaps: Set<string>): Trade["assetCash"] {
  const { cash } = facts;
  if (!cash?.movements.length || ["later_attribution", "cash_unassigned", "cash_conflict", "cash_unverified", "cash_timing_unknown"]
    .some(reason => gaps.has(reason))) return null;
  const available = (value: string) => Date.parse(value) <= cutoff;
  if (!cash.movements.every(row => available(row.at))) return null;
  type Share = NonNullable<Trade["assetCash"]>[number];
  const byAsset = new Map<string, Share>();
  const metrics = ["collected", "refunded", "voided", "net"] as const;
  for (const line of facts.lines) for (const { assetId, cash: amount, cashEntries } of line.assets) {
    if (!amount) continue;
    if (!cashEntries) { gaps.add("cash_timing_unknown"); return null; }
    // 客户的收款发生在前，随后人工归属。原收款时间不能证明当时已分到这件资产。
    if (!cashEntries.every(row => available(row.occurredAt) && available(row.recordedAt))) {
      gaps.add("later_attribution");
      return null;
    }
    const total = byAsset.get(assetId) ?? { assetId, collected: 0, refunded: 0, voided: 0, net: 0 };
    for (const key of metrics) total[key] = sumMoney([total[key], amount[key]]);
    byAsset.set(assetId, total);
  }
  const rows = [...byAsset.values()];
  if (!rows.length || metrics.some(key => sumMoney(rows.map(row => row[key])) !== cash.attributed[key])) {
    gaps.add("cash_conflict");
    return null;
  }
  return rows;
}

function groupTrades(rows: Trade[]) {
  const groups = new Map<string, WaitlistInsight["groups"][number]>();
  for (const { source, currency, taxRate, quoted, ordered, cancelled, attributedCash } of rows) {
    const key = JSON.stringify([source,currency,taxRate]);
    const group = groups.get(key) ?? { source, currency, taxRate, quotes: 0, quoted: 0, orders: 0, ordered: null,
      cancelled: 0, cancelledAmount: null, retainedOrders: 0, retainedAmount: null, cashOrders: 0, attributedCash: null };
    group.quotes++;
    group.quoted = sumMoney([group.quoted, quoted]);
    if (ordered !== null) {
      group.orders++;
      group.ordered = sumMoney([group.ordered ?? 0, ordered]);
      if (cancelled) {
        group.cancelled++;
        group.cancelledAmount = sumMoney([group.cancelledAmount ?? 0, ordered]);
      } else {
        group.retainedOrders++;
        group.retainedAmount = sumMoney([group.retainedAmount ?? 0, ordered]);
      }
      if (attributedCash !== null) {
        group.cashOrders++;
        group.attributedCash = sumMoney([group.attributedCash ?? 0, attributedCash]);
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
      quoted: sumMoney([Number(item.quoted)]), ordered: null, cancelled: false, gaps: [], assets: [], assetCash: null, attributedCash: null };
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
      if (!(Date.parse(line.recordedAt) <= range.at.getTime())) { gaps.add("later_attribution"); continue; }
      for (const { assetId, months } of line.assets) for (const { month, amount } of months) {
        const key = JSON.stringify([assetId,month]);
        assets.set(key, { assetId, month, rent: sumMoney([assets.get(key)?.rent ?? 0,amount]) });
      }
    }
    trade.assets = [...assets.values()];
    trade.assetCash = verifiedCash(facts, range.at.getTime(), gaps);
    if (trade.assetCash && facts.cash) trade.attributedCash = facts.cash.attributed.net;
    if (trade.attributedCash === null) gaps.add("cash_unverified");
    trade.gaps = [...gaps].sort();
  }
  await current();
  return { period, timeZone: setting.zone, demands, trades, groups: groupTrades(trades) };
}
