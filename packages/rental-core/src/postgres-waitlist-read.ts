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
import { WaitStore, waitNoticeObservation, waitNoticeSource, waitRow, viewIntent, type WaitRow } from "./postgres-waitlist";
import { listedWaitOrders, originalQuote, readableWaitQuote, verifyWaitTradeKeys, waitConversionSource, waitIntentConverted, waitIntentSource,
  waitOrderProof, waitOrderTimeline, waitQuoteHasOtherOrder, type WaitConversionSelection } from "./postgres-waitlist-order";
import { rentalInsight, type InsightCore } from "./postgres-rental-insight";
import { WAITLIST_ANALYZE, WAITLIST_NOTICE_REASONS, type WaitlistConversionPage, type WaitlistConversionQuery } from "./waitlist";
import { readWaitConversions } from "./postgres-waitlist-conversions";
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
  dispatchedAt: Date | null; nextAttemptAt: Date | null; evidence: boolean; receiptQueryable: boolean;
  openedAt: Date | null; acceptedAt: Date | null; deliveredAt: Date | null; status: string | null;
}
// 受理时点取原发送结果，送达还要有原渠道回执。查询回执未知时可保留已核受理，不从打开反推送达。
const noticeEvidence = sql`(
  (p."logId" IS NULL AND p."queuedAt" IS NULL AND p."dispatchedAt" IS NULL
    AND p."acceptedAt" IS NULL AND p."deliveredAt" IS NULL AND p."openedAt" IS NULL)
  OR (l.id IS NOT NULL AND p."queuedAt" IS NOT NULL AND p."acceptedAt" IS NOT DISTINCT FROM l."sentAt"
    AND p."queuedAt">=o."observedAt" AND p."queuedAt"<p."expiresAt"
    AND (p."dispatchedAt" IS NULL OR p."dispatchedAt">=p."queuedAt" AND p."dispatchedAt"<p."expiresAt")
    AND (p."openedAt" IS NULL OR p."openedAt">=p."dispatchedAt")
    AND (p."acceptedAt" IS NULL OR p."acceptedAt">=p."dispatchedAt")
    AND (p."deliveredAt" IS NULL OR p."deliveredAt">=p."acceptedAt")
    AND (p."dispatchedAt" IS NOT NULL OR (l.status IN ('queued','failed') AND p."openedAt" IS NULL))
    AND ((l."sentAt" IS NULL AND l.status IN ('queued','failed','delivery_uncertain'))
      OR (l."sentAt" IS NOT NULL AND l.provider IN ('aliyun_sms','tencent_sms')
        AND l.status IN ('sent','delivery_pending','delivered','delivery_failed','delivery_uncertain')))
    AND (p."deliveredAt" IS NOT NULL)=(l.status='delivered')
    AND (l.status NOT IN ('delivered','delivery_pending','delivery_failed') OR NULLIF(trim(l."providerMessageId"),'') IS NOT NULL))
)`;
const noticeRows = sql`SELECT p.id,p.revision,p."intentId",COALESCE(o."observedAt",p."observedAt") AS "observedAt",p."expiresAt",p.reason,p."logId",
  o.id IS NOT NULL AND ${noticeEvidence} AS evidence,
  (l.status IN ('sent','delivery_pending','delivery_uncertain') AND l."sentAt" IS NOT NULL
    AND l.provider IN ('aliyun_sms','tencent_sms') AND NULLIF(trim(l."providerMessageId"),'') IS NOT NULL
    AND l."recipientEncrypted" IS NOT NULL) AS "receiptQueryable",
  p."openedAt",p."acceptedAt",p."deliveredAt",p."dispatchedAt",l.status,l."nextAttemptAt",i.revision AS "currentRevision"
  FROM rental_waitlist_opportunities p
  JOIN rental_waitlist_revisions r USING ("tenantId","workspaceId","intentId",revision)
  LEFT JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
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
  // 确认和原收据复验都已核本人通知权。原日志管理只在后台开放，不能把任务号带入客户或员工投影。
  const identity = getRequestIdentity();
  const trace = identity?.audience === "operator" && !identity.staffApi
    && identity.permissions?.some(code => code === "*" || code === "system:integration:manage");
  return { ...receipt, notices: rows.map(row => ({ intentId: row.intentId, ...noticeView(row, row.currentRevision),
    ...(trace && row.evidence && row.logId ? { notificationLogId: row.logId, receiptQueryable: row.receiptQueryable === true } : {}) })) };
}
// 分母取截止时的原登记；报价和通知仍各自属于产生时的修订。
// 不能因后来重排抹掉历史，也不能把旧地点或型号的办理事实归到新条件上。
async function cohort(store: WaitStore, tx: WaitTx, actor: WaitActor, period: WaitlistPeriod,
  filter?: Pick<WaitlistConversionQuery, "source" | "intentId">) {
  const scope = await waitFilter(store, tx, actor);
  const at = new Date(period.asOf), from = new Date(period.from), end = new Date(period.before);
  const locations = JSON.stringify(actor.locations), place = JSON.stringify([period.locationId]), item = JSON.stringify([period.itemGroupId]);
  // 一条登记只取截至时点的最后一次修订。机会、报价和原订单先独立归集，避免多表乘积。
  const base = sql`WITH cohort AS (
    SELECT i.id, i."createdAt", i."customerId", r.snapshot, r.revision, CASE WHEN r.snapshot->>'status' IN ('active','paused') AND r.snapshot->>'expiresAt'<=${period.asOf}
      THEN 'expired' ELSE r.snapshot->>'status' END AS status
    FROM rental_waitlist_intents i LEFT JOIN LATERAL (SELECT revision,snapshot FROM rental_waitlist_revisions
      WHERE "tenantId"=i."tenantId" AND "workspaceId"=i."workspaceId" AND "intentId"=i.id AND "occurredAt"<=${postgresUtc(at)} ORDER BY revision DESC LIMIT 1) r ON TRUE
    WHERE ${scope} AND i."createdAt">=${postgresUtc(from)} AND i."createdAt"<${postgresUtc(end)} AND i."createdAt"<=${postgresUtc(at)}
      ${filter?.source === "instant" ? sql`AND FALSE` : filter?.intentId ? sql`AND i.id=${filter.intentId}` : sql``}
      ${actor.locations ? sql`AND (r.snapshot IS NULL OR r.snapshot->'places' <@ CAST(${locations} AS JSONB))` : sql``}
      ${period.locationId ? sql`AND (r.snapshot IS NULL OR r.snapshot->'places' @> CAST(${place} AS JSONB))` : sql``}
      ${period.itemGroupId ? sql`AND (r.snapshot IS NULL OR r.snapshot->'items' @> CAST(${item} AS JSONB))` : sql``})`;
  // 意向的创建时间已落在截止前，却没有当时的修订时，不能让内连接把这条登记从分母中抹掉。
  // 同一合法范围只核一次，不逐意向往返，也不按今天的清单补造历史。
  const [history] = await tx.$queryRaw<{ incomplete: boolean }[]>(sql`${base} SELECT EXISTS (
    SELECT 1 FROM cohort WHERE revision IS NULL OR snapshot IS NULL) AS incomplete`);
  if (history?.incomplete !== false) throw new ConflictException("候补登记历史不完整，请核对原修订后再统计");
  const instant = sql`SELECT i.id FROM rental_waitlist_observations i WHERE ${scope} AND i."intentId" IS NULL
    ${filter?.source === "intent" || filter?.intentId ? sql`AND FALSE` : sql``}
    AND i."observedAt">=${postgresUtc(from)} AND i."observedAt"<${postgresUtc(end)} AND i."observedAt"<=${postgresUtc(at)}
    ${period.locationId ? sql`AND i.places @> CAST(${place} AS JSONB)` : sql``}
    ${period.itemGroupId ? sql`AND i.items @> CAST(${item} AS JSONB)` : sql``}`;
  const eventScope = sql`TRUE
    ${actor.locations ? sql`AND origin.snapshot->'places' <@ CAST(${locations} AS JSONB)` : sql``}
    ${period.locationId ? sql`AND origin.snapshot->'places' @> CAST(${place} AS JSONB)` : sql``}
    ${period.itemGroupId ? sql`AND origin.snapshot->'items' @> CAST(${item} AS JSONB)` : sql``}`;
  return { at, base, instant, locations, eventScope };
}
/** 先选原登记期内可见的来源，再验完整证据。只有未来的成交可还原为截至当日的纯报价；
 * 原单已消费而选择或意向未关联时，保留原操作待核，不按未成交或成功汇总。 */
async function conversionSources(tx: WaitTx, actor: WaitActor, { base, at, instant, locations, eventScope }: Awaited<ReturnType<typeof cohort>>,
  projection: "counts" | "details" | "insight") {
  const cutoff = postgresUtc(at), limit = projection === "insight" ? 1000 : 10000;
  const totals = await tx.$queryRaw<Array<WaitConversionSelection & { verified: boolean | null }>>(sql`${base}
    SELECT s."intentId" IS NULL AS instant,s."intentId",s."quoteId",s."customerId",s."observationId",s."quoteOperationId",
      s.candidate->>'kind' AS kind,q.currency,q."payableAmount"::text AS quoted,q."taxRate"::text AS "taxRate",
      CASE WHEN s."convertedAt"<=${cutoff} THEN s."orderId" END AS "orderId",
      CASE WHEN s."convertedAt"<=${cutoff} THEN s."orderOperationId" END AS "orderOperationId",
      COALESCE(s."convertedAt"<=${cutoff} AND o."cancelledAt"<=${cutoff},FALSE) AS cancelled,
      CASE WHEN v.id IS NULL OR q.id IS NULL OR q."originalOperationKey" IS NULL OR q."originalInputHash" IS NULL THEN FALSE
        WHEN s."intentId" IS NOT NULL AND (origin.revision IS NULL OR c."customerId"<>s."customerId" OR c.revision<s.revision) THEN FALSE
        WHEN ${waitQuoteHasOtherOrder(cutoff)} THEN FALSE
        WHEN s."convertedAt"<=${cutoff} THEN r."orderId"=s."orderId" AND s."orderOperationId" IS NOT NULL
          AND ${waitOrderTimeline}
          AND (s."intentId" IS NULL OR (c.status='converted' AND c.revision=s.revision+1 AND ${waitIntentConverted}))
        -- 未补关联的建单也不能回写到它消费报价之前的历史。原单已在截止前消费时则必须核清关联。
        WHEN s."convertedAt">${cutoff} OR q."consumedAt">${cutoff} THEN TRUE
        ELSE s."orderKey" IS NULL AND s."orderOperationId" IS NULL AND s."orderRequest" IS NULL
          AND q."consumedAt" IS NULL AND q."consumedOrderId" IS NULL END AS verified
    ${waitConversionSource}
    ${waitIntentSource}
    LEFT JOIN cohort c ON c.id=s."intentId"
    LEFT JOIN rental_waitlist_revisions origin ON origin."tenantId"=s."tenantId" AND origin."workspaceId"=s."workspaceId"
      AND origin."intentId"=s."intentId" AND origin.revision=s.revision
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."createdAt"<=${cutoff}
      AND (c.id IS NOT NULL OR (s."intentId" IS NULL AND s."observationId" IN (${instant})))
      AND (s."intentId" IS NULL OR origin.revision IS NULL OR (${eventScope}) IS NOT FALSE)
      ${actor.locations ? sql`AND (v.id IS NULL OR v.places <@ CAST(${locations} AS JSONB))` : sql``}
    ORDER BY s."createdAt" DESC,s."quoteId" LIMIT ${limit + 1}`);
  const orders = totals.flatMap(row => row.orderId ? [row.orderId] : []);
  if (totals.length > limit || projection === "insight" && orders.length > 100)
    throw new ConflictException("候补成交原件较多，请缩短统计期间或选择地点和型号");
  const linked = totals.filter(row => row.orderId);
  if (totals.some(row => row.verified !== true) || new Set(orders).size !== orders.length
    || new Set(linked.map(row => row.observationId)).size !== linked.length
    || new Set(totals.map(row => row.quoteId)).size !== totals.length)
    throw new ConflictException("候补原报价、建单收据或转单关联待核对，暂不能汇总");
  if ((await visibleOrders(tx, actor, orders)).size !== orders.length)
    throw new ForbiddenException("原订单可见范围不足，请收窄统计范围");
  // 统计和联合查询另有分母/需求核对。明细须在分页及按阶段过滤前排除漏失的成交来源。
  if (projection === "details") {
    const [count] = await tx.$queryRaw<{ n: number }[]>(sql`${base} SELECT COUNT(*)::int AS n FROM cohort WHERE status='converted'`);
    if (count.n !== linked.filter(row => !row.instant).length) throw new ConflictException("候补转化与原订单未对齐，请核对来源");
  }
  await verifyWaitTradeKeys(tx, actor, totals);
  return totals;
}
export class WaitRead {
  constructor(private readonly store: WaitStore, private readonly core: InsightCore,
    private readonly quotes: Pick<RentalBusinessFactStore<WaitTx>, "findQuote">) {}

  private pageOrders(tx: WaitTx, actor: WaitActor, ids: string[]) {
    return listedWaitOrders(tx, actor, actor.client || orderPermission() ? ids : [], orders => visibleOrders(tx, actor, orders));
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
        v.id IS NOT NULL AND q.id IS NOT NULL AND NOT ${waitQuoteHasOtherOrder()}
          AND ${orderId ? sql`o.id=${orderId} AND r."orderId"=${orderId}` : sql`s."orderKey" IS NULL AND q."consumedAt" IS NULL AND q."consumedOrderId" IS NULL`} AS valid,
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
    try {
      assertQuoteReadAccess(quote);
      // 已转单的报价随 pageOrders 成批核过收据。未转单不能单靠报价表展示为可用或过期。
      if (!orderId && !await readableWaitQuote(tx, actor, { customerId: row.customerId, intentId: row.id,
        quoteId: quote.id, quoteOperationId })) return;
    }
    catch (error) { if (error instanceof ForbiddenException) return; throw error; }
    return { quoteId: quote.id, quoteExpiresAt: quote.expiresAt, quoteStage: orderId ? "consumed" : selection.expired ? "expired" : "unconsumed" };
  }
  insight(actor: WaitActor, period: WaitlistPeriod) {
    if (actor.client || actor.permission !== WAITLIST_ANALYZE || !orderPermission()) throw new ForbiddenException("联合核对需要候补分析和原订单查看权限");
    if (period.locationId) assertPlaces(actor, [period.locationId]);
    return this.store.access.db.$transaction(async tx => {
      const check = await this.store.access.enter(tx, actor);
      const range = await cohort(this.store, tx, actor, period);
      const result = await rentalInsight(tx, actor, period, range, this.core,
        () => conversionSources(tx, actor, range, "insight"), this.store.access.entitlement);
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
      const orders = await this.pageOrders(tx, actor, rows.map(row => row.id));
      return { page, pageSize, total: count.total, items: rows.map(row => ({ ...viewIntent(row, !actor.client, at),
        orderId: orders.get(row.id)?.orderId, associationPending: orders.get(row.id)?.associationPending })) };
    }, "RepeatableRead");
  }
  detail(actor: WaitActor, id: string, { page = 1, pageSize = 20 }: WaitlistPaging = {}): Promise<WaitlistDetail> {
    return this.store.access.run(actor, async tx => {
      const row = await waitRow(tx, actor, id);
      await this.store.access.visible(tx, actor, row.customerId, waitLocations(row.fields.demand));
      const where = sql`"tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "intentId"=${id}`;
      const history = await tx.$queryRaw<Array<Omit<WaitlistDetail["history"][number], "occurredAt" | "queuedAt"> & {
        occurredAt: Date; queuedAt: string | null }>>(sql`
        SELECT revision,action,source,"occurredAt",snapshot->>'queuedAt' AS "queuedAt" FROM rental_waitlist_revisions WHERE ${where}
        ${actor.locations ? sql`AND snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
        ORDER BY revision DESC LIMIT ${pageSize+1} OFFSET ${(page-1)*pageSize}`);
      const notices = await tx.$queryRaw<Notice[]>(sql`${noticeRows}
        WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId} AND p."intentId"=${id}
        ${actor.locations ? sql`AND r.snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
        ORDER BY p."observedAt" DESC,p.id LIMIT ${pageSize+1} OFFSET ${(page-1)*pageSize}`);
      const order = row.orderBound ? (await this.pageOrders(tx, actor, [row.id])).get(row.id) : undefined;
      return { ...viewIntent(row, !actor.client), ...await this.visibleQuote(tx, actor, row, order?.orderId),
        orderId: order?.orderId, associationPending: order?.associationPending,
        page, pageSize, moreHistory: history.length > pageSize, moreOpportunities: notices.length > pageSize,
        history: history.slice(0,pageSize).map(h => {
          const queued = h.queuedAt && new Date(h.queuedAt);
          const queuedAt = queued && queued >= row.createdAt && queued <= h.occurredAt && queued.toISOString() === h.queuedAt
            ? h.queuedAt : undefined;
          return { ...h, occurredAt: h.occurredAt.toISOString(), queuedAt };
        }),
        opportunities: notices.slice(0,pageSize).map(n => noticeView(n, row.revision)) };
    }, "RepeatableRead");
  }
  /** 原报价号只给同时拥有候补分析和原报价读权的后台。与资产经营联合视图分权，不能靠分析权限越过原单。 */
  conversions(actor: WaitActor, query: WaitlistConversionQuery): Promise<WaitlistConversionPage> {
    const identity = getRequestIdentity();
    if (actor.client || actor.permission !== WAITLIST_ANALYZE || !orderPermission() || identity?.audience !== "operator"
      || identity.staffApi || identity.dataScope === "own") throw new ForbiddenException("转单明细需要后台原报价与订单读权");
    if (query.period.locationId) assertPlaces(actor, [query.period.locationId]);
    return this.store.access.run(actor, async tx => {
      const range = await cohort(this.store, tx, actor, query.period, query);
      const totals = await conversionSources(tx, actor, range, "details");
      return readWaitConversions(tx, actor, query, totals);
    }, "RepeatableRead");
  }
  statistics(actor: WaitActor, period: WaitlistPeriod): Promise<WaitlistStatistics> {
    if (actor.client || actor.permission !== WAITLIST_ANALYZE || !orderPermission()) throw new ForbiddenException("转化统计需要候补分析和原订单查看权限");
    if (period.locationId) assertPlaces(actor, [period.locationId]);
    return this.store.access.run(actor, async tx => {
      const range = await cohort(this.store, tx, actor, period);
      const { at, base, instant, eventScope } = range;
      const [counts] = await tx.$queryRaw<Pick<WaitlistStatistics,"registered"|"active"|"paused"|"cancelled"|"expired">[]>(sql`${base}
        SELECT COUNT(*)::int AS registered, COUNT(*) FILTER (WHERE status='active')::int AS active, COUNT(*) FILTER (WHERE status='paused')::int AS paused,
        COUNT(*) FILTER (WHERE status='expired')::int AS expired,COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled FROM cohort`);
      const [stages] = await tx.$queryRaw<(Pick<WaitlistStatistics,"opportunities"|"accepted"|"opened"|"delivered"> & { incomplete: boolean })[]>(sql`${base}
        SELECT COUNT(*)::int AS opportunities,COUNT(*) FILTER (WHERE p."acceptedAt"<=${postgresUtc(at)})::int AS accepted,
          COALESCE(bool_or(p."customerId"<>c."customerId" OR birth.sources<>1 OR
            (LEAST(p."queuedAt",p."dispatchedAt",p."acceptedAt",p."deliveredAt",p."openedAt",l."sentAt")<=${postgresUtc(at)}
              AND (o.id IS NULL OR p.revision>c.revision OR o."observedAt">${postgresUtc(at)} OR ${noticeEvidence} IS NOT TRUE)) OR
            (LEAST(p."dispatchedAt",p."acceptedAt",p."deliveredAt",p."openedAt")<=${postgresUtc(at)} AND
              (l.id IS NULL OR p."dispatchedAt" IS NULL OR p."dispatchedAt">${postgresUtc(at)}))),false) AS incomplete,
          COUNT(*) FILTER (WHERE p."deliveredAt"<=${postgresUtc(at)})::int AS delivered,COUNT(*) FILTER (WHERE p."openedAt"<=${postgresUtc(at)})::int AS opened
        FROM cohort c JOIN rental_waitlist_opportunities p ON p."intentId"=c.id AND p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId}
        LEFT JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        LEFT JOIN rental_notification_logs l ON ${waitNoticeSource}
        JOIN rental_waitlist_revisions origin ON origin."tenantId"=p."tenantId" AND origin."workspaceId"=p."workspaceId"
          AND origin."intentId"=p."intentId" AND origin.revision=p.revision
        -- 确认或仅补同意会把派发依据指向另一次观察。机会产生的时点仍须能核到当时唯一的原预览。
        CROSS JOIN LATERAL (SELECT count(*) AS sources FROM rental_waitlist_observations first_seen
          JOIN rental_waitlist_revisions initial ON initial."tenantId"=first_seen."tenantId" AND initial."workspaceId"=first_seen."workspaceId"
            AND initial."intentId"=first_seen."intentId" AND initial.revision=first_seen.revision
          WHERE first_seen."tenantId"=p."tenantId" AND first_seen."workspaceId"=p."workspaceId" AND first_seen."intentId"=p."intentId"
            AND first_seen.revision<=LEAST(c.revision,p.revision) AND first_seen."observedAt"=p."observedAt" AND first_seen.source='preview'
            AND first_seen."customerId"=p."customerId" AND first_seen."demandKey"=p."demandKey" AND first_seen."locationId"=p."locationId"
            AND first_seen.result->>'status'='available' AND first_seen.result->>'observedAt'=to_char(p."observedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            AND initial.snapshot->>'queuedAt'=origin.snapshot->>'queuedAt'
            AND initial.snapshot#>'{fields,demand}'=origin.snapshot#>'{fields,demand}'
            AND initial.snapshot->'places'=first_seen.places AND initial.snapshot->'items'=first_seen.items
            AND initial."occurredAt"<=p."observedAt" AND initial.snapshot->>'status'='active') birth
        WHERE p."observedAt"<=${postgresUtc(at)} AND (${eventScope}) IS NOT FALSE`);
      if (stages.incomplete) throw new ConflictException("候补通知来源不完整，请核对原任务");
      // 当次找货沿同一登记时间窗，独立计数。
      const [searches] = await tx.$queryRaw<{ n: number }[]>(sql`SELECT COUNT(*)::int n FROM (${instant}) x`);
      const totals = await conversionSources(tx, actor, range, "counts");
      const cancelledOrders = totals.filter(x => !x.instant && x.cancelled).length;
      const instantCancelledOrders = totals.filter(x => x.instant && x.cancelled).length;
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
        instantOrders: totals.filter(x => x.instant && x.orderId).length, instantCancelledOrders,
        conversionRate: counts.registered ? converted / counts.registered : null };
    }, "RepeatableRead");
  }
}
