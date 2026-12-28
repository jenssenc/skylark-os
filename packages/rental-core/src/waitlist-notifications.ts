/** 人工确认的有限批次。预览只记录真实观察，原通知队列是唯一派发者；终态只查该次原任务。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalHttpApplications } from "./http-applications";
import type { RentalBusinessNotifications } from "./business-runtime-ports";
import type { RentalNotificationTemplateV1, RentalWaitlistPolicy } from "./contracts";
import { readWaitPolicy } from "./waitlist-policy";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { batchReceipt, waitFilter } from "./postgres-waitlist-read";
import { effectiveStatus, requireActive, waitOrderBound, waitRow, type WaitRow, type WaitStore } from "./postgres-waitlist";
import { assertPlaces, waitCustomer, type WaitActor, type WaitScope, type WaitTx } from "./waitlist-authority";
import { waitLocations } from "./waitlist-validation";
import { recordObservation, matchInput, type WaitMatcher } from "./waitlist-trade";
import { WAITLIST_NOTIFY, type WaitlistCommand, type WaitlistBatch, type WaitlistMatch } from "./waitlist";

export const waitEvent = "waitlist.available";
const labels = ["items", "period", "observedAt", "expiresAt", "entry"];
/** 按位置传值的短信渠道必须遵循原模板正文顺序，JSONB 对象的字段顺序不是模板顺序。 */
export function waitSmsKeys(body: string, schema: Record<string, unknown>) {
  const keys = [...new Set(Array.from(body.matchAll(/\{\{(\w+)\}\}/gu), match => match[1]))];
  if (keys.length > 20 || !labels.every(key => keys.includes(key)) || !keys.every(key => Object.hasOwn(schema, key))) return;
  return keys;
}
const changed = () => new ConflictException("候补批次或方案已变化，请重新预览");
interface Opportunity {
  id: string; intentId: string; revision: number; observedAt: Date; expiresAt: Date; logId: string | null;
  previewSource: string | null; previewSize: number; reason: string | null;
}
function assertOperator(actor: WaitActor, locationId: string) {
  if (actor.client || actor.permission !== WAITLIST_NOTIFY) throw new ForbiddenException("缺少当前候补通知准入");
  assertPlaces(actor, [locationId]);
}
async function checkInterval(tx: WaitTx, scope: WaitScope, locationId: string, expected?: RentalWaitlistPolicy) {
  const policy = await readWaitPolicy(tx, scope);
  if (expected && hash(expected) !== hash(policy)) throw changed();
  const [previous] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_waitlist_opportunities
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "locationId"=${locationId}
      AND "queuedAt">${postgresUtc(new Date(Date.now() - policy.intervalMinutes * 60000))} LIMIT 1`);
  if (previous) throw new ConflictException("尚未到下一批通知时间");
  return policy;
}
export async function waitFrequency(tx: WaitTx, row: WaitRow, policy: RentalWaitlistPolicy, exclude?: string) {
  // 同一意向换修订、同一需求取消再登记都沿用原频率；不因换键或改偏好重新取得发送额度。
  const after = new Date(Date.now() - Math.max(policy.intervalHours, row.fields.consent?.intervalHours ?? 24) * 3600000);
  const [hit] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_waitlist_opportunities
    WHERE "tenantId"=${row.tenantId} AND "workspaceId"=${row.workspaceId} AND "customerId"=${row.customerId}
      AND ("intentId"=${row.id} OR "demandKey"=${row.demandKey}) AND ("queuedAt">${postgresUtc(after)} OR "dispatchedAt">${postgresUtc(after)})
      ${exclude ? sql`AND id<>${exclude}` : sql``} LIMIT 1`);
  return !hit;
}
function selected(result: WaitlistMatch) {
  return result.status === "available" ? result.candidates.find(c => Date.parse(c.expiresAt)>Date.now()) : undefined;
}
export function previewSource(result: WaitlistMatch, template: Pick<RentalNotificationTemplateV1, "id" | "version" | "providerTemplateCode">,
  policy: RentalWaitlistPolicy) {
  const candidate = selected(result);
  return candidate && hash([candidate.candidateId, candidate.basis, template.id, template.version, template.providerTemplateCode, policy]);
}
export class WaitNotifications {
  constructor(private readonly store: WaitStore, private readonly match: WaitMatcher,
    private readonly core: Pick<RentalHttpApplications["core"], "readBusinessContext">,
    private readonly business: Pick<RentalHttpApplications["business"], "refreshWorkspaceContext" | "listNotificationTemplates" | "sendNotification">,
    private readonly sms: Pick<RentalBusinessNotifications, "hasEnabledProvider">) {}

