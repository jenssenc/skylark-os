/** 只登记已发生的客户沟通和本人答复责任。到期、转交或待办完成都不能替代实际答复与客户问题的解决。 */
import { randomUUID } from "node:crypto";
import type { CorePrincipal } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CrmError, CrmIdSchema } from "./contracts";
import { ChangeCrmMatterSchema, CreateCrmMattersSchema, CrmMatterHistoryQuerySchema, CrmMatterPageSchema,
  CrmPromiseInboxQuerySchema, CrmPromiseInboxPageSchema, CrmLeadPromiseInboxPageSchema, type CrmLeadPromiseInboxRow, type CrmPromiseInboxQuery, type CrmPromiseInboxRow,
  CrmMatterQuerySchema, CrmMatterReceiptSchema, CrmMatterSchema, CrmMatterScopeSchema, type ChangeCrmMatter,
  type CrmMatter, type CrmMatterDestination, type CrmMatterQuery, type CrmMatterReceipt, type CrmMatterScope, type CrmMatterSummary, type CrmMatterTask,
  crmMatterReferences, CrmMatterReplyEvidenceQuerySchema, CrmMatterReplyEvidenceSchema,
  type CrmMatterReply, type CrmMatterReplyEvidence, type CrmMatterVersion, type CrmMatterActivity } from "./customer-matter-contracts";

