/** 人工确认的有限批次。预览只记录真实观察，原通知队列是唯一派发者；终态只查该次原任务。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalHttpApplications } from "./http-applications";
import type { TenantIntegrationService } from "@rental-os/platform-server/tenant-integration";
import type { RentalNotificationTemplateV1, RentalWaitlistPolicy } from "./contracts";
import { readWaitPolicy } from "./waitlist-policy";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { batchReceipt, waitFilter } from "./postgres-waitlist-read";
import { effectiveStatus, waitNoticeObservation, waitNoticeSource, waitOrderBound, waitRow, type WaitRow, type WaitStore } from "./postgres-waitlist";
import { assertPlaces, waitCustomer, waitCustomerSource, type WaitActor, type WaitScope, type WaitTx } from "./waitlist-authority";
import { waitLocations } from "./waitlist-validation";
import { readWaitPricePreview } from "./waitlist-price-preview";
import { lockWaitSpecifications, recordObservation, matchInput, waitSameCandidate, type WaitMatcher } from "./waitlist-trade";
import { waitCarrierBasis, waitPreviewChanges, waitRecordedLoss, waitSupplyUnchanged } from "./postgres-waitlist-scan";
import { WAITLIST_NOTIFY, type WaitlistCandidate, type WaitlistCommand, type WaitlistBatch, type WaitlistMatch } from "./waitlist";

export const waitEvent = "waitlist.available";
/** 仅定位已公开的服务，不能用链接代替登录和当前空间校验。旧入口和超出短信变量上限的代码由本人选服务。 */
export function waitNoticeEntry(id: string, serviceCode?: string) {
  const path = "/account?section=waitlist&opportunityId=" + encodeURIComponent(id);
  if (!serviceCode || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,190}$/u.test(serviceCode)) return path;
  const route = path + "&service=" + encodeURIComponent(serviceCode);
  return route.length <= 191 ? route : path;
}
/** 入队与实际派发使用同一投影。只取同空间的在售商品名，不从模板变量反推商品或租期。 */
export async function waitSmsVariables(tx: WaitTx, { tenantId, workspaceId }: WaitScope, candidate: WaitlistCandidate,
  opportunityId: string, expiresAt: Date, serviceCode?: string) {
  const { lines, startAt, endAt } = candidate.request;
  if (!lines.length || expiresAt.getTime() > Date.parse(candidate.expiresAt)) return;
  const ids = [...new Set(lines.flatMap(line => line.itemGroupId ? [line.itemGroupId] : []))];
  const groups = await tx.rentalItemGroup.findMany({ where: { tenantId, workspaceId, status: "enabled", id: { in: ids } },
    select: { id: true, name: true } });
  const names = new Map(groups.map(g => [g.id, g.name]));
  const parts: string[] = [];
  for (const line of lines) {
    const name = line.itemGroupId && names.get(line.itemGroupId);
    if (!name) return;
    parts.push(name + "×" + line.quantity);
  }
  // 原短信单变量限 191 字符。长清单只给明确标识的摘要，不能把前几项显示成整单。
  const full = parts.join("、");
  const items = full.length <= 191 ? full : Array.from(parts[0]).slice(0, 76).join("")
    + "…（共" + parts.length + "行，完整清单见本人候补）";
  return { items, period: startAt + " 至 " + endAt, observedAt: candidate.observedAt,
    expiresAt: expiresAt.toISOString(), entry: waitNoticeEntry(opportunityId, serviceCode) };
}
const labels = ["items", "period", "observedAt", "expiresAt", "entry"];
/** 渠道按正文顺序取值，会去重并把未提供的值变成空串。预览和派发均拒绝错位或缺值的模板。 */
export function waitSmsKeys(body: string, schema: Record<string, unknown>) {
  if (typeof body !== "string" || !schema || typeof schema !== "object" || Array.isArray(schema)) return;
  const slot = /\{\{(\w+)\}\}/gu;
  const keys = Array.from(body.matchAll(slot), match => match[1]);
  if (keys.length !== labels.length || !labels.every(key => keys.includes(key) && Object.hasOwn(schema, key))
    || /\{\{|\}\}/u.test(body.replace(slot, "")) || Object.entries(schema).some(([key, rule]) => !rule || typeof rule !== "object"
      || !("required" in rule) || typeof rule.required !== "boolean" || rule.required && !labels.includes(key))) return;
  return keys;
}
const changed = () => new ConflictException("候补批次或方案已变化，请重新预览");
interface Opportunity {
  id: string; intentId: string; revision: number; observedAt: Date; expiresAt: Date; logId: string | null;
  previewSource: string | null; previewSize: number; reason: string | null;
}
type Confirmation = { action: "notify"; input: WaitlistCommand & { locationId: string; batchKey: string } };
function assertOperator(actor: WaitActor, locationId: string) {
  if (actor.client || actor.permission !== WAITLIST_NOTIFY) throw new ForbiddenException("缺少当前候补通知准入");
  assertPlaces(actor, [locationId]);
}
// 多实例共用数据库时间。事务可能等候过地点锁，用本条语句开始时刻而非事务开始时刻计算间隔。
function beforeMinutes(minutes: number) {
  return sql`(statement_timestamp() AT TIME ZONE 'UTC') - make_interval(mins => ${minutes}::integer)`;
}
async function checkInterval(tx: WaitTx, scope: WaitScope, locationId: string, expected?: RentalWaitlistPolicy) {
  const policy = await readWaitPolicy(tx, scope);
  if (expected && hash(expected) !== hash(policy)) throw changed();
  const [previous] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_waitlist_opportunities
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "locationId"=${locationId}
      AND "queuedAt">${beforeMinutes(policy.intervalMinutes)} LIMIT 1`);
  if (previous) throw new ConflictException("尚未到下一批通知时间");
  return policy;
}
// 只在封定预览和确认时短暂锁定原地点，不跨整单查货持锁。不同操作员的两份预览可能不重叠，
// 因而不能仅靠机会上的 previewKey 发现其间已出现同条件、排在前面的合格人选。
async function lockBatchLocation(tx: WaitTx, { tenantId, workspaceId }: WaitScope, locationId: string) {
  const [place] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_fulfillment_locations WHERE "tenantId"=${tenantId}
    AND "workspaceId"=${workspaceId} AND id=${locationId} AND status='enabled' FOR NO KEY UPDATE`);
  if (!place) throw changed();
}
async function nextNoticeAt(tx: WaitTx, row: WaitRow, policy: RentalWaitlistPolicy, exclude?: string) {
  // 同一意向换修订、同一需求取消再登记都沿用原频率；不因换键或改偏好重新取得发送额度。
  const hours = Math.max(24, policy.intervalHours, row.fields.consent?.intervalHours ?? 24);
  const [hit] = await tx.$queryRaw<{ until: Date }[]>(sql`SELECT
      GREATEST("queuedAt","dispatchedAt","acceptedAt") + make_interval(hours => ${hours}::integer) AS until
    FROM rental_waitlist_opportunities
    WHERE "tenantId"=${row.tenantId} AND "workspaceId"=${row.workspaceId} AND "customerId"=${row.customerId}
      AND ("intentId"=${row.id} OR "demandKey"=${row.demandKey})
      AND GREATEST("queuedAt","dispatchedAt","acceptedAt")>${beforeMinutes(hours * 60)}
      ${exclude ? sql`AND id<>${exclude}` : sql``} ORDER BY until DESC LIMIT 1`);
  return hit?.until;
}
export async function waitFrequency(tx: WaitTx, row: WaitRow, policy: RentalWaitlistPolicy, exclude?: string) {
  return !(await nextNoticeAt(tx, row, policy, exclude));
}
export function waitNoticeCandidate(result: WaitlistMatch) {
  const candidate = result.status === "available" ? result.candidates.find(c => Date.parse(c.expiresAt)>Date.now()) : undefined;
  if (candidate) readWaitPricePreview(candidate);
  return candidate;
}
/** 价格只追加。确认复查前读取原空间序号上界，派发时只核所选租期，不解析展示文案或重算价格。 */
export async function waitPriceCurrent(tx: WaitTx, { tenantId, workspaceId }: WaitScope,
  result: WaitlistMatch & { priceSequence?: number }) {
  const start = waitNoticeCandidate(result)?.request.startAt;
  if (!start || !result.priceSequence || !Number.isSafeInteger(result.priceSequence)) return false;
  const version = await tx.rentalPriceVersion.findFirst({ where: { tenantId, workspaceId, effectiveFrom: { lte: new Date(start) } },
    orderBy: [{ effectiveFrom: "desc" }, { sequence: "desc" }], select: { sequence: true } });
  return !!version && version.sequence <= result.priceSequence;
}
type NoticeTemplate = Pick<RentalNotificationTemplateV1, "id" | "version" | "providerTemplateCode"> & { channelRevision: string };
export function smsRevision(id: string, provider: string, updatedAt: Date) {
  return hash([id, provider, updatedAt.toISOString()]);
}
export function previewSource(result: WaitlistMatch, template: NoticeTemplate,
  policy: RentalWaitlistPolicy) {
  const candidate = waitNoticeCandidate(result);
  return candidate && hash([candidate.candidateId, candidate.basis, template.id, template.version, template.providerTemplateCode,
    template.channelRevision, policy]);
}
export class WaitNotifications {
  constructor(private readonly store: WaitStore, private readonly match: WaitMatcher,
    private readonly core: Pick<RentalHttpApplications["core"], "readBusinessContext">,
    private readonly business: Pick<RentalHttpApplications["business"], "refreshWorkspaceContext" | "listNotificationTemplates" | "sendNotification">,
    private readonly sms: Pick<TenantIntegrationService, "runtimeConfig" | "assertEnabledInTransaction">) {}

