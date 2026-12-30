/** Frontend observation & control contracts for continuous delegated goals (AGW-07.3).
 * Keeps single-round execution outcomes separate from long-lived mandate status,
 * preserves non-mixed calls/tokens/money budget facts, and decouples UI from HTTP transport. */
import type {
  AiDelegationMandateDraft,
  AiDelegationMandateStatus,
  AiWakeupDispatchOutcomeDraft
} from '@rental-os/platform-contracts/ai-delegation-mandate';
import { CoreReadMandateItemSchema } from '@rental-os/core-contracts/ai';

export type AgentMandateWaitState =
  | 'waiting_event'
  | 'waiting_schedule'
  | 'waiting_budget'
  | 'waiting_human_approval'
  | 'waiting_external_receipt'
  | 'running_round'
  | 'unknown_reconcile_required'
  | 'stopped';

export interface AgentMandateBudgetUsageView {
  /** 企业收紧后的同周期上限。旧来源省略，无法核对时显式为 null。 */
  effectivePeriodCalls?: number | null;
  /** Original ledger window, with an exclusive upper bound. */
  period?: { start: string; end: string };
  /** Missing/null means ledger not observed — NEVER display as zero. */
  observed: boolean;
  periodCallsUsed: number | null;
  periodInputTokensUsed: number | null;
  periodOutputTokensUsed: number | null;
  periodMoneyMinorUnitsUsed: number | null;
  currencyCode: string | null;
}

export interface AgentMandateRoundOutcomeView {
  runId: string;
  taskId: string;
  review?: 'result' | 'sources_changed';
  roundStatus: 'succeeded' | 'partial' | 'waiting_human' | 'failed' | 'unknown';
  receiptSummary: string;
  finishedAt: string | null;
}

export interface AgentMandateWakeupLogItem {
  wakeupId: string;
  eventKey: string;
  occurredAt: string;
  disposition: AiWakeupDispatchOutcomeDraft['disposition'];
  dispatchKey?: string;
  summary: string;
}

export type MandateLocator = {
  mandateId: string;
  revision: number;
  round?: Pick<AgentMandateRoundOutcomeView, 'taskId' | 'runId'>;
  /** 仅在本次访问中使用。轮次和等待原因可以在控制修订不变时更新。 */
  notice?: { reason: NonNullable<ReturnType<typeof mandateNotice>>; status: AiDelegationMandateStatus; until: number;
    handoff?: string };
};

const validId = (id: string) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(id);

/** 任务、运行共同定位一轮，不能把委托号或可复用的批次派发键当成运行号。 */
export function mandateRoundMatches(round: AgentMandateRoundOutcomeView | null, expected?: MandateLocator['round']) {
  return !!round && validId(round.taskId) && validId(round.runId)
    && (!expected || round.taskId === expected.taskId && round.runId === expected.runId)
    && ['succeeded', 'partial', 'waiting_human', 'failed', 'unknown'].includes(round.roundStatus)
    && (round.finishedAt === null || typeof round.finishedAt === 'string' && Number.isFinite(Date.parse(round.finishedAt)))
    && typeof round.receiptSummary === 'string' && !!round.receiptSummary.trim();
}

/** 合并事件共享派发键，但每个事件及其唤醒编号都须唯一。 */
export function validMandateWakeups(items: readonly AgentMandateWakeupLogItem[], hasMore?: boolean, anchors: readonly string[] = []) {
  if (!Array.isArray(items) || hasMore !== undefined && typeof hasMore !== 'boolean' || hasMore && !items.length) return false;
  const events = new Set(anchors), wakeups = new Set<string>();
  for (const item of items) {
    if (!item || !validId(item.eventKey) || !validId(item.wakeupId)
      || item.dispatchKey !== undefined && !validId(item.dispatchKey)
      || events.has(item.eventKey) || wakeups.has(item.wakeupId)
      || typeof item.occurredAt !== 'string' || !Number.isFinite(Date.parse(item.occurredAt))
      || typeof item.summary !== 'string' || !item.summary.trim()) return false;
    events.add(item.eventKey);
    wakeups.add(item.wakeupId);
  }
  return true;
}

