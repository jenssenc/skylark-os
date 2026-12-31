/** 受托作业的本人核对。应检项只来自原日历或 Core 事件；唤醒、任务结束与业务提交分别核实。
 * 只在选装宿主同一事务读取，不领取任务、不续办、不归还占用。 */
import { requestFingerprint as hash } from "@rental-os/platform-contracts/request-fingerprint";
import { AI_DELEGATION_MANDATE_VERSION, validateAiWakeupTriggerEnvelopeDraft,
  type AiDelegationMandateDraft as Mandate, type AiWakeupTriggerEnvelopeDraft as Trigger } from "@rental-os/platform-contracts/ai-delegation-mandate";
import { previewAutomationSchedule } from "@rental-os/platform-server/automation";
import { createDelegatedRunHost, createPrismaDelegationMandateStore, delegationBudgetPeriod, delegationCalendar,
  delegationCatchUpDeadline, readDelegationActivePeriodsOn, readDelegationWakeupOn,
  type DelegatedRunPorts as Ports, type DelegationManagementActor as Actor } from "@rental-os/ai-native-server/delegation";
import { aiTaskHasUnsettledExecution } from "@rental-os/ai-native-server/task-observation";
import { aiTaskRunPlanSchema } from "@rental-os/ai-native-server/task-runner-resources";
import { aiStepActionId } from "@rental-os/ai-native-server/task-steps";
import type { AiTaskTransactionAuthority } from "@rental-os/ai-native-server/task-transactions";
import { createPublicAiTaskMeasuredRunnerPorts } from "@rental-os/ai-native-server/task-measured-effects";

type Tx = Parameters<Ports["authorizeIn"]>[0];
type Window = { start: string; end: string };
type Request = { mandateId: string; firstPeriodStart: string; after?: string };
type SourceEntry = { envelope: Trigger; replayUntil: Date };
type Original = Pick<Ports, "db" | "transactions"> & { mandates: Pick<Ports["mandates"], "authorizeMandateReceiptReadIn"> };
type Measured = Parameters<typeof createPublicAiTaskMeasuredRunnerPorts>[0];
type RunKey = { scopeId: string; taskId: string; runId: string };
type Commit = { stepId: string; state: "committed" | "unavailable" | "unknown" | "not_checked" };
type Plan = { revision: number; hash: string; plannedCommits: number };
type Slot = { eventKey: string; at: string; revision: number | null; deadline: string | null; envelopeHash: string; interrupted: boolean };
type Row = Omit<Slot, "envelopeHash" | "interrupted"> & {
  observation: "inactive" | "interrupted" | "awaiting" | "missed" | "blocked_self_trigger" | "coalesced" | "unknown" | "located";
  run?: { taskId: string; runId: string; taskStatus: string; runStatus: string; createdAt: string;
    admissionPeriod: Window; startedAt: string | null; endedAt: string | null; startedWithinWindow: boolean | null;
    unsettled: boolean; plan: Plan | null; commits: Commit[] };
};
type Page = { mandateId: string; revision: number; policyRevision: number; policyHash: string; timeZone: string;
  periods: Window[]; observedAt: string; sourceComplete: boolean; counts: (number | null)[]; rows: Row[]; next?: string };
export interface DelegatedJobHistory {
  /** 来源为本次请求中获权的真实成员；不得使用后台自动化身份。 */
  memberIn(tx: Tx): Promise<Actor | null>;
  /** Core 按原对象、事件规则和本人的当前读权独立列出整个半开区间，不能从派发记录倒推。 */
  eventsIn?(tx: Tx, mandate: Readonly<Mandate>, window: Readonly<Window>, limit: number): Promise<{
    window: Window; complete: boolean; entries: readonly SourceEntry[];
  } | null>;
  /** 由本人原 Task 参加者提供，复用计量工厂与同一事务边界。只读取状态，不投影业务正文。 */
  receiptsIn?(tx: Tx, native: Original, actor: Readonly<Actor>, taskId: string): Promise<{
    authority: AiTaskTransactionAuthority<Tx>; measured: Omit<Measured, "db" | "transactions" | "wall">;
  } | null>;
  attach(read: (request: Request, signal: AbortSignal) => Promise<Page>): void;
}
const unavailable = () => Error("delegated_history_unavailable");
const iso = (at: number) => new Date(at).toISOString();
const limit = 100;

