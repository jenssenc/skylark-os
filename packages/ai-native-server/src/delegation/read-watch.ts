/** 单对象、单能力的只读巡检。公共层核原委托、日历、派发和累计用量，
 * 业务来源、对象权限、事件与结果摘要由提供该能力的 Core 在同一事务中复核。 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { sqltag as sql } from '@prisma/client/runtime/library';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { AI_DELEGATION_MANDATE_VERSION, validateAiDelegationMandateDraft,
  type AiDelegationMandateDraft as Mandate, type AiWakeupTriggerEnvelopeDraft as Envelope } from '@rental-os/platform-contracts/ai-delegation-mandate';
import type { PlatformPrincipalAuthority, PlatformPrincipalLease } from '@rental-os/platform-server/principal';
import { dueAutomationSchedule, previewAutomationSchedule } from '@rental-os/platform-server/automation';
import { createAiEventWakeupBridge } from './event-wakeup-bridge';
import { createPrismaDelegationMandateStore, createPrismaDelegationWakeupStore, readDelegationWakeupRecord,
  readDelegationActivePeriodsOn } from './prisma-delegation-mandate.store';
import type { DelegationMandateService } from './delegation-mandate.service';
import { runDelegatedReadOn } from './read-round';
import type { AiTaskTransactionBoundary } from '../task-transactions';

type Tx = Prisma.TransactionClient;
type Actor = PlatformPrincipalLease['principal'];

type Principals = Pick<PlatformPrincipalAuthority<Tx>, 'lock'>;
export interface ReadWatchFact {
  hash: string;
  revision: string;
  label?: string;
  eligible: boolean;
  partial: boolean;
}
export interface ReadWatchHost<Fact extends ReadWatchFact> {
  enabled: boolean;
  lock(tx: Tx, actor: Actor): Promise<PlatformPrincipalLease>;
  configuration(tx: Tx, lease?: PlatformPrincipalLease): Promise<{ templateVersion: string; templateDigest: string }>;
  mapping(principals: Principals): {
    readOn(tx: Tx, actor: Actor, id: string): Promise<Fact>;
    revalidateOn(tx: Tx, actor: Actor, original: Fact): Promise<Fact>;
  };
  events?: {
    pending(tx: Tx, mandate: Mandate, fact: Fact, now: Date): Promise<{ envelope: Envelope; replayUntil: Date }[]>;
    window(tx: Tx, mandate: Mandate, fact: Fact, now: Date, eligible: (at: number) => boolean): Promise<{
      matches: { row: { id: string; occurredAt: Date; replayUntil: Date } }[]; unverified: number;
    }>;
  };
  resultHash(fact: Fact, at: Date): string;
  summary(fact: Fact | undefined, at: Date, resultHash: string): { receiptSummary: string; review?: 'sources_changed' | 'result' };
}
export interface ReadWatchDefinition {
  coreId: string;
  objectType: string;
  preset: { presetId: string; templateVersion: string };
  scene: { code: string; version: string };
  capability: { id: string; version: string };
  permissions: readonly string[];
  triggers: Mandate['triggerAllowlist'];
  roleDigest?(user: PlatformPrincipalLease['user']): string;
}

const day = 86400000, offset = 8 * 3600000;
const scanIntervalMs = 60000, scanPageSize = 20, roundTimeoutMs = 10000;
const denied = () => Error('AI_READ_WATCH_UNAVAILABLE');
const defaultRoleDigest = (user: PlatformPrincipalLease['user']) => hash({
  tenantId: user.tenantId, userId: user.id, permissions: [...user.permissions].sort(), dataScope: user.dataScope,
});
const subject = (m: Mandate): Actor => ({ tenantId: m.tenantId, subjectId: m.principal.userId, audience: 'operator' });
function periodStart(window: Mandate['budget']['periodWindow'], now: Date) {
  const local = new Date(now.getTime() + offset);
  local.setUTCMinutes(0, 0, 0);
  if (window !== 'hourly') local.setUTCHours(0);
  if (window === 'weekly') local.setUTCDate(local.getUTCDate() - (local.getUTCDay() + 6) % 7);
  if (window === 'monthly') local.setUTCDate(1);
  return new Date(local.getTime() - offset);
}

// 只读投影与扣减沿用同一个北京时间窗口。跨月不能按固定天数折算。
function periodEnd(window: Mandate['budget']['periodWindow'], start: Date) {
  const next = new Date(start.getTime() + offset);
  if (window === 'monthly') next.setUTCMonth(next.getUTCMonth() + 1);
  else if (window === 'hourly') next.setUTCHours(next.getUTCHours() + 1);
  else next.setUTCDate(next.getUTCDate() + (window === 'weekly' ? 7 : 1));
  return new Date(next.getTime() - offset);
}

const activeSince = (m: Mandate) => Math.max(Date.parse(m.updatedAt), Date.parse(m.validFrom));

function calendar(m: Mandate, startsAt = activeSince(m)) {
  const trigger = m.triggerAllowlist[0];
  const daily = trigger.kind === 'schedule' && trigger.scheduleId === 'daily-09-00';
  return { kind: 'daily', timeZone: 'Asia/Shanghai', weekdays: daily ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5], localTime: '09:00',
    startsAt: new Date(startsAt).toISOString(), endsAt: new Date(m.expiresAt).toISOString(),
    catchUp: 'latest', catchUpHours: 15, catchUpLimit: 1, missingTime: 'skip', repeatedTime: 'earlier', overlap: 'queue_one' };
}

function schedule(m: Mandate, now: Date): Envelope | undefined {
  const trigger = m.triggerAllowlist[0];
  if (trigger.kind !== 'schedule' || !['weekday-09-00', 'daily-09-00'].includes(trigger.scheduleId)) return;
  const [due] = dueAutomationSchedule(calendar(m), new Date(activeSince(m) - 1).toISOString(), now.toISOString()).occurrences;
  if (!due) return;
  const eventKey = trigger.scheduleId + ':' + due.localDate;
  return { contractVersion: AI_DELEGATION_MANDATE_VERSION, tenantId: m.tenantId, trigger,
    eventKey, occurredAt: due.at, causalityChain: [{ origin: 'schedule', eventId: eventKey }] };
}

const watchTasks = (m: Mandate) => ({ policyId: m.mandateId, ownerId: m.principal.userId,
  ownerKind: 'AUTOMATION', audience: 'AUTOMATION', scopeKind: 'TENANT',
  scope: { kind: 'TENANT', tenantId: m.tenantId, workspaceId: null } } as const);
export const watchWakeups = (m: Mandate): Prisma.SystemParameterSetWhereInput => ({ tenantId: m.tenantId,
  module: { startsWith: 'ai-delegation-wakeup:' }, status: 'EFFECTIVE', AND: [
    { content: { path: ['schema'], equals: 'delegation-wakeup-1' } },
    { content: { path: ['mandateId'], equals: m.mandateId } },
  ] });

export const watchRecordSelect = { id: true, module: true, versionNo: true, content: true, createdAt: true } as const;
const roundSelect = {
  id: true, sceneCode: true, sceneVersion: true, status: true, inputRef: true, traceId: true, creationKey: true, inputHash: true,
  createdAt: true, inputRevision: true, policyRevision: true, policyExpiresAt: true,
  runs: { take: 2, select: { id: true, status: true, actorKind: true, actorId: true, sequence: true, endedAt: true,
    leaseOwnerId: true, leaseExpiresAt: true, _count: { select: { gatewayInvocations: true } } } },
  steps: { take: 2, select: { runId: true, sequence: true, inputRef: true, toolCode: true, toolVersion: true,
    status: true, effect: true, requestFingerprint: true, resultRef: true } }
} satisfies Prisma.AiTaskSelect;

type RoundTask = Prisma.AiTaskGetPayload<{ select: typeof roundSelect }>;
type WatchRow = Prisma.SystemParameterSetGetPayload<{ select: typeof watchRecordSelect }>;
export async function watchOccupancy(tx: Tx, mandate: Mandate) {
  const rows = await tx.aiTask.groupBy({ by: ['status'], where: { ...watchTasks(mandate),
    status: { in: ['QUEUED', 'RUNNING', 'CANCEL_REQUESTED', 'WAITING_INPUT', 'WAITING_CONFIRMATION', 'WAITING_EXTERNAL'] } }, _count: true });
  let activeRunningCount = 0, waitingHumanOrExternalCount = 0;
  for (const row of rows) {
    if (row.status.startsWith('WAITING_')) waitingHumanOrExternalCount += row._count;
    else activeRunningCount += row._count;
  }
  return { activeRunningCount, waitingHumanOrExternalCount };
}

/** 候选来自按发生时间、原事件键排序的有界窗口。按原顺序分批后优先核对最早到期的整批，
 * 未选批次仍在原事件源里，不能因为等待合并而错过另一个窗口的重放期限。 */
