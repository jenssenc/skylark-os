/** 只登记已发生的客户沟通和本人答复责任。到期、转交或待办完成都不能替代实际答复与客户问题的解决。 */
import { randomUUID } from "node:crypto";
import { coreObjectKey, type CorePrincipal } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CrmMatterBusinessCandidatesSchema, CrmMatterBusinessOptionsSchema, CrmMatterBusinessQuerySchema,
  CrmMatterBusinessEvidenceSchema, type CrmMatterBusinessCandidates, type CrmMatterBusinessObservation,
  type CrmMatterBusinessRecord, type CrmMatterBusinessSource } from "./customer-matter-business-contracts";
import { crmMatterBusinessContext, crmMatterBusinessFingerprint, observeCrmMatterBusiness, validateCrmMatterBusinessProof } from "./customer-matter-business";
import { acceptCrmMatterContinuation, verifyCrmMatterContinuation } from "./customer-matter-continuation";
import { verifyCrmMatterFulfillment, verifyCrmMatterProgress } from "./customer-matter-fulfillment";
import { checkCrmMatterTaskReviews, verifyCrmMatterTaskReviews } from "./customer-matter-task-review";
import { releaseCrmMatterWaiting, restoreCrmMatterWaiting, verifyCrmMatterWaiting } from "./customer-matter-waiting";
import { confirmCrmMatterReply, readCrmMatterReply } from "./customer-matter-reply-confirmation";
import { CrmMatterTaskEvidenceQuerySchema, CrmMatterTaskEvidenceSchema, type CrmMatterTaskObservation } from "./customer-matter-contracts";
import { CrmError, CrmIdSchema } from "./contracts";
import { ChangeCrmMatterSchema, CreateCrmMattersSchema, CrmMatterHistoryQuerySchema, CrmMatterPageSchema,
  CrmPromiseInboxQuerySchema, CrmPromiseInboxPageSchema, CrmLeadPromiseInboxPageSchema, type CrmLeadPromiseInboxRow, type CrmPromiseInboxQuery, type CrmPromiseInboxRow,
  CrmMatterQuerySchema, CrmMatterReceiptSchema, CrmMatterSchema, CrmMatterScopeSchema, type ChangeCrmMatter,
  type CrmMatter, type CrmMatterDestination, type CrmMatterQuery, type CrmMatterReceipt, type CrmMatterScope, type CrmMatterSummary, type CrmMatterTask,
  crmMatterReferences, crmMatterRequestPending, crmMatterCommitmentPending, type CrmMatterContinuation, CrmMatterReplyEvidenceQuerySchema, CrmMatterReplyEvidenceSchema,
  CrmMatterRequestObservationSchema, CrmMatterRequestEvidenceQuerySchema, CrmMatterRequestEvidenceSchema,
  type CrmMatterRequestFollowup, type CrmMatterRequestObservation,
  type CrmMatterReply, type CrmMatterReplyEvidence, type CrmMatterVersion, type CrmMatterActivity } from "./customer-matter-contracts";

export type CrmMatterRequest = { principal: CorePrincipal; scope: CrmMatterScope; action: "read" | "update"; purpose: "original_receipt" | "business" };
/** 宿主按当前主体与双方对象权读取原岗位请求，同一原事务保留来源版本与授权复验。不得派发、受理或代办。 */
export type CrmMatterRequestReader<Tx> = (tx: Tx, request: Pick<CrmMatterRequest, "principal" | "scope"> & {
  source: CrmMatterRequestFollowup["source"]
}) => Promise<CrmMatterRequestObservation>;
export interface CrmMatterUnit {
  parentRevision: number; archived: boolean;
  replyConfirmationsAvailable?: boolean;
  waitingDispositionsAvailable?: boolean;
  taskClosureAvailable?: boolean;
  commitmentEvidenceAvailable?: boolean;
  messageEvidence?(reply: CrmMatterReply): Promise<import("./customer-matter-contracts").CrmMatterMessageProof | undefined>;
  businessLinksAvailable?: boolean;
  continuationsAvailable?: boolean;
  businessOptions?(row: CrmMatter): Promise<CrmMatterBusinessCandidates>;
  observeBusiness?(row: CrmMatter, source: CrmMatterBusinessSource): Promise<CrmMatterBusinessObservation>;
  businessLink?(matterId: string, linkId: string): Promise<CrmMatterBusinessRecord | undefined>;
  saveBusinessLink?(record: CrmMatterBusinessRecord): Promise<void>;
  read(id: string): Promise<CrmMatter | undefined>;
  list(query: CrmMatterQuery): Promise<CrmMatter[]>;
  summary(asOf: string): Promise<CrmMatterSummary>;
  history(id: string, before: number | undefined, limit: number): Promise<CrmMatterVersion[]>;
  checkTasks(references: readonly CrmMatterTask[], mode?: "link" | "review"): Promise<CrmMatterTaskObservation[]>;
  checkActivity(reference: CrmMatterActivity, occurredAt: string, channel?: CrmMatter["source"]["channel"]): Promise<void>;
  observeRequest?(reference: CrmMatterRequestFollowup): Promise<CrmMatterRequestObservation>;
  write(version: CrmMatterVersion): Promise<void>;
  locate(receipt: CrmMatterReceipt): Promise<{ destination?: CrmMatterDestination } | undefined>;
  original(operationId: string): Promise<{ receipt: CrmMatterReceipt; fingerprint: string } | undefined>;
  save(receipt: CrmMatterReceipt, fingerprint: string): Promise<void>;
}
export interface CrmMatterExecution {
  promises(principal: CorePrincipal, query: CrmPromiseInboxQuery, asOf: string, objectType: CrmMatterScope["objectType"]): Promise<(CrmPromiseInboxRow | CrmLeadPromiseInboxRow)[]>;
  run<T>(request: CrmMatterRequest, work: (unit: CrmMatterUnit) => Promise<T>): Promise<T>;
}