export interface AgentContinuousMandateItem {
  continuity?: ReturnType<typeof CoreReadMandateItemSchema.shape.continuity.parse>;
  /** Current authorized name, independent of the stored title and target revision. */
  targetLabel?: string;
  canResume?: boolean;
  /** Trigger checks within the visible source window. A dispatch still needs its own result receipt. */
  coverage?: { from: string; through: string; nextAt: string | null; awaiting: number; missed: number;
    interrupted?: number; historyTruncated?: boolean;
    unverified: number; firstGapAt: string | null; firstDeadline?: string | null; partial: boolean };
  mandate: AiDelegationMandateDraft;
  waitState: AgentMandateWaitState;
  nextWakeupSummary: string;
  activeRunningCount: number;
  waitingCount: number;
  lastRound: AgentMandateRoundOutcomeView | null;
  budgetUsage: AgentMandateBudgetUsageView;
  recentWakeups: readonly AgentMandateWakeupLogItem[];
  hasMoreWakeups?: boolean;
  pendingUnknownOperation?: {
    operationId: string;
    expectedRevision: number;
    action: 'pause' | 'resume' | 'revoke';
    submittedAt: string;
  } | null;
}

export type AgentMandateMutationOutcome =
  // Historical receipts are not current state. The panel rereads the list after reconciliation.
  | { status: 'observed'; tenantId: string; mandateId: string; operationId: string;
      action: 'pause' | 'resume' | 'revoke'; revision: number; outcome: 'paused' | 'active' | 'revoked' }
  | { status: 'unknown'; operationId: string; retryable: false; nextAction: 'reconcile' }
  | { status: 'unavailable' | 'not_observed' }
  | { status: 'rejected'; tenantId: string; mandateId: string; operationId: string;
      action: 'pause' | 'resume' | 'revoke'; expectedRevision: number; reason: string };

export interface AgentMandateCreateInput {
  operationId: string;
  target?: { objectId: string; revision: string };
  title: string;
  purpose: string;
  trigger: AiDelegationMandateDraft['triggerAllowlist'][number];
  periodWindow: AiDelegationMandateDraft['budget']['periodWindow'];
  perWakeupCalls: number;
  periodCalls: number;
  perWakeupInputTokens: number;
  periodInputTokens: number;
  perWakeupOutputTokens: number;
  periodOutputTokens: number;
  maxActiveRuns: number;
  maxTotalPendingTasks: number;
  coalesceWindowMs: number;
  maxCoalescedEventsPerBatch: number;
  expiresAt: string;
}

export type AgentMandateCreateOutcome =
  | { status: 'ok'; mandateId: string; operationId: string; revision: number; replayed: boolean }
  | { status: 'rejected'; reason: string };

export interface AgentMandateWatchLimits {
  triggerKinds: readonly AgentMandateCreateInput['trigger']['kind'][];
  periodCalls: Record<AgentMandateCreateInput['periodWindow'], number>;
}

