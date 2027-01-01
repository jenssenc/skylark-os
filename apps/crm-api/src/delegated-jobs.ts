/** 选装宿主在原后台节拍内消费已登记的长期委托。扫描只定位，原事件桥登记 Task/Run，
 * 领取、批准、提交与失应答恢复均归原持久执行器。没有独立授权时不能借用只读巡检。 */
import { type CoreAiPresetReference, type CoreMandateHandoffLocator, CoreMandateHandoffLocatorSchema,
  recoverableCoreAiCapabilities, resolveCoreAiPreset } from "@rental-os/core-contracts/ai";
import { coreAiTemplateDigest } from "@rental-os/platform-core-host";
import { dueAutomationSchedule } from "@rental-os/platform-server/automation";
import { AI_DELEGATION_MANDATE_VERSION, validateAiDelegationMandateDraft, validateAiWakeupTriggerEnvelopeDraft,
  type AiDelegationMandateDraft as Mandate, type AiWakeupTriggerEnvelopeDraft as Trigger } from "@rental-os/platform-contracts/ai-delegation-mandate";
import { requestFingerprint as hash } from "@rental-os/platform-contracts/request-fingerprint";
import { createAiBodyStorageDatabase } from "@rental-os/ai-native-server/task-persistence";
import { createAiTaskTransactionBoundary } from "@rental-os/ai-native-server/task-transactions";
import { createDelegatedRunHost, createDelegatedRunWorker, createDelegationMandateService, createReadMandates,
  createPrismaDelegationMandateStore, createPrismaDelegationWakeupStore, readDelegationWakeupRecord,
  delegationCalendar, delegationCatchUpDeadline, type DelegatedRunPorts, type DelegatedWorkerPorts,
  type DelegationMandateServicePorts } from "@rental-os/ai-native-server/delegation";
import type { RentalHostAssembly } from "@rental-os/rental-api/assembly";
import type { RentalHostCoreContext } from "@rental-os/rental-api/additional-cores";
import { bindJobHistory, type DelegatedJobHistory } from "./delegated-job-history";

type Tx = Parameters<DelegatedRunPorts["authorizeIn"]>[0];
type Host = Pick<RentalHostAssembly, "catalogue" | "coreReadSources" | "rental" | "additionalCores">;
type Native = Pick<DelegatedRunPorts, "db" | "transactions">;
type HandoffPosition = Pick<CoreMandateHandoffLocator, "taskId" | "itemId">;
type Source = Pick<DelegatedRunPorts, "canReadRunIn"> & Partial<Pick<DelegatedRunPorts, "authorizeIn">>
  & Pick<DelegationMandateServicePorts<Tx>, "authority" | "budgetUsage"> & {
    /** 业务端按原事件时间及原键有界选取尚未登记、仍可新办的首项，复核因果链、来源和补查截止。
     * 只有原权威确证前项过期且原政策、顺序及因果允许后续独立事项继续时，才能在源端排除前项。
     * 缺权、来源或继续依据须拒绝，不能用 null 冒充没有事项；宿主不凭 verifyIn 的截止时间越项或补造去重记录。 */
    events?: {
      nextIn(tx: Tx, mandate: Readonly<Mandate>): Promise<Trigger | null>;
      verifyIn(tx: Tx, mandate: Readonly<Mandate>, trigger: Readonly<Trigger>): Promise<Date | null>;
    };
    worker?(mandates: DelegatedRunPorts["mandates"]): DelegatedWorkerPorts;
  };