function closedPeriods(m: Mandate, start: string, now: Date) {
  const first = delegationBudgetPeriod(m, new Date(start));
  const second = delegationBudgetPeriod(m, new Date(first.end));
  if (first.start !== start || first.end !== second.start || Date.parse(start) < Math.max(Date.parse(m.validFrom), Date.parse(m.createdAt))
    || Date.parse(second.end) > Math.min(Date.parse(m.expiresAt), now.getTime())) throw unavailable();
  return [first, second];
}

/** 用完整日历，不用派发的 latest / bounded 窗口裁剪分母。暂停期间也保留原计划时刻。 */
async function expectedIn(tx: Tx, history: DelegatedJobHistory, m: Mandate, window: Window) {
  const rule = m.triggerAllowlist[0], start = Date.parse(window.start), end = Date.parse(window.end);
  const { periods, truncated } = await readDelegationActivePeriodsOn(tx, m);
  const entries = new Map<string, Slot>();
  let complete = !truncated || !!periods.length && periods[0].start <= start;
  const append = (envelope: Trigger, replayUntil?: number) => {
    if (!validateAiWakeupTriggerEnvelopeDraft(envelope) || envelope.tenantId !== m.tenantId
      || hash(envelope.trigger) !== hash(rule)) throw unavailable();
    const { eventKey, occurredAt } = envelope, at = Date.parse(occurredAt);
    if (!(start <= at && at < end) || rule.kind === "domain_event" && !Number.isFinite(replayUntil)) throw unavailable();
    const active = periods.find(p => p.start <= at && at < p.end);
    if (!active && truncated && (!periods.length || at < periods[0].start)) { complete = false; return; }
    const cutoff = delegationCatchUpDeadline(m, at, replayUntil);
    const deadline = active ? iso(Math.min(active.end, cutoff)) : null;
    const interrupted = !!active && active.end < Date.parse(m.expiresAt) && active.end < cutoff;
    const item = { eventKey, interrupted, at: iso(at), envelopeHash: hash(envelope), revision: active?.revision ?? null, deadline };
    const previous = entries.get(eventKey);
    if (previous && hash(previous) !== hash(item)) throw unavailable();
    entries.set(eventKey, item);
  };
  if (rule.kind === "schedule") {
    const preview = previewAutomationSchedule(delegationCalendar(m, start), iso(start - 1), iso(end - 1), limit);
    if (preview.truncated) complete = false;
    for (const { localDate, at } of preview.occurrences) {
      const eventKey = rule.scheduleId + ":" + localDate;
      append({ contractVersion: AI_DELEGATION_MANDATE_VERSION, tenantId: m.tenantId, trigger: rule, eventKey,
        occurredAt: at, causalityChain: [{ origin: "schedule", eventId: eventKey }] });
    }
  } else {
    const source = await history.eventsIn?.(tx, structuredClone(m), { ...window }, limit);
    if (!source) return { complete: false, slots: [] };
    if (hash(source.window) !== hash(window) || !Array.isArray(source.entries) || source.entries.length > limit) throw unavailable();
    if (source.complete !== true) complete = false;
    for (const item of source.entries) append(item.envelope, item.replayUntil.getTime());
  }
  const slots = [...entries.values()].sort((a, b) => a.at.localeCompare(b.at) || a.eventKey.localeCompare(b.eventKey, "en"));
  return { complete, slots };
}

