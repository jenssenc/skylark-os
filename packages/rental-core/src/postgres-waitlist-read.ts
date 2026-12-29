/** 当前身份决定可见交集，统计按原登记期与截止时的修订归类，不把后来的通知或撤单倒算进历史。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import { getRequestIdentity, getRequestLocationIds, getRequestDataScope, getRequestUserId } from "@rental-os/platform-server/request-identity";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import type { RentalBusinessFactStore } from "./postgres-business-facts";
import { assertQuoteReadAccess } from "./server-quote-access";
import { assertPlaces, type WaitActor, type WaitTx } from "./waitlist-authority";
import { waitLocations } from "./waitlist-validation";
import { WaitStore, waitNoticeSource, waitRow, viewIntent, type WaitRow } from "./postgres-waitlist";
import { listedWaitOrders, originalQuote, verifyWaitTradeKeys, waitConversionSource, waitIntentConverted, waitIntentSource, waitOrderProof } from "./postgres-waitlist-order";
import { rentalInsight, type InsightCore } from "./postgres-rental-insight";
import { WAITLIST_NOTICE_REASONS } from "./waitlist";
import type { WaitlistDetail, WaitlistStaffListQuery, WaitlistOpportunity, WaitlistOrderSource, WaitlistPage, WaitlistPaging, WaitlistPeriod, WaitlistReceipt, WaitlistStatistics } from "./waitlist";

export async function waitFilter(store: WaitStore, tx: WaitTx, actor: WaitActor, customerId?: string) {
  if (customerId) await store.access.visible(tx, actor, customerId, []);
  const customers = store.access.customerScope(actor);
  return sql`i."tenantId"=${actor.tenantId} AND i."workspaceId"=${actor.workspaceId}
    ${customerId ? sql`AND i."customerId"=${customerId}` : sql``}
    ${customers ? sql`AND i."customerId" IN (${customers})` : sql``}
    ${actor.locations ? sql`AND i.places <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}`;
}
function orderPermission() {
  return getRequestIdentity()?.permissions?.some(code => code === "*" || code === "rental-os:order:view");
}
async function visibleOrders(tx: WaitTx, actor: WaitActor, ids: string[]) {
  if (!ids.length || (!actor.client && !orderPermission())) return new Set<string>();
  const orders = await tx.rentalOrder.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId, id: { in: ids },
    ...(actor.client ? { customerId: actor.actorId } : requestRentalOrderVisibilityWhere({ getRequestLocationIds, getRequestDataScope, getRequestUserId })) }, select: { id: true } });
  return new Set(orders.map(o => o.id));
}
interface Notice {
  id: string; revision: number; observedAt: Date; expiresAt: Date; reason: string | null; logId: string | null;
  dispatchedAt: Date | null; nextAttemptAt: Date | null; evidence: boolean;
  openedAt: Date | null; acceptedAt: Date | null; deliveredAt: Date | null; status: string | null;
}
// 受理时点取原发送结果，送达还要有原渠道回执。查询回执未知时可保留已核受理，不从打开反推送达。
const noticeEvidence = sql`(
  (p."logId" IS NULL AND p."queuedAt" IS NULL AND p."dispatchedAt" IS NULL
    AND p."acceptedAt" IS NULL AND p."deliveredAt" IS NULL AND p."openedAt" IS NULL)
  OR (l.id IS NOT NULL AND p."queuedAt" IS NOT NULL AND p."acceptedAt" IS NOT DISTINCT FROM l."sentAt"
    AND (p."dispatchedAt" IS NOT NULL OR (l.status IN ('queued','failed') AND p."openedAt" IS NULL))
    AND ((l."sentAt" IS NULL AND l.status IN ('queued','failed','delivery_uncertain'))
      OR (l."sentAt" IS NOT NULL AND l.provider IN ('aliyun_sms','tencent_sms')
        AND l.status IN ('sent','delivery_pending','delivered','delivery_failed','delivery_uncertain')))
    AND (p."deliveredAt" IS NOT NULL)=(l.status='delivered')
    AND (l.status NOT IN ('delivered','delivery_pending','delivery_failed') OR NULLIF(trim(l."providerMessageId"),'') IS NOT NULL))
)`;
const noticeRows = sql`SELECT p.id,p.revision,p."intentId",o."observedAt",p."expiresAt",p.reason,p."logId",${noticeEvidence} AS evidence,
  p."openedAt",p."acceptedAt",p."deliveredAt",p."dispatchedAt",l.status,l."nextAttemptAt",i.revision AS "currentRevision"
  FROM rental_waitlist_opportunities p
  JOIN rental_waitlist_revisions r USING ("tenantId","workspaceId","intentId",revision)
  JOIN rental_waitlist_observations o ON o."tenantId"=p."tenantId" AND o."workspaceId"=p."workspaceId" AND o.id=p."observationId"
    AND o."intentId"=p."intentId" AND o.revision=p.revision AND o."customerId"=p."customerId"
  JOIN rental_waitlist_intents i ON i."tenantId"=p."tenantId" AND i."workspaceId"=p."workspaceId" AND i.id=p."intentId" AND i."customerId"=p."customerId"
  LEFT JOIN rental_notification_logs l ON ${waitNoticeSource}`;
function noticeView(row: Notice, currentRevision: number): WaitlistOpportunity {
  if (!row.evidence) {
    return { opportunityId: row.id, revision: row.revision, observedAt: row.observedAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
      status: "unknown", reason: "invalid_source" };
  }
  // 机会关闭不覆盖已开始的运输事实。未派发的限频等待仍在原队列，撤权/超期拦截不算渠道失败。
  const invalid = row.reason !== null ? WAITLIST_NOTICE_REASONS.find(code => code === row.reason) ?? "notice_unavailable"
    : row.revision !== currentRevision ? "intent_changed" : row.expiresAt <= new Date() ? "opportunity_expired" : undefined;
  const deferred = row.status === "failed" && !!row.nextAttemptAt && !row.dispatchedAt;
  const status = !row.logId ? invalid ? "skipped" : "pending" : row.status === "delivered" ? "delivered"
    : row.status === "sent" || row.status === "delivery_pending" ? "accepted"
    : row.status === "queued" || deferred ? invalid ? "skipped" : "queued"
    : row.status === "failed" && !row.dispatchedAt && row.reason ? "skipped"
    : row.status === "failed" || row.status === "delivery_failed" ? "failed" : "unknown";
  const reason = status === "skipped" ? invalid : deferred ? "frequency_limited" : undefined;
  return { opportunityId: row.id, revision: row.revision, status, observedAt: row.observedAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
    openedAt: row.openedAt?.toISOString(), acceptedAt: row.acceptedAt?.toISOString(), deliveredAt: row.deliveredAt?.toISOString(),
    reason: reason ?? (status === "failed" ? "channel_failed" : status === "unknown" ? "delivery_unknown" : undefined) };
}
/** 不在幂等收据内冻结运输状态。只认原批次本人确认的每个原任务，范围缩小后不返回残缺的成功清单。 */
export async function batchReceipt(store: WaitStore, tx: WaitTx, actor: WaitActor, receipt: WaitlistReceipt): Promise<WaitlistReceipt> {
  if (actor.client || receipt.action !== "notify" || !receipt.batchId || !receipt.opportunities) throw new ForbiddenException();
  const scope = await waitFilter(store, tx, actor);
  const rows = await tx.$queryRaw<Array<Notice & { intentId: string; currentRevision: number }>>(sql`${noticeRows}
    WHERE ${scope} AND p."approvedBy"=${actor.actorId} AND p."batchId"=${receipt.batchId} AND p."logId" IS NOT NULL
      ${actor.locations ? sql`AND r.snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
    ORDER BY p."queuedAt",p.id LIMIT ${receipt.opportunities + 1}`);
  if (rows.length !== receipt.opportunities) throw new ConflictException("候补批次范围或原通知依据不完整，请核对原批次");
  return { ...receipt, notices: rows.map(row => ({ intentId: row.intentId, ...noticeView(row, row.currentRevision) })) };
}
async function cohort(store: WaitStore, tx: WaitTx, actor: WaitActor, period: WaitlistPeriod) {
  const scope = await waitFilter(store, tx, actor);
  const at = new Date(period.asOf), from = new Date(period.from), end = new Date(period.before);
  const locations = JSON.stringify(actor.locations), place = JSON.stringify([period.locationId]), item = JSON.stringify([period.itemGroupId]);
  // 一条登记只取截至时点的最后一次修订。机会、报价和原订单先独立归集，避免多表乘积。
  const base = sql`WITH cohort AS (
    SELECT i.id, i."createdAt", i."customerId", r.snapshot, r.revision, CASE WHEN r.snapshot->>'status' IN ('active','paused') AND r.snapshot->>'expiresAt'<=${period.asOf}
      THEN 'expired' ELSE r.snapshot->>'status' END AS status
    FROM rental_waitlist_intents i CROSS JOIN LATERAL (SELECT revision,snapshot FROM rental_waitlist_revisions
      WHERE "tenantId"=i."tenantId" AND "workspaceId"=i."workspaceId" AND "intentId"=i.id AND "occurredAt"<=${postgresUtc(at)} ORDER BY revision DESC LIMIT 1) r
    WHERE ${scope} AND i."createdAt">=${postgresUtc(from)} AND i."createdAt"<${postgresUtc(end)} AND i."createdAt"<=${postgresUtc(at)}
      ${actor.locations ? sql`AND r.snapshot->'places' <@ CAST(${locations} AS JSONB)` : sql``}
      ${period.locationId ? sql`AND r.snapshot->'places' @> CAST(${place} AS JSONB)` : sql``}
      ${period.itemGroupId ? sql`AND r.snapshot->'items' @> CAST(${item} AS JSONB)` : sql``})`;
  const instant = sql`SELECT i.id FROM rental_waitlist_observations i WHERE ${scope} AND i."intentId" IS NULL
    AND i."observedAt">=${postgresUtc(from)} AND i."observedAt"<${postgresUtc(end)} AND i."observedAt"<=${postgresUtc(at)}
    ${period.locationId ? sql`AND i.places @> CAST(${place} AS JSONB)` : sql``}
    ${period.itemGroupId ? sql`AND i.items @> CAST(${item} AS JSONB)` : sql``}`;
  return { at, base, instant, locations };
}
/** 成交统计和联合经营共用同一截止口径。已消费而未补齐的原单不能按“只有报价”参与汇总。 */
async function conversionSources(tx: WaitTx, actor: WaitActor, { base, at, instant, locations }: Awaited<ReturnType<typeof cohort>>) {
  const totals = await tx.$queryRaw<{ instant: boolean; quoteId: string; orderId: string | null; verified: boolean | null }[]>(sql`${base}
    SELECT s."intentId" IS NULL AS instant,s."quoteId",CASE WHEN s."convertedAt"<=${postgresUtc(at)} THEN s."orderId" END AS "orderId",
      CASE WHEN v.id IS NULL OR q.id IS NULL OR q."originalOperationKey" IS NULL OR q."originalInputHash" IS NULL THEN FALSE
        WHEN s."convertedAt"<=${postgresUtc(at)} THEN r."orderId"=s."orderId" AND o."createdAt"<=${postgresUtc(at)}
        AND (s."intentId" IS NULL OR (c.status='converted' AND c.revision=s.revision+1 AND ${waitIntentConverted}))
        ELSE s."orderId" IS NOT NULL OR q."consumedAt" IS NULL OR q."consumedAt">${postgresUtc(at)} END AS verified
    ${waitConversionSource}
    ${waitIntentSource}
    LEFT JOIN cohort c ON c.id=s."intentId" AND c."customerId"=s."customerId"
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."createdAt"<=${postgresUtc(at)}
      AND (c.id IS NOT NULL OR s."observationId" IN (${instant}))
      ${actor.locations ? sql`AND (v.id IS NULL OR v.places <@ CAST(${locations} AS JSONB))` : sql``} LIMIT 10001`);
  if (totals.length > 10000) throw new ConflictException("候补成交原件较多，请缩短统计期间或选择地点和型号");
  if (totals.some(row => row.verified !== true)) throw new ConflictException("候补成交与原建单收据待核对，暂不能汇总");
  await verifyWaitTradeKeys(tx, actor, totals);
  return totals;
}
export class WaitRead {
  constructor(private readonly store: WaitStore, private readonly core: InsightCore,
    private readonly quotes: Pick<RentalBusinessFactStore<WaitTx>, "findQuote">) {}

  /** 查原单不等待补扫。只读这一意向绑定的唯一操作，未核实的订单号不回传，也不补写转单状态。 */
  private async visibleOrder(tx: WaitTx, actor: WaitActor, row: WaitRow & { orderBound: boolean }) {
    if (!row.orderBound || !actor.client && !orderPermission()) return;
    const keys = await tx.$queryRaw<{ operationId: string | null }[]>(sql`SELECT "orderOperationId" AS "operationId"
      FROM rental_waitlist_selections WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
        AND "customerId"=${row.customerId} AND "intentId"=${row.id} AND ("orderKey" IS NOT NULL OR "orderId" IS NOT NULL) LIMIT 2`);
    if (keys.length !== 1 || !keys[0].operationId) return;
    const proof = await waitOrderProof(tx, actor, row.customerId, keys[0].operationId);
    if (!proof || proof.intentId !== row.id || !proof.revision || (row.orderId
      ? row.orderId !== proof.orderId || row.revision !== proof.revision + 1 || row.status !== "converted"
      : row.revision !== proof.revision || row.status !== "active")) return;
    if (!(await visibleOrders(tx, actor, [proof.orderId])).has(proof.orderId)) return;
    return { orderId: proof.orderId, associationPending: proof.observedReceipt.associationPending };
  }

  /** 客户看本人报价；后台沿原报价读权核定。员工端没有单独的报价详情读口，代办不授予该权限。 */
  private async visibleQuote(tx: WaitTx, actor: WaitActor, row: WaitRow & { orderBound: boolean }, orderId?: string):
    Promise<Pick<WaitlistDetail, "quoteId" | "quoteStage" | "quoteExpiresAt"> | undefined> {
    const identity = getRequestIdentity();
    if (!actor.client && (identity?.audience !== "operator" || identity.staffApi || !orderPermission() || identity.dataScope === "own")) return;
    if ((row.orderId || row.orderBound) && !orderId) return;
    // 先定位最新选择，后验原观察和报价。缺证时不能退回较旧一笔，也不能显示为从未报价。
    const [selection] = await tx.$queryRaw<Array<{ quoteId: string; quoteOperationId: string; valid: boolean; expired: boolean;
      originalOperationKey: string | null; originalInputHash: string | null }>>(sql`
      SELECT s."quoteId",s."quoteOperationId",q."originalOperationKey",q."originalInputHash",
        v.id IS NOT NULL AND q.id IS NOT NULL
          AND ${orderId ? sql`o.id=${orderId} AND r."orderId"=${orderId}` : sql`s."orderKey" IS NULL AND q."consumedAt" IS NULL`} AS valid,
        q."expiresAt"<=(clock_timestamp() AT TIME ZONE 'UTC') AS expired ${waitConversionSource}
      WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${row.customerId}
        AND s."intentId"=${row.id} AND ${orderId ? sql`s."orderKey" IS NOT NULL` : sql`s.revision=${row.revision}`}
      ORDER BY s."createdAt" DESC,s."quoteId" LIMIT 1`);
    if (!selection) return orderId ? undefined : { quoteStage: "not_quoted" };
    const { originalOperationKey, originalInputHash, quoteOperationId } = selection;
    if (!selection.valid || !originalOperationKey || !originalInputHash) return;
    const quote = await this.quotes.findQuote(actor.tenantId, selection.quoteId, tx);
    if (!quote || quote.id !== selection.quoteId || quote.request.customerId !== row.customerId || quote.consumedOrderId !== orderId
      || !originalQuote({ originalOperationKey, originalInputHash, request: quote.request }, actor, row.customerId, quoteOperationId)) return;
    try { assertQuoteReadAccess(quote); }
    catch (error) { if (error instanceof ForbiddenException) return; throw error; }
    return { quoteId: quote.id, quoteExpiresAt: quote.expiresAt, quoteStage: orderId ? "consumed" : selection.expired ? "expired" : "unconsumed" };
  }
  insight(actor: WaitActor, period: WaitlistPeriod) {
    if (actor.client || !orderPermission()) throw new ForbiddenException("联合核对需要原订单权限");
    if (period.locationId) assertPlaces(actor, [period.locationId]);
    return this.store.access.db.$transaction(async tx => {
      const check = await this.store.access.enter(tx, actor);
      const range = await cohort(this.store, tx, actor, period);
      const result = await rentalInsight(tx, actor, period, range, this.core, visibleOrders, this.store.access.entitlement);
      const links = await conversionSources(tx, actor, range);
      const byQuote = new Map(links.map(link => [link.quoteId, link.orderId]));
      if (byQuote.size !== result.trades.length || result.trades.some(row => byQuote.get(row.quoteId) !== row.orderId)
        || result.demands.filter(row => row.status === "converted").length !== links.filter(row => !row.instant && row.orderId).length)
        throw new ConflictException("候补修订和原订单关联尚未对齐，暂不能联合汇总");
      await check();
      return result;
    }, { isolationLevel: "RepeatableRead", timeout: 20000 });
  }
  orderSource(actor: WaitActor, orderId: string): Promise<WaitlistOrderSource> {
    const missing = () => new NotFoundException("未找到可核对的候补成交来源");
    return this.store.access.run(actor, async tx => {
      if (!(await visibleOrders(tx, actor, [orderId])).has(orderId)) throw missing();
      // 投影中断也可沿原消费号定位；绝不按客户、日期或相似清单猜测来源。
      const [source] = await tx.$queryRaw<Array<{ customerId: string; operationId: string; places: string[];
        kind: WaitlistOrderSource["kind"]; observedAt: Date }>>(sql`SELECT s."customerId",s."orderOperationId" AS "operationId",
          o.places,o."observedAt",s.candidate->>'kind' AS kind FROM rental_orders r
        JOIN rental_waitlist_selections s ON s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s."quoteId"=r."quoteId"
          AND s."customerId"=r."customerId" AND s."orderOperationId" IS NOT NULL
        JOIN rental_waitlist_observations o ON o."tenantId"=s."tenantId" AND o."workspaceId"=s."workspaceId" AND o.id=s."observationId"
          AND o."customerId"=s."customerId" AND o.source='personal' AND o."actorId"=s."customerId"
        WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId} AND r.id=${orderId}`);
      if (!source) throw missing();
      await this.store.access.visible(tx, actor, source.customerId, source.places);
      const proof = await waitOrderProof(tx, actor, source.customerId, source.operationId);
      if (proof?.orderId !== orderId) throw missing();
      const result = { orderId, kind: source.kind, observedAt: source.observedAt.toISOString() };
      if (!proof.intentId) return { ...result, source: "instant" as const };
      const row = await waitRow(tx, actor, proof.intentId);
      if (!proof.revision || row.customerId !== source.customerId || row.orderId && row.orderId !== orderId) throw missing();
      await this.store.access.visible(tx, actor, row.customerId, waitLocations(row.fields.demand));
      return { ...result, source: "intent" as const, intentId: proof.intentId, revision: proof.revision };
    });
  }
  list(actor: WaitActor, q: WaitlistStaffListQuery): Promise<WaitlistPage> {
    const { page = 1, pageSize = 20 } = q;
    if (q.locationId) assertPlaces(actor, [q.locationId]);
    if (q.from && q.before && q.from >= q.before) throw new BadRequestException("取还时间范围无效");
    return this.store.access.run(actor, async tx => {
      const scope = await waitFilter(this.store, tx, actor, q.customerId);
      const at = new Date();
      const where = sql`${scope}
        ${q.locationId ? sql`AND i.places @> CAST(${JSON.stringify([q.locationId])} AS JSONB)` : sql``}
        ${q.itemGroupId ? sql`AND i.items @> CAST(${JSON.stringify([q.itemGroupId])} AS JSONB)` : sql``}
        ${q.from ? sql`AND i."endAt">${postgresUtc(new Date(q.from))}` : sql``} ${q.before ? sql`AND i."startAt"<${postgresUtc(new Date(q.before))}` : sql``}
        ${q.status ? sql`AND CASE WHEN i.status IN ('active','paused') AND i."expiresAt"<=${postgresUtc(at)} THEN 'expired' ELSE i.status END=${q.status}` : sql``}
        ${q.reason ? sql`AND i.observation->>'status'=${q.reason}` : sql``}`;
      const rows = await tx.$queryRaw<WaitRow[]>(sql`SELECT i.* FROM rental_waitlist_intents i WHERE ${where}
        ORDER BY i."queuedAt",i.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`);
      const [count] = await tx.$queryRaw<{ total: number }[]>(sql`SELECT COUNT(*)::int AS total FROM rental_waitlist_intents i WHERE ${where}`);
      const visible = await visibleOrders(tx, actor, rows.flatMap(row => row.orderId ? [row.orderId] : []));
      const orders = await listedWaitOrders(tx, actor, visible);
      return { page, pageSize, total: count.total, items: rows.map(row => ({ ...viewIntent(row, !actor.client, at),
        orderId: orders.get(row.id) })) };
    }, "RepeatableRead");
  }
  detail(actor: WaitActor, id: string, { page = 1, pageSize = 20 }: WaitlistPaging = {}): Promise<WaitlistDetail> {
    return this.store.access.run(actor, async tx => {
      const row = await waitRow(tx, actor, id);
      await this.store.access.visible(tx, actor, row.customerId, waitLocations(row.fields.demand));
      const where = sql`"tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "intentId"=${id}`;
      const history = await tx.$queryRaw<Array<Omit<WaitlistDetail["history"][number], "occurredAt"> & { occurredAt: Date }>>(sql`
        SELECT revision,action,source,"occurredAt" FROM rental_waitlist_revisions WHERE ${where}
        ${actor.locations ? sql`AND snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
        ORDER BY revision DESC LIMIT ${pageSize+1} OFFSET ${(page-1)*pageSize}`);
      const notices = await tx.$queryRaw<Notice[]>(sql`${noticeRows}
        WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId} AND p."intentId"=${id}
        ${actor.locations ? sql`AND r.snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
        ORDER BY p."observedAt" DESC,p.id LIMIT ${pageSize+1} OFFSET ${(page-1)*pageSize}`);
      const order = await this.visibleOrder(tx, actor, row);
      return { ...viewIntent(row, !actor.client), ...await this.visibleQuote(tx, actor, row, order?.orderId),
        orderId: order?.orderId, associationPending: order?.associationPending,
        page, pageSize, moreHistory: history.length > pageSize, moreOpportunities: notices.length > pageSize,
        history: history.slice(0,pageSize).map(h => ({ ...h, occurredAt: h.occurredAt.toISOString() })),
        opportunities: notices.slice(0,pageSize).map(n => noticeView(n, row.revision)) };
    }, "RepeatableRead");
  }
  statistics(actor: WaitActor, period: WaitlistPeriod): Promise<WaitlistStatistics> {
    if (actor.client || !orderPermission()) throw new ForbiddenException("转化统计需当前订单查看权限");
    if (period.locationId) assertPlaces(actor, [period.locationId]);
    return this.store.access.run(actor, async tx => {
      const range = await cohort(this.store, tx, actor, period);
      const { at, base, instant, locations } = range;
      const [counts] = await tx.$queryRaw<Pick<WaitlistStatistics,"registered"|"active"|"paused"|"cancelled"|"expired">[]>(sql`${base}
        SELECT COUNT(*)::int AS registered, COUNT(*) FILTER (WHERE status='active')::int AS active, COUNT(*) FILTER (WHERE status='paused')::int AS paused,
        COUNT(*) FILTER (WHERE status='expired')::int AS expired,COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled FROM cohort`);
      const [stages] = await tx.$queryRaw<(Pick<WaitlistStatistics,"opportunities"|"accepted"|"opened"|"delivered"> & { incomplete: boolean })[]>(sql`${base}
        SELECT COUNT(*)::int AS opportunities,COUNT(*) FILTER (WHERE p."acceptedAt"<=${postgresUtc(at)})::int AS accepted,
          COALESCE(bool_or(p."customerId"<>c."customerId" OR
            (LEAST(p."queuedAt",p."dispatchedAt",p."acceptedAt",p."deliveredAt",p."openedAt",l."sentAt")<=${postgresUtc(at)}
              AND ${noticeEvidence} IS NOT TRUE) OR
            (LEAST(p."dispatchedAt",p."acceptedAt",p."deliveredAt",p."openedAt")<=${postgresUtc(at)} AND
              (l.id IS NULL OR p."dispatchedAt" IS NULL OR p."dispatchedAt">${postgresUtc(at)}))),false) AS incomplete,
          COUNT(*) FILTER (WHERE p."deliveredAt"<=${postgresUtc(at)})::int AS delivered,COUNT(*) FILTER (WHERE p."openedAt"<=${postgresUtc(at)})::int AS opened
        FROM cohort c JOIN rental_waitlist_opportunities p ON p."intentId"=c.id AND p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId}
        LEFT JOIN rental_notification_logs l ON ${waitNoticeSource}
        JOIN rental_waitlist_revisions r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId" AND r."intentId"=p."intentId" AND r.revision=p.revision
        WHERE p."observedAt"<=${postgresUtc(at)} ${actor.locations ? sql`AND r.snapshot->'places' <@ CAST(${locations} AS JSONB)` : sql``}`);
      if (stages.incomplete) throw new ConflictException("候补通知来源不完整，请核对原任务");
      // 当次找货沿同一登记时间窗，独立计数。
      const [searches] = await tx.$queryRaw<{ n: number }[]>(sql`SELECT COUNT(*)::int n FROM (${instant}) x`);
      // 沿原订单权限逐号复验；只取窄投影，超出同步核对范围时不能拿截断的订单计算转化率。
      const totals = await conversionSources(tx, actor, range);
      const ids = totals.flatMap(x => x.orderId ? [x.orderId] : []);
      const orders = await visibleOrders(tx, actor, ids);
      if (orders.size !== ids.length) throw new ForbiddenException("当前订单范围不覆盖所选候补，请收窄统计范围");
      const cancelledOrders = await tx.rentalOrder.count({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
        id: { in: totals.flatMap(x => !x.instant && x.orderId ? [x.orderId] : []) }, cancelledAt: { lte: at } } });
      // 仅联系偏好变更的修订可能还未复查；此时只取该修订明确保留的原时点摘要，不往前猜测另一份需求。
      const shortages = await tx.$queryRaw<WaitlistStatistics["shortages"]>(sql`${base}
        SELECT part->>'itemGroupId' AS "itemGroupId",COUNT(DISTINCT c.id)::int AS intents,
          CASE WHEN bool_and(part->>'missingQuantity' IS NOT NULL) THEN SUM((part->>'missingQuantity')::bigint)::double precision END AS "missingQuantity"
        FROM cohort c LEFT JOIN LATERAL (SELECT result FROM rental_waitlist_observations WHERE "tenantId"=${actor.tenantId}
          AND "workspaceId"=${actor.workspaceId} AND "customerId"=c."customerId" AND "intentId"=c.id AND revision=c.revision AND "observedAt"<=${postgresUtc(at)}
          ORDER BY "observedAt" DESC,id LIMIT 1) observation ON TRUE
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(observation.result, c.snapshot->'lastObservation')->'shortages') AS part
        WHERE c.status='active' GROUP BY part->>'itemGroupId' ORDER BY intents DESC, "itemGroupId"`);
      if (shortages.some(row => row.missingQuantity !== null && !Number.isSafeInteger(row.missingQuantity)))
        throw new ConflictException("缺件合计超出可精确显示范围，请收窄统计范围");
      const converted = totals.filter(x => !x.instant && x.orderId).length;
      if (converted + counts.active + counts.paused + counts.cancelled + counts.expired !== counts.registered)
        throw new ConflictException("候补修订和实际订单的转化记录尚未对齐，请先核对原单");
      const { opportunities, accepted, delivered, opened } = stages;
      return { period, ...counts, opportunities, accepted, delivered, opened, converted, orders: converted, cancelledOrders, shortages, instantSearches: searches.n,
        quotes: totals.filter(x => !x.instant).length, instantQuotes: totals.filter(x => x.instant).length,
        instantOrders: totals.filter(x => x.instant && x.orderId).length, conversionRate: counts.registered ? converted / counts.registered : null };
    }, "RepeatableRead");
  }
}