export interface DelegatedJobSelection {
  readonly preset: CoreAiPresetReference;
  readonly scene: DelegatedRunPorts["scene"];
  /** 既有作业沿用原选择；新增核对入口默认只读，兼办时必须显式选 run。 */
  readonly mode?: "history" | "run";
  /** 原成员读取与 Worker 分开装配。不得从浏览器参数拼装主体。 */
  readonly history?: DelegatedJobHistory;
  /** 原待办权威按 taskId/itemId 的 JavaScript 字符串顺序选取本委托在 after 后的首项到期或未决事项。
   * 每轮有界处理，位置只供下轮续取，重启从头核原号；只能转交原 createReadMandates 的 handoff。
   * 与新办的能力、模型及余额分开装配。不配置时不猜待办，也不宣称已完成到期升级。 */
  readonly handoff?: (context: Native & { tenantId: string; host: Host }) => {
    nextIn(tx: Tx, mandate: Readonly<Mandate>, query: Readonly<{ after?: HandoffPosition }>): Promise<CoreMandateHandoffLocator | null>;
    service: Pick<NonNullable<ReturnType<typeof createReadMandates>["handoff"]>, "advance">;
  };
  /** 静态参加者。不得缓存成员、对象授权或引用 HTTP 会话。 */
  connect(context: Native & { tenantId: string; host: Host }): Source;
}
const unavailable = () => Error("delegated_job_unavailable");
const serial = { isolationLevel: "Serializable", maxWait: 2500, timeout: 5000 } as const;
const ownership = (m: Mandate) => ({ scope: { is: { tenantId: m.tenantId } }, ownerKind: "AUTOMATION",
  ownerId: m.principal.userId, audience: "AUTOMATION", policyId: m.mandateId } as const);

/** 只定位原事项，结束短事务后由原 handoff 自己锁原主体、待办、派发及 GUI 围栏。
 * 这里不授权接手、不发送通知，不持有查询事务等待另一事务的升级或停办。 */
async function advanceHandoff(native: Native, host: Host, route: DelegatedJobSelection, seen: Mandate, signal: AbortSignal,
  after: HandoffPosition | undefined, remember: (position?: HandoffPosition) => void) {
  if (!seen.policy?.escalation?.length) return false;
  if (!route.handoff) throw unavailable();
  const participant = route.handoff({ ...native, host, tenantId: seen.tenantId });
  if (typeof participant?.nextIn !== "function" || typeof participant.service?.advance !== "function") throw unavailable();
  let blocked = false;
  for (let count = 0; count < 4; count++) {
    if (signal.aborted) return true;
    const point = await native.db.$transaction(async tx => {
      signal.throwIfAborted();
      await host.coreReadSources.catalogueForTransaction(tx).requireDataCapabilityAvailable("ai-native");
      const store = createPrismaDelegationMandateStore<Tx>({ tenantId: seen.tenantId, withTransaction: work => work(tx) });
      const current = await store.lockMandateIn(tx, seen.tenantId, seen.mandateId);
      if (!current || hash(current) !== hash(seen)) throw unavailable();
      const value = await participant.nextIn(tx, structuredClone(current), after ? { after: { ...after } } : {});
      signal.throwIfAborted();
      if (value === null) return;
      const point = CoreMandateHandoffLocatorSchema.parse(value);
      if (after && !(point.taskId > after.taskId || point.taskId === after.taskId && point.itemId > after.itemId))
        throw unavailable();
      const task = await tx.aiTask.findFirst({ where: { ...ownership(current), id: point.taskId, revision: point.taskRevision,
        policyRevision: current.revision, sceneCode: route.scene.code, sceneVersion: route.scene.version, archivedAt: null },
        select: { id: true, revision: true } });
      if (!task || task.id !== point.taskId || task.revision !== point.taskRevision) throw unavailable();
      return point;
    }, serial);
    if (!point) { remember(); return blocked; }
    after = { taskId: point.taskId, itemId: point.itemId };
    // 不依赖未知通知是否前进来轮换。位置来自原权威的稳定次序，不是授权或一次性执行凭据。
    remember(after);
    if (signal.aborted) return true;
    // 丢应答只留原事项供下轮核对；不能改键、重新通知或借升级结果授权 Worker。
    const result = await participant.service.advance(point);
    if (!["waiting", "offered", "stopped", "restricted", "unknown"].includes(result)) throw unavailable();
    blocked ||= result === "stopped" || result === "restricted" || result === "unknown";
  }
  return blocked;
}