/** 登记步骤只作原收据的定位。即使任务已结束，也不能凭状态推断原业务结果。 */
async function planIn(tx: Tx, ports: Ports, history: DelegatedJobHistory, actor: Actor, key: RunKey,
  scope: Parameters<typeof aiStepActionId>[0], inputHash: string, delegationHash: string,
  signal: AbortSignal): Promise<{ plan: Plan | null; commits: Commit[] }> {
  const { taskId, runId } = key;
  const saved = await tx.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: key }, select: { planHash: true, payload: true } });
  if (!saved) return { plan: null, commits: [] };
  const plan = aiTaskRunPlanSchema.parse(saved.payload), { goal, graph } = plan.goalPlan ?? {};
  if (!graph || !goal?.delegation || plan.taskId !== taskId || plan.runId !== runId || hash(plan) !== saved.planHash
    || hash(goal.delegation) !== delegationHash || goal.source.inputHash !== inputHash
    || goal.frozenScope.tenantId !== scope.tenantId || goal.frozenScope.workspaceId !== scope.workspaceId) throw unavailable();
  const indexes = new Set(graph.nodes.filter(node => node.effectLevel === "commit" && node.disposition === "planned").map(node => node.id));
  const version = { revision: graph.planRevision, hash: saved.planHash, plannedCommits: indexes.size };
  if (!indexes.size) return { plan: version, commits: [] };
  const steps = await tx.aiStep.findMany({ where: key, orderBy: { sequence: "asc" }, take: plan.steps.length + 1,
    select: { id: true, sequence: true, status: true, effect: true, toolCode: true, toolVersion: true, actionId: true } });
  const commits = steps.filter((step, index) => {
    const original = plan.steps[index];
    if (step.sequence !== index + 1 || !original || original.toolCode !== step.toolCode || original.toolVersion !== step.toolVersion
      || step.actionId !== aiStepActionId(scope, taskId, original.registrationRef))
      throw unavailable();
    return indexes.has(graph.executionNodeIds[index]);
  });
  return { plan: version, commits: await receiptsIn(tx, ports, history, actor, key, commits, signal) };
}

async function receiptsIn(tx: Tx, ports: Ports, history: DelegatedJobHistory, actor: Actor, { taskId, runId }: RunKey,
  commits: { id: string; status: string; effect: string }[], signal: AbortSignal): Promise<Commit[]> {
  const { db, transactions } = ports;
  const requiresRead = (step: typeof commits[number]) => step.status !== "PENDING" || step.effect !== "NONE";
  if (!commits.some(requiresRead)) return commits.map(({ id }) => ({ stepId: id, state: "not_checked" as const }));
  const mandates = Object.freeze({ authorizeMandateReceiptReadIn: ports.mandates.authorizeMandateReceiptReadIn.bind(ports.mandates) });
  const member = await history.receiptsIn?.(tx, { db, transactions, mandates }, { ...actor }, taskId);
  if (!member || member.measured.commits?.delegatedReceipts?.mandates !== mandates)
    return commits.map(step => ({ stepId: step.id, state: requiresRead(step) ? "unavailable" as const : "not_checked" as const }));
  const { effects } = createPublicAiTaskMeasuredRunnerPorts({ ...member.measured, db, transactions, wall: ports.clock });
  return transactions.withAiTaskTransactionAuthority(member.authority, () =>
    transactions.withAiTaskTransaction(tx, { kind: "task_control", taskId }, async () => {
      const results = [];
      for (const step of commits) {
        const stepId = step.id;
        if (!requiresRead(step)) { results.push({ stepId, state: "not_checked" as const }); continue; }
        signal.throwIfAborted();
        const receipt = await effects.readDelegatedReceiptIn(tx, { taskId, runId, stepId }, signal);
        results.push({ stepId, state: receipt.state });
      }
      return results;
    }));
}