export interface AgentContinuousMandatesSource {
  /** Independent original-receipt permission when the task page serves a different skill. */
  receiptPermission?: { resource: string; action: string };
  /** The Core supplies bounded lookups and registered triggers. Choices carry no execution rights. */
  readWatch?: {
    preset: { coreId: string; presetId: string; templateVersion: string };
    /** Only a registered page in this Core. A composite key can supply multiple declared route parameters. */
    targetPage?: { pageId: string; objectType: string } & (
      { parameter: string } | { parameters(objectId: string): Readonly<Record<string, string>> }
    );
    title: readonly [string, string];
    purpose: readonly [string, string];
    targetLabel: readonly [string, string];
    triggers: readonly { label: readonly [string, string]; value: AgentMandateCreateInput['trigger'] }[];
    targets(input: { search: string; offset: number; signal: AbortSignal }): Promise<{
      items: readonly { objectId: string; revision: string; label: string }[];
      nextOffset: number | null;
    }>;
  };
  list(input: {
    statusFilter: 'all' | 'active_waiting' | 'paused' | 'ended';
    cursor?: string | null;
    signal: AbortSignal;
  }): Promise<{
    items: readonly AgentContinuousMandateItem[];
    checkedAt?: string;
    nextCursor: string | null;
    hostReady: boolean;
    watchEnabled?: boolean;
    watchLimits?: AgentMandateWatchLimits;
  }>;
  readMandate?(input: { mandateId: string; signal: AbortSignal }): ReturnType<AgentContinuousMandatesSource['list']>;
  listWakeups?(input: { mandateId: string; revision: number; beforeEventKey?: string; signal: AbortSignal }): Promise<{
    mandateId: string; revision: number; items: readonly AgentMandateWakeupLogItem[]; hasMore: boolean;
  }>;
  create?(input: AgentMandateCreateInput & { signal: AbortSignal }): Promise<AgentMandateCreateOutcome>;
  readWakeup?(input: { mandateId: string; eventKey: string; signal: AbortSignal }): Promise<
    | { status: 'observed'; mandateId: string; eventKey: string; wakeupId: string; dispatchKey: string; round: AgentMandateRoundOutcomeView }
    | { status: 'unknown'; retryable: false }
  >;
  reconcileCreation?(input: { operationId: string; signal: AbortSignal }): Promise<
    Extract<AgentMandateCreateOutcome, { status: 'ok' }> | { status: 'unknown'; operationId: string; retryable: false }
  >;
  transition(input: {
    mandateId: string;
    expectedRevision: number;
    operationId: string;
    action: 'pause' | 'resume' | 'revoke';
    reason: string;
    signal: AbortSignal;
  }): Promise<AgentMandateMutationOutcome>;
  reconcileOperation(input: {
    mandateId: string;
    operationId: string;
    signal: AbortSignal;
  }): Promise<AgentMandateMutationOutcome>;
}

export function mandateStatusBucket(status: AiDelegationMandateStatus): 'active_waiting' | 'paused' | 'ended' {
  if (status === 'active') return 'active_waiting';
  if (status === 'paused') return 'paused';
  return 'ended';
}

/** 原账用量保留在停止后的记录里。只有仍可等待触发的委托才展示可用次数。 */
export function mandateCalls({ mandate, budgetUsage, waitState, pendingUnknownOperation }: AgentContinuousMandateItem) {
  const original = mandate.budget.period.maxCalls;
  const { effectivePeriodCalls, periodCallsUsed } = budgetUsage;
  const ceiling = effectivePeriodCalls === undefined ? original
    : effectivePeriodCalls !== null && Number.isSafeInteger(effectivePeriodCalls) && effectivePeriodCalls >= 0
      ? Math.min(original, effectivePeriodCalls) : null;
  const used = budgetUsage.observed && periodCallsUsed !== null && Number.isSafeInteger(periodCallsUsed) && periodCallsUsed >= 0
    ? periodCallsUsed : null;
  const remaining = ceiling === null || used === null ? null : Math.max(0, ceiling - used);
  const available = mandate.status === 'active' && !pendingUnknownOperation
    && (waitState === 'waiting_event' || waitState === 'waiting_schedule' || waitState === 'waiting_budget' && remaining === 0);
  return { original, ceiling, used, remaining, available };
}

export function canResumeMandate(item: AgentContinuousMandateItem) {
  if (item.mandate.status !== 'paused' || item.canResume === false || item.pendingUnknownOperation
    || item.waitState === 'unknown_reconcile_required' || item.waitState === 'waiting_budget') return false;
  // 旧来源不带企业上限，仍由原服务逐次裁定。显式未核实的限制不能回退为原额度。
  return item.budgetUsage.effectivePeriodCalls === undefined || (mandateCalls(item).remaining ?? 0) > 0;
}

export function mandateNextTime({ mandate, coverage, budgetUsage, waitState }: AgentContinuousMandateItem) {
  if (mandate.status === 'revoked' || mandate.status === 'expired') return;
  const at = waitState === 'waiting_budget' && budgetUsage.observed ? budgetUsage.period?.end
    : waitState === 'waiting_schedule' && mandate.status === 'active' && !coverage?.awaiting ? coverage?.nextAt : null;
  if (at && Date.parse(at) < Date.parse(mandate.expiresAt)) return at;
}