// 即使原触发已离开新办窗口，批准或失应答后的续办仍从原任务定位。这里不取得租约。
async function pendingIn(tx: Tx, m: Mandate, scene: DelegatedRunPorts["scene"], now: Date, after: string) {
  const task = await tx.aiTask.findFirst({ where: { ...ownership(m), archivedAt: null,
    policyRevision: m.revision, sceneCode: scene.code, sceneVersion: scene.version, id: { gt: after },
    status: { in: ["QUEUED", "RUNNING", "WAITING_CONFIRMATION", "WAITING_EXTERNAL"] },
    runs: { some: { sequence: 1, status: { in: ["QUEUED", "RUNNING"] },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] } } },
    select: { id: true, inputRef: true, creationKey: true }, orderBy: { id: "asc" } });
  if (!task) return;
  if (!task.inputRef || !task.creationKey) throw unavailable();
  const rows = await tx.systemParameterSet.findMany({ where: { tenantId: m.tenantId, status: "EFFECTIVE",
    module: { startsWith: "ai-delegation-wakeup:" }, AND: [
      { content: { path: ["mandateId"], equals: m.mandateId } }, { content: { path: ["wakeupId"], equals: task.inputRef } }
    ] }, take: 2, select: { id: true, module: true, versionNo: true, content: true } });
  const record = rows.length === 1 && readDelegationWakeupRecord(rows[0], m.tenantId, m.mandateId);
  if (!record || record.wakeupId !== task.inputRef || record.dispatchKey !== task.creationKey || record.status !== "dispatched")
    throw unavailable();
  return { id: task.id, eventKey: record.eventKey };
}

function scheduled(m: Mandate, now: Date): Trigger[] {
  const trigger = m.triggerAllowlist[0];
  if (trigger.kind !== "schedule") return [];
  const start = Math.max(Date.parse(m.validFrom), Date.parse(m.updatedAt));
  if (now.getTime() < start) return [];
  const due = dueAutomationSchedule(delegationCalendar(m), new Date(start - 1).toISOString(), now.toISOString());
  return due.occurrences.map(({ localDate, at }) => {
    const eventKey = trigger.scheduleId + ":" + localDate;
    return { contractVersion: AI_DELEGATION_MANDATE_VERSION, tenantId: m.tenantId, trigger, eventKey,
      occurredAt: at, causalityChain: [{ origin: "schedule", eventId: eventKey }] };
  });
}