async function rowIn(tx: Tx, ports: Ports, history: DelegatedJobHistory, actor: Actor, m: Mandate,
  slot: Slot, now: Date, signal: AbortSignal): Promise<Row> {
  const { envelopeHash, interrupted, ...base } = slot;
  const record = await readDelegationWakeupOn(tx, m, slot.eventKey);
  if (!record) {
    if (!slot.deadline) return { ...base, observation: "inactive" };
    const open = now.getTime() < Date.parse(slot.deadline);
    return { ...base, observation: open ? "awaiting" : interrupted ? "interrupted" : "missed" };
  }
  const unknown: Row = { ...base, observation: "unknown" };
  if (!slot.revision || !slot.deadline || Date.parse(record.occurredAt ?? "") !== Date.parse(slot.at)) return unknown;
  if (record.status === "blocked_self_trigger" || record.status === "coalesced") return { ...base, observation: record.status };
  // 原桥本来就拥有事务入口；这里给它当前的同一 Native，不能在持有委托头锁时另起根事务。
  const bridge = createDelegatedRunHost({ ...ports, store: { ...ports.store, withTransaction: work => work(tx) } });
  const proof = await bridge.readOriginalWakeup(actor, m.mandateId, slot.eventKey);
  if (proof.status === "unavailable") throw unavailable();
  if (proof.status !== "dispatched" || proof.wakeupId !== record.wakeupId) return unknown;
  const { taskId, runId } = proof;
  const task = await tx.aiTask.findFirst({ where: { id: taskId, policyRevision: slot.revision, creationKey: record.dispatchKey,
    policyId: m.mandateId, inputRef: record.wakeupId, ownerId: actor.subjectId, scope: { is: { tenantId: m.tenantId } } },
    select: { scopeId: true, status: true, createdAt: true, inputHash: true,
      scope: { select: { tenantId: true, workspaceId: true, kind: true, scopeKey: true } } } });
  if (!task || !task.inputHash || task.scope.tenantId !== m.tenantId) return unknown;
  const key = { scopeId: task.scopeId, taskId, runId };
  const input = await tx.aiTaskActionInput.findFirst({ where: { ...key, fingerprint: task.inputHash, toolCode: "delegation.wakeup" },
    select: { payload: true } });
  const source = input?.payload;
  const delegationHash = hash({ mandateId: m.mandateId, mandateRevision: slot.revision, policyRevision: m.policy!.revision,
    policyHash: m.policy!.sourceHash, wakeupId: record.wakeupId, dispatchKey: record.dispatchKey });
  if (!source || typeof source !== "object" || Array.isArray(source) || source.eventHash !== envelopeHash
    || hash(source) !== task.inputHash || hash(source.delegation ?? null) !== delegationHash) return unknown;
  // 跨期补查时，事件归原应检期，受理占用归原登记期。不能用当前周期替换任一个。
  const period = source.period;
  if (!period || typeof period !== "object" || Array.isArray(period) || typeof period.start !== "string"
    || typeof period.end !== "string") return unknown;
  const admissionPeriod = delegationBudgetPeriod(m, new Date(period.start));
  if (Date.parse(admissionPeriod.start) !== Date.parse(period.start) || Date.parse(admissionPeriod.end) !== Date.parse(period.end))
    return unknown;
  // Task.createdAt 是数据库事务时间，Run.authorizedAt 会在复权时更新。两者都不能证明检查已开始。
  const run = await tx.aiRun.findFirst({ where: { scopeId: key.scopeId, taskId, id: runId, sequence: 1 },
    select: { status: true, startedAt: true, endedAt: true } });
  if (!run || run.startedAt && (run.startedAt.getTime() < Date.parse(slot.at) || run.endedAt && run.endedAt < run.startedAt))
    return unknown;
  const unsettled = await aiTaskHasUnsettledExecution(tx, key.scopeId, taskId, { tenantId: m.tenantId,
    workspaceId: task.scope.workspaceId, ...(task.scope.kind === "TENANT" && { kind: "TENANT" as const }) });
  const original = await planIn(tx, ports, history, actor, key, task.scope, task.inputHash, delegationHash, signal);
  if (await ports.canReadRunIn(tx, { actor: { ...actor }, record: { ...record }, taskId, runId }) !== true) throw unavailable();
  return { ...base, observation: "located", run: { taskId, runId, taskStatus: task.status, runStatus: run.status,
    createdAt: task.createdAt.toISOString(), startedAt: run.startedAt?.toISOString() ?? null, endedAt: run.endedAt?.toISOString() ?? null,
    startedWithinWindow: run.startedAt ? run.startedAt.getTime() < Date.parse(slot.deadline) : null,
    admissionPeriod, unsettled, ...original } };
}