/** Only a server observation can bound a live offer. A bad projection must
 * not mask other original receipts or fall back to the browser clock. */
export function mandateContinuity(item: AgentContinuousMandateItem, checkedAt?: number) {
  const parsed = CoreReadMandateItemSchema.shape.continuity.safeParse(item.continuity);
  if (!parsed.success) return null;
  if (!parsed.data?.handoff) return parsed.data;
  const { handoff } = parsed.data;
  const { firstDueAt, nextDeadline, status, acceptedAt, level, notification } = handoff;
  const first = Date.parse(firstDueAt), live = status === 'waiting' || status === 'offered';
  if (checkedAt === undefined || !(first <= checkedAt) || first < Date.parse(item.mandate.validFrom)
    || first >= Date.parse(item.mandate.expiresAt) || nextDeadline && Date.parse(nextDeadline) <= first
    || live && (item.mandate.status !== 'active' || !nextDeadline || Date.parse(nextDeadline) <= checkedAt)
    || status === 'waiting' && (level !== 0 || notification !== 'none')
    || status === 'offered' && (!level || notification !== 'delivered' && notification !== 'read')
    || status === 'accepted' && (!level || nextDeadline || !acceptedAt || Date.parse(acceptedAt) < first || Date.parse(acceptedAt) > checkedAt)
    || status !== 'accepted' && acceptedAt || status === 'restricted' && nextDeadline) return { ...parsed.data, handoff: null };
  return parsed.data;
}

export function handoffNoticeKey(item: AgentContinuousMandateItem) {
  const work = item.continuity?.handoff;
  if (work) return JSON.stringify([work.firstDueAt, work.level, work.status, work.notification, work.nextDeadline, work.acceptedAt]);
}

export function mandateHandoffLabel(item: AgentContinuousMandateItem, label: (zh: string, en: string) => string) {
  const handoff = item.continuity?.handoff;
  if (handoff === undefined) return;
  switch (handoff?.status) {
    case 'waiting': return label('等待原负责人处理', 'Waiting for the owner');
    case 'offered': return label('已通知接手，等待确认', 'Handoff sent, awaiting acceptance');
    case 'restricted': return label('无人接手，任务已暂停，待管理者处理', 'No one accepted. Task paused for manager review.');
    case 'accepted': return label('已确认接手', 'Handoff accepted');
    default: return label('接手情况待核对', 'Handoff unverified');
  }
}

/** 消息页和工作台每份委托只提示一个原因。停用后仍核对未决原键，
 * 已中断的触发不算漏检，单轮有结果也不代表业务交付或持续目标结束。 */
export function mandateNotice(item: AgentContinuousMandateItem & { controlBlocked?: boolean }) {
  const { coverage, waitState, lastRound, budgetUsage } = item;
  if (item.controlBlocked) return 'storage';
  if (item.continuity?.handoff?.status === 'restricted') return 'restricted';
  if (item.continuity?.handoff?.status === 'offered') return 'handoff';
  if (item.pendingUnknownOperation || waitState === 'unknown_reconcile_required' || lastRound?.roundStatus === 'unknown'
    || item.recentWakeups.some(entry => entry.disposition === 'reconcile_required')) return 'reconcile';
  if (item.mandate.status !== 'active') return;
  if (waitState === 'waiting_human_approval' || lastRound?.roundStatus === 'waiting_human') return 'approval';
  if (lastRound?.roundStatus === 'failed') return 'reconcile';
  if (coverage?.missed) return 'missed';
  if (waitState === 'waiting_budget' && coverage?.awaiting && coverage.firstDeadline && budgetUsage.observed && budgetUsage.period
    && Date.parse(coverage.firstDeadline) <= Date.parse(budgetUsage.period.end)) return 'budget';
  if (waitState === 'stopped') return 'stopped';
  if (coverage?.unverified || coverage?.partial || coverage?.historyTruncated
    || lastRound?.roundStatus === 'partial' || lastRound?.review === 'sources_changed') return 'coverage';
  if (lastRound?.roundStatus === 'succeeded' && lastRound.review === 'result') return 'result';
}