function openJob(native: Native, host: Host, route: DelegatedJobSelection, seen: Mandate, signal: AbortSignal) {
  const { tenantId, mandateId } = seen, { db } = native, { scene } = route;
  const clock = () => new Date();
  const current = async (tx: Tx) => {
    if (signal.aborted) throw unavailable();
    const catalogue = host.coreReadSources.catalogueForTransaction(tx);
    await catalogue.requireDataCapabilityAvailable("ai-native");
    await catalogue.availability.requireAvailable(route.preset.coreId, tenantId);
    if (signal.aborted) throw unavailable();
  };
  const unit = { tenantId, withTransaction: <T>(work: (tx: Tx) => Promise<T>) => db.$transaction(work, serial) };
  const store = createPrismaDelegationMandateStore<Tx>(unit);
  const source = route.connect({ ...native, host, tenantId });
  if (typeof source?.canReadRunIn !== "function" || typeof source.authority?.verifyOriginalReceiptReadIn !== "function")
    throw unavailable();
  const mandates = createDelegationMandateService({ store, authority: source.authority, budgetUsage: source.budgetUsage,
    clock: () => clock().toISOString() });
  const same = (m: Mandate) => hash(m) === hash(seen);
  const reopen = async (tx: Tx) => {
    await current(tx);
    const locked = await store.lockMandateIn(tx, tenantId, mandateId);
    if (!locked || !same(locked)) throw unavailable();
    return locked;
  };
  // 仅事件桥的新建事务受补查截止限制。Worker 在自己的事务内已经核过原派发记录，
  // 仍须核原事件及当前授权，不得按新的补查窗口另起任务。
  let admitting: Tx | undefined, deadline = Infinity;
  const wakeups = createPrismaDelegationWakeupStore<Tx>({ tenantId,
    withTransaction: work => unit.withTransaction(async tx => {
      admitting = tx;
      try {
        const result = await work(tx);
        // 持久化 Task、Run 和事件去重键本身也可能等锁。
        if (signal.aborted || Date.now() >= deadline) throw unavailable();
        return result;
      } finally { admitting = undefined; }
    }), sources: {
    async listCandidateMandatesIn(tx) { return [await reopen(tx)]; },
    async verifyTriggerIn(tx, m, event) {
      if (signal.aborted || !same(m) || event.tenantId !== tenantId
        || hash(event.trigger) !== hash(seen.triggerAllowlist[0])) return "unmatched";
      const occurred = Date.parse(event.occurredAt);
      if (event.trigger.kind === "schedule") {
        const at = tx === admitting ? clock() : new Date(occurred);
        if (tx === admitting) deadline = Math.min(deadline, delegationCatchUpDeadline(seen, occurred));
        return scheduled(seen, at).some(item => hash(item) === hash(event)) ? "current" : "unmatched";
      }
      const until = await source.events?.verifyIn(tx, m, event);
      if (!(until instanceof Date) || !Number.isFinite(until.getTime())) return "unavailable";
      if (tx !== admitting) return "current";
      deadline = Math.min(deadline, delegationCatchUpDeadline(seen, occurred, until.getTime()));
      return Date.now() < deadline ? "current" : "unavailable";
    },
    async readSlotOccupancyIn(tx) {
      const counts = await tx.aiTask.groupBy({ by: ["status"], where: { ...ownership(seen),
        status: { in: ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "WAITING_INPUT", "WAITING_CONFIRMATION", "WAITING_EXTERNAL"] }
      }, _count: { _all: true } });
      let activeRunningCount = 0, waitingHumanOrExternalCount = 0;
      for (const row of counts) {
        if (row.status.startsWith("WAITING_")) waitingHumanOrExternalCount += row._count._all;
        else activeRunningCount += row._count._all;
      }
      return { activeRunningCount, waitingHumanOrExternalCount };
    },
    async findOpenCoalesceBatchIn() { return null; },
    async appendToCoalesceBatchIn() { throw unavailable(); }
  } });
  const ports: DelegatedRunPorts = { ...native, mandates, store: wakeups, clock, scene,
    async authorizeIn(tx, request) {
      if (!source.authorizeIn || !same(request.mandate)) return null;
      await current(tx);
      return source.authorizeIn(tx, request);
    },
    canReadRunIn: source.canReadRunIn.bind(source) };
  return { unit, source, ports, reopen, wakeups, mandates };
}

