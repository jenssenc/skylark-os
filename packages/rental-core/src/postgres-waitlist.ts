/** 需求行保留原内容，队列按当前可办理条件定位。锁、范围、快照和原收据均沿调用者事务。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalIdempotentActionService } from "./postgres-idempotent-actions";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { assertPlaces, waitActor, WaitAuthority, type WaitActor, type WaitScope, type WaitTx } from "./waitlist-authority";
import { WAITLIST_NOTIFY } from "./waitlist";
import { waitKey, waitOrderProof, waitQuoteProof, waitSelectionBound, waitTradeStarted } from "./postgres-waitlist-order";
import { assertWaitServiceLines, waitDeadline, waitDemandKey, waitItems, waitLocations } from "./waitlist-validation";
import { readWaitPolicy } from "./waitlist-policy";
import type { WaitlistCommand, WaitlistControl, WaitlistDelegate, WaitlistDelegated, WaitlistDelegation, WaitlistFields, WaitlistOrderInput, WaitlistQuoteInput,
  WaitlistIntent, WaitlistOriginal, WaitlistPaging, WaitlistReceipt, WaitlistRegister, WaitlistRejection, WaitlistRevise, WaitlistStatus } from "./waitlist";

export interface WaitRow extends WaitScope {
  id: string; customerId: string; fields: WaitlistFields; status: WaitlistStatus; revision: number; locationId: string;
  source: WaitlistIntent["source"]; contactHash: string | null; demandKey: string; orderId: string | null;
  createdAt: Date; updatedAt: Date; queuedAt: Date; expiresAt: Date; available: boolean; supply: number;
  checkedAt: Date | null; observation: WaitlistIntent["lastObservation"] | null;
}
export function effectiveStatus(row: WaitRow, now = new Date()) {
  return ["active", "paused"].includes(row.status) && row.expiresAt <= now ? "expired" : row.status;
}
export function requireActive(row: WaitRow, revision: number) {
  // 历史关联不齐时状态可能仍是 active。已记原单号也不能凭旧状态重新报价/成交。
  if (row.orderId !== null || row.revision !== revision || effectiveStatus(row) !== "active") throw new ConflictException("候补已变化或失效，请读取最新清单");
}
export function viewIntent(row: WaitRow, staff = false, at = new Date()): WaitlistIntent {
  return { intentId: row.id, revision: row.revision, status: effectiveStatus(row, at), fields: row.fields, source: row.source,
    createdAt: row.createdAt.toISOString(), queuedAt: row.queuedAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(), reserved: false, lastObservation: row.observation ?? undefined,
    ...(staff ? { customerId: row.customerId } : { orderId: row.orderId ?? undefined }) };
}
function intentReceipt(row: WaitRow) {
  return { intentId: row.id, revision: row.revision, status: row.status, expiresAt: row.expiresAt.toISOString(), reserved: false as const };
}
// 意向自身的订单号和未补齐的原选择都阻止新办理。此处不核成交证明或当前订单读权，
// 缺选择、缺收据、订单不可见或后来撤单均不能释放原资格；只沿原号核对关联。
export const waitOrderBound = sql`(i."orderId" IS NOT NULL OR EXISTS (SELECT 1 FROM rental_waitlist_selections linked
  WHERE linked."tenantId"=i."tenantId" AND linked."workspaceId"=i."workspaceId" AND linked."intentId"=i.id
    AND ${waitSelectionBound}))`;
// 机会 p 只认原任务 l。外键保证同一空间，不足以证明渠道、业务事件和去重键也属于这次机会。
export const waitNoticeSource = sql`l."tenantId"=p."tenantId" AND l."workspaceId"=p."workspaceId" AND l.id=p."logId"
  AND l."businessObjectType"='waitlist' AND l."businessObjectId"=p.id AND l."eventCode"='waitlist.available'
  AND l.channel='sms' AND l."idempotencyKey"=l."eventCode"||':'||p.id`;
// 观察外键只保证同空间；预览必须来自本修订、本客户、同一供给的实际查货，入队后只认原确认人复查。
export const waitNoticeObservation = sql`o."tenantId"=p."tenantId" AND o."workspaceId"=p."workspaceId" AND o.id=p."observationId"
  AND o."intentId"=p."intentId" AND o.revision=p.revision AND o."customerId"=p."customerId" AND o."demandKey"=p."demandKey"
  AND o."locationId"=p."locationId" AND o.source='preview' AND o.result->>'status'='available'
  AND o."observedAt">=p."observedAt" AND o."observedAt"<p."expiresAt"
  AND (p."logId" IS NULL OR (o."actorId"=p."approvedBy" AND p."approvedBy"=p."previewBy" AND p."batchId" IS NOT NULL))`;
export async function waitRow(tx: WaitTx, scope: WaitScope | WaitActor, id: string, write = false, expectedCustomer?: string) {
  // 个人读写一律在取锁前限定本人；代办请求的客户号只作额外收窄，不能替代委托和可见范围校验。
  const customerId = "client" in scope && scope.client ? scope.actorId : expectedCustomer;
  const [row] = await tx.$queryRaw<(WaitRow & { orderBound: boolean })[]>(sql`SELECT i.*,${waitOrderBound} AS "orderBound"
    FROM rental_waitlist_intents i WHERE i."tenantId"=${scope.tenantId} AND i."workspaceId"=${scope.workspaceId}
      AND i.id=${id} ${customerId !== undefined ? sql`AND i."customerId"=${customerId}` : sql``}
      ${write ? sql`FOR UPDATE OF i` : sql``}`);
  if (!row) throw new NotFoundException("候补不存在");
  return row;
}
export function waitRevisionSnapshot(row: WaitRow) {
  // 修订记录办理时刻的状态。即使落历史前跨过截止，原号也必须能核对到同一修订。
  return { ...viewIntent(row, false, row.updatedAt), places: waitLocations(row.fields.demand), items: waitItems(row.fields.demand) };
}
type RevisionEvent = { source: "personal" | "delegated" | "system";
  action: string; actorId: string; operationId: string; delegationId?: string; reason?: string };
export function saveRevision(tx: WaitTx, row: WaitRow, event: RevisionEvent) {
  return saveWaitRevisions(tx, [{ row, event }]);
}
export async function saveWaitRevisions(tx: WaitTx, entries: readonly { row: WaitRow; event: RevisionEvent }[]) {
  if (!entries.length) return;
  const values = entries.map(({ row, event }) => sql`(${row.tenantId},${row.workspaceId},${row.id},${row.revision},
    ${event.actorId},${event.source},${event.delegationId ?? null},${event.operationId},${event.action},${event.reason ?? null},
    ${postgresUtc(row.updatedAt)},CAST(${JSON.stringify(waitRevisionSnapshot(row))} AS JSONB))`);
  // 排队后撤回同意也要在同一修订立即关闭未派发的机会。原通知任务留给派发者收尾，
  // 一旦已开始运输，就只能沿原任务核实受理/送达，不能用撤回覆盖运输事实。
  await tx.$executeRaw(sql`WITH saved AS (
      INSERT INTO rental_waitlist_revisions ("tenantId","workspaceId","intentId",revision,"actorId",source,
        "delegationId","operationId",action,reason,"occurredAt",snapshot) VALUES ${join(values)}
      RETURNING "tenantId","workspaceId","intentId",revision,"occurredAt",action,snapshot)
    UPDATE rental_waitlist_opportunities p SET reason=CASE WHEN p."expiresAt"<=s."occurredAt" THEN 'opportunity_expired'
      WHEN s.action='revise' AND s.snapshot#>>'{fields,consent,sms}' IS DISTINCT FROM 'true' THEN 'not_consented'
      ELSE 'intent_changed' END, "previewKey"=CASE WHEN p."logId" IS NOT NULL THEN p."previewKey" END
    FROM saved s WHERE p."tenantId"=s."tenantId" AND p."workspaceId"=s."workspaceId" AND p."intentId"=s."intentId"
      AND p.revision<s.revision AND p."dispatchedAt" IS NULL AND p.reason IS NULL`);
}
export async function expireWait(tx: WaitTx, row: WaitRow) {
  if (row.orderId !== null || row.status === "expired" || effectiveStatus(row) !== "expired") return;
  const [expired] = await tx.$queryRaw<WaitRow[]>(sql`UPDATE rental_waitlist_intents i SET status='expired',"activeKey"=NULL,
    revision=revision+1,"updatedAt"="expiresAt" WHERE "tenantId"=${row.tenantId} AND "workspaceId"=${row.workspaceId}
    AND id=${row.id} AND revision=${row.revision} AND status IN ('active','paused') AND NOT ${waitOrderBound} RETURNING i.*`);
  if (expired) await saveRevision(tx, expired, { source: "system", actorId: "waitlist.expiry", action: "expire", operationId: row.id });
}
interface Recorded extends WaitScope {
  actorId: string; customerId?: string; locations: string[]; delegationId?: string; requestHash: string; receipt: WaitlistReceipt | WaitlistRejection;
  opened?: { opportunityId: string; logId: string };
}
function rejected(receipt: WaitlistRejection) {
  return new UnprocessableEntityException({ ...receipt, message: receipt.action === "quote"
    ? "本次报价未成立，请回原清单重新查货并确认" : "本次建单未成立，请回原清单核对库存和报价" });
}
export class WaitStore {
  constructor(readonly access: WaitAuthority, private readonly actions: RentalIdempotentActionService<WaitTx>) {}
  /** 本人号在候补各动作间共用。候补收据缺失时，原交易侧的同号依据仍阻止其被另一动作占用。 */
  private async assertNoTrade(tx: WaitTx, actor: WaitActor, operationId: string) {
    if (actor.client && await waitTradeStarted(tx, actor, operationId))
      throw new ConflictException("原交易关联待核对，请查询原操作");
  }
  async original(tx: WaitTx, actor: WaitActor, operationId: string, request?: unknown): Promise<WaitlistOriginal> {
    // 区分原号未见、已有收据但缺证及已核定的明确拒绝。缺证的读请求只能待核，写请求不能落入新建分支。
    const original = await this.actions.readReceipt({ tenantId: actor.tenantId, action: "waitlist.command", key: waitKey(actor, operationId), orderId: null,
      replay: async value => ({ record: await this.verify(tx, actor, operationId, value, request) }) }, tx);
    if (original) {
      const { record } = original;
      if (!record) {
        if (request !== undefined) throw new ConflictException("原候补收据待核对，禁止重新执行");
        return { state: "unknown", operationId, retryable: false };
      }
      if (request !== undefined && record.receipt.state === "rejected") throw rejected(record.receipt);
      return record.receipt;
    }
    // 只有原报价、实际消费和建单收据共同证明时才回读结果；GET 不修复投影或再次下单。
    const proof = actor.client && await waitOrderProof(tx, actor, actor.actorId, operationId, request);
    if (proof) return proof.observedReceipt;
    if (request !== undefined) await this.assertNoTrade(tx, actor, operationId);
    return { state: "unknown", operationId, retryable: false };
  }
  private async verify(tx: WaitTx, actor: WaitActor, operationId: string, value: unknown, request?: unknown) {
    const record = value as Recorded | undefined;
    if (!record || record.tenantId !== actor.tenantId || record.workspaceId !== actor.workspaceId || record.actorId !== actor.actorId
      || !record.receipt || record.receipt.operationId !== operationId || !Array.isArray(record.locations)
      || record.locations.some(id => typeof id !== "string" || !id) || !/^[a-f0-9]{64}$/u.test(record.requestHash)) return undefined;
    // 原通用读口只把 response 交给 replay，不能拿投影内的摘要自证原账成功。
    const saved = await tx.rentalOrderIdempotencyRecord.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
      action: "waitlist.command", idempotencyKey: waitKey(actor, operationId), orderId: null, status: "succeeded", requestHash: record.requestHash },
      select: { id: true } });
    if (!saved) return undefined;
    if (request !== undefined && record.requestHash !== hash(request)) throw new ConflictException("原候补操作已绑定其他请求");
    assertPlaces(actor, record.locations);
    if (record.receipt.state === "rejected") {
      const { action, reason, retryable } = record.receipt;
      if (!actor.client || actor.actorId !== record.customerId || retryable !== false
        || !(action === "quote" && reason === "selection_changed" || action === "order" && reason === "order_not_accepted")
        || await waitTradeStarted(tx, actor, operationId)) return undefined;
      return record;
    }
    if (record.receipt.state !== "committed" || !record.locations.length) return undefined;
    const { action } = record.receipt;
    if (!["register", "revise", "pause", "resume", "cancel", "delegate", "revoke", "notify", "open", "quote", "order"].includes(action)) return undefined;
    if (["register", "revise", "pause", "resume", "cancel"].includes(action)) {
      const { intentId, revision, status, expiresAt, reserved, duplicate } = record.receipt;
      if (!intentId || !revision || !status || !record.customerId || (duplicate && action !== "register")) return undefined;
      // 等价登记仅复用已有修订，不会为第二个操作号另写修订。旧格式收据没有截止字段，仍按原字节回放。
      const [history] = await tx.$queryRaw<{ expiresAt: string }[]>(sql`SELECT snapshot->>'expiresAt' AS "expiresAt"
        FROM rental_waitlist_revisions WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
          AND "intentId"=${intentId} AND revision=${revision} AND snapshot->>'status'=${status}
          AND snapshot->'places'=CAST(${JSON.stringify(record.locations)} AS JSONB)
          ${duplicate ? sql`` : sql`AND "operationId"=${operationId} AND "actorId"=${actor.actorId} AND action=${action}
            AND source=${actor.client ? "personal" : "delegated"} AND "delegationId" IS NOT DISTINCT FROM ${record.delegationId ?? null}::text`}`);
      if (!history || (expiresAt !== undefined || reserved !== undefined) && (history.expiresAt !== expiresAt || reserved !== false)) return undefined;
    }
    if (action === "notify") {
      if (actor.client || !record.receipt.batchId || !record.receipt.opportunities) return undefined;
      waitActor(undefined, WAITLIST_NOTIFY);
    } else if (!actor.client) {
      // 仅下列受托动作可沿原委托回读。下方 delegate 在同一事务内复核岗位、客户和委托。
      if (!record.customerId || !record.delegationId || !record.receipt.intentId
        || !["register", "revise", "pause", "resume", "cancel"].includes(action)) return undefined;
    } else if (record.customerId !== actor.actorId) return undefined;
    if (action === "delegate" || action === "revoke") {
      if (!record.receipt.delegationId || record.locations.length !== 1) return undefined;
      // 回读本人原授权不续期。后续到期或撤销不抹去授权事实，撤销收据须能核到撤销时间。
      const [grant] = await tx.$queryRaw<{ revokedAt: Date | null }[]>(sql`SELECT "revokedAt" FROM rental_waitlist_delegations
        WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "customerId"=${actor.actorId}
          AND id=${record.receipt.delegationId} AND "locationId"=${record.locations[0]}`);
      if (!grant || action === "revoke" && !grant.revokedAt) return undefined;
    }
    // 新收据在内部保留原消息引用，不向客户透出通知任务号。旧收据仍只回放原有意向定位。
    if (action === "open" && !record.receipt.intentId) return undefined;
    if (action === "open" && record.opened !== undefined) {
      if (!record.receipt.intentId || !record.opened?.opportunityId || !record.opened.logId) return undefined;
      const [opened] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT p.id FROM rental_waitlist_opportunities p
        JOIN rental_notification_logs l ON ${waitNoticeSource}
        JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId} AND p."customerId"=${actor.actorId}
          AND p."intentId"=${record.receipt.intentId} AND p.id=${record.opened.opportunityId} AND l.id=${record.opened.logId}
          AND p."dispatchedAt" IS NOT NULL AND p."openedAt" IS NOT NULL`);
      if (!opened) return undefined;
    }
    let orderReceipt: WaitlistReceipt | undefined;
    if (record.receipt.action === "order" || record.receipt.action === "quote") {
      if (!actor.client || actor.actorId !== record.customerId) return undefined;
      if (record.receipt.action === "order") {
        const original = await waitOrderProof(tx, actor, actor.actorId, operationId, request);
        if (!original || hash(original.receipt) !== hash(record.receipt)) return undefined;
        orderReceipt = original.observedReceipt;
      } else {
        if (!record.receipt.quote || !await waitQuoteProof(tx, actor, record.receipt, record.receipt.quote)) return undefined;
      }
    }
    if (record.customerId) {
      await this.access.delegate(tx, actor, record.customerId, record.locations, record.delegationId ? {
        customerId: record.customerId, delegationId: record.delegationId } : undefined);
      if (record.receipt.intentId) {
        const row = await waitRow(tx, actor, record.receipt.intentId);
        const currentPlaces = waitLocations(row.fields.demand);
        // 原委托只覆盖一个地点。即便员工仍有跨店查看权，也不能用旧委托跟随已改店的需求。
        if (!actor.client && (currentPlaces.length !== 1 || currentPlaces[0] !== record.locations[0]))
          throw new ForbiddenException("候补已超出原委托地点");
        await this.access.visible(tx, actor, row.customerId, currentPlaces);
        if (row.customerId !== record.customerId || row.revision < (record.receipt.revision ?? 1) - (record.receipt.action === "order" ? 1 : 0)) return undefined;
        if (record.receipt.action === "order" && row.orderId && row.orderId !== record.receipt.orderId) return undefined;
      }
    }
    return orderReceipt ? { ...record, receipt: orderReceipt } : record;
  }
  async command(tx: WaitTx, actor: WaitActor, operationId: string, request: { action: string; input: unknown }, run: () => Promise<{
    receipt: WaitlistReceipt; locations: string[]; customerId?: string; delegationId?: string; opened?: Recorded["opened"] }>) {
    const key = waitKey(actor, operationId);
    const { result } = await this.actions.executeInTransaction<Recorded>({ tenantId: actor.tenantId, action: "waitlist.command", key,
      fallbackKey: key, request, replay: value => this.verify(tx, actor, operationId, value, request), run: async () => {
        // 原报价和建单在自己的事务里已先落本次交易依据，不能把该依据误判为旧号。
        if (request.action !== "quote" && request.action !== "order") await this.assertNoTrade(tx, actor, operationId);
        const value = await run();
        return { tenantId: actor.tenantId, workspaceId: actor.workspaceId, actorId: actor.actorId, requestHash: hash(request), ...value };
      } }, tx);
    // 同一原号已被明确拒绝时，本次并行到达的报价/订单必须连同原交易一起回滚。
    if (result.receipt.state === "rejected") throw rejected(result.receipt);
    return result.receipt;
  }
  /** 仅处理原交易返回的业务拒绝。先退出原事务，再取与提交相同的本人排他锁；同号成功优先，
   * 有部分交易依据时只待核。封存后，迟到参加者不能再用这个键提交。超时、撤权及底层故障不走此路径。 */
  async tradeRejected(actor: WaitActor, request: { action: "quote"; input: WaitlistQuoteInput } | { action: "order"; input: WaitlistOrderInput },
    error: unknown, afterOrderRejected?: () => Promise<void>): Promise<WaitlistReceipt> {
    if (!actor.client || !(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
    const { tenantId, workspaceId, actorId } = actor, { operationId } = request.input, key = waitKey(actor, operationId);
    const receipt = await this.access.run(actor, async tx => {
      const existing = await this.original(tx, actor, operationId, request);
      if (existing.state !== "unknown") return existing;
      const { result } = await this.actions.executeInTransaction<Recorded>({ tenantId, action: "waitlist.command", key,
        fallbackKey: key, request, replay: value => this.verify(tx, actor, operationId, value, request),
        run: async () => ({ tenantId, workspaceId, actorId, customerId: actorId, locations: [], requestHash: hash(request),
          receipt: { state: "rejected", operationId, action: request.action, retryable: false,
            reason: request.action === "quote" ? "selection_changed" : "order_not_accepted" } }) }, tx);
      return result.receipt;
    });
    if (receipt.state === "rejected") {
      // 到这里原拒绝已独立提交。只有首次封存的原建单才可再查一次供给，不能在持锁事务中查货。
      if (receipt.action === "order" && afterOrderRejected) await afterOrderRejected();
      throw rejected(receipt);
    }
    return receipt;
  }
  async change(actor: WaitActor, input: WaitlistRegister | WaitlistRevise | WaitlistControl, grant?: WaitlistDelegated) {
    const customerId = actor.client ? actor.actorId : grant?.customerId;
    if (!customerId) throw new ForbiddenException("须指定本人授权的代办客户");
    const { tenantId, workspaceId, actorId } = actor, { operationId, reason } = input;
    const source = actor.client ? "personal" : "delegated";
    const action = "action" in input ? input.action : "intentId" in input ? "revise" : "register";
    return this.access.run(actor, tx => this.command(tx, actor, operationId, { action, input }, async () => {
      // 员工不能凭请求中的客户号先锁他人主档。先核委托，取客户锁和意向锁后仍核当前范围及修订。
      if (!actor.client) {
        const sourceRow = "intentId" in input ? await waitRow(tx, actor, input.intentId, false, customerId) : undefined;
        const terms = sourceRow?.fields ?? ("fields" in input ? input.fields : undefined);
        if (!terms) throw new NotFoundException("候补不存在");
        await this.access.delegate(tx, actor, customerId, waitLocations(terms.demand), grant);
      }
      // 空队列也有稳定互斥点；不同设备或不同员工同刻登记，按客户串行判断有效重复。
      await tx.$queryRaw(sql`SELECT id FROM customer_profiles WHERE "tenantId"=${tenantId} AND id=${customerId} FOR UPDATE`);
      const prev = "intentId" in input ? await waitRow(tx, actor, input.intentId, true, customerId) : undefined;
      if (prev && "intentId" in input) {
        if (prev.customerId !== customerId) throw new NotFoundException("候补不存在");
        await this.access.delegate(tx, actor, customerId, waitLocations(prev.fields.demand), grant);
        if (prev.orderBound || prev.orderId !== null) throw new ConflictException("原建单已绑定，请先查看原操作结果");
        if (prev.revision !== input.expectedRevision || !["active", "paused"].includes(effectiveStatus(prev))
          || action === "resume" && prev.status !== "paused" || action === "pause" && prev.status !== "active")
          throw new ConflictException("原候补状态或修订已变化");
      }
      const fields = "fields" in input ? structuredClone(input.fields) : prev!.fields;
      const demand = fields.demand, demandKey = waitDemandKey(demand), locations = waitLocations(demand);
      const changed = prev?.demandKey !== demandKey;
      let contactHash = prev?.contactHash ?? null;
      // 本人只撤回同意，不以原商品仍在售、地址仍有效或短信渠道仍在线为前提。
      const sameTerms = !!prev && action === "revise" && hash(prev.fields.demand) === hash(demand) && prev.fields.expiresAt === fields.expiresAt;
      const withdrawOnly = actor.client && sameTerms && prev?.fields.consent?.sms && !fields.consent?.sms;
      // 已提交原号由 command 先行核回；这里只约束新登记、需求/联系修订和重新排队。
      // 本人保留原需求只撤回同意、暂停和取消不重新要求旧需求仍可报价；改正后的新需求仍须逐项通过。
      if (!withdrawOnly && ("fields" in input || action === "resume")) assertWaitServiceLines(demand);
      if (withdrawOnly) contactHash = null;
      else if ("fields" in input || action === "resume") {
        const contact = await this.access.demand(tx, actor, customerId, demand, grant);
        if (!actor.client && "fields" in input && fields.consent?.sms) throw new ForbiddenException("代办员工不能代客户同意提醒");
        if ("fields" in input) {
          if (!actor.client && !changed) fields.consent = prev?.fields.consent;
          if (actor.client || changed) {
            if (!fields.consent?.sms) contactHash = null;
            else if (contact.phone) contactHash = this.access.contactKey(actor, customerId, contact.phone);
            else throw new ConflictException("请先核对本人联系方式，或关闭到货短信后再登记");
          }
        }
      }
      const days = changed ? (await readWaitPolicy(tx, actor)).retentionDays : undefined;
      const evidence = { customerId, locations, ...(grant ? { delegationId: grant.delegationId } : {}) };
      const [duplicate] = changed ? await tx.$queryRaw<(WaitRow & { orderBound: boolean })[]>(sql`SELECT i.*,${waitOrderBound} AS "orderBound"
        FROM rental_waitlist_intents i WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
          AND i."customerId"=${customerId} AND i."activeKey"=${demandKey} FOR UPDATE OF i`) : [];
      // 经营设置和等价需求行都可能等待锁。重新排队要取锁后的时刻，不能把等待期间已到期的旧清单改期复活。
      const now = new Date();
      if (prev && prev.expiresAt <= now) throw new ConflictException("原候补已到期，请重新登记");
      const lifetime = days ? now.getTime() + days * 86400000 : Infinity;
      const expiresAt = new Date(Math.min(waitDeadline(fields).getTime(), changed ? lifetime : prev!.expiresAt.getTime()));
      if (expiresAt <= now) throw new BadRequestException("已超过最晚可办理时间");
      if (duplicate?.orderBound) throw new ConflictException("相同需求的原建单关联待核对");
      if (duplicate && effectiveStatus(duplicate, now) !== "expired") {
        if (prev) throw new ConflictException("已有相同有效候补，请核对原清单");
        return { ...evidence, receipt: { state: "committed", operationId, action, ...intentReceipt(duplicate), duplicate: true } };
      }
      if (duplicate) await expireWait(tx, duplicate);
      const status = action === "cancel" ? "cancelled" : action === "pause" ? "paused" : action === "resume" ? "active" : prev?.status ?? "active";
      const queuedAt = !prev || changed || action === "resume" ? now : prev.queuedAt;
      const places = JSON.stringify(locations), items = JSON.stringify(waitItems(demand));
      const startAt = new Date(demand.earliestStartAt ?? demand.startAt);
      const endAt = new Date(Date.parse(demand.endAt) + Date.parse(demand.latestStartAt ?? demand.startAt) - Date.parse(demand.startAt));
      // 只改联系偏好时保留原时点的缺件摘要，不继承候选或派发许可。换行号也须重查，不能串用旧行的说明。
      const [row] = prev ? await tx.$queryRaw<WaitRow[]>(sql`UPDATE rental_waitlist_intents SET status=${status},revision=revision+1,
        "updatedAt"=${postgresUtc(now)},"queuedAt"=${postgresUtc(queuedAt)},"expiresAt"=${postgresUtc(expiresAt)},"demandKey"=${demandKey},"activeKey"=${status === "cancelled" ? null : demandKey},
        fields=CAST(${JSON.stringify(fields)} AS JSONB),"contactHash"=${contactHash},"locationId"=${demand.fulfillmentLocationId},
        places=CAST(${places} AS JSONB),items=CAST(${items} AS JSONB),"startAt"=${postgresUtc(startAt)},"endAt"=${postgresUtc(endAt)},
        available=CASE WHEN ${changed} THEN FALSE ELSE available END,observation=CASE WHEN ${sameTerms} THEN observation END,
        "checkedAt"=NULL,"sweptAt"=NULL
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${prev.id} AND revision=${prev.revision} RETURNING *`)
        : await tx.$queryRaw<WaitRow[]>(sql`INSERT INTO rental_waitlist_intents
          ("tenantId","workspaceId",id,"customerId","locationId","demandKey","activeKey",revision,status,source,"createdAt","updatedAt","queuedAt","expiresAt",fields,"contactHash",places,items,"startAt","endAt")
          VALUES (${tenantId},${workspaceId},${randomUUID()},${customerId},${demand.fulfillmentLocationId},${demandKey},${demandKey},1,'active',${source},
            ${postgresUtc(now)},${postgresUtc(now)},${postgresUtc(now)},${postgresUtc(expiresAt)},CAST(${JSON.stringify(fields)} AS JSONB),${contactHash},CAST(${places} AS JSONB),CAST(${items} AS JSONB),${postgresUtc(startAt)},${postgresUtc(endAt)}) RETURNING *`);
      if (!row) throw new ConflictException("候补修订已变化");
      await saveRevision(tx, row, { source, action, actorId, operationId, reason, delegationId: grant?.delegationId });
      await this.access.delegate(tx, actor, customerId, locations, grant);
      return { ...evidence, receipt: { state: "committed", action, operationId, ...intentReceipt(row) } };
    }));
  }
  async grants(actor: WaitActor, { page = 1, pageSize = 20 }: WaitlistPaging = {}): Promise<WaitlistDelegation[]> {
    if (!actor.client) throw new ForbiddenException();
    return this.access.run(actor, async tx => {
      const rows = await tx.$queryRaw<{id: string; employeeId: string; locationId: string; expiresAt: Date; revokedAt: Date | null}[]>(sql`
        SELECT id,"employeeId","locationId","expiresAt","revokedAt" FROM rental_waitlist_delegations
        WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "customerId"=${actor.actorId}
        ORDER BY ("revokedAt" IS NULL AND "expiresAt">(CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC')) DESC,"createdAt" DESC,id
        LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`);
      return rows.map(g => ({ delegationId: g.id, employeeId: g.employeeId, locationId: g.locationId, expiresAt: g.expiresAt.toISOString(),
        state: g.revokedAt ? "revoked" : g.expiresAt <= new Date() ? "expired" : "active" }));
    });
  }
  grant(actor: WaitActor, input: WaitlistDelegate | (WaitlistCommand & { delegationId: string })) {
    if (!actor.client) throw new ForbiddenException();
    const { tenantId, workspaceId, actorId: customerId } = actor, { operationId } = input;
    const action = "delegationId" in input ? "revoke" : "delegate";
    return this.access.run(actor, tx => this.command(tx, actor, operationId, { action, input }, async () => {
      if ("delegationId" in input) {
        const [row] = await tx.$queryRaw<{ locationId: string }[]>(sql`UPDATE rental_waitlist_delegations
          SET "revokedAt"=COALESCE("revokedAt",(clock_timestamp() AT TIME ZONE 'UTC')) WHERE "tenantId"=${tenantId}
          AND "workspaceId"=${workspaceId} AND "customerId"=${customerId} AND id=${input.delegationId} RETURNING "locationId"`);
        if (!row) throw new NotFoundException("委托不存在");
        return { customerId, locations: [row.locationId], receipt: { state: "committed", operationId, action, delegationId: input.delegationId } };
      }
      const { employeeId, locationId } = input, expires = new Date(input.expiresAt), now = new Date(), delegationId = randomUUID();
      if (expires <= now || expires.getTime() - now.getTime() > 30 * 86400000) throw new BadRequestException("请选择未来30天内的委托截止");
      if (!await tx.workspaceMember.findFirst({ where: { tenantId, workspaceId, userId: employeeId, isActive: true, user: { isActive: true, isSaasAdmin: false } } })
        || !await tx.rentalFulfillmentLocation.findFirst({ where: { tenantId, workspaceId, id: locationId, status: "enabled" } }))
        throw new NotFoundException("受托员工或地点不可用");
      await tx.$executeRaw(sql`INSERT INTO rental_waitlist_delegations (id,"tenantId","workspaceId","customerId","employeeId","locationId","createdAt","expiresAt")
        VALUES (${delegationId},${tenantId},${workspaceId},${customerId},${employeeId},${locationId},${postgresUtc(now)},${postgresUtc(expires)})`);
      return { customerId, locations: [locationId], receipt: { state: "committed", operationId, action, delegationId } };
    }));
  }
}