  private async channel(tenantId: string) {
    const context = await this.core.readBusinessContext(tenantId);
    await this.business.refreshWorkspaceContext(tenantId, context);
    const settings = context.settings.notifications;
    if (!settings.enabledEvents.includes(waitEvent) || !settings.editableChannels.includes("sms")) return;
    const templates = this.business.listNotificationTemplates(tenantId, context).filter(t => t.eventCode === waitEvent
      && t.channel === "sms" && t.status === "enabled");
    const template = templates[0];
    if (templates.length !== 1 || !/^[A-Za-z0-9_.-]{1,191}$/u.test(template.providerTemplateCode ?? "")
      || !waitSmsKeys(template.body, template.variableSchema)) return;
    // 启用默认出口不表示它通过了原连通性门禁。仅在锁外解析配置；批次只绑定版本摘要。
    const config = await this.sms.runtimeConfig("sms", tenantId).catch(error => {
      if (error instanceof ServiceUnavailableException) return undefined;
      throw error;
    });
    if (!config?.revision || (config.provider !== "aliyun_sms" && config.provider !== "tencent_sms")) return;
    const { id, provider, revision } = config;
    return { context, template: { ...template, channelRevision: smsRevision(id, provider, revision.updatedAt) },
      lock: (tx: WaitTx) => this.sms.assertEnabledInTransaction(tx, tenantId, "sms", provider,
        { requireDefault: true, configRevision: revision }) };
  }
  private async priorBatch(tx: WaitTx, actor: WaitActor, request: Confirmation) {
    const receipt = await this.store.original(tx, actor, request.input.operationId, request);
    if (receipt.state === "committed") return batchReceipt(this.store, tx, actor, receipt);
  }
  private async evaluate(actor: WaitActor, row: WaitRow, result: WaitlistMatch, policy: RentalWaitlistPolicy,
    template?: NoticeTemplate) {
    const { tenantId, workspaceId, actorId } = actor;
    return this.store.access.run(actor, async tx => {
      // 员工代改持客户锁再锁意向；预览和确认也沿同一顺序，不能持意向等客户。
      const contact = row.fields.consent?.sms && result.status === "available" ? await waitCustomer(tx, actor, row.customerId).catch(error => {
        if (error instanceof ForbiddenException) return undefined;
        throw error;
      }) : undefined;
      const current = await waitRow(tx, actor, row.id, true);
      await this.store.access.visible(tx, actor, current.customerId, waitLocations(current.fields.demand));
      // 逐项查货在事务外进行。已过期、暂停或改过条件的单项不能写回旧观察，也不应挡住后续合格者。
      if (current.customerId !== row.customerId) throw changed();
      if (current.orderBound || current.revision !== row.revision || effectiveStatus(current) !== "active") return { reason: "intent_changed" };
      const observed = new Date(result.observedAt), choice = waitNoticeCandidate(result);
      // 巡检可在整单查货期间关闭旧轮次；旧结果不能用来开启新轮次。
      if (current.supply !== row.supply || current.available !== row.available
        || current.checkedAt && current.checkedAt >= observed || current.observation && current.observation.observedAt >= result.observedAt)
        return { reason: "unavailable" };
      const withdrawal = current.available && choice ? await waitRecordedLoss(tx, current, observed) : undefined;
      // 连续供给只会因明确整单缺货或不可替代的原池确实跌破需求而中断。
      const lost = result.status === "shortage" && result.complete;
      const renewed = !!choice && (!current.available || !!withdrawal);
      // 有过明确中断，但上一条提醒仍在限频期：只记本次观察和下次可复核时点。
      // 不能先消耗短展示期，也不能给任何已创建的机会续期。到点仍须重查原整单。
      const blockedUntil = renewed && current.fields.consent?.sms ? await nextNoticeAt(tx, current, policy) : undefined;
      const evidence = { ...result, withdrawal, ...(blockedUntil && { noticeAfter: blockedUntil.toISOString() }) };
      const observation = await recordObservation(tx, matchInput(current), evidence, actorId, "preview");
      const supply = current.supply + (renewed && !blockedUntil ? 1 : 0);
      await tx.$executeRaw(sql`UPDATE rental_waitlist_intents SET "checkedAt"=${postgresUtc(observed)},supply=${supply},
        available=${choice ? !blockedUntil : !lost && current.available} WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${row.id}`);
      if (!choice) {
        // 本轮已不能证明上一批未发机会仍可用，撤下其预览。暂时受限不意味着供给消失，
        // 下一次成功复核仍复用原机会和截止，不能借此重发已入队的通知。
        if (current.available && !lost) await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities
          SET reason=COALESCE(reason,'supply_changed'),"previewKey"=NULL
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "intentId"=${row.id}
            AND revision=${current.revision} AND supply=${current.supply} AND "logId" IS NULL`);
        return { reason: result.status === "available" ? "candidate_expired" : result.status };
      }
      if (renewed) {
        if (withdrawal) await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET reason='supply_lost',"previewKey"=NULL
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "intentId"=${row.id} AND supply=${current.supply}
            AND "dispatchedAt" IS NULL AND reason IS NULL`);
        if (blockedUntil) return { reason: "frequency_limited" };
        const expires = new Date(Math.min(current.expiresAt.getTime(), Date.parse(choice.expiresAt), observed.getTime() + policy.displayMinutes * 60000));
        await tx.$executeRaw(sql`INSERT INTO rental_waitlist_opportunities
          (id,"tenantId","workspaceId","intentId",revision,supply,"observationId","demandKey","customerId","locationId","observedAt","expiresAt")
          VALUES (${randomUUID()},${tenantId},${workspaceId},${row.id},${row.revision},${supply},${observation},${row.demandKey},
            ${row.customerId},${row.locationId},${postgresUtc(observed)},${postgresUtc(expires)})`);
      } else if (current.fields.consent?.sms) {
        // 本人补充同意时只可复用同一队列时点、从未入队且仍有效的机会。重新查货和预览，
        // 不改变供给轮次、原展示起点和截止，不复活暂停前的机会，也不重发已排队的任务。
        await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET revision=${current.revision},
          "observationId"=${observation},"previewKey"=NULL,"previewBy"=NULL,"previewSize"=NULL,"previewSource"=NULL,
          "expiresAt"=LEAST(p."expiresAt",${postgresUtc(current.expiresAt)},${postgresUtc(new Date(choice.expiresAt))})
          WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."intentId"=${current.id}
            AND p.supply=${supply} AND p."demandKey"=${current.demandKey} AND p.revision<${current.revision}
            AND p."logId" IS NULL AND p."queuedAt" IS NULL AND p."dispatchedAt" IS NULL
            AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND p."observedAt"<=${postgresUtc(observed)}
            AND EXISTS (SELECT 1 FROM rental_waitlist_revisions r WHERE r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
              AND r."intentId"=p."intentId" AND r.revision=p.revision AND r.snapshot->>'queuedAt'=${current.queuedAt.toISOString()}
              AND r.snapshot#>'{fields,demand}'=CAST(${JSON.stringify(current.fields.demand)} AS JSONB))`);
      }
      const [opp] = await tx.$queryRaw<Opportunity[]>(sql`SELECT * FROM rental_waitlist_opportunities WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND "intentId"=${row.id} AND supply=${supply} FOR UPDATE`);
      if (!opp || opp.revision !== row.revision || opp.logId || opp.expiresAt.getTime()<=Date.now()) return { reason: "no_new_opportunity" };
      const reason = !current.fields.consent?.sms ? "not_consented" : !contact?.phone ? "contact_unavailable"
        : this.store.access.contactKey(actor,row.customerId,contact.phone) !== row.contactHash ? "contact_changed"
        : !template ? "channel_unavailable" : !renewed && !await waitFrequency(tx, current, policy) ? "frequency_limited" : undefined;
      // 原机会起点/期限不动；本次未入队原因必须定位到本次真实预览，不能在回读时借用旧观察解释较新原因。
      await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET reason=${reason ?? null},"observationId"=${observation},"previewKey"=NULL
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${opp.id} AND "logId" IS NULL`);
      return { reason, id: opp.id, source: template && previewSource(result, template, policy) };
    });
  }
  async preview(actor: WaitActor, locationId: string): Promise<WaitlistBatch> {
    assertOperator(actor, locationId);
    // 先核候补准入，再在事务外取原渠道。渠道恢复时，尚在展示期的未入队机会应能立刻复查；
    // 缺配期间不能让同一批记录反复挤占后面的查货名额。
    const policy = await this.store.access.run(actor, tx => checkInterval(tx, actor, locationId));
    const channel = await this.channel(actor.tenantId);
    const rows = await this.store.access.run(actor, async tx => {
      await checkInterval(tx, actor, locationId, policy);
      const scope = await waitFilter(this.store, tx, actor);
      // 先在获权的同条件队列里计算本轮触发点，再过滤近期查过的行。新登记或补扫命中时，
      // 排在前面且仅有旧缺货观察的人也要复核。复核过本轮的行不反复占据有限批次。
      const cutoff = beforeMinutes(policy.intervalMinutes);
      return tx.$queryRaw<Array<WaitRow & { activeCustomer: boolean }>>(sql`WITH RECURSIVE waiting AS MATERIALIZED (
        SELECT i.id,i.revision,i."demandKey",i."queuedAt",i."checkedAt",p.id IS NOT NULL AS pending,
          deferred."readyAt"<=(statement_timestamp() AT TIME ZONE 'UTC') AS ready,deferred.recheck,
          NOT i.available AND i.fields->'consent'->>'sms'='true' AS revisit,
          -- 已有轮次仍要巡检中断，sweptAt 会定期前移，但本身不代表又恢复一次。
          -- 有确切中断时作业会清除 available，再按首次唤醒时点让前序需求复查。
          CASE WHEN i."checkedAt" IS NULL AND i.available THEN i."updatedAt"
            WHEN i."checkedAt" IS NULL THEN GREATEST(i."sweptAt",i."updatedAt")
            WHEN deferred.recheck THEN i."checkedAt"
            WHEN deferred."readyAt"<=(statement_timestamp() AT TIME ZONE 'UTC') THEN deferred."readyAt" END AS wake
        FROM rental_waitlist_intents i
        LEFT JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId"
          AND p."intentId"=i.id AND p.revision=i.revision AND p.supply=i.supply AND p."customerId"=i."customerId" AND p."demandKey"=i."demandKey"
          AND (p.reason IS NULL OR (${!!channel} AND p.reason='channel_unavailable'))
          AND p."logId" IS NULL AND p."queuedAt" IS NULL AND p."dispatchedAt" IS NULL
          AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        LEFT JOIN LATERAL (
          -- 观察仅按 ID 唯一。同毫秒可能有其它来源或不含 noticeAfter 的记录，不能先过滤它们再挑一条。
          -- 歧义/缺证只唤醒原整单复查；真正入队仍重核原机会、同意和原发送账，既不提前发送也不给旧供给续期。
          SELECT CASE WHEN count(*)=1 THEN MAX(e."readyAt") END AS "readyAt",
            count(*)<>1 OR bool_or(e.source IS DISTINCT FROM 'preview'
              OR e.result->>'observedAt' IS DISTINCT FROM to_char(i."checkedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              OR e.result ? 'noticeAfter' AND (e.result->>'status' IS DISTINCT FROM 'available'
                OR e."readyAt" IS NULL OR e."readyAt"<=i."checkedAt")) AS recheck
          FROM (
            SELECT o.result,o.source,CASE WHEN o.result->>'noticeAfter'
                ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
                AND pg_input_is_valid(o.result->>'noticeAfter','timestamp with time zone')
              THEN (o.result->>'noticeAfter')::timestamptz AT TIME ZONE 'UTC' END AS "readyAt"
            FROM rental_waitlist_observations o
            WHERE NOT i.available AND i."checkedAt" IS NOT NULL AND i.fields#>>'{consent,sms}'='true'
              AND o."tenantId"=i."tenantId" AND o."workspaceId"=i."workspaceId" AND o."intentId"=i.id
              AND o.revision=i.revision AND o."observedAt"=i."checkedAt" AND o."locationId"=i."locationId"
              AND o."customerId"=i."customerId" AND o."demandKey"=i."demandKey" LIMIT 2
          ) e
        ) deferred ON NOT i.available AND i."checkedAt" IS NOT NULL AND i.fields#>>'{consent,sms}'='true'
        WHERE ${scope} AND i.status='active' AND NOT ${waitOrderBound}
          AND i."locationId"=${locationId} AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
      ), ${waitPreviewChanges(actor, cutoff)}, ranked AS (
        SELECT w.*,c.changed,
          MAX(CASE WHEN c.changed THEN c.wake ELSE w.wake END)
            OVER (PARTITION BY "demandKey") AS latest,
          MIN(CASE WHEN pending OR ready OR recheck OR "checkedAt" IS NULL OR c.changed THEN TIMESTAMP '-infinity' ELSE "checkedAt" END)
            OVER (PARTITION BY "demandKey") AS priority FROM waiting w LEFT JOIN probed c ON c.id=w.id
      ), batch AS (
        SELECT id,priority,"queuedAt" FROM ranked WHERE pending OR ready OR recheck OR changed OR "checkedAt" IS NULL
          OR "checkedAt"<${cutoff}
          OR (revisit AND "checkedAt"<latest)
        ORDER BY priority,"queuedAt",id LIMIT ${policy.limit * 3}
      ) SELECT i.*,EXISTS (SELECT 1 ${waitCustomerSource(actor, sql`i."customerId"`)}) AS "activeCustomer"
        FROM batch b JOIN rental_waitlist_intents i ON i.id=b.id
        AND i."tenantId"=${actor.tenantId} AND i."workspaceId"=${actor.workspaceId}
        ORDER BY b.priority,b."queuedAt",b.id`);
    });
    const entries: WaitlistBatch["entries"] = [], accepted: { id: string; source: string; intentId: string; revision: number }[] = [];
    const deadline = Date.now() + 12000;
    for (const row of rows) {
      if (accepted.length >= policy.limit || Date.now() >= deadline) break;
      if (effectiveStatus(row) !== "active") continue;
      // 客户资格已失效时不进入原报价。只记本次资格受限，不据此判断缺货，员工失权仍终止整批。
      const result: WaitlistMatch = row.activeCustomer ? await this.match(matchInput(row)) : {
        observedAt: new Date().toISOString(), status: "restricted", complete: false, candidates: [], shortages: [],
        reasons: ["资格、品类规则或原报价依据受限，请重新核对"]
      };
      const { id, source, reason } = await this.evaluate(actor, row, result, policy, channel?.template);
      if (id && source && !reason) accepted.push({ id, source, intentId: row.id, revision: row.revision });
      entries.push({ intentId: row.id, revision: row.revision, eligible: !!id && !!source && !reason, reason });
    }
    return this.store.access.run(actor, async tx => {
      await lockBatchLocation(tx, actor, locationId);
      await checkInterval(tx, actor, locationId, policy);
      // 逐项查货完成后再封定可展示范围。复核期间只允许剔除已失效的机会；权限收窄则不返回残缺名单。
      const scope = await waitFilter(this.store, tx, actor);
      const visible = await tx.$queryRaw<Array<{ id: string; revision: number; opportunity: string | null }>>(sql`
        SELECT i.id,i.revision,p.id AS opportunity FROM rental_waitlist_intents i
        LEFT JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId"
          AND p."intentId"=i.id AND p.revision=i.revision AND p.supply=i.supply AND p."customerId"=i."customerId"
          AND i.status='active' AND i.available AND i."locationId"=${locationId} AND NOT ${waitOrderBound}
          AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
          AND p.reason IS NULL AND p."logId" IS NULL
        WHERE ${scope} AND i.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(entries.map(e => e.intentId))} AS JSONB)))
        ORDER BY i."queuedAt",i.id FOR SHARE OF i`);
      if (visible.length !== entries.length) throw changed();
      const latest = new Map(visible.map(row => [row.id, row]));
      const eligible = accepted.filter(entry => latest.get(entry.intentId)?.opportunity === entry.id
        && latest.get(entry.intentId)?.revision === entry.revision);
      const batchKey = hash([actor.tenantId, actor.workspaceId, actor.actorId, locationId, policy, eligible, randomUUID()]);
      for (const entry of eligible) {
        if (await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET "previewKey"=${batchKey},"previewBy"=${actor.actorId},
          "previewSource"=${entry.source},"previewSize"=${eligible.length} WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
          AND id=${entry.id} AND "intentId"=${entry.intentId} AND revision=${entry.revision}
          AND "logId" IS NULL AND reason IS NULL AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')`) !== 1) throw changed();
      }
      return { ...policy, locationId, batchKey, entries: entries.map(entry => entry.eligible && !eligible.some(p => p.intentId === entry.intentId)
        ? { ...entry, eligible: false, reason: "intent_changed" } : entry) };
    });
  }
  async notify(actor: WaitActor, input: Confirmation["input"]) {
    const { operationId, locationId, batchKey } = input, { tenantId, workspaceId, actorId } = actor;
    assertOperator(actor, locationId);
    const request: Confirmation = { action: "notify", input };
    const preparation = await this.store.access.run(actor, async tx => {
      // 同一员工的写请求沿成员身份锁串行。原号和批次间隔须在同一锁期裁定。
      const receipt = await this.priorBatch(tx, actor, request);
      if (receipt) return { receipt };
      const policy = await checkInterval(tx, actor, locationId);
      const scope = await waitFilter(this.store, tx, actor);
      const preview = await tx.$queryRaw<Array<WaitRow & { orderBound: boolean; opportunityId: string; previewSize: number; previewSource: string;
        previewMatch: WaitlistMatch | null }>>(sql`
        SELECT i.*,${waitOrderBound} AS "orderBound",p.id AS "opportunityId",p."previewSize",p."previewSource",o.result AS "previewMatch" FROM rental_waitlist_intents i
        JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId" AND p."intentId"=i.id
          AND p."customerId"=i."customerId" AND p."locationId"=i."locationId"
          AND p.revision=i.revision AND p.supply=i.supply AND p."demandKey"=i."demandKey"
        LEFT JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        WHERE ${scope} AND i.status='active' AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
          AND i."locationId"=${locationId} AND p."previewKey"=${batchKey} AND p."previewBy"=${actorId}
          AND EXISTS (SELECT 1 ${waitCustomerSource(actor, sql`i."customerId"`)})
          AND p."logId" IS NULL AND p.reason IS NULL AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        ORDER BY i."queuedAt",i.id LIMIT ${policy.limit+1}`);
      if (!preview.length || preview.length > policy.limit || preview.some(p => p.previewSize !== preview.length)) throw changed();
      // 先核完整原批次，再隔离后来发现的订单绑定。缺原选择/收据不能当作未成交，
      // 也不能让一项异常占住其他人的确认；原批次已缺项或权限收窄仍整批拒绝，不猜清单。
      const pending = preview.filter(row => !row.orderBound);
      if (!pending.length) throw changed();
      const version = await tx.rentalPriceVersion.findFirst({ where: { tenantId, workspaceId },
        orderBy: { sequence: "desc" }, select: { sequence: true } });
      if (!version) throw changed();
      const carrier = await waitCarrierBasis(tx, actor, pending);
      if (pending.some(row => !carrier.has(row.id))) throw changed();
      return { rows: preview, pending, policy, priceSequence: version.sequence, carrier };
    });
    if (preparation.receipt) return preparation.receipt;
    const { rows, pending, policy, priceSequence, carrier } = preparation;
    const channel = await this.channel(tenantId);
    if (!channel) {
      const receipt = await this.store.access.run(actor, tx => this.priorBatch(tx, actor, request));
      if (receipt) return receipt;
      throw new ConflictException("候补短信渠道或有效模板未就绪");
    }
    const { context, template } = channel;
    const verified: Array<{ row: typeof rows[number]; result: WaitlistMatch }> = [];
    for (const row of pending) {
      // 批次只确认其原观察中已展示的方案。原方案即使不再位于有限搜索的前列，也不能改选或误报缺货。
      const originalMatch = row.previewMatch, selected = originalMatch && waitNoticeCandidate(originalMatch);
      if (!originalMatch || !selected || previewSource(originalMatch, template, policy) !== row.previewSource) throw changed();
      const matched = await this.match(matchInput(row), structuredClone(selected));
      const candidate = matched.status === "available" ? matched.candidates.find(current => waitSameCandidate(selected, current)
        && Date.parse(current.expiresAt) > Date.now()) : undefined;
      const result: WaitlistMatch = candidate ? { ...matched, complete: false, candidates: [candidate], shortages: [] } : matched;
      if (!candidate || previewSource(result, template, policy) !== row.previewSource) {
        const recheck = await this.store.access.run(actor, async tx => {
          const receipt = await this.priorBatch(tx, actor, request);
          if (receipt) return { receipt };
          const current = await waitRow(tx, actor, row.id);
          if (current.customerId !== row.customerId) throw changed();
          await this.store.access.visible(tx, actor, current.customerId, waitLocations(current.fields.demand));
          return { ended: current.orderBound || current.orderId !== null || current.revision !== row.revision
            || effectiveStatus(current) !== "active" || !current.fields.consent?.sms };
        });
        if (recheck.receipt) return recheck.receipt;
        // 可能正是本人刚转单占走了原库存。以当前意向绑定为依据撤去该项，
        // 不能让已经不该发信的人把同批其他合法项一起变成“查货失败”。失权仍整批拒绝。
        if (recheck.ended) continue;
        // 定向结果不代表整单搜索。未知不封存、不写观察，也不关闭本轮供给或重置原机会期限。
        if (result.status === "incomplete" || result.status === "unavailable" || !selected.allocations
          || result.status === "available") throw new ServiceUnavailableException("原批次方案暂未核实，请保留原操作号核对");
        throw changed();
      }
      verified.push({ row, result });
    }
    return this.store.access.run(actor, tx => this.store.command(tx, actor, operationId, request, async () => {
      // 登记新意向会先锁客户、再由地点外键取锁。按稳定顺序锁定本批客户，再取地点锁；
      // 实际办理仍按预览的队列顺序，不能用取锁顺序重排或越过单项复验。
      const contacts = new Map<string, Awaited<ReturnType<typeof waitCustomer>>>();
      for (const customerId of [...new Set(verified.map(({ row }) => row.customerId))].sort())
        contacts.set(customerId, await waitCustomer(tx, actor, customerId));
      await lockBatchLocation(tx, actor, locationId);
      await checkInterval(tx, actor, locationId, policy);
      await channel.lock(tx);
      // 单项结束可以剔除，但原批次的当前可见范围不能因此少核；包括准备时已绑定而未再查货的行。
      const scope = await waitFilter(this.store, tx, actor);
      const [readable] = await tx.$queryRaw<{ total: number }[]>(sql`SELECT count(*)::int AS total FROM rental_waitlist_intents i
        WHERE ${scope} AND i.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(rows.map(row => row.id))} AS JSONB)))`);
      if (readable?.total !== rows.length) throw changed();
      const specifications = await lockWaitSpecifications(tx,this.core,actor);
      const batchId = randomUUID();
      const queued: string[] = [];
      for (const { row, result } of verified) {
        const contact = contacts.get(row.customerId);
        const current = await waitRow(tx, actor, row.id, true);
        if (!contact || current.customerId !== row.customerId) throw changed();
        await this.store.access.visible(tx, actor, current.customerId, waitLocations(current.fields.demand));
        // 查货与最终确认之间可转单、撤回同意或结束意向。当前范围仍逐项核验，
        // 已失效项只撤去本次新通知资格，不回滚其他合法项，也不覆盖任何原运输事实。
        if (current.orderBound || current.orderId !== null || current.revision !== row.revision
          || effectiveStatus(current) !== "active" || !current.fields.consent?.sms) continue;
        const [op] = await tx.$queryRaw<Opportunity[]>(sql`SELECT * FROM rental_waitlist_opportunities WHERE "tenantId"=${tenantId}
          AND "workspaceId"=${workspaceId} AND "intentId"=${row.id} AND id=${row.opportunityId} AND "previewKey"=${batchKey}
          AND "previewBy"=${actorId} AND "logId" IS NULL AND reason IS NULL AND supply=${current.supply} FOR UPDATE`);
        const candidate = waitNoticeCandidate(result);
        const observed = new Date(result.observedAt);
        if (!op || !candidate || current.orderBound || !current.available || current.supply !== row.supply
          || op.revision !== current.revision || op.previewSize !== rows.length || op.observedAt > observed
          || current.checkedAt && current.checkedAt > observed || op.previewSource !== previewSource(result, template, policy) || op.expiresAt.getTime()<=Date.now()
          || !current.fields.consent?.sms || !contact.phone || current.contactHash !== this.store.access.contactKey(actor, current.customerId, contact.phone)
          || !await waitFrequency(tx, current, policy)) throw changed();
        specifications(matchInput(current),candidate,Math.min(current.expiresAt.getTime(),op.expiresAt.getTime(),Date.parse(candidate.expiresAt)));
        // 机会起点不随确认平移，实际发送依据单独定位到本次复查。
        const evidence = { ...result, priceSequence, carrierDigest: carrier.get(row.id) };
        if (await waitRecordedLoss(tx, current, observed) || !await waitPriceCurrent(tx, actor, evidence)
          || !await waitSupplyUnchanged(tx, current, candidate, evidence.carrierDigest)) throw changed();
        const observation = await recordObservation(tx, matchInput(current), evidence, actorId, "preview", undefined, "candidate");
        // 补扫可使前次预览过期。确认已逐项重查，派发时应从这次观察继续核供给变化。
        await tx.$executeRaw(sql`UPDATE rental_waitlist_intents SET "checkedAt"=${postgresUtc(observed)}
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${current.id} AND revision=${current.revision}`);
        const expiresAt = new Date(Math.min(current.expiresAt.getTime(), op.expiresAt.getTime(), Date.parse(candidate.expiresAt), op.observedAt.getTime() + policy.displayMinutes * 60000));
        if (expiresAt.getTime() <= Date.now()) throw changed();
        const variables = await waitSmsVariables(tx, actor, candidate, op.id, expiresAt, contact.serviceCode);
        if (!variables || variables.observedAt !== result.observedAt) throw changed();
        const log = await this.business.sendNotification(tenantId, context, { templateId: template.id, recipient: contact.phone, variables }, tx,
          { businessObjectType: "waitlist", businessObjectId: op.id, idempotencyKey: waitEvent + ":" + op.id });
        if (!log || log.status !== "queued" || log.businessObjectId !== op.id || log.eventCode !== waitEvent || log.templateVersion !== template.version) throw changed();
        if (await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET "logId"=${log.id},"queuedAt"=(clock_timestamp() AT TIME ZONE 'UTC'),
          "approvedBy"=${actorId},"batchId"=${batchId},"observationId"=${observation},"expiresAt"=${postgresUtc(expiresAt)}
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${op.id} AND "logId" IS NULL
          AND (clock_timestamp() AT TIME ZONE 'UTC')<${postgresUtc(expiresAt)}`) !== 1) throw changed();
        queued.push(current.id);
      }
      if (!queued.length) throw changed();
      // 本批的 logId 已在同一事务中写入。只反查仍待确认的有效预览，不能把缺件、未同意或已通知
      // 的前序客户算作阻塞，也不能默默把另一批人塞进确认范围。冲突时原批次整笔回滚，不派发。
      const [earlier] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT i.id FROM rental_waitlist_intents i
        JOIN rental_waitlist_intents picked ON picked."tenantId"=i."tenantId" AND picked."workspaceId"=i."workspaceId"
          AND picked."locationId"=i."locationId" AND picked."demandKey"=i."demandKey"
          AND (i."queuedAt",i.id)<(picked."queuedAt",picked.id)
          AND picked.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(queued)} AS JSONB)))
        JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId"
          AND p."intentId"=i.id AND p."customerId"=i."customerId" AND p.revision=i.revision AND p.supply=i.supply
          AND p."previewKey" IS NOT NULL AND p."logId" IS NULL AND p.reason IS NULL
          AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        WHERE ${scope} AND i."locationId"=${locationId} AND i.status='active' AND i.available AND NOT ${waitOrderBound}
          AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND i.fields#>>'{consent,sms}'='true' LIMIT 1`);
      if (earlier) throw changed();
      return { locations: [...new Set(rows.flatMap(row => waitLocations(row.fields.demand)))],
        receipt: { state: "committed", action: "notify", batchId, operationId, opportunities: queued.length } };
    }).then(receipt => batchReceipt(this.store, tx, actor, receipt)));
  }
  async open(actor: WaitActor, input: WaitlistCommand & { opportunityId: string }) {
    if (!actor.client) throw new ForbiddenException();
    const { tenantId, workspaceId, actorId } = actor, { opportunityId, operationId } = input;
    const request = { action: "open", input };
    const source = await this.store.access.run(actor, async tx => {
      const receipt = await this.store.original(tx, actor, operationId, request);
      if (receipt.state === "committed") return { receipt };
      const [op] = await tx.$queryRaw<{ intentId: string; logId: string }[]>(sql`SELECT p."intentId",p."logId" FROM rental_waitlist_opportunities p
        JOIN rental_notification_logs l ON ${waitNoticeSource}
        JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."customerId"=${actorId} AND p.id=${opportunityId}
          AND p."dispatchedAt" IS NOT NULL`);
      if (!op) throw new NotFoundException("未找到本人提醒");
      const current = await waitRow(tx, actor, op.intentId);
      if (current.customerId !== actorId) throw new NotFoundException("提醒来源不可用");
      if (current.orderBound || effectiveStatus(current) !== "active") return { op };
      const available = !!await this.store.access.currentDemand(tx, actor, actorId, current.fields.demand);
      return { op, demand: matchInput(current), available };
    });
    if (source.receipt) return source.receipt;
    // 消息只定位本人原记录，不继续使用发信时的候选。和主动查询一样，在原客户锁外查货。
    const { op, demand } = source;
    const result = demand && source.available ? await this.match(demand) : undefined;
    return this.store.access.run(actor, tx => this.store.command(tx, actor, operationId, request, async () => {
      const row = await waitRow(tx, actor, op.intentId, true);
      if (row.customerId !== actorId) throw new NotFoundException("提醒来源不可用");
      const status = effectiveStatus(row);
      if (demand && status === "active" && !row.orderBound && row.revision === demand.revision) {
        const current = await this.store.access.currentDemand(tx, actor, actorId, row.fields.demand);
        const observation: WaitlistMatch | undefined = current ? result : { observedAt: new Date().toISOString(),
          status: "unsupported", complete: true, reasons: ["候补地点、商品或地址不可用，请重新选择"], candidates: [], shortages: [] };
        if (observation && (!row.observation || row.observation.observedAt < observation.observedAt))
          await recordObservation(tx, demand, observation, actorId, "personal");
      }
      // 旧消息仍可定位最新状态，但不能办理旧修订或恢复过期机会。只记本人实际打开，不推断送达。
      if (await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET "openedAt"=COALESCE(p."openedAt",(clock_timestamp() AT TIME ZONE 'UTC'))
        FROM rental_notification_logs l,rental_waitlist_observations o WHERE ${waitNoticeSource} AND ${waitNoticeObservation}
          AND p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."customerId"=${actorId} AND p.id=${opportunityId}
          AND p."intentId"=${row.id} AND p."logId"=${op.logId} AND p."dispatchedAt" IS NOT NULL`) !== 1) throw new NotFoundException("提醒来源不可用");
      return { customerId: actorId, locations: waitLocations(row.fields.demand), opened: { opportunityId, logId: op.logId },
        receipt: { state: "committed", action: "open",
        operationId, intentId: row.id, revision: row.revision, status } };
    }));
  }
}