async function consume(native: Native, host: Host, route: DelegatedJobSelection, seen: Mandate, needsApproval: boolean,
  signal: AbortSignal, after: string, remember: (taskId: string) => void) {
  const { tenantId, mandateId } = seen, { scene } = route;
  const { unit, source, ports, reopen, wakeups, mandates } = openJob(native, host, route, seen, signal);
  const { clock } = ports;
  if (typeof source.authorizeIn !== "function" || typeof source.authority.verifyLivePrincipalIn !== "function"
    || typeof source.budgetUsage?.readPeriodUsageIn !== "function" || typeof source.worker !== "function"
    || seen.triggerAllowlist[0].kind === "domain_event" && (!source.events?.nextIn || !source.events.verifyIn)) throw unavailable();
  const bridge = createDelegatedRunHost(ports);
  const worker = source.worker(mandates);
  const run = createDelegatedRunWorker(ports, worker);
  const pending = await unit.withTransaction(async tx => pendingIn(tx, await reopen(tx), scene, clock(), after));
  remember(pending?.id ?? "");
  if (pending) {
    await run({ tenantId, mandateId, eventKey: pending.eventKey }, signal);
    return;
  }
  // 新办前先核原审核与复权接点。旧任务的原结果核对仍交执行器按原步骤裁定。
  if (needsApproval && (typeof worker.approvals?.catalogue?.admits !== "function"
    || typeof worker.approvals.reviewIn !== "function" || typeof worker.approvals.approverIn !== "function")) throw unavailable();
  const event = await unit.withTransaction(async tx => {
    const m = await reopen(tx);
    const gate = await mandates.authorizeMandateDispatchIn(tx, { tenantId, mandateId });
    if (!gate.allowed || hash(gate.mandate) !== hash(m)) return;
    if (m.triggerAllowlist[0].kind === "domain_event") return source.events!.nextIn(tx, m);
    for (const slot of scheduled(m, clock())) {
      const original = await wakeups.findWakeupByEventKeyIn(tx, tenantId, mandateId, slot.eventKey);
      if (!original) return slot;
      if (original.status === "unknown") throw unavailable();
    }
  });
  if (!event || signal.aborted) return;
  if (!validateAiWakeupTriggerEnvelopeDraft(event) || event.tenantId !== tenantId) throw unavailable();
  const [outcome] = await bridge.handleTrigger(event);
  // 已选原事件缺证不能等同于确实无事项；沿本轮原错误口报告，其他委托仍继续。
  if (outcome?.disposition === "unavailable") throw unavailable();
  // 响应丢失或并发重复时不据此再执行；下轮从已持久的原 Task 独立领取。
  if (outcome?.disposition === "dispatched" && !signal.aborted)
    await run({ tenantId, mandateId, eventKey: event.eventKey }, signal);
}