export function nextWatchBatch(m: Mandate, events: readonly Envelope[], deadlines: ReadonlyMap<string, Date>, now: Date) {
  const { coalesceWindowMs, maxCoalescedEventsPerBatch } = m.concurrency;
  const expires = Date.parse(m.expiresAt);
  const batches: { first: Envelope; related: Envelope[]; windowEnd: number; deadline: number }[] = [];
  for (const event of events) {
    if (event.trigger.kind === 'schedule') return { first: event, related: [] };
    const deadline = Math.min(expires, deadlines.get(event.eventKey)?.getTime() ?? 0);
    if (!(deadline > now.getTime())) continue;
    const at = Date.parse(event.occurredAt);
    const batch = batches.at(-1);
    if (!batch || at >= batch.windowEnd || batch.related.length + 1 >= maxCoalescedEventsPerBatch) {
      batches.push({ first: event, related: [], windowEnd: at + coalesceWindowMs, deadline });
    } else {
      batch.related.push(event);
      batch.deadline = Math.min(batch.deadline, deadline);
    }
  }
  // 已闭合的批次可立即派发。同一截止时刻优先较早的原事件。
  return batches.filter(batch => batch.related.length + 1 === maxCoalescedEventsPerBatch
    || batch.windowEnd <= now.getTime() || now.getTime() + scanIntervalMs + roundTimeoutMs >= batch.deadline)
    .sort((a, b) => a.deadline - b.deadline)[0];
}