  private async channel(tenantId: string) {
    const context = await this.core.readBusinessContext(tenantId);
    await this.business.refreshWorkspaceContext(tenantId, context);
    const settings = context.settings.notifications;
    if (!settings.enabledEvents.includes(waitEvent) || !settings.editableChannels.includes("sms")) return;
    const templates = this.business.listNotificationTemplates(tenantId, context).filter(t => t.eventCode === waitEvent
      && t.channel === "sms" && t.status === "enabled");
    const template = templates[0];
    if (templates.length !== 1 || !/^[A-Za-z0-9_.-]{1,191}$/u.test(template.providerTemplateCode ?? "")
      || !waitSmsKeys(template.body, template.variableSchema)
      || Object.entries(template.variableSchema).some(([key,v]) => v.required && !labels.includes(key))
      || !await this.sms.hasEnabledProvider(tenantId)) return;
    return { context, template };
  }
  private async evaluate(actor: WaitActor, row: WaitRow, result: WaitlistMatch, policy: RentalWaitlistPolicy, template?: RentalNotificationTemplateV1) {
    const { tenantId, workspaceId, actorId } = actor;
    return this.store.access.run(actor, async tx => {
      const current = await waitRow(tx, actor, row.id, true);
      await this.store.access.visible(tx, actor, current.customerId, waitLocations(current.fields.demand));
      // 逐项查货在事务外进行。已过期、暂停或改过条件的单项不能写回旧观察，也不应挡住后续合格者。
      if (current.customerId !== row.customerId) throw changed();
      if (current.orderBound || current.revision !== row.revision || effectiveStatus(current) !== "active") return { reason: "intent_changed" };
      const observed = new Date(result.observedAt), choice = selected(result);
      if (current.checkedAt && current.checkedAt > observed || current.observation && current.observation.observedAt > result.observedAt)
        return { reason: "unavailable" };
      const observation = await recordObservation(tx, matchInput(current), result, actorId, "preview");
      // 仅确认的整单缺货打断连续供给。超时、无权、未查全或刷新不能产生下一轮机会。
      const lost = result.status === "shortage" && result.complete;
      const supply = current.supply + (choice && !current.available ? 1 : 0);
      await tx.$executeRaw(sql`UPDATE rental_waitlist_intents SET "checkedAt"=${postgresUtc(observed)},supply=${supply},
        available=${choice ? true : lost ? false : current.available} WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${row.id}`);
      if (!choice) return { reason: result.status === "available" ? "candidate_expired" : result.status };
      if (!current.available) {
        const expires = new Date(Math.min(current.expiresAt.getTime(), Date.parse(choice.expiresAt), observed.getTime() + policy.displayMinutes * 60000));
        await tx.$executeRaw(sql`INSERT INTO rental_waitlist_opportunities
          (id,"tenantId","workspaceId","intentId",revision,supply,"observationId","demandKey","customerId","locationId","observedAt","expiresAt")
          VALUES (${randomUUID()},${tenantId},${workspaceId},${row.id},${row.revision},${supply},${observation},${row.demandKey},
            ${row.customerId},${row.locationId},${postgresUtc(observed)},${postgresUtc(expires)})`);
      } else if (current.fields.consent?.sms) {
        // 本人补充同意时只可复用同一队列时点、从未入队且仍有效的机会。重新查货和预览，
        // 不改变供给轮次、原展示起点和截止，不复活暂停前的机会，也不重发已排队的任务。
        await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET revision=${current.revision},
          "observationId"=${observation},"previewKey"=NULL,"previewBy"=NULL,"previewSize"=NULL,"previewSource"=NULL
          WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."intentId"=${current.id}
            AND p.supply=${supply} AND p."demandKey"=${current.demandKey} AND p.revision<${current.revision}
            AND p."logId" IS NULL AND p."queuedAt" IS NULL AND p."dispatchedAt" IS NULL
            AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND p."observedAt"<=${postgresUtc(observed)}
            AND EXISTS (SELECT 1 FROM rental_waitlist_revisions r WHERE r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
              AND r."intentId"=p."intentId" AND r.revision=p.revision AND r.snapshot->>'queuedAt'=${current.queuedAt.toISOString()})`);
      }
      const [opp] = await tx.$queryRaw<Opportunity[]>(sql`SELECT * FROM rental_waitlist_opportunities WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND "intentId"=${row.id} AND supply=${supply} FOR UPDATE`);
      if (!opp || opp.revision !== row.revision || opp.logId || opp.expiresAt.getTime()<=Date.now()) return { reason: "no_new_opportunity" };
      const contact = await waitCustomer(tx, actor, row.customerId).catch(error => {
        if (error instanceof ForbiddenException) return undefined;
        throw error;
      });
      const reason = !current.fields.consent?.sms ? "not_consented" : !contact ? "contact_unavailable"
        : this.store.access.contactKey(actor,row.customerId,contact.phone) !== row.contactHash ? "contact_changed"
        : !template ? "channel_unavailable" : !await waitFrequency(tx, row, policy) ? "frequency_limited" : undefined;
      await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET reason=${reason ?? null},"previewKey"=NULL
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${opp.id}`);
      return { reason, id: opp.id, source: template && previewSource(result, template, policy) };
    });
  }
  async preview(actor: WaitActor, locationId: string): Promise<WaitlistBatch> {
    assertOperator(actor, locationId);
    const { rows, policy } = await this.store.access.run(actor, async tx => {
      const policy = await checkInterval(tx, actor, locationId);
      const scope = await waitFilter(this.store, tx, actor);
      // 查货时间只决定哪组条件先补查。组内在截取批次前按有效登记时间和稳定号排队，
      // 不能因同条件的后来者刚登记、先查到有货或先命中补扫就让它插队。
      const rows = await tx.$queryRaw<WaitRow[]>(sql`SELECT i.* FROM rental_waitlist_intents i
        LEFT JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId"
          AND p."intentId"=i.id AND p.revision=i.revision AND p.supply=i.supply AND p.reason IS NULL AND p."logId" IS NULL
          AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        WHERE ${scope} AND i.status='active' AND NOT ${waitOrderBound}
        AND i."locationId"=${locationId} AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        AND (i."checkedAt" IS NULL OR p.id IS NOT NULL OR i."checkedAt"<${postgresUtc(new Date(Date.now() - policy.intervalMinutes * 60000))})
        ORDER BY MIN(CASE WHEN p.id IS NOT NULL OR i."checkedAt" IS NULL THEN TIMESTAMP '-infinity' ELSE i."checkedAt" END)
          OVER (PARTITION BY i."demandKey"), i."queuedAt",i.id LIMIT ${policy.limit * 3}`);
      return { rows, policy };
    });
    const entries: WaitlistBatch["entries"] = [], accepted: { id: string; source: string; intentId: string; revision: number }[] = [];
    const channel = await this.channel(actor.tenantId);
    const deadline = Date.now() + 12000;
    for (const row of rows) {
      if (accepted.length >= policy.limit || Date.now() >= deadline) break;
      const result = await this.match(matchInput(row));
      const { id, source, reason } = await this.evaluate(actor, row, result, policy, channel?.template);
      if (id && source && !reason) accepted.push({ id, source, intentId: row.id, revision: row.revision });
      entries.push({ intentId: row.id, revision: row.revision, eligible: !!id && !!source && !reason, reason });
    }
    return this.store.access.run(actor, async tx => {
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
  async notify(actor: WaitActor, input: WaitlistCommand & { locationId: string; batchKey: string }) {
    const { operationId, locationId, batchKey } = input, { tenantId, workspaceId, actorId } = actor;
    assertOperator(actor, locationId);
    const request = { action: "notify", input };
    const previous = await this.store.access.run(actor, async tx => {
      const receipt = await this.store.original(tx, actor, operationId, request);
      if (receipt.state === "committed") return batchReceipt(this.store, tx, actor, receipt);
    });
    if (previous) return previous;
    const { rows, policy } = await this.store.access.run(actor, async tx => {
      const policy = await checkInterval(tx, actor, locationId);
      const scope = await waitFilter(this.store, tx, actor);
      const preview = await tx.$queryRaw<Array<WaitRow & { opportunityId: string; previewSize: number; previewSource: string }>>(sql`
        SELECT i.*,p.id AS "opportunityId",p."previewSize",p."previewSource" FROM rental_waitlist_intents i
        JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId" AND p."intentId"=i.id
          AND p.revision=i.revision AND p.supply=i.supply AND p."demandKey"=i."demandKey"
        WHERE ${scope} AND i.status='active' AND NOT ${waitOrderBound} AND i."locationId"=${locationId} AND p."previewKey"=${batchKey} AND p."previewBy"=${actorId}
          AND p."logId" IS NULL AND p.reason IS NULL AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        ORDER BY i."queuedAt",i.id LIMIT ${policy.limit+1}`);
      if (!preview.length || preview.length > policy.limit || preview.some(p => p.previewSize !== preview.length)) throw changed();
      return { rows: preview, policy };
    });
    const channel = await this.channel(tenantId);
    if (!channel) throw new ConflictException("候补短信渠道或有效模板未就绪");
    const { context, template } = channel;
    const verified: Array<{ row: typeof rows[number]; result: WaitlistMatch }> = [];
    for (const row of rows) {
      const result = await this.match(matchInput(row));
      if (previewSource(result, template, policy) !== row.previewSource) {
        await this.evaluate(actor, row, result, policy, template);
        throw changed();
      }
      verified.push({ row, result });
    }
    return this.store.access.run(actor, tx => this.store.command(tx, actor, operationId, request, async () => {
      // 同地点批次在确认阶段串行，地点锁在供给读完后才取得，不占用库存。
      const places = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_fulfillment_locations WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND id=${locationId} AND status='enabled' FOR UPDATE`);
      if (!places.length) throw changed();
      await checkInterval(tx, actor, locationId, policy);
      const batchId = randomUUID();
      for (const { row, result } of verified) {
        const current = await waitRow(tx, actor, row.id, true);
        requireActive(current, row.revision);
        await this.store.access.visible(tx, actor, current.customerId, waitLocations(current.fields.demand));
        const [op] = await tx.$queryRaw<Opportunity[]>(sql`SELECT * FROM rental_waitlist_opportunities WHERE "tenantId"=${tenantId}
          AND "workspaceId"=${workspaceId} AND "intentId"=${row.id} AND id=${row.opportunityId} AND "previewKey"=${batchKey}
          AND "previewBy"=${actorId} AND "logId" IS NULL AND reason IS NULL AND supply=${current.supply} FOR UPDATE`);
        const candidate = selected(result), contact = await waitCustomer(tx, actor, current.customerId);
        const observed = new Date(result.observedAt);
        if (!op || !candidate || current.orderBound || !current.available || current.supply !== row.supply
          || op.revision !== current.revision || op.previewSize !== verified.length || op.observedAt > observed
          || current.checkedAt && current.checkedAt > observed || op.previewSource !== previewSource(result, template, policy) || op.expiresAt.getTime()<=Date.now()
          || !current.fields.consent?.sms || current.contactHash !== this.store.access.contactKey(actor, current.customerId, contact.phone)
          || !await waitFrequency(tx, current, policy)) throw changed();
        // 机会起点不随确认平移，实际发送依据单独定位到本次复查。
        const observation = await recordObservation(tx, matchInput(current), result, actorId, "preview");
        // 补扫可使前次预览过期。确认已逐项重查，派发时应从这次观察继续核供给变化。
        await tx.$executeRaw(sql`UPDATE rental_waitlist_intents SET "checkedAt"=${postgresUtc(observed)}
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${current.id} AND revision=${current.revision}`);
        const expiresAt = new Date(Math.min(op.expiresAt.getTime(), Date.parse(candidate.expiresAt), op.observedAt.getTime() + policy.displayMinutes * 60000));
        if (expiresAt.getTime() <= Date.now()) throw changed();
        const groups = new Map(context.groups.map(g => [g.id, g.name]));
        const lines = candidate.request.lines.map(l => {
          const name = l.itemGroupId && groups.get(l.itemGroupId);
          if (!name) throw changed();
          return name + "×" + l.quantity;
        });
        // 原短信单变量限 191 字符。长清单只给明确标识的摘要，不能把前几项显示成整单。
        const full = lines.join("、");
        const items = full.length <= 191 ? full : Array.from(lines[0]).slice(0, 76).join("")
          + "…（共" + lines.length + "行，完整清单见本人候补）";
        const log = await this.business.sendNotification(tenantId, context, { templateId: template.id, recipient: contact.phone,
          variables: { items, period: candidate.request.startAt + " 至 " + candidate.request.endAt,
            observedAt: result.observedAt, expiresAt: expiresAt.toISOString(), entry: "/account?section=waitlist&opportunityId=" + encodeURIComponent(op.id) } }, tx,
          { businessObjectType: "waitlist", businessObjectId: op.id, idempotencyKey: waitEvent + ":" + op.id });
        if (!log || log.status !== "queued" || log.businessObjectId !== op.id || log.eventCode !== waitEvent || log.templateVersion !== template.version) throw changed();
        if (await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET "logId"=${log.id},"queuedAt"=${postgresUtc(new Date(log.createdAt))},
          "approvedBy"=${actorId},"batchId"=${batchId},"observationId"=${observation},"expiresAt"=${postgresUtc(expiresAt)}
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${op.id} AND "logId" IS NULL
          AND (clock_timestamp() AT TIME ZONE 'UTC')<${postgresUtc(expiresAt)}`) !== 1) throw changed();
      }
      return { locations: [...new Set(rows.flatMap(row => waitLocations(row.fields.demand)))],
        receipt: { state: "committed", action: "notify", batchId, operationId, opportunities: rows.length } };
    }).then(receipt => batchReceipt(this.store, tx, actor, receipt)));
  }
  async open(actor: WaitActor, input: WaitlistCommand & { opportunityId: string }) {
    if (!actor.client) throw new ForbiddenException();
    const { tenantId, workspaceId, actorId } = actor, { opportunityId, operationId } = input;
    return this.store.access.run(actor, tx => this.store.command(tx, actor, operationId, { action: "open", input }, async () => {
      const [op] = await tx.$queryRaw<{ intentId: string }[]>(sql`SELECT "intentId" FROM rental_waitlist_opportunities
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "customerId"=${actorId} AND id=${opportunityId} AND "logId" IS NOT NULL`);
      if (!op) throw new NotFoundException("未找到本人提醒");
      const row = await waitRow(tx, actor, op.intentId, true);
      if (row.customerId !== actorId) throw new NotFoundException("提醒来源不可用");
      // 旧消息仍可定位最新状态，但不能办理旧修订或恢复过期机会。只记本人实际打开，不推断送达。
      await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET "openedAt"=COALESCE("openedAt",(clock_timestamp() AT TIME ZONE 'UTC'))
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "customerId"=${actorId} AND id=${opportunityId} AND "dispatchedAt" IS NOT NULL`);
      return { customerId: actorId, locations: waitLocations(row.fields.demand), receipt: { state: "committed", action: "open",
        operationId, intentId: row.id, revision: row.revision } };
    }));
  }
}
