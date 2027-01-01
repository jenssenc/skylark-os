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
type OriginalRequest = { mandateId: string; eventKey: string };
type SourceEntry = { envelope: Trigger; replayUntil: Date };
type SourcePageRequest = { after?: string; snapshot?: string; countWindows: readonly Readonly<Window>[] };
type SourcePage = { snapshot: string; offset: number; total: number; after?: string; next?: string; counts?: readonly number[] | null };
type EventCursor = { binding: string; snapshot: string; pageHash: string; last: string; sourceAfter?: string };
type Original = Pick<Ports, "db" | "transactions"> & { mandates: Pick<Ports["mandates"], "authorizeMandateReceiptReadIn"> };
type Measured = Parameters<typeof createPublicAiTaskMeasuredRunnerPorts>[0];
type RunKey = { scopeId: string; taskId: string; runId: string };
type RunRead = Parameters<Ports["canReadRunIn"]>[1];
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
type OriginalResult = { mandateId: string; revision: number; originalMandateRevision: number | null; policyRevision: number; policyHash: string;
  eventKey: string; occurredAt: string | null; observedAt: string;
  observation: "not_observed" | "unknown" | "blocked_self_trigger" | "coalesced" | "located"; run?: Row["run"] };
export interface DelegatedJobHistory {
  /** 来源为本次请求中获权的真实成员；不得使用后台自动化身份。 */
  memberIn(tx: Tx): Promise<Actor | null>;
  /** Core 按原对象、规则及当前读权列出半开区间，不从派发倒推。旧提供方可省略 page。
   * 分页项须按原时间/键唯一递增；snapshot 核整个来源及可见范围，after/next 只作定位。
   * offset/total 核该来源中的连续位置及去重总量；complete 证明整个区间覆盖。
   * counts 为各 countWindows 的精确去重数，缺证不得填零。 */
  eventsIn?(tx: Tx, mandate: Readonly<Mandate>, window: Readonly<Window>, limit: number,
    page?: Readonly<SourcePageRequest>): Promise<{
    window: Window; complete: boolean; entries: readonly SourceEntry[]; page?: SourcePage;
  } | null>;
  /** 由本人原 Task 参加者提供，复用计量工厂与同一事务边界。只读取状态，不投影业务正文。 */
  receiptsIn?(tx: Tx, native: Original, actor: Readonly<Actor>, taskId: string): Promise<{
    authority: AiTaskTransactionAuthority<Tx>; measured: Omit<Measured, "db" | "transactions" | "wall">;
  } | null>;
  attach(read: (request: Request, signal: AbortSignal) => Promise<Page>): void;
  /** 已知原事件键的即时核回，不依赖两期窗口或当前应检来源，不取得新办权。 */
  attachOriginal?(read: (request: OriginalRequest, signal: AbortSignal) => Promise<OriginalResult>): void;
}
const unavailable = () => Error("delegated_history_unavailable");
const iso = (at: number) => new Date(at).toISOString();
const limit = 100;
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const locator = (value: unknown) => typeof value === "string" && /^[\x21-\x7e]{1,1024}$/u.test(value);
const compare = (a: { at: string; eventKey: string }, b: { at: string; eventKey: string }) =>
  a.at.localeCompare(b.at) || a.eventKey.localeCompare(b.eventKey, "en");
const encodeCursor = (cursor: EventCursor) => "events1." + Buffer.from(JSON.stringify(cursor)).toString("base64url");
function eventCursor(after?: string): EventCursor | undefined {
  if (after === undefined || digest(after)) return; // 原日历及旧单页提供方保留原游标。
  if (typeof after !== "string" || !/^events1\.[A-Za-z0-9_-]{1,4096}$/u.test(after)) throw unavailable();
  try {
    const value = JSON.parse(Buffer.from(after.slice(8), "base64url").toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some(key => !["binding", "snapshot", "pageHash", "last", "sourceAfter"].includes(key))
      || ![value.binding, value.snapshot, value.pageHash, value.last].every(digest)
      || value.sourceAfter !== undefined && !locator(value.sourceAfter) || encodeCursor(value) !== after) throw unavailable();
    return value;
  } catch { throw unavailable(); }
}

function closedPeriods(m: Mandate, start: string, now: Date) {
  const first = delegationBudgetPeriod(m, new Date(start));
  const second = delegationBudgetPeriod(m, new Date(first.end));
  if (first.start !== start || first.end !== second.start || Date.parse(start) < Math.max(Date.parse(m.validFrom), Date.parse(m.createdAt))
    || Date.parse(second.end) > Math.min(Date.parse(m.expiresAt), now.getTime())) throw unavailable();
  return [first, second];
}