async function watchRows(tx: Tx, m: Mandate, keys: string[]) {
  if (!keys.length) return [];
  return tx.systemParameterSet.findMany({ where: { ...watchWakeups(m),
    OR: keys.map(key => ({ content: { path: ['eventKey'], equals: key } })) },
    take: keys.length + 1, select: watchRecordSelect });
}

export function createReadWatchLedger<Fact extends ReadWatchFact>(definition: ReadWatchDefinition, host?: ReadWatchHost<Fact>) {
  const { coreId, objectType, preset, scene, capability, triggers, roleDigest = defaultRoleDigest } = definition;
  const watchable = (m: Pick<Mandate, 'triggerAllowlist' | 'scope' | 'target' | 'presetRef' | 'principal' | 'autonomyBoundary' | 'allowedCapabilities'>) =>
    m.scope.kind === 'tenant' && m.principal.audience === 'operator' && m.target?.tenantId === m.scope.tenantId
    && m.target.coreId === coreId && m.target.objectType === objectType && !m.target.container && !!m.target.revision
    && m.autonomyBoundary === 'read' && m.presetRef.coreId === coreId && m.presetRef.presetId === preset.presetId
    && m.allowedCapabilities.length === 1 && m.allowedCapabilities[0].id === capability.id
    && m.allowedCapabilities[0].version === capability.version
    && m.presetRef.templateVersion === preset.templateVersion && m.triggerAllowlist.length === 1
    && triggers.some(trigger => hash(trigger) === hash(m.triggerAllowlist[0]));

  function verifiedRound(task: RoundTask, m: Mandate, wakeupId: string) {
    const [run] = task.runs, [step] = task.steps;
    if (task.sceneCode !== scene.code || task.sceneVersion !== scene.version || task.status !== 'SUCCEEDED'
      || !wakeupId || task.inputRef !== wakeupId || task.traceId !== wakeupId || !task.inputHash || task.policyRevision !== task.inputRevision
      || !task.policyRevision || task.policyRevision > m.revision || task.policyExpiresAt?.getTime() !== Date.parse(m.expiresAt)
      || task.runs.length !== 1 || run.sequence !== 1 || run.status !== 'SUCCEEDED' || !run.endedAt
      || run.leaseOwnerId !== null || run.leaseExpiresAt !== null || run.actorKind !== 'AUTOMATION'
      || run.actorId !== m.principal.userId || run._count.gatewayInvocations !== 0
      || task.steps.length !== 1 || step.runId !== run.id || step.sequence !== 1 || step.inputRef !== wakeupId
      || step.toolCode !== capability.id || step.toolVersion !== capability.version
      || step.requestFingerprint !== task.inputHash || step.status !== 'SUCCEEDED' || step.effect !== 'NONE'
      || !step.resultRef || !/^[a-f0-9]{64}$/.test(step.resultRef)) return null;
    return { runId: run.id, finishedAt: run.endedAt.toISOString(), resultHash: step.resultRef };
  }

  /** 一个原 Task 对应一次能力调用。只有全部原 Step 和派发能互证、无模型调用，才可认定零 token。
   * 列表可同时核对当前页的失联记录，避免再读一次已核实的原任务。 */
  async function readWatchUsage(tx: Tx, m: Mandate, now: Date, visible: readonly WatchRow[] = []) {
    const visibleIds = new Set(visible.map(row => row.id));
    const recovered = new Set<string>();
    let latestRecovered: WatchRow | undefined;
    const unavailable = (pendingUnknown = false) => ({ available: false, latestRecovered, pendingUnknown } as const);
    if (!watchable(m) || m.budget.period.maxCalls > 200 || m.budget.perWakeup.maxCalls !== 1
      || [m.budget.period, m.budget.perWakeup].some(limit => limit.maxMoneyMinorUnits !== undefined
        || limit.maxInputTokens !== 0 || limit.maxOutputTokens !== 0)) return unavailable();
    const start = periodStart(m.budget.periodWindow, now);
    const originals = new Map<string, { wakeupId: string; createdAt: Date }>();
    // 200 是单期调用上限，不是整个委托的事件数。失联原键可能跨期或来自同一合并批次。
    // 沿同一事务逐页核实，任一未决即停止新派发，不因翻页或跨期重置占用。
    let before: WatchRow | undefined;
    for (;;) {
      const rows: WatchRow[] = await tx.systemParameterSet.findMany({ where: { ...watchWakeups(m),
        content: { path: ['status'], equals: 'unknown' },
        ...(before && { OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } }] }) },
        select: watchRecordSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 201 });
      if (!rows.length) break;
      const page = rows.slice(0, 200);
      const verified = await originalRounds(tx, m, page).catch(() => undefined);
      if (!verified) return unavailable(true);
      let pending = false;
      for (const [index, { record, round }] of verified.entries()) {
        if (record.status !== 'unknown' || !round) { pending = true; continue; }
        if (visibleIds.has(page[index].id)) recovered.add(record.wakeupId);
        // 同窗口事件保留独立回执，只按第一条事件的派发键计一次。
        if (record.batchId) continue;
        const row = page[index];
        latestRecovered ??= row;
        if (row.createdAt < start) continue;
        if (originals.has(record.dispatchKey) || originals.size >= 200) return unavailable(true);
        originals.set(record.dispatchKey, { wakeupId: record.wakeupId, createdAt: row.createdAt });
      }
      if (pending) return unavailable(true);
      if (rows.length <= page.length) break;
      before = page.at(-1);
    }
    const tasks = await tx.aiTask.findMany({ where: { ...watchTasks(m), createdAt: { gte: start } }, take: 201, select: roundSelect });
    const dispatches = await tx.systemParameterSet.findMany({ where: { ...watchWakeups(m), createdAt: { gte: start },
      content: { path: ['status'], equals: 'dispatched' } }, select: watchRecordSelect, take: 201 });
    if (tasks.length > 200 || dispatches.length + originals.size !== tasks.length) return unavailable();
    for (const row of dispatches) {
      const record = readDelegationWakeupRecord(row, m.tenantId, m.mandateId);
      if (!record || record.status !== 'dispatched' || originals.has(record.dispatchKey)) return unavailable();
      originals.set(record.dispatchKey, { wakeupId: record.wakeupId, createdAt: row.createdAt });
    }
    for (const task of tasks) {
      if (!task.creationKey) return unavailable();
      const original = originals.get(task.creationKey);
      // 两者均使用同一 PostgreSQL 事务的 CURRENT_TIMESTAMP，防止跨批次借用旧收据。
      if (!original || original.createdAt.getTime() !== task.createdAt.getTime()
        || !verifiedRound(task, m, original.wakeupId)) return unavailable();
      originals.delete(task.creationKey);
    }
    return { available: true, readWithoutModel: true, latestRecovered, pendingUnknown: false, recovered,
      periodCallsUsed: tasks.length, periodInputTokensUsed: 0, periodOutputTokensUsed: 0,
      period: { start: start.toISOString(), end: periodEnd(m.budget.periodWindow, start).toISOString() } } as const;
  }

  /** 在已核权的委托快照中，按原事件、同一批次和同事务原任务核对。一个合并批次只读一次任务。 */
  async function originalRounds(tx: Tx, m: Mandate, rows: WatchRow[]) {
    const byEvent = new Map<string, { record: NonNullable<ReturnType<typeof readDelegationWakeupRecord>>; createdAt: Date }>();
    const collect = (row: WatchRow) => {
      const record = readDelegationWakeupRecord(row, m.tenantId, m.mandateId);
      if (!record || byEvent.has(record.eventKey)) throw denied();
      byEvent.set(record.eventKey, { record, createdAt: row.createdAt });
      return record;
    };
    const requested = rows.map(collect);
    // 首事件可能已移出本次获权的对象范围。只查询原批次凭据，不返回其业务信息。
    const missing = new Set(requested.flatMap(row => row.batchId && !byEvent.has(row.batchId) ? [row.batchId] : []));
    for (const row of await watchRows(tx, m, [...missing])) collect(row);
    const keys = [...new Set(requested.map(row => row.dispatchKey))];
    const tasks = keys.length ? await tx.aiTask.findMany({ where: { ...watchTasks(m), archivedAt: null,
      creationKey: { in: keys } }, select: roundSelect, take: keys.length + 1 }) : [];
    const byDispatch = new Map(tasks.map(task => [task.creationKey, task]));
    if (tasks.length !== byDispatch.size || tasks.length > keys.length) throw denied();
    return requested.map(record => {
      const first = byEvent.get(record.batchId ?? record.eventKey);
      const task = byDispatch.get(record.dispatchKey);
      if (!first || first.record.batchId || first.record.dispatchKey !== record.dispatchKey
        || first.record.status !== 'dispatched' && first.record.status !== 'unknown'
        || !task || task.createdAt.getTime() !== first.createdAt.getTime()) return { record };
      if (record.batchId) {
        const start = Date.parse(first.record.occurredAt ?? ''), at = Date.parse(record.occurredAt ?? '');
        if (m.triggerAllowlist[0].kind !== 'domain_event' || m.concurrency.maxCoalescedEventsPerBatch < 2
          || !(at >= start && at < start + m.concurrency.coalesceWindowMs)
          || byEvent.get(record.eventKey)!.createdAt.getTime() !== first.createdAt.getTime()
          || (record.status === 'coalesced' ? first.record.status !== 'dispatched' : first.record.status !== 'unknown')) return { record };
      }
      const proof = verifiedRound(task, m, first.record.wakeupId);
      return { record, round: proof ? { task, proof } : undefined };
    });
  }

  /** 历史页只证明本页的原键，不因其他轮次待核或整期账目不可用而撤销已核实的回执。 */
  async function readRecoveredWakeups(tx: Tx, m: Mandate, rows: WatchRow[]) {
    if (!watchable(m)) return new Set<string>();
    const unknown = rows.filter(row => readDelegationWakeupRecord(row, m.tenantId, m.mandateId)?.status === 'unknown');
    const verified = unknown.length ? await originalRounds(tx, m, unknown).catch(() => []) : [];
    return new Set(verified.flatMap(({ record, round }) => round ? [record.wakeupId] : []));
  }

  /** 只比对触发、原派发和已结束的核对步骤，不补跑。时刻表最多回看七天，
   * 业务事件只看当前获权的显式关系。暂停和撤销不抹去先前的漏检。 */
  async function readWatchCoverage(tx: Tx, m: Mandate, now: Date, observation?: Fact) {
    const trigger = m.triggerAllowlist[0];
    if (!watchable(m)) return;
    const { periods, truncated } = await readDelegationActivePeriodsOn(tx, m);
    const last = periods.at(-1);
    if (!last) return;
    const expires = Date.parse(m.expiresAt);
    const through = new Date(Math.min(now.getTime(), last.end - 1));
    const since = trigger.kind === 'schedule' ? Math.max(periods[0].start, through.getTime() - 7 * day) : periods[0].start;
    if (through.getTime() < since) return;
    const activeAt = (at: number) => periods.find(period => period.start <= at && at < period.end);
    const from = new Date(since).toISOString();
    const coverage = { from, through: through.toISOString(), nextAt: null as string | null, firstDeadline: null as string | null,
      awaiting: 0, missed: 0, interrupted: 0, unverified: 0, firstGapAt: null as string | null,
      partial: observation?.partial ?? true, historyTruncated: truncated && since === periods[0].start };
    const expected = new Map<string, { at: string; deadline: number; period: typeof last }>();
    if (trigger.kind === 'schedule') {
      const timetable = calendar(m, since);
      if (m.status === 'active' && now.getTime() < expires) {
        const next = previewAutomationSchedule(calendar(m), coverage.through, new Date(now.getTime() + 7 * day).toISOString(), 1);
        coverage.nextAt = next.occurrences[0]?.at ?? null;
      }
      const recent = previewAutomationSchedule(timetable, new Date(since - 1).toISOString(), coverage.through);
      for (const slot of recent.occurrences) {
        const at = Date.parse(slot.at), period = activeAt(at);
        if (!period) continue;
        const key = trigger.scheduleId + ':' + slot.localDate;
        expected.set(key, { at: slot.at, deadline: at + timetable.catchUpHours * 3600000, period });
      }
    } else {
      if (!observation?.eligible || !host?.events) return;
      const { matches, unverified } = await host.events.window(tx, m, observation, through, at => !!activeAt(at));
      coverage.unverified = unverified;
      for (const { row } of matches) {
        const period = activeAt(row.occurredAt.getTime());
        if (!period) throw denied();
        expected.set(row.id, { at: row.occurredAt.toISOString(), deadline: row.replayUntil.getTime(), period });
      }
    }
    if (!expected.size) return coverage;
    const records = await watchRows(tx, m, [...expected.keys()]);
    for (const { record, round } of await originalRounds(tx, m, records)) {
      const slot = expected.get(record.eventKey)!;
      if (!slot) throw denied();
      if (!round || round.task.policyRevision !== slot.period.revision
        || Date.parse(record.occurredAt ?? '') !== Date.parse(slot.at)) coverage.unverified++;
      expected.delete(record.eventKey);
    }
    for (const slot of expected.values()) {
      // 成员在补检窗口关闭前主动停止，与到期仍未派发分开。恢复只处理恢复时刻后的事件。
      if (slot.period.end < expires && slot.period.end < slot.deadline) {
        coverage.interrupted++;
      } else if (slot.deadline > now.getTime() && slot.period.end > now.getTime()) {
        coverage.awaiting++;
        const deadline = new Date(Math.min(slot.deadline, expires)).toISOString();
        if (!coverage.firstDeadline || deadline < coverage.firstDeadline) coverage.firstDeadline = deadline;
      } else {
        coverage.missed++;
        coverage.firstGapAt ??= slot.at;
      }
    }
    return coverage;
  }

  async function watchReceipt(tx: Tx, m: Mandate, eventKey: string, observation?: Fact, known?: WatchRow) {
    if (!watchable(m)) return null;
    const rows = known ? [known] : await watchRows(tx, m, [eventKey]);
    if (rows.length !== 1) return null;
    const [{ record, round }] = await originalRounds(tx, m, rows);
    if (!round || record.eventKey !== eventKey) return null;
    const { task, proof } = round;
    const summary = host?.summary(observation, task.createdAt, proof.resultHash)
      ?? { receiptSummary: '原核对已结束，当前依据需重新核实', review: 'sources_changed' as const };
    return { wakeupId: record.wakeupId, dispatchKey: record.dispatchKey,
      round: { taskId: task.id, runId: proof.runId, finishedAt: proof.finishedAt, roundStatus: 'succeeded' as const,
        ...summary } };
  }
  return { watchable, roleDigest, readWatchUsage, readRecoveredWakeups, readWatchCoverage, watchReceipt };
}