export function crmMatterDeadlines(value: CrmMatter) {
  const promiseAt = value.state === "open" && crmMatterCommitmentPending(value.commitment) ? value.commitment!.dueAt : null;
  if (value.state === "resolved") return { nextAt: null, promiseAt };
  const nextAt = [value.checkAt, ...(promiseAt ? [promiseAt] : []),
    ...(value.requests ?? []).filter(crmMatterRequestPending).map(item => item.dueAt)].sort()[0];
  return { nextAt, promiseAt };
}
function requireRevision(current: number, expected: number) {
  if (current !== expected) throw new CrmError("revision_conflict", "事项或主关联已变化，请重新读取后核对");
}
function recorded(at: string, now: string, earliest?: string) {
  if (at > now || earliest && at < earliest) throw new CrmError("state_conflict", "实际发生时间不能晚于现在或早于原沟通");
}
function promised(input: Extract<ChangeCrmMatter, { action: "promise" }>["commitment"], userId: string, at: string, revision: number) {
  return { ...input, revision, originalDueAt: input.dueAt, originalTimeZone: input.timeZone, madeBy: userId, recordedAt: at };
}
function advance(current: CrmMatter, change: ChangeCrmMatter, by: string, now: string): CrmMatter {
  requireRevision(current.revision, change.expectedRevision);
  if (current.revision >= Number.MAX_SAFE_INTEGER || !["release_marketing", "business_unlink"].includes(change.action) && (current.state === "resolved") !== (change.action === "reopen"))
    throw new CrmError("state_conflict", "当前事项不接受这项更改");
  const next: CrmMatter = { ...current, revision: current.revision + 1, updatedAt: now };
  const active = crmMatterCommitmentPending(current.commitment) ? current.commitment : undefined;
  switch (change.action) {
    case "business_link": {
      const previous = change.replaces && current.businessLinks?.find(link => link.id === change.replaces && !link.released);
      if (change.replaces && !previous || (current.businessLinks?.length ?? 0) >= 100)
        throw new CrmError("state_conflict", "请核对待更正的原关联或缩小本事项关联范围");
      next.businessLinks = [...(current.businessLinks ?? []).map(link => link.id !== change.replaces ? link : { ...link,
        released: { by, at: now, reason: change.reason, replacementId: change.operationId } }),
        { id: change.operationId, recordedBy: by, recordedAt: now, reason: change.reason }];
      break;
    }
    case "business_unlink":
      if (!current.businessLinks?.some(link => link.id === change.linkId && !link.released))
        throw new CrmError("revision_conflict", "原项目关联已变化，请重新核对");
      next.businessLinks = current.businessLinks.map(link => link.id !== change.linkId ? link : { ...link,
        released: { by, at: now, reason: change.reason } });
      break;
    case "reply":
      recorded(change.reply.at, now, current.source.occurredAt);
      if (change.reply.outreach && change.reply.channel !== "message") throw new CrmError("state_conflict", "原邮件只能用于消息答复核对");
      next.lastReply = { ...change.reply, id: change.operationId, revision: next.revision, recordedBy: by, recordedAt: now };
      break;
    case "reply_confirmation":
      // 选中的答复可能早于 lastReply，须在原事务读历史并单独留确认，不能覆盖当前最新答复。
      break;
    case "request_link": {
      if (current.requests?.some(item => coreObjectKey(item.source) === coreObjectKey(change.request.source)))
        throw new CrmError("state_conflict", "本事项已关联该原请求，请继续核对原记录");
      next.requests = [...(current.requests ?? []), { ...change.request, id: change.operationId, recordedBy: by, recordedAt: now }];
      break;
    }
    case "request_release":
    case "request_result": {
      const item = current.requests?.find(item => item.id === change.requestId);
      if (!item || item.disposition && !(change.action === "request_result" && item.disposition.kind === "transferred" && !item.disposition.result))
        throw new CrmError("revision_conflict", "原请求跟进已变化，请核对当前记录");
      if (change.action === "request_release") {
        if (item.requiredResult && change.disposition === "independent") throw new CrmError("state_conflict", "本项要求原结果，须核原结果或客户撤回依据");
        recorded(change.at, now, current.source.occurredAt);
        next.requests = current.requests!.map(row => row.id !== item.id ? row : { ...row,
          disposition: { kind: change.disposition, by, at: change.at, reason: change.reason, activity: change.activity } });
      }
      break;
    }
    case "request_transfer":
      // 接收必须在原事务内同时核另一事项，不能仅靠客户端给出的编号释放追办。
      break;
    case "waiting_release":
      // 解除只在同一事务核过原活动或原请求处置后应用，不能由普通进度覆写。
      break;
    case "request_resume": {
      const item = current.requests?.find(item => item.id === change.requestId);
      if (!item?.disposition) throw new CrmError("revision_conflict", "本项仍在追办，请核对当前记录");
      next.requests = current.requests!.map(row => {
        if (row.id !== item.id) return row;
        const { disposition, ...rest } = row;
        return rest;
      });
      restoreCrmMatterWaiting(current, next, change.requestId);
      break;
    }
    case "promise":
      if (active) throw new CrmError("state_conflict", "尚有未处置的答复承诺，请先履行或核对改约依据");
      next.commitment = promised(change.commitment, by, now, next.revision);
      break;
    case "reschedule":
      if (!active || change.dueAt === active.dueAt) throw new CrmError("state_conflict", "请核对原承诺与双方约定的新期限");
      next.commitment = { ...active, dueAt: change.dueAt, timeZone: change.timeZone };
      break;
    case "settle":
      if (!active) throw new CrmError("state_conflict", "当前没有待处置的承诺");
      recorded(change.at, now, current.source.occurredAt);
      if (change.outcome !== "fulfilled" && change.fulfillment || change.outcome === "withdrawn" && !change.activity
        || change.outcome === "fulfilled" && change.activity)
        throw new CrmError("state_conflict", "请分别核对客户撤回、未履行与实际履约依据");
      next.commitment = { ...active, settlement: { by, at: change.at, outcome: change.outcome, evidence: change.evidence, activity: change.activity } };
      break;
    case "progress":
      next.checkAt = change.checkAt;
      // 只更新下次检查或补一条引用，不能顺带把其他未结责任消掉。
      if (change.clearBlocker) {
        const pending = current.requests?.find(crmMatterRequestPending);
        if (pending) throw new CrmError("state_conflict", "岗位请求 " + pending.id + "（" + pending.recipient + "）仍需追办，请逐项核原修订与依据");
        if (current.waitingFor?.length) throw new CrmError("state_conflict", "等待 " + current.waitingFor.join("、") + " 仍未逐项核实，不能整组解除");
        throw new CrmError("state_conflict", "请单独核原阻碍及解除依据，普通进度不能清除未清责任");
      } else {
        if (change.blocker) next.blocker = change.blocker;
        if (change.waitingFor) {
          const waiting = [...new Set([...(current.waitingFor ?? []), ...change.waitingFor])];
          if (waiting.length && !next.blocker || new Set(change.waitingFor).size !== change.waitingFor.length)
            throw new CrmError("state_conflict", "等待原因须有实际阻碍，且不能重复");
          next.waitingFor = waiting.length ? waiting : undefined;
        }
        // 补记某类等待或新的阻碍表示重新追办，其旧解除依据只在原历史和原收据留存。
        const retained = current.waitingDispositions?.filter(row => row.target === "blocker" ? !change.blocker : !change.waitingFor?.includes(row.target));
        next.waitingDispositions = retained?.length ? retained : undefined;
      }
      if (change.reference) {
        const item = change.reference, all = crmMatterReferences(current);
        const same = (row: typeof item) => row.kind === item.kind && row.reference === item.reference;
        if (all.some(row => same(row) && row.revision > item.revision))
          throw new CrmError("revision_conflict", "原引用已有更新版本");
        next.reference = item;
        next.otherReferences = all.filter(row => !same(row));
      }
      if (change.crmTask) {
        const task = change.crmTask;
        // 客户合并沿用待办号。重新选择同一待办只更新引用版本，其他待办与旧版证据仍保留。
        next.crmTasks = [...(current.crmTasks ?? []).filter(ref => ref.scope.objectType !== task.scope.objectType || ref.id !== task.id), task];
      }
      break;
    case "correct":
      next.request = change.request;
      next.expected = change.expected;
      // 旧调用省略期限时保留原值。客户期望变化独立留版，不改已经作出的答复承诺。
      if (change.requestedBy === null) delete next.requestedBy;
      else if (change.requestedBy !== undefined) next.requestedBy = change.requestedBy;
      break;
    case "pause_marketing":
      if (current.marketingPause && !current.marketingPause.released) throw new CrmError("state_conflict", "本事项已暂停营销，请核对原依据");
      next.marketingPause = { ...change.marketingPause, by, at: now };
      break;
    case "release_marketing":
      // 结案不等于获准营销，人工核定只解除本事项的限制。其他事项及联系点仍独立生效。
      if (!current.marketingPause || current.marketingPause.released || now < current.marketingPause.at)
        throw new CrmError("state_conflict", "请核对当前营销暂停及其生效时间");
      next.marketingPause = { ...current.marketingPause, released: { at: now, by, evidence: change.evidence } };
      break;
    case "resolve": {
      if (active) throw new CrmError("state_conflict", "对客承诺尚未处置，不能结案");
      const pending = current.requests?.find(crmMatterRequestPending);
      if (pending) throw new CrmError("state_conflict", "岗位请求 " + pending.id + "（" + pending.recipient + "，原修订 " + pending.source.revision + "）仍待追办或核必需原结果，不能结案");
      if (current.blocker || current.waitingFor?.length) throw new CrmError("state_conflict", "请先核对未结阻碍和后续去向" + (current.waitingFor?.length ? "：" + current.waitingFor.join("、") : ""));
      const refs = crmMatterReferences(current), reviews = change.references ?? [];
      const byReference = new Map(reviews.map(item => [item.kind + ":" + item.reference, item.revision]));
      if (byReference.size !== reviews.length || refs.length !== reviews.length
        || refs.some(item => byReference.get(item.kind + ":" + item.reference) !== item.revision))
        throw new CrmError("state_conflict", "请逐项核对原引用和修订。仍依赖原结果的事项不能结案");
      checkCrmMatterTaskReviews(current, change.taskReviews);
      recorded(change.at, now, current.commitment?.settlement?.at ?? current.source.occurredAt);
      next.state = "resolved";
      next.resolution = { by, at: change.at, evidence: change.evidence, references: change.references, taskReviews: change.taskReviews };
      break;
    }
    case "reopen":
      next.state = "open";
      delete next.resolution;
      next.checkAt = change.checkAt;
  }
  return CrmMatterSchema.parse(next);
}