/** 仅从部署目录取原声明和模板摘要。分页游标不保存用户、委托正文或执行权。 */
export function bindDelegatedJobs(database: RentalHostCoreContext["database"], host: Host, routes: readonly DelegatedJobSelection[]) {
  const registered = host.catalogue.registrations;
  const ids = new Set<string>();
  const selected = routes.map(route => {
    const { coreId, presetId, templateVersion } = route.preset;
    const history = route.history, mode = route.mode === undefined ? (history === undefined ? "run" : "history") : route.mode;
    if (mode !== "run" && mode !== "history" || mode === "history" && !history
      || route.handoff !== undefined && typeof route.handoff !== "function"
      || history && (typeof history.attach !== "function" || typeof history.memberIn !== "function")) throw unavailable();
    const ai = registered.get(coreId)?.ai, id = hash(route.preset);
    if (!ai || ids.has(id) || typeof route.connect !== "function" || !route.scene.code || !route.scene.version) throw unavailable();
    ids.add(id);
    const { capabilities, limits } = resolveCoreAiPreset(ai, route.preset, {});
    if (!capabilities.some(item => item.effectLevel !== "read")) throw unavailable();
    const digest = coreAiTemplateDigest(ai, route.preset);
    const fixed = { preset: structuredClone(route.preset), scene: structuredClone(route.scene), connect: route.connect.bind(route),
      ...(route.handoff && { handoff: route.handoff.bind(route) }) };
    return { fixed, history, mode, coreId, presetId, templateVersion, digest, capabilities, approvals: limits.requireApprovalFor,
      after: "", runs: new Map<string, string>(), handoffs: new Map<string, HandoffPosition>() };
  });
  if (!selected.length) throw unavailable();
  const native = { db: createAiBodyStorageDatabase(database, host.rental.secrets), transactions: createAiTaskTransactionBoundary<Tx>() };
  for (const { fixed, history, digest } of selected) {
    if (history) bindJobHistory(history, { db: native.db, serial, preset: { ...fixed.preset, templateDigest: digest },
      open: (mandate, signal) => openJob(native, host, fixed, mandate, signal).ports,
      requireData: tx => host.coreReadSources.catalogueForTransaction(tx).requireDataCapabilityAvailable("ai-native") });
  }
  const jobs = selected.filter(item => item.mode === "run");
  if (!jobs.length) return undefined;
  let next = 0;
  return async (signal: AbortSignal) => {
    if (signal.aborted) return;
    const job = jobs[next];
    next = (next + 1) % jobs.length;
    const { coreId, presetId, templateVersion, digest } = job;
    await host.catalogue.requireDataCapabilityAvailable("ai-native");
    const pageSize = 8;
    const page = await database.systemParameterSet.findMany({
      where: { id: { gt: job.after }, module: { startsWith: "ai-delegation-head:" }, status: "EFFECTIVE", AND: [
        { content: { path: ["schema"], equals: "delegation-head-1" } },
        { content: { path: ["mandate", "status"], equals: "active" } },
        { content: { path: ["mandate", "presetRef"], equals: { coreId, presetId, templateVersion, templateDigest: digest } } },
        { NOT: { content: { path: ["mandate", "autonomyBoundary"], equals: "read" } } }
      ] }, orderBy: { id: "asc" }, take: pageSize, select: { id: true, tenantId: true, versionNo: true, content: true }
    });
    let failed = false;
    for (const row of page) {
      if (signal.aborted) return;
      job.after = row.id;
      const content = row.content;
      const m = content && typeof content === "object" && !Array.isArray(content) && content.mandate;
      if (!validateAiDelegationMandateDraft(m) || m.tenantId !== row.tenantId || m.revision !== row.versionNo
        || m.presetRef.coreId !== coreId || m.presetRef.presetId !== presetId || m.presetRef.templateVersion !== templateVersion
        || m.presetRef.templateDigest !== digest || m.target?.coreId !== coreId || !m.target.revision || !m.policy
        || m.autonomyBoundary === "read" || m.status !== "active" || m.triggerAllowlist.length !== 1
        || Date.parse(m.validFrom) > Date.now() || Date.parse(m.expiresAt) <= Date.now()) continue;
      try {
        // 升级在新办能力、批准、模型及预算检查之前，关页或余额不足不推迟原截止。
        if (await advanceHandoff(native, host, job.fixed, m, signal, job.handoffs.get(row.id), position => {
          job.handoffs.delete(row.id);
          if (position) job.handoffs.set(row.id, position);
        })) continue;
      } catch { failed = true; continue; }
      if (signal.aborted) return;
      const allowed = recoverableCoreAiCapabilities(job.capabilities.filter(c =>
        m.allowedCapabilities.some(ref => c.id === ref.id && c.version === ref.version)));
      const levels = ["read", "simulate", "draft", "commit"];
      if (allowed.length !== m.allowedCapabilities.length || !allowed.some(c => c.effectLevel !== "read")
        || allowed.some(c => levels.indexOf(c.effectLevel) > levels.indexOf(m.autonomyBoundary))) continue;
      const needsApproval = allowed.some(c => c.approvalPolicy === "mandatory_proposal"
        || c.effectLevel === "commit" && !c.delegatedLowRisk
        || job.approvals.some(ref => ref.id === c.id && ref.version === c.version));
      try {
        await consume(native, host, job.fixed, m, needsApproval, signal, job.runs.get(row.id) ?? "", taskId => {
          job.runs.delete(row.id);
          if (taskId) job.runs.set(row.id, taskId);
        });
      } catch { failed = true; }
    }
    if (page.length < pageSize) job.after = "";
    if (failed) throw unavailable();
  };
}