export function bindJobHistory(history: DelegatedJobHistory, host: {
  db: Ports["db"]; serial: { isolationLevel: "Serializable"; maxWait: number; timeout: number };
  preset: Mandate["presetRef"]; open(m: Mandate, signal: AbortSignal): Ports; requireData(tx: Tx): Promise<unknown>;
}) {
  const { db, serial } = host;
  history.attach(async (request, signal) => {
    const { mandateId, firstPeriodStart, after } = request;
    signal.throwIfAborted();
    return db.$transaction(async tx => {
      await host.requireData(tx);
      const actor = structuredClone(await history.memberIn(tx));
      if (!actor || !["operator", "staff"].includes(actor.audience)) throw unavailable();
      const { tenantId } = actor;
      const store = createPrismaDelegationMandateStore<Tx>({ tenantId, withTransaction: work => work(tx) });
      const m = await store.lockMandateIn(tx, tenantId, mandateId);
      if (!m?.policy || !m.target?.revision || m.target.coreId !== host.preset.coreId || m.autonomyBoundary === "read"
        || hash(m.presetRef) !== hash(host.preset) || m.triggerAllowlist.length !== 1
        || m.principal.userId !== actor.subjectId || m.principal.audience !== actor.audience) throw unavailable();
      const ports = host.open(m, signal);
      const authorize = async () => {
        const gate = await ports.mandates.authorizeMandateReceiptReadIn(tx, { actor: { ...actor }, mandateId });
        if (!gate.allowed || gate.dispatchPermitted !== false || hash(gate.mandate) !== hash(m)) throw unavailable();
        signal.throwIfAborted();
      };
      await authorize();
      const now = ports.clock(), periods = closedPeriods(m, firstPeriodStart, now);
      const { complete, slots } = await expectedIn(tx, history, m, { start: firstPeriodStart, end: periods[1].end });
      const binding = hash({ actor, m, periods, complete, slots });
      const cursor = (slot: Slot) => hash({ binding, eventKey: slot.eventKey });
      const offset = after === undefined ? 0 : slots.findIndex(slot => cursor(slot) === after) + 1;
      if (after !== undefined && (!offset || offset >= slots.length)) throw unavailable();
      const page = slots.slice(offset, offset + 4), rows: Row[] = [];
      for (const slot of page) {
        signal.throwIfAborted();
        rows.push(await rowIn(tx, ports, history, actor, m, slot, now, signal));
      }
      const counts = periods.map(period => complete ? slots.filter(slot => slot.revision !== null
        && slot.at >= period.start && slot.at < period.end).length : null);
      await host.requireData(tx);
      const current = await history.memberIn(tx);
      if (!current || hash(current) !== hash(actor)) throw unavailable();
      await authorize();
      return { mandateId, revision: m.revision, policyRevision: m.policy.revision, policyHash: m.policy.sourceHash,
        timeZone: m.policy.timeZone, periods, observedAt: now.toISOString(), sourceComplete: complete, counts, rows,
        ...(offset + page.length < slots.length && { next: cursor(page[page.length - 1]) }) };
    }, serial);
  });
}