export class CrmCustomerMatterService {
  constructor(private readonly execution: CrmMatterExecution, private readonly now: () => Date = () => new Date(),
    private readonly id: () => string = randomUUID,
    private readonly observeReply?: (principal: CorePrincipal, scope: CrmMatterScope, reply: CrmMatterReply) => Promise<Pick<CrmMatterReplyEvidence, "channelAccepted" | "delivered">>) {}

  private run<T>(principal: CorePrincipal, scope: CrmMatterScope, action: CrmMatterRequest["action"],
    work: (unit: CrmMatterUnit) => Promise<T>, purpose: CrmMatterRequest["purpose"] = "business") {
    if (principal.audience !== "operator") throw new CrmError("denied", "事项须由当前后台成员办理");
    return this.execution.run({ principal, scope: CrmMatterScopeSchema.parse(scope), action, purpose }, work);
  }
  async promises(principal: CorePrincipal, input: unknown) {
    return CrmPromiseInboxPageSchema.parse(await this.inbox(principal, input, "customer"));
  }
  async leadPromises(principal: CorePrincipal, input: unknown) {
    return CrmLeadPromiseInboxPageSchema.parse(await this.inbox(principal, input, "lead"));
  }
  private async inbox(principal: CorePrincipal, input: unknown, objectType: CrmMatterScope["objectType"]) {
    if (principal.audience !== "operator") throw new CrmError("denied", "仅后台本人可查待答复承诺");
    const query = CrmPromiseInboxQuerySchema.parse(input), asOf = this.now().toISOString();
    const found = await this.execution.promises(principal, query, asOf, objectType);
    const rows = found.slice(0, query.limit), last = rows.at(-1);
    return { asOf, rows, next: found.length > rows.length && last ? { dueAt: last.dueAt, id: last.id } : undefined };
  }
  record(principal: CorePrincipal, scope: CrmMatterScope, id: string) {
    return this.run(principal, scope, "read", async unit => {
      const row = await this.current(unit, id);
      return CrmMatterPageSchema.parse({ rows: [row], summary: await unit.summary(this.now().toISOString()),
        parentRevision: unit.parentRevision, archived: unit.archived });
    });
  }
  summary(principal: CorePrincipal, scope: CrmMatterScope) {
    return this.run(principal, scope, "read", unit => unit.summary(this.now().toISOString()));
  }
  async replyEvidence(principal: CorePrincipal, scope: CrmMatterScope, id: string, input: unknown) {
    const query = CrmMatterReplyEvidenceQuerySchema.parse(input);
    const read = () => this.run(principal, scope, "read", async unit => {
      const current = await this.current(unit, id);
      const row = current.revision === query.revision ? current
        : query.revision < current.revision && query.revision < Number.MAX_SAFE_INTEGER ? (await unit.history(id, query.revision + 1, 1))[0]?.matter : undefined;
      if (!row || row.revision !== query.revision)
        throw new CrmError("not_found", "未核到原答复修订");
      const selected = await readCrmMatterReply(unit, row, query.replyId, query.replyRevision);
      let fulfillment;
      try { fulfillment = await verifyCrmMatterProgress(unit, current, { kind: "progress", replyId: query.replyId, revision: selected.reply.revision }, this.now().toISOString()); }
      catch { /* 依据失效只保留员工登记，不将待核来源推断为履约。 */ }
      let confirmationEvidence: CrmMatterReplyEvidence["confirmationEvidence"] = "unavailable";
      if (selected.reply.confirmation) {
        try {
          await unit.checkActivity(selected.reply.confirmation.activity, selected.reply.confirmation.at);
          confirmationEvidence = "verified";
        } catch (error) {
          if (error instanceof CrmError && error.code === "revision_conflict") confirmationEvidence = "changed";
        }
      }
      return { ...selected, fulfillment, confirmationEvidence };
    });
    const { reply } = await read(), unavailable = { state: "unavailable" as const };
    let stages: Pick<CrmMatterReplyEvidence, "channelAccepted" | "delivered"> = reply.channel === "message"
      ? { channelAccepted: unavailable, delivered: unavailable }
      : { channelAccepted: { state: "not_applicable" }, delivered: { state: "not_applicable" } };
    if (reply.channel === "message" && reply.outreach && this.observeReply) {
      try { stages = await this.observeReply(principal, scope, reply); }
      catch { /* 原消息无权、未接或失联只影响消息证据，不抹掉员工登记和其他事项。 */ }
    }
    const latest = await read();
    return CrmMatterReplyEvidenceSchema.parse({ replyId: reply.id, revision: query.revision,
      employeeRecord: { by: reply.recordedBy, at: reply.recordedAt }, ...stages,
      replyRevision: latest.reply.revision, recipient: latest.reply.recipient, confirmation: latest.reply.confirmation,
      confirmationRecord: latest.confirmationRecord, confirmationEvidence: latest.confirmationEvidence,
      fulfillment: latest.fulfillment,
      customerConfirmation: latest.reply.confirmation ? "employee_recorded" : "unavailable" });
  }
  requestEvidence(principal: CorePrincipal, scope: CrmMatterScope, id: string, input: unknown) {
    const query = CrmMatterRequestEvidenceQuerySchema.parse(input);
    return this.run(principal, scope, "read", async unit => {
      const current = await this.current(unit, id);
      const row = current.revision === query.revision ? current : query.revision < Number.MAX_SAFE_INTEGER
        ? (await unit.history(id, query.revision + 1, 1))[0]?.matter : undefined;
      const item = row?.revision === query.revision ? row.requests?.find(item => item.id === query.requestId) : undefined;
      if (!item) throw new CrmError("not_found", "未核到原请求及对应事项修订");
      return CrmMatterRequestEvidenceSchema.parse({ ...query, observation: await this.observeRequest(unit, item, principal.tenantId) });
    });
  }
  private async observeRequest(unit: CrmMatterUnit, item: CrmMatterRequestFollowup, tenantId: string) {
    if (item.source.tenantId !== tenantId) throw new CrmError("denied", "原请求不在当前租户范围");
    const observed = CrmMatterRequestObservationSchema.parse(await unit.observeRequest?.(item) ?? { status: "unavailable" });
    if (observed.status === "observed" && (observed.observedAt > this.now().toISOString() || coreObjectKey(observed.source) !== coreObjectKey(item.source)
      || observed.evidence && observed.evidence.tenantId !== tenantId
      || observed.delivery && (observed.delivery.source.tenantId !== tenantId || observed.delivery.at > observed.observedAt)))
      throw new CrmError("denied", "原请求观察与本次引用不符");
    return observed;
  }
  private async verifyRequestDisposition(unit: CrmMatterUnit, current: CrmMatter, item: CrmMatterRequestFollowup, tenantId: string) {
    try {
      const disposition = item.disposition;
      if (!disposition || crmMatterRequestPending(item)) throw new CrmError("state_conflict", "仍待受理、追办或核必需原结果");
      // 旧记录保持可读，结案和据此解除等待时仍须遵守原项的必需结果条件。
      if (item.requiredResult && disposition.kind === "independent")
        throw new CrmError("state_conflict", "必需原业务结果尚未核实，旧独立解决登记不能代替原结果，请恢复本项追办");
      if (disposition.kind === "transferred") await verifyCrmMatterContinuation(unit, current, item);
      if (disposition.kind === "result_verified" || disposition.kind === "transferred" && item.requiredResult) {
        if (!disposition.result || !disposition.resultSource)
          throw new CrmError("state_conflict", "另案承接不解除必需原结果，请先按原请求核实结果");
        const observed = await this.observeRequest(unit, item, tenantId);
        if (observed.status !== "observed" || observed.state !== "answered" || !observed.evidence
          || observed.source.revision !== disposition.resultSource.revision
          || coreObjectKey(observed.evidence) !== coreObjectKey(disposition.result) || observed.evidence.revision !== disposition.result.revision)
          throw new CrmError("revision_conflict", "原岗位结果已变化或不可核，须恢复本项追办后重新核实");
      } else if (disposition.activity) await unit.checkActivity(disposition.activity, disposition.at);
      else if (disposition.kind !== "transferred") throw new CrmError("state_conflict", "原沟通依据仍待核，不能推断旧处置已解决");
    } catch (error) {
      if (!(error instanceof CrmError)) throw error;
      throw new CrmError(error.code, "岗位请求 " + item.id + "（" + item.recipient + "）待核。" + error.message);
    }
  }
  businessOptions(principal: CorePrincipal, scope: CrmMatterScope, id: string, input: unknown) {
    const query = CrmMatterBusinessQuerySchema.parse(input);
    return this.run(principal, scope, "read", async unit => {
      const current = await this.current(unit, id);
      requireRevision(current.revision, query.revision);
      const context = crmMatterBusinessContext(principal, current, unit.parentRevision);
      const candidates = CrmMatterBusinessCandidatesSchema.parse(unit.businessLinksAvailable
        ? await unit.businessOptions?.(current) ?? { status: "unavailable" } : { status: "unavailable" });
      if (candidates.status === "observed") {
        if (candidates.observedAt > this.now().toISOString() || new Set(candidates.options.map(row => coreObjectKey(row.proof.source))).size !== candidates.options.length)
          throw new CrmError("state_conflict", "项目关联候选的来源或观察时间无法核对");
        for (const row of candidates.options) validateCrmMatterBusinessProof(row.proof, context);
      }
      return CrmMatterBusinessOptionsSchema.parse({ matterId: id, revision: current.revision, parentRevision: unit.parentRevision,
        candidates: candidates.status === "unavailable" ? candidates : { ...candidates, options: candidates.options.map(row => ({ ...row,
          fingerprint: requestFingerprint([context, row.proof]) })) } });
    });
  }
  /** CRM-14 也沿当前事项本人权调用此口。仅 verified 分支释放项目及原单引用，不包含客户原话、答复或行业金额。 */
  businessEvidence(principal: CorePrincipal, scope: CrmMatterScope, id: string, input: unknown) {
    const query = CrmMatterBusinessQuerySchema.parse(input);
    return this.run(principal, scope, "read", async unit => {
      const current = await this.current(unit, id);
      requireRevision(current.revision, query.revision);
      const context = crmMatterBusinessContext(principal, current, unit.parentRevision), links = [];
      for (const link of current.businessLinks ?? []) {
        if (link.released) { links.push({ id: link.id, status: "released" as const }); continue; }
        try {
          if (!unit.businessLinksAvailable) throw new CrmError("state_conflict", "关联数据版本尚未准备");
          const record = await unit.businessLink?.(id, link.id);
          if (!record || record.matterId !== id || record.linkId !== link.id || record.matterRevision > current.revision)
            throw new CrmError("state_conflict", "未核到本事项原关联");
          const observed = await observeCrmMatterBusiness(unit.observeBusiness && (() => unit.observeBusiness!(current, record.proof.source)), context,
            record.proof.source, this.now().toISOString());
          if (observed.status === "unavailable") links.push({ id: link.id, status: "unavailable" as const });
          else if (crmMatterBusinessFingerprint(observed.proof) !== crmMatterBusinessFingerprint(record.proof)) links.push({ id: link.id, status: "changed" as const });
          else links.push({ id: link.id, status: "verified" as const, observedAt: observed.observedAt, proof: observed.proof,
            fingerprint: requestFingerprint([context, link.id, observed.proof]) });
        } catch { links.push({ id: link.id, status: "unavailable" as const }); }
      }
      return CrmMatterBusinessEvidenceSchema.parse({ matterId: id, revision: current.revision, parentRevision: unit.parentRevision, links });
    });
  }
  list(principal: CorePrincipal, scope: CrmMatterScope, input: unknown) {
    const query = CrmMatterQuerySchema.parse(input);
    if (query.after && (query.state === "open") !== (query.after.nextAt !== null)) throw new CrmError("state_conflict", "翻页条件已失效");
    return this.run(principal, scope, "read", async unit => {
      const summary = await unit.summary(this.now().toISOString());
      const found = await unit.list(query), rows = found.slice(0, query.limit), last = rows.at(-1);
      return CrmMatterPageSchema.parse({ rows, summary, parentRevision: unit.parentRevision, archived: unit.archived,
        next: found.length > rows.length && last ? { id: last.id, nextAt: crmMatterDeadlines(last).nextAt } : undefined });
    });
  }
  history(principal: CorePrincipal, scope: CrmMatterScope, id: string, input: unknown) {
    const { before, limit } = CrmMatterHistoryQuerySchema.parse(input);
    return this.run(principal, scope, "read", async unit => {
      await this.current(unit, id);
      const found = await unit.history(id, before, limit + 1), entries = found.slice(0, limit);
      return { entries, next: found.length > limit ? entries.at(-1)?.matter.revision : undefined };
    });
  }
  taskEvidence(principal: CorePrincipal, scope: CrmMatterScope, id: string, input: unknown) {
    const query = CrmMatterTaskEvidenceQuerySchema.parse(input);
    return this.run(principal, scope, "read", async unit => {
      const row = await this.current(unit, id);
      requireRevision(row.revision, query.revision);
      const rows = [];
      for (const task of row.crmTasks ?? []) {
        let observation: CrmMatterTaskObservation = { status: "unavailable" };
        try { observation = (await unit.checkTasks([task], "review"))[0] ?? observation; }
        catch (error) {
          if (!(error instanceof CrmError) || !["denied", "not_found", "state_conflict", "revision_conflict"].includes(error.code)) throw error;
        }
        rows.push({ task, observation });
      }
      return CrmMatterTaskEvidenceSchema.parse({ matterId: row.id, revision: row.revision, available: Boolean(unit.taskClosureAvailable), rows });
    });
  }
  private async current(unit: CrmMatterUnit, id: string) {
    const value = await unit.read(CrmIdSchema.parse(id));
    if (!value) throw new CrmError("not_found", "事项不在当前范围");
    return value;
  }
  receipt(principal: CorePrincipal, scope: CrmMatterScope, operationId: string) {
    return this.run(principal, scope, "read", async unit => {
      const original = await unit.original(CrmIdSchema.parse(operationId));
      if (!original) return { status: "unavailable" as const };
      const location = await unit.locate(original.receipt);
      if (!location) return { status: "unavailable" as const };
      return { status: "recorded" as const, receipt: original.receipt, ...location };
    }, "original_receipt");
  }
  create(principal: CorePrincipal, scope: CrmMatterScope, input: unknown) {
    return this.commit(principal, scope, CreateCrmMattersSchema.parse(input));
  }
  change(principal: CorePrincipal, scope: CrmMatterScope, id: string, input: unknown) {
    const command = ChangeCrmMatterSchema.parse(input);
    return this.commit(principal, scope, command, CrmIdSchema.parse(id));
  }
  private commit(principal: CorePrincipal, scope: CrmMatterScope, command: ChangeCrmMatter | ReturnType<typeof CreateCrmMattersSchema.parse>,
    target?: string) {
    const { operationId } = command, actorId = principal.subjectId, action = "action" in command ? command.action : "created";
    const fingerprint = requestFingerprint(["crm.matter", principal.tenantId, actorId, scope, target ?? null, command]);
    return this.run(principal, scope, "update", async unit => {
      const original = await unit.original(operationId);
      if (original) {
        if (original.fingerprint !== fingerprint) throw new CrmError("operation_conflict", "原操作号已用于其他事项内容");
        for (const result of original.receipt.results) await this.current(unit, result.id);
        return original.receipt;
      }
      requireRevision(unit.parentRevision, command.expectedParentRevision);
      if (("items" in command ? command.items.some(item => item.commitment) : command.action === "promise" || command.action === "settle")
        && !unit.commitmentEvidenceAvailable)
        throw new CrmError("state_conflict", "当前数据版本未准备承诺分类和履约依据，请保留原承诺待核");
      // 原沟通与实际答复各有独立依据。收据重读不重做选择，也不回传原活动正文。
      if ("items" in command && command.source.activity)
        await unit.checkActivity(command.source.activity, command.source.occurredAt, command.source.channel);
      if ("action" in command && command.action === "settle" && command.activity)
        await unit.checkActivity(command.activity, command.at);
      if ("action" in command && command.action === "reply" && command.reply.activity)
        await unit.checkActivity(command.reply.activity, command.reply.at, command.reply.channel);
      if ("action" in command && command.action === "request_link" && command.request.source.tenantId !== principal.tenantId)
        throw new CrmError("denied", "不能关联其他租户的岗位请求");
      if ("action" in command && command.action === "request_release")
        await unit.checkActivity(command.activity, command.at);
      const references = "items" in command ? command.items.flatMap(item => item.crmTask ? [item.crmTask] : [])
        : command.action === "progress" && command.crmTask ? [command.crmTask] : [];
      if (references.length) await unit.checkTasks(references);
      const at = this.now().toISOString();
      let matters: CrmMatter[], previousDeadline: CrmMatterVersion["previousDeadline"], continuation: CrmMatterContinuation | undefined;
      let waitingDisposition: CrmMatterReceipt["waitingDisposition"];
      let replyConfirmation: CrmMatterReceipt["replyConfirmation"];
      if ("items" in command) {
        recorded(command.source.occurredAt, at);
        const source = { ...command.source, id: this.id(), recordedBy: actorId };
        matters = command.items.map(({ commitment, marketingPause, crmTask, ...fields }) => CrmMatterSchema.parse({ ...fields, source, scope,
          crmTasks: crmTask && [crmTask],
          id: this.id(), ownerId: actorId, revision: 1, createdAt: at, updatedAt: at, state: "open",
          marketingPause: marketingPause && { ...marketingPause, by: actorId, at },
          commitment: commitment && promised(commitment, actorId, at, 1) }));
      } else if (target) {
        const current = await this.current(unit, target);
        let next = advance(current, command, actorId, at);
        if (command.action === "reply_confirmation")
          replyConfirmation = await confirmCrmMatterReply(unit, current, next, command, actorId, at);
        if (command.action === "waiting_release") waitingDisposition = await releaseCrmMatterWaiting(unit, current, next,
          command.waiting, actorId, at, item => this.verifyRequestDisposition(unit, current, item, principal.tenantId));
        if (command.action === "settle" && command.outcome === "fulfilled") {
          if (!command.fulfillment) throw new CrmError("state_conflict", "请选择已登记的实际答复或原业务交付结果，说明不能单独履约");
          const proof = await verifyCrmMatterFulfillment(unit, current, command.fulfillment, at, principal.tenantId,
            item => this.observeRequest(unit, item, principal.tenantId));
          if (command.at < proof.at) throw new CrmError("state_conflict", "履约登记时间不能早于已核实的答复或交付时间");
          next.commitment = { ...next.commitment!, settlement: { ...next.commitment!.settlement!, at: proof.at, fulfillment: proof } };
        }
        let receiving: CrmMatter | undefined;
        if (command.action === "request_transfer") {
          const accepted = await acceptCrmMatterContinuation(unit, current, next, command, actorId, at);
          next = accepted.source; receiving = accepted.target; continuation = accepted.continuation;
        }
        if (command.action === "business_link" || command.action === "business_unlink") {
          if (!unit.businessLinksAvailable) throw new CrmError("state_conflict", "当前数据版本尚未准备项目关联，请保留原事项跟进");
          if (command.action === "business_link") {
            const context = crmMatterBusinessContext(principal, current, unit.parentRevision);
            const observed = await observeCrmMatterBusiness(unit.observeBusiness && (() => unit.observeBusiness!(current, command.source)), context, command.source, at);
            if (observed.status !== "observed" || !unit.saveBusinessLink)
              throw new CrmError("state_conflict", "缺少正式获权来源，项目关联仍待核实");
            if (observed.proof.source.revision !== command.source.revision || requestFingerprint([context, observed.proof]) !== command.expectedFingerprint)
              throw new CrmError("revision_conflict", "来源已换版，请重新选择当前项目与原单");
            for (const link of current.businessLinks ?? []) if (!link.released && link.id !== command.replaces) {
              const record = await unit.businessLink?.(current.id, link.id);
              if (!record) throw new CrmError("state_conflict", "本事项原关联尚未核齐");
              if (coreObjectKey(record.proof.source) === coreObjectKey(observed.proof.source))
                throw new CrmError("state_conflict", "本事项已有关联，请明确选择更正原项");
            }
            await unit.saveBusinessLink({ matterId: current.id, linkId: operationId, matterRevision: next.revision, proof: observed.proof });
          }
        }
        if (command.action === "request_result") {
          const item = current.requests!.find(item => item.id === command.requestId)!;
          const observed = await this.observeRequest(unit, item, principal.tenantId);
          if (observed.status !== "observed" || observed.state !== "answered" || !observed.evidence)
            throw new CrmError("state_conflict", "尚无获权的原岗位答复及结果依据，请保留追办");
          if (observed.source.revision !== command.expectedSourceRevision)
            throw new CrmError("revision_conflict", "原请求已变化，请重新核对原结果及修订");
          next.requests = current.requests!.map(row => row.id !== item.id ? row : { ...row, disposition: { ...row.disposition, kind: row.disposition?.kind ?? "result_verified", by: actorId,
            at, reason: command.reason, result: observed.evidence, resultSource: observed.source, observedAt: observed.observedAt } });
        }
        if (command.action === "resolve") {
          await verifyCrmMatterTaskReviews(unit, current, command.taskReviews);
          const originalProof = current.commitment?.settlement?.fulfillment;
          if (originalProof) {
            const input = originalProof.kind === "progress" ? { kind: "progress" as const, replyId: originalProof.replyId, revision: originalProof.revision }
              : { kind: "delivery" as const, requestId: originalProof.requestId, expectedSourceRevision: originalProof.expectedSourceRevision, expectedResult: originalProof.expectedResult };
            const verified = await verifyCrmMatterFulfillment(unit, current, input, at, principal.tenantId,
              item => this.observeRequest(unit, item, principal.tenantId));
            if (requestFingerprint(verified) !== requestFingerprint(originalProof))
              throw new CrmError("revision_conflict", "原承诺履约依据已变化，请核原答复或原交付结果");
          }
          for (const item of current.requests ?? []) await this.verifyRequestDisposition(unit, current, item, principal.tenantId);
          await verifyCrmMatterWaiting(unit, current, item => this.verifyRequestDisposition(unit, current, item, principal.tenantId));
        }
        matters = [CrmMatterSchema.parse(next), ...(receiving ? [receiving] : [])];
        // 连续改约时，记录这一次替代的有效期限。最初期限不能代表上次双方改定的时间。
        if (command.action === "reschedule" && current.commitment) {
          const { dueAt, timeZone } = current.commitment;
          previousDeadline = { dueAt, timeZone };
        }
      } else throw new CrmError("state_conflict", "事项操作与原对象不一致");
      const requestResult = "action" in command && ["request_release", "request_result", "request_resume"].includes(command.action) && "requestId" in command
        ? matters[0].requests?.find(item => item.id === command.requestId) : undefined;
      const receipt = CrmMatterReceiptSchema.parse({ operationId, scope, action, at, continuation, waitingDisposition, replyConfirmation,
        requestFollowup: unit.waitingDispositionsAvailable && requestResult && "expectedRevision" in command
          ? { expectedRevision: command.expectedRevision, requestId: requestResult.id, source: requestResult.source, disposition: requestResult.disposition ?? null } : undefined,
        outstanding: waitingDisposition || unit.waitingDispositionsAvailable && requestResult
          ? { waitingFor: matters[0].waitingFor ?? [], blocker: Boolean(matters[0].blocker),
            pendingRequestIds: matters[0].requests?.filter(crmMatterRequestPending).map(item => item.id) ?? [] } : undefined,
        closure: "action" in command && command.action === "resolve" && command.taskReviews?.length
          ? { expectedRevision: command.expectedRevision, taskReviews: matters[0].resolution?.taskReviews } : undefined,
        settlement: "action" in command && command.action === "settle" ? { expectedRevision: command.expectedRevision,
          outcome: command.outcome, fulfillment: matters[0].commitment?.settlement?.fulfillment } : undefined,
        results: matters.map(({ id, revision }) => ({ id, revision })) });
      for (const matter of matters) await unit.write({ matter, action, actorId, at, previousDeadline,
        reason: "reason" in command ? command.reason : waitingDisposition?.reason, agreement: "agreement" in command ? command.agreement : undefined });
      await unit.save(receipt, fingerprint);
      return receipt;
    });
  }
}