/** 应检来源不受派发窗口裁剪。每次有界取本页、紧邻续页及必要的首段计数证据，返回前同样复读。 */
async function expectedIn(tx: Tx, history: DelegatedJobHistory, m: Mandate, periods: Window[], actor: Actor, after?: string) {
  const window = { start: periods[0].start, end: periods[1].end };
  const rule = m.triggerAllowlist[0], start = Date.parse(window.start), end = Date.parse(window.end);
  const active = await readDelegationActivePeriodsOn(tx, m);
  const { periods: activePeriods, truncated } = active;
  const entries = new Map<string, Slot>();
  let complete = !truncated || !!activePeriods.length && activePeriods[0].start <= start;
  const append = (envelope: Trigger, replayUntil?: number) => {
    if (!validateAiWakeupTriggerEnvelopeDraft(envelope) || envelope.tenantId !== m.tenantId
      || hash(envelope.trigger) !== hash(rule)) throw unavailable();
    const { eventKey, occurredAt } = envelope, at = Date.parse(occurredAt);
    if (!(start <= at && at < end) || rule.kind === "domain_event" && !Number.isFinite(replayUntil)) throw unavailable();
    const active = activePeriods.find(p => p.start <= at && at < p.end);
    if (!active && truncated && (!activePeriods.length || at < activePeriods[0].start)) { complete = false; return; }
    const cutoff = delegationCatchUpDeadline(m, at, replayUntil);
    const deadline = active ? iso(Math.min(active.end, cutoff)) : null;
    const interrupted = !!active && active.end < Date.parse(m.expiresAt) && active.end < cutoff;
    const item = { eventKey, interrupted, at: iso(at), envelopeHash: hash(envelope), revision: active?.revision ?? null, deadline };
    const previous = entries.get(eventKey);
    if (previous && hash(previous) !== hash(item)) throw unavailable();
    entries.set(eventKey, item);
  };
  const legacy = (source: unknown) => {
    const slots = [...entries.values()].sort(compare), binding = hash({ actor, m, periods, complete, slots });
    const cursor = (slot: Slot) => hash({ binding, eventKey: slot.eventKey });
    const offset = after === undefined ? 0 : slots.findIndex(slot => cursor(slot) === after) + 1;
    if (after !== undefined && (!offset || offset >= slots.length)) throw unavailable();
    const page = slots.slice(offset, offset + 4);
    return { complete, slots: page, counts: periods.map(period => complete ? slots.filter(slot => slot.revision !== null
      && slot.at >= period.start && slot.at < period.end).length : null),
      proof: hash({ binding, active, source }),
      ...(offset + page.length < slots.length && { next: cursor(page[page.length - 1]) }) };
  };
  if (rule.kind === "schedule") {
    const preview = previewAutomationSchedule(delegationCalendar(m, start), iso(start - 1), iso(end - 1), limit);
    if (preview.truncated) complete = false;
    for (const { localDate, at } of preview.occurrences) {
      const eventKey = rule.scheduleId + ":" + localDate;
      append({ contractVersion: AI_DELEGATION_MANDATE_VERSION, tenantId: m.tenantId, trigger: rule, eventKey,
        occurredAt: at, causalityChain: [{ origin: "schedule", eventId: eventKey }] });
    }
    return legacy(null);
  }
  const saved = eventCursor(after);
  // 计数窗口只覆盖已证明生效的区间；暂停时段仍逐项展示，但不计作漏办分母。
  const countWindows = periods.flatMap((period, index) => activePeriods.flatMap(active => {
    const start = Math.max(Date.parse(period.start), active.start), end = Math.min(Date.parse(period.end), active.end);
    return start < end ? [{ start: iso(start), end: iso(end), index }] : [];
  }));
  const read = async (sourceAfter?: string, snapshot?: string) => {
    const source = structuredClone(await history.eventsIn?.(tx, structuredClone(m), { ...window }, limit,
      { ...(sourceAfter !== undefined && { after: sourceAfter }), ...(snapshot && { snapshot }),
        countWindows: countWindows.map(({ start, end }) => ({ start, end })) }));
    if (!source) { complete = false; return { source, items: [], binding: "", pageHash: hash(null), sourceAfter }; }
    if (hash(source.window) !== hash(window) || !Array.isArray(source.entries) || source.entries.length > limit) throw unavailable();
    entries.clear();
    const items = source.entries.map(item => {
      if (!(item?.replayUntil instanceof Date)) throw unavailable();
      const replayUntil = item.replayUntil.getTime();
      append(item.envelope, replayUntil);
      return { eventKey: item.envelope.eventKey, at: iso(Date.parse(item.envelope.occurredAt)),
        original: hash({ envelope: item.envelope, replayUntil }), slot: entries.get(item.envelope.eventKey) };
    });
    const page = source.page;
    if (source.complete !== true) complete = false;
    if (!page) {
      if (saved || sourceAfter !== undefined) throw unavailable();
      return { source, items, binding: "", pageHash: hash(items), sourceAfter };
    }
    if (!digest(page.snapshot) || snapshot !== undefined && page.snapshot !== snapshot || page.after !== sourceAfter
      || !Number.isSafeInteger(page.offset) || page.offset < 0 || !Number.isSafeInteger(page.total) || page.total < 0
      || sourceAfter === undefined && page.offset !== 0 || page.offset + items.length > page.total
      || (page.offset + items.length === page.total) !== (page.next === undefined)
      || page.next !== undefined && (!locator(page.next) || page.next === sourceAfter || !items.length)
      || items.some((item, index) => index > 0 && compare(items[index - 1], item) >= 0)
      || new Set(items.map(item => item.eventKey)).size !== items.length) throw unavailable();
    if (page.counts != null && (!Array.isArray(page.counts) || page.counts.length !== countWindows.length
      || page.counts.some((count, index) => !Number.isSafeInteger(count) || count < 0
        || count < items.filter(item => item.at >= countWindows[index].start && item.at < countWindows[index].end).length)))
      throw unavailable();
    if (page.counts == null) complete = false;
    else if (page.counts.reduce((total, count) => total + count, 0) > page.total) throw unavailable();
    const binding = hash({ actor, m, periods, active, snapshot: page.snapshot, total: page.total,
      complete: source.complete, counts: page.counts ?? null });
    return { source, items, binding, pageHash: hash({ source: { ...source, entries: items.map(item => item.original) } }), sourceAfter };
  };
  let current = await read(saved?.sourceAfter, saved?.snapshot), offset = 0;
  if (!current.source?.page) return legacy({ source: current.source, items: current.items });
  if (after !== undefined && !saved) throw unavailable();
  const observed = [current];
  if (saved) {
    if (current.binding !== saved.binding || current.pageHash !== saved.pageHash) throw unavailable();
    offset = current.items.findIndex(item => item.original === saved.last) + 1;
    if (!offset) throw unavailable();
    if (offset === current.items.length && current.source.page.next !== undefined) {
      const previous = current;
      current = await read(previous.source!.page!.next, previous.source!.page!.snapshot);
      if (!current.source?.page || current.binding !== previous.binding || !current.items.length
        || current.source.page.offset !== previous.source!.page!.offset + previous.items.length
        || compare(previous.items[previous.items.length - 1], current.items[0]) >= 0) throw unavailable();
      observed.push(current);
      offset = 0;
    } else if (offset >= current.items.length) throw unavailable();
  }
  // 连续页的位置可证明时间边界前的项数。不能仅凭提供方计数不小于本页就报整期完整。
  const countsProven = () => {
    const source = current.source!.page!, counts = source.counts;
    if (counts == null) return false;
    if (countWindows[0]?.start === window.start && countWindows.at(-1)?.end === window.end
      && countWindows.every((item, index) => index === 0 || countWindows[index - 1].end === item.start)
      && counts.reduce((total, count) => total + count, 0) !== source.total) throw unavailable();
    const before = (at: string) => {
      if (at <= window.start) return [0, 0];
      if (at >= window.end) return [source.total, source.total];
      let lower = 0, upper = source.total;
      for (const page of observed) {
        const count = page.items.filter(item => item.at < at).length, offset = page.source!.page!.offset;
        if (count) lower = Math.max(lower, offset + count);
        if (count < page.items.length) upper = Math.min(upper, offset + count);
      }
      if (lower > upper) throw unavailable();
      return [lower, upper];
    };
    let exact = true;
    for (const [index, window] of countWindows.entries()) {
      const [startLower, startUpper] = before(window.start), [endLower, endUpper] = before(window.end);
      const lower = Math.max(0, endLower - startUpper), upper = endUpper - startLower;
      if (counts[index] < lower || counts[index] > upper) throw unavailable();
      if (lower !== upper) exact = false;
    }
    return exact;
  };
  let proven = countsProven();
  if (!proven && current.sourceAfter !== undefined && observed.every(page => page.sourceAfter !== undefined)) {
    const first = await read(undefined, current.source!.page!.snapshot);
    if (!first.source?.page || first.binding !== current.binding) throw unavailable();
    observed.push(first);
    proven = countsProven();
  }
  if (!proven) complete = false;
  const page = current.items.slice(offset, offset + 4), counts: (number | null)[] = periods.map(() => complete ? 0 : null);
  if (complete) for (const [index, count] of current.source!.page!.counts!.entries()) {
    const bucket = countWindows[index].index, total = counts[bucket]! + count;
    if (!Number.isSafeInteger(total)) throw unavailable();
    counts[bucket] = total;
  }
  return { complete, slots: page.flatMap(item => item.slot ? [item.slot] : []), counts,
    proof: hash({ active, proofs: observed.map(page => page.pageHash), complete, counts, binding: current.binding }),
    ...(page.length && (offset + page.length < current.items.length || current.source!.page!.next !== undefined)
      ? { next: encodeCursor({ binding: current.binding, snapshot: current.source!.page!.snapshot, pageHash: current.pageHash,
        last: page[page.length - 1].original, ...(current.sourceAfter !== undefined && { sourceAfter: current.sourceAfter }) }) } : {}) };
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

async function runIn(tx: Tx, ports: Ports, history: DelegatedJobHistory, actor: Actor, m: Mandate,
  record: NonNullable<Awaited<ReturnType<typeof readDelegationWakeupOn>>>, signal: AbortSignal,
  runReads: RunRead[], slot?: Slot): Promise<{ mandateRevision: number; run: NonNullable<Row["run"]> } | undefined> {
  if (!record.occurredAt) return;
  // 原桥本来就拥有事务入口；这里给它当前的同一 Native，不能在持有委托头锁时另起根事务。
  const bridge = createDelegatedRunHost({ ...ports, store: { ...ports.store, withTransaction: work => work(tx) } });
  const proof = await bridge.readOriginalWakeup(actor, m.mandateId, record.eventKey);
  if (proof.status === "unavailable") throw unavailable();
  if (proof.status !== "dispatched" || proof.wakeupId !== record.wakeupId) return;
  const { taskId, runId } = proof;
  const task = await tx.aiTask.findFirst({ where: { id: taskId, ...(slot && { policyRevision: slot.revision }), creationKey: record.dispatchKey,
    policyId: m.mandateId, inputRef: record.wakeupId, ownerId: actor.subjectId, scope: { is: { tenantId: m.tenantId } } },
    select: { scopeId: true, status: true, createdAt: true, inputHash: true, policyRevision: true,
      scope: { select: { tenantId: true, workspaceId: true, kind: true, scopeKey: true } } } });
  if (!task || !task.inputHash || task.scope.tenantId !== m.tenantId
    || !task.policyRevision || task.policyRevision > m.revision) return;
  const key = { scopeId: task.scopeId, taskId, runId };
  const input = await tx.aiTaskActionInput.findFirst({ where: { ...key, fingerprint: task.inputHash, toolCode: "delegation.wakeup" },
    select: { payload: true } });
  const source = input?.payload;
  const delegationHash = hash({ mandateId: m.mandateId, mandateRevision: task.policyRevision, policyRevision: m.policy!.revision,
    policyHash: m.policy!.sourceHash, wakeupId: record.wakeupId, dispatchKey: record.dispatchKey });
  if (!source || typeof source !== "object" || Array.isArray(source) || slot && source.eventHash !== slot.envelopeHash
    || source.eventKey !== record.eventKey || source.occurredAt !== record.occurredAt
    || hash(source) !== task.inputHash || hash(source.delegation ?? null) !== delegationHash) return;
  // 跨期补查时，事件归原应检期，受理占用归原登记期。不能用当前周期替换任一个。
  const period = source.period;
  if (!period || typeof period !== "object" || Array.isArray(period) || typeof period.start !== "string"
    || typeof period.end !== "string") return;
  const admissionPeriod = delegationBudgetPeriod(m, new Date(period.start));
  if (Date.parse(admissionPeriod.start) !== Date.parse(period.start) || Date.parse(admissionPeriod.end) !== Date.parse(period.end))
    return;
  // Task.createdAt 是数据库事务时间，Run.authorizedAt 会在复权时更新。两者都不能证明检查已开始。
  const run = await tx.aiRun.findFirst({ where: { scopeId: key.scopeId, taskId, id: runId, sequence: 1 },
    select: { status: true, startedAt: true, endedAt: true } });
  if (!run || run.startedAt && (run.startedAt.getTime() < Date.parse(record.occurredAt) || run.endedAt && run.endedAt < run.startedAt))
    return;
  const unsettled = await aiTaskHasUnsettledExecution(tx, key.scopeId, taskId, { tenantId: m.tenantId,
    workspaceId: task.scope.workspaceId, ...(task.scope.kind === "TENANT" && { kind: "TENANT" as const }) });
  const original = await planIn(tx, ports, history, actor, key, task.scope, task.inputHash, delegationHash, signal);
  const read = structuredClone({ actor, record, taskId, runId });
  if (await ports.canReadRunIn(tx, structuredClone(read)) !== true) throw unavailable();
  runReads.push(read);
  // 当前委托头可因暂停或撤销前进；原受理修订只取已与冻结输入核同的 Task 原值。
  return { mandateRevision: task.policyRevision, run: { taskId, runId, taskStatus: task.status, runStatus: run.status,
    createdAt: task.createdAt.toISOString(), startedAt: run.startedAt?.toISOString() ?? null, endedAt: run.endedAt?.toISOString() ?? null,
    startedWithinWindow: run.startedAt && slot?.deadline ? run.startedAt.getTime() < Date.parse(slot.deadline) : null,
    admissionPeriod, unsettled, ...original } };
}

async function rowIn(tx: Tx, ports: Ports, history: DelegatedJobHistory, actor: Actor, m: Mandate,
  slot: Slot, now: Date, signal: AbortSignal, runReads: RunRead[]): Promise<Row> {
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
  const original = await runIn(tx, ports, history, actor, m, record, signal, runReads, slot);
  return original ? { ...base, observation: "located", run: original.run } : unknown;
}

export function bindJobHistory(history: DelegatedJobHistory, host: {
  db: Ports["db"]; serial: { isolationLevel: "Serializable"; maxWait: number; timeout: number };
  preset: Mandate["presetRef"]; open(m: Mandate, signal: AbortSignal): Ports; requireData(tx: Tx): Promise<unknown>;
}) {
  const { db, serial } = host;
  const read = async <T>(mandateId: string, signal: AbortSignal,
    work: (tx: Tx, ports: Ports, actor: Actor, m: Mandate, now: Date, runReads: RunRead[]) => Promise<T>) => {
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
      const runReads: RunRead[] = [], result = await work(tx, ports, actor, m, ports.clock(), runReads);
      await host.requireData(tx);
      const current = await history.memberIn(tx);
      if (!current || hash(current) !== hash(actor)) throw unavailable();
      await authorize();
      // 后续行与来源复读可能跨过原 Run 撤权；本人和委托读权不能替代逐笔原结果读权。
      for (const read of runReads) {
        signal.throwIfAborted();
        if (await ports.canReadRunIn(tx, structuredClone(read)) !== true) throw unavailable();
      }
      signal.throwIfAborted();
      return result;
    }, serial);
  };
  history.attach(async (request, signal) => {
    const { mandateId, firstPeriodStart, after } = request;
    return read(mandateId, signal, async (tx, ports, actor, m, now, runReads): Promise<Page> => {
      const periods = closedPeriods(m, firstPeriodStart, now);
      const expected = await expectedIn(tx, history, m, periods, actor, after), rows: Row[] = [];
      for (const slot of expected.slots) {
        signal.throwIfAborted();
        rows.push(await rowIn(tx, ports, history, actor, m, slot, now, signal, runReads));
      }
      if ((await expectedIn(tx, history, m, periods, actor, after)).proof !== expected.proof) throw unavailable();
      return { mandateId, revision: m.revision, policyRevision: m.policy!.revision, policyHash: m.policy!.sourceHash,
        timeZone: m.policy!.timeZone, periods, observedAt: now.toISOString(), sourceComplete: expected.complete, counts: expected.counts, rows,
        ...(expected.next !== undefined && { next: expected.next }) };
    });
  });
  history.attachOriginal?.(async (request, signal) => {
    const { mandateId, eventKey } = request;
    return read(mandateId, signal, async (tx, ports, actor, m, now, runReads): Promise<OriginalResult> => {
      // 原输入已由原桥核绑定；这里不要求当前事件仍在列表内，也不重建当时的新办授权。
      const record = await readDelegationWakeupOn(tx, m, eventKey);
      const result = { mandateId, revision: m.revision, originalMandateRevision: null, policyRevision: m.policy!.revision, policyHash: m.policy!.sourceHash,
        eventKey, occurredAt: record?.occurredAt ?? null, observedAt: now.toISOString() };
      if (!record) return { ...result, observation: "not_observed" };
      if (record.status === "blocked_self_trigger" || record.status === "coalesced") return { ...result, observation: record.status };
      const original = await runIn(tx, ports, history, actor, m, record, signal, runReads);
      return original ? { ...result, originalMandateRevision: original.mandateRevision, observation: "located", run: original.run }
        : { ...result, observation: "unknown" };
    });
  });
}