export type CrmMatterRequest = { principal: CorePrincipal; scope: CrmMatterScope; action: "read" | "update"; purpose: "original_receipt" | "business" };
export interface CrmMatterUnit {
  parentRevision: number; archived: boolean;
  read(id: string): Promise<CrmMatter | undefined>;
  list(query: CrmMatterQuery): Promise<CrmMatter[]>;
  summary(asOf: string): Promise<CrmMatterSummary>;
  history(id: string, before: number | undefined, limit: number): Promise<CrmMatterVersion[]>;
  checkTasks(references: readonly CrmMatterTask[]): Promise<void>;
  checkActivity(reference: CrmMatterActivity, occurredAt: string, channel?: CrmMatter["source"]["channel"]): Promise<void>;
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
  const promiseAt = value.commitment && !value.commitment.settlement ? value.commitment.dueAt : null;
  if (value.state === "resolved") return { nextAt: null, promiseAt };
  return { nextAt: promiseAt && promiseAt < value.checkAt ? promiseAt : value.checkAt, promiseAt };
}
function requireRevision(current: number, expected: number) {
  if (current !== expected) throw new CrmError("revision_conflict", "事项或主关联已变化，请重新读取后核对");
}
function recorded(at: string, now: string, earliest?: string) {
  if (at > now || earliest && at < earliest) throw new CrmError("state_conflict", "实际发生时间不能晚于现在或早于原沟通");
}
function promised(input: Extract<ChangeCrmMatter, { action: "promise" }>["commitment"], userId: string, at: string) {
  return { ...input, originalDueAt: input.dueAt, originalTimeZone: input.timeZone, madeBy: userId, recordedAt: at };
}
function advance(current: CrmMatter, change: ChangeCrmMatter, by: string, now: string): CrmMatter {
  requireRevision(current.revision, change.expectedRevision);
  if (current.revision >= Number.MAX_SAFE_INTEGER || change.action !== "release_marketing" && (current.state === "resolved") !== (change.action === "reopen"))
    throw new CrmError("state_conflict", "当前事项不接受这项更改");
  const next: CrmMatter = { ...current, revision: current.revision + 1, updatedAt: now };
  const active = !current.commitment?.settlement ? current.commitment : undefined;
  switch (change.action) {
    case "reply":
      recorded(change.reply.at, now, current.source.occurredAt);
      if (change.reply.outreach && change.reply.channel !== "message") throw new CrmError("state_conflict", "原邮件只能用于消息答复核对");
      next.lastReply = { ...change.reply, id: change.operationId, revision: next.revision, recordedBy: by, recordedAt: now };
      break;
    case "reply_confirmation":
      if (!current.lastReply || current.lastReply.id !== change.replyId || current.lastReply.confirmation)
        throw new CrmError("revision_conflict", "请核对本条答复和已有客户确认");
      recorded(change.at, now, current.lastReply.at);
      next.lastReply = { ...current.lastReply, confirmation: { by, at: change.at, recordedAt: now, evidence: change.evidence, activity: change.activity } };
      break;
    case "promise":
      if (active) throw new CrmError("state_conflict", "尚有未处置的答复承诺，请先履行或核对改约依据");
      next.commitment = promised(change.commitment, by, now);
      break;
    case "reschedule":
      if (!active || change.dueAt === active.dueAt) throw new CrmError("state_conflict", "请核对原承诺与双方约定的新期限");
      next.commitment = { ...active, dueAt: change.dueAt, timeZone: change.timeZone };
      break;
    case "settle":
      if (!active) throw new CrmError("state_conflict", "当前没有待处置的承诺");
      recorded(change.at, now, current.source.occurredAt);
      next.commitment = { ...active, settlement: { by, at: change.at, outcome: change.outcome, evidence: change.evidence, activity: change.activity } };
      break;
    case "progress":
      next.checkAt = change.checkAt;
      // 只更新下次检查或补一条引用，不能顺带把其他未结责任消掉。
      if (change.clearBlocker) {
        if (!current.blocker || change.blocker || change.waitingFor) throw new CrmError("state_conflict", "请核对原阻碍及解除依据");
        delete next.blocker;
        delete next.waitingFor;
      } else {
        if (change.blocker) next.blocker = change.blocker;
        if (change.waitingFor) {
          if (!next.blocker || new Set(change.waitingFor).size !== change.waitingFor.length)
            throw new CrmError("state_conflict", "等待原因须有实际阻碍，且不能重复");
          next.waitingFor = change.waitingFor.length ? change.waitingFor : undefined;
        }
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
      if (current.blocker || current.waitingFor?.length) throw new CrmError("state_conflict", "请先核对未结阻碍和后续去向");
      const refs = crmMatterReferences(current), reviews = change.references ?? [];
      const byReference = new Map(reviews.map(item => [item.kind + ":" + item.reference, item.revision]));
      if (byReference.size !== reviews.length || refs.length !== reviews.length
        || refs.some(item => byReference.get(item.kind + ":" + item.reference) !== item.revision))
        throw new CrmError("state_conflict", "请逐项核对原引用和修订。仍依赖原结果的事项不能结案");
      if (Boolean(current.crmTasks?.length) !== Boolean(change.taskFollowup))
        throw new CrmError("state_conflict", "请核对关联待办的后续去向");
      recorded(change.at, now, current.commitment?.settlement?.at ?? current.source.occurredAt);
      next.state = "resolved";
      next.resolution = { by, at: change.at, evidence: change.evidence, references: change.references, taskFollowup: change.taskFollowup };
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
        : query.revision < Number.MAX_SAFE_INTEGER ? (await unit.history(id, query.revision + 1, 1))[0]?.matter : undefined;
      if (!row?.lastReply || row.revision !== query.revision || row.lastReply.id !== query.replyId)
        throw new CrmError("not_found", "未核到原答复修订");
      return row.lastReply;
    });
    const reply = await read(), unavailable = { state: "unavailable" as const };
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
      customerConfirmation: latest.confirmation ? "employee_recorded" : "unavailable" });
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
      // 原沟通与实际答复各有独立依据。收据重读不重做选择，也不回传原活动正文。
      if ("items" in command && command.source.activity)
        await unit.checkActivity(command.source.activity, command.source.occurredAt, command.source.channel);
      if ("action" in command && command.action === "settle" && command.activity)
        await unit.checkActivity(command.activity, command.at);
      if ("action" in command && command.action === "reply" && command.reply.activity)
        await unit.checkActivity(command.reply.activity, command.reply.at, command.reply.channel);
      if ("action" in command && command.action === "reply_confirmation")
        await unit.checkActivity(command.activity, command.at);
      const references = "items" in command ? command.items.flatMap(item => item.crmTask ? [item.crmTask] : [])
        : command.action === "progress" && command.crmTask ? [command.crmTask] : [];
      if (references.length) await unit.checkTasks(references);
      const at = this.now().toISOString();
      let matters: CrmMatter[], previousDeadline: CrmMatterVersion["previousDeadline"];
      if ("items" in command) {
        recorded(command.source.occurredAt, at);
        const source = { ...command.source, id: this.id(), recordedBy: actorId };
        matters = command.items.map(({ commitment, marketingPause, crmTask, ...fields }) => CrmMatterSchema.parse({ ...fields, source, scope,
          crmTasks: crmTask && [crmTask],
          id: this.id(), ownerId: actorId, revision: 1, createdAt: at, updatedAt: at, state: "open",
          marketingPause: marketingPause && { ...marketingPause, by: actorId, at },
          commitment: commitment && promised(commitment, actorId, at) }));
      } else if (target) {
        const current = await this.current(unit, target);
        matters = [advance(current, command, actorId, at)];
        // 连续改约时，记录这一次替代的有效期限。最初期限不能代表上次双方改定的时间。
        if (command.action === "reschedule" && current.commitment) {
          const { dueAt, timeZone } = current.commitment;
          previousDeadline = { dueAt, timeZone };
        }
      } else throw new CrmError("state_conflict", "事项操作与原对象不一致");
      const receipt = CrmMatterReceiptSchema.parse({ operationId, scope, action, at, results: matters.map(({ id, revision }) => ({ id, revision })) });
      for (const matter of matters) await unit.write({ matter, action, actorId, at, previousDeadline,
        reason: "reason" in command ? command.reason : undefined, agreement: "agreement" in command ? command.agreement : undefined });
      await unit.save(receipt, fingerprint);
      return receipt;
    });
  }
}