export type ReadWatchLifecycle = ReturnType<typeof startReadWatch>;

/** 同一事务内先锁账号和委托，再验证触发、运行、收据和跨期边界。 */
export function startReadWatch<Fact extends ReadWatchFact>(input: {
  db: PrismaClient; clock(): Date; host: ReadWatchHost<Fact>; transactions: AiTaskTransactionBoundary<Tx>;
  definition: ReadWatchDefinition;
  ledger: ReturnType<typeof createReadWatchLedger<Fact>>;
  authorize(tx: Tx, principals: Principals, actor: Actor): Promise<void>;
  limit(tx: Tx, mandate: Mandate, signed: PlatformPrincipalLease): Promise<number>;
  service(tenantId: string, tx: Tx, verify: (m: Mandate) => Promise<void>, effectivePeriodCalls: number): DelegationMandateService<Tx>;
}) {
  const { db, clock, host, transactions } = input;
  const { scene, capability, permissions, coreId, preset } = input.definition;
  const { watchable, roleDigest, watchReceipt } = input.ledger;
  let stopped = false, timer: ReturnType<typeof setInterval> | undefined, active: Promise<void> | undefined;
  let afterTenant = '';
  let positions = new Map<string, string>(), previous = new Map<string, string>();
  let lastScanAt: string | null = null, sourceUnavailable = false;
  async function check(tenantId: string, mandateId: string, principal: Actor) {
    await db.$transaction(async tx => {
      const signed = await host.lock(tx, principal);
      const store = createPrismaDelegationMandateStore<Tx>({ tenantId, withTransaction: work => work(tx) });
      const mandate = await store.lockMandateIn(tx, tenantId, mandateId);
      const now = clock();
      if (!mandate || !watchable(mandate) || mandate.status !== 'active' || mandate.principal.userId !== principal.subjectId
        || now.getTime() >= Date.parse(mandate.expiresAt) || Date.parse(mandate.validFrom) > now.getTime()) return;
      const scheduled = schedule(mandate, now);
      if (mandate.triggerAllowlist[0].kind === 'schedule' && !scheduled) return;
      // 在读取业务对象前先核企业开关。派发门禁仍需在原事务内核算实际用量。
      const effectivePeriodCalls = await input.limit(tx, mandate, signed);
      if (!effectivePeriodCalls) return;
      const principals: Pick<PlatformPrincipalAuthority<Tx>, 'lock'> = { async lock(native, actor, tenant, member) {
        if (native !== tx || tenant !== tenantId || member || actor.subjectId !== principal.subjectId
          || actor.tenantId !== tenantId || actor.audience !== 'operator') throw denied();
        return signed;
      } };
      const verify = async (m: Mandate) => {
        if (stopped || hash(m) !== hash(mandate)) throw denied();
        const current = await signed.revalidate();
        if (m.principal.rolePolicyDigest !== roleDigest(current)) throw denied();
        const config = await host.configuration(tx, signed);
        if (m.presetRef.templateDigest !== config.templateDigest || m.presetRef.templateVersion !== config.templateVersion) throw denied();
        await input.authorize(tx, principals, principal);
      };
      const mandates = input.service(tenantId, tx, verify, effectivePeriodCalls);
      const mapping = host.mapping(principals);
      const confirmed = new Map<string, Envelope>();
      const deadlines = new Map<string, Date>();
      // 等待锁、核对用量或读取原对象期间可能跨过补检或事件重放截止时间。
      const open = (event: Envelope, at: Date) => event.trigger.kind === 'schedule'
        ? schedule(mandate, at)?.eventKey === event.eventKey
        : (deadlines.get(event.eventKey)?.getTime() ?? 0) > at.getTime();
      const wakeups = createPrismaDelegationWakeupStore<Tx>({ tenantId, withTransaction: work => work(tx), sources: {
        async listCandidateMandatesIn() { return [mandate]; },
        async verifyTriggerIn(native, m, event) {
          const trusted = confirmed.get(event.eventKey);
          if (native !== tx || !trusted || hash(event) !== hash(trusted) || m.revision !== mandate.revision || !open(trusted, clock())) return 'unavailable';
          return 'current';
        },
        readSlotOccupancyIn: native => watchOccupancy(native, mandate),
        // 本轮按原事件时间一次核对闭合批次。迟到事件重新核验，不能追加到已交付的历史结果。
        async findOpenCoalesceBatchIn() { return null; },
        async appendToCoalesceBatchIn() { throw denied(); }
      } });
      if (scheduled && await wakeups.findWakeupByEventKeyIn(tx, tenantId, mandateId, scheduled.eventKey)) return;
      // 先核当前订阅、成员权限及剩余额度。即使本次没有新事件，扫描也不能在失权、
      // 额度耗尽或未知占用期间反复读取业务对象。实际派发前仍由桥接器重新核账。
      const admission = await mandates.authorizeMandateDispatchIn(tx, { tenantId, mandateId });
      if (!admission.allowed || stopped || scheduled && !open(scheduled, clock())) return;
      const original = await mapping.readOn(tx, principal, mandate.target!.objectId);
      if (!original.eligible) return;
      if (scheduled) confirmed.set(scheduled.eventKey, scheduled);
      else for (const { envelope, replayUntil } of await host.events?.pending(tx, mandate, original, now) ?? []) {
        if (await wakeups.findWakeupByEventKeyIn(tx, tenantId, mandateId, envelope.eventKey)) continue;
        confirmed.set(envelope.eventKey, envelope);
        deadlines.set(envelope.eventKey, replayUntil);
      }
      const batch = nextWatchBatch(mandate, [...confirmed.values()], deadlines, clock());
      if (!batch) return;
      const { first, related } = batch;
      const bridge = createAiEventWakeupBridge({ mandates, store: wakeups, clock: () => clock().toISOString(), dispatcher: {
        async dispatchWakeupRunIn(native, request) {
          const { dispatchKey, wakeupId, eventKeys, nextCausalityChain, wakeupLimit } = request;
          if (wakeupLimit.maxCalls !== 1 || wakeupLimit.maxInputTokens !== 0 || wakeupLimit.maxOutputTokens !== 0
            || wakeupLimit.maxMoneyMinorUnits !== undefined) throw denied();
          const events = eventKeys.map(key => confirmed.get(key));
          if (events.some(event => !event)) throw denied();
          const inputHash = hash({ target: mandate.target, observation: original.hash, events, nextCausalityChain });
          const result = await runDelegatedReadOn(native, { db, transactions, clock, scene, mandate, capability,
            dispatchKey, wakeupId, inputHash,
            async authorizeOn() {
              if (stopped) throw denied();
              const user = await signed.revalidate();
              return { permissions: user.permissions.filter(p => permissions.includes(p)),
                dataScope: user.dataScope, locationScope: { mode: 'selected', locationIds: [] } };
            },
            async readOn(database) {
              const current = await mapping.revalidateOn(database, principal, original);
              const task = await database.aiTask.findFirstOrThrow({ where: { ...watchTasks(mandate), creationKey: dispatchKey,
                inputRef: wakeupId, inputHash }, select: { createdAt: true } });
              // 两张原表均以 PostgreSQL 的事务开始时间入账。锁等待跨期时回滚，留待下次按原事件核对。
              if (periodStart(mandate.budget.periodWindow, task.createdAt).getTime()
                !== periodStart(mandate.budget.periodWindow, now).getTime()) throw denied();
              if (!current.eligible || original.hash !== current.hash || current.revision !== original.revision) throw denied();
              return { resultHash: host.resultHash(current, task.createdAt) };
            }
          });
          await verify(mandate);
          return result;
        }
      } });
      const [outcome] = await bridge.handleTrigger(first, related);
      if (outcome?.disposition === 'dispatched') {
        const receipt = await watchReceipt(tx, mandate, first.eventKey, original);
        const finished = clock();
        if (!receipt || receipt.dispatchKey !== outcome.dispatchKey || receipt.wakeupId !== outcome.wakeupId
          || receipt.round.taskId !== outcome.taskId || receipt.round.runId !== outcome.runId
          || !open(first, finished) || related.some(event => !open(event, finished))
          || finished < now || now < periodStart(mandate.budget.periodWindow, finished)
          || finished.getTime() >= Date.parse(mandate.expiresAt) || stopped) throw denied();
      }
    }, { isolationLevel: 'Serializable', maxWait: 2500, timeout: roundTimeoutMs });
  }
  async function tick() {
    // 存量委托允许带时区偏移。分页前按实际时刻筛选，单条时间损坏也不能阻断其他租户的巡检。
    const at = clock().toISOString();
    const eligible = sql`s."status" = 'effective' AND s."module" LIKE 'ai-delegation-head:%'
      AND s."content"->>'schema' = 'delegation-head-1'
      AND s."content"#>>'{mandate,presetRef,coreId}' = ${coreId}
      AND s."content"#>>'{mandate,presetRef,presetId}' = ${preset.presetId}
      AND s."content"#>>'{mandate,status}' = 'active'
      AND CASE WHEN pg_input_is_valid(s."content"#>>'{mandate,validFrom}', 'timestamptz')
                AND pg_input_is_valid(s."content"#>>'{mandate,expiresAt}', 'timestamptz')
           THEN (s."content"#>>'{mandate,validFrom}')::timestamptz <= ${at}::timestamptz
            AND (s."content"#>>'{mandate,expiresAt}')::timestamptz > ${at}::timestamptz ELSE false END`;
    // 先轮转有候选的租户，再从每个租户上次检查的位置续读。候选只用于定位，
    // 进入原事务后仍须锁定成员、重读委托、核权和核账。
    const tenants = await db.$queryRaw<{ tenantId: string; wrapped: boolean }[]>`
      SELECT t."id" AS "tenantId", t."id" <= ${afterTenant} AS wrapped FROM "Tenant" t
      WHERE t."status" = 'active' AND EXISTS (
        SELECT 1 FROM "SystemParameterSet" s WHERE s."tenantId" = t."id" AND ${eligible})
      ORDER BY wrapped, t."id" LIMIT ${scanPageSize}`;
    if (stopped) return;
    const cursors = tenants.map(({ tenantId }, turn) => ({ tenantId, turn,
      anchor: positions.get(tenantId) ?? previous.get(tenantId) ?? '' }));
    // 每个租户先取一份，再按同一顺序分配余量。只回传本轮要检查的委托。
    const rows = !cursors.length ? [] : await db.$queryRaw<{ id: string; tenantId: string; content: Prisma.JsonValue }[]>`
      SELECT h."id", c."tenantId", h."content"
      FROM jsonb_to_recordset(${JSON.stringify(cursors)}::jsonb) AS c("tenantId" text, anchor text, turn int)
      CROSS JOIN LATERAL (
        SELECT s."id", s."content" FROM "SystemParameterSet" s
        WHERE s."tenantId" = c."tenantId" AND ${eligible}
        ORDER BY (s."id" <= c.anchor), s."id" LIMIT ${scanPageSize - cursors.length + 1}
      ) h
      ORDER BY ROW_NUMBER() OVER (PARTITION BY c.turn ORDER BY (h."id" <= c.anchor), h."id"), c.turn
      LIMIT ${scanPageSize}`;
    if (stopped) return;
    // 两次读取都成功后才转动游标。只保留近两轮出现过的租户，不缓存委托内容或授权。
    if (!tenants.length || tenants.some(t => t.wrapped)) {
      previous = tenants.length ? positions : new Map();
      positions = new Map();
    }
    afterTenant = rows.at(-1)?.tenantId ?? tenants.at(-1)?.tenantId ?? '';
    // 只记录本进程对委托源的观察，不用扫描成功推断某个租户或用户已办理。
    lastScanAt = clock().toISOString();
    sourceUnavailable = false;
    for (const row of rows) {
      if (stopped) return;
      // 坏记录和单次失败也须前移。下一圈仍按原事件键和收据核对，不能阻塞同页其他委托。
      positions.set(row.tenantId, row.id);
      try {
        const m = (row.content as Prisma.JsonObject)?.mandate;
        if (!validateAiDelegationMandateDraft(m) || m.tenantId !== row.tenantId || !watchable(m)) continue;
        if (m.triggerAllowlist[0].kind === 'schedule' && !schedule(m, clock())) continue;
        await check(row.tenantId, m.mandateId, subject(m));
      }
      catch { console.warn('delegation_watch_round_unavailable'); }
    }
  }
  return {
    watchStatus() {
      if (!host.enabled) return { state: 'disabled', lastScanAt } as const;
      if (stopped) return { state: 'stopped', lastScanAt } as const;
      if (sourceUnavailable) return { state: 'unavailable', lastScanAt } as const;
      return { state: lastScanAt ? 'observed' : 'starting', lastScanAt } as const;
    },
    onApplicationBootstrap() {
      if (!host.enabled || stopped || timer) return;
      const start = () => {
        if (!active && !stopped) active = tick().catch(() => {
          sourceUnavailable = true;
          console.warn('delegation_watch_source_unavailable');
        })
          .finally(() => { active = undefined; });
      };
      timer = setInterval(start, scanIntervalMs);
      timer.unref();
      start();
    },
    async onModuleDestroy() {
      stopped = true;
      if (timer) clearInterval(timer);
      await active;
    }
  };
}
