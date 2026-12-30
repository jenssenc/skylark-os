/** Continuous delegated goals & event-wakeup workbench panel (AGW-07.3).
 * Enforces identity/scope cancellation fences, keeps single-round status distinct
 * from long-lived mandate status, never coerces missing budget ledgers to zero,
 * and reconciles creation and control operations only by the original operationId. */
import { useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { corePageText } from '@rental-os/core-contracts';
import { usePlatformApplication } from '../../application-context';
import { useCoreSession } from '../../core/useCoreSession';
import {
  ActionButton,
  Alert,
  Button,
  ConfirmAction,
  DataTableStatus,
  Drawer,
  EmptyScene,
  Form,
  Input,
  QueryState,
  Segmented,
  Select,
  type DataTableStatusTone
} from '../../components/ui';
import { clearSettingsReference, readSettingsReference, retainSettingsReference } from '../../operation-reference';
import { useLocale } from '../../app/locale';
import { isTransientRefreshError } from '../../runtime';
import { AGENT_TASK_METADATA_READ_WINDOW_MS, mandateTargetPage } from '../workbench/agent-task-sources';
import { ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useAgentTaskReadExpiry } from '../workbench/useAgentTaskReadExpiry';
import type {
  AgentContinuousMandateItem,
  AgentContinuousMandatesSource,
  AgentMandateCreateInput,
  AgentMandateCreateOutcome,
  AgentMandateWatchLimits,
  AgentMandateWaitState,
  MandateLocator
} from './mandate-types';
import { validateAiDelegationMandateDraft } from '@rental-os/platform-contracts';
import { canResumeMandate, mandateCalls, mandateNextTime, mandateNotice, mandateRoundMatches, mandateStatusBucket, validMandateWakeups } from './mandate-types';
import { AgentMandateDetailDrawer } from './AgentMandateDetailDrawer';
import styles from './AgentContinuousMandates.module.css';

type StatusFilter = 'all' | 'active_waiting' | 'paused' | 'ended';

function createOperationId(action: string, mandateId: string): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `mnd_${action}_${mandateId.slice(0, 24)}_${random}`;
}

function waitStateBadge(waitState: AgentMandateWaitState, label: (zh: string, en: string) => string): { text: string; tone: DataTableStatusTone } {
  switch (waitState) {
    case 'running_round': return { text: label('本轮执行中', 'Round running'), tone: 'active' };
    case 'waiting_event': return { text: label('等待业务事件', 'Waiting for event'), tone: 'info' };
    case 'waiting_schedule': return { text: label('等待定时窗口', 'Waiting for schedule'), tone: 'info' };
    case 'waiting_budget': return { text: label('等待下一预算周期', 'Waiting for the next budget period'), tone: 'warning' };
    case 'waiting_human_approval': return { text: label('等待人工审批介入', 'Awaiting human approval'), tone: 'warning' };
    case 'waiting_external_receipt': return { text: label('等待外部回执', 'Awaiting external receipt'), tone: 'warning' };
    case 'unknown_reconcile_required': return { text: label('存在未知操作待核对', 'Unknown · reconcile required'), tone: 'warning' };
    case 'stopped': return { text: label('已停止新派发', 'New dispatch stopped'), tone: 'neutral' };
  }
}

function mandateStatusBadge(status: AgentContinuousMandateItem['mandate']['status'], label: (zh: string, en: string) => string): { text: string; tone: DataTableStatusTone } {
  switch (status) {
    case 'active': return { text: label('委托生效中', 'Mandate active'), tone: 'success' };
    case 'paused': return { text: label('已暂停', 'Paused'), tone: 'warning' };
    case 'revoked': return { text: label('已撤销（终态）', 'Revoked (final)'), tone: 'error' };
    case 'expired': return { text: label('已到期（终态）', 'Expired (final)'), tone: 'neutral' };
  }
}

function budgetBar(used: number | null, max: number): number | null {
  if (used === null || !Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(max) || max <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((used / max) * 100)));
}

type Pending = NonNullable<AgentContinuousMandateItem['pendingUnknownOperation']>;
type ListedMandate = AgentContinuousMandateItem & { controlBlocked?: boolean };
type ListPage = { filter: StatusFilter; cursors: readonly string[] };
type Page = ListPage & { originalId?: string; returnTo?: ListPage };

function locateMandate({ mandate, lastRound }: AgentContinuousMandateItem): MandateLocator {
  return { mandateId: mandate.mandateId, revision: mandate.revision,
    ...(lastRound && { round: { taskId: lastRound.taskId, runId: lastRound.runId } }) };
}

// A browser may keep the original locator across a reload. Neither the request body
// nor permissions or results belong here. The server reauthorizes every lookup.
function storage() {
  try { return window.localStorage; } catch { return undefined; }
}
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/.test(value);
function creationReference(key: string) {
  return readSettingsReference(storage(), key, value => value && typeof value === 'object' && Object.keys(value).length === 1
    && 'operationId' in value && validId(value.operationId) ? { operationId: value.operationId } : null);
}
function controlReference(key: string) {
  return readSettingsReference<Pending>(storage(), key, value => {
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 4
      || !('operationId' in value) || !validId(value.operationId)
      || !('expectedRevision' in value) || typeof value.expectedRevision !== 'number'
      || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1
      || !('action' in value) || !['pause', 'resume', 'revoke'].some(action => value.action === action)
      || !('submittedAt' in value) || typeof value.submittedAt !== 'string' || !Number.isFinite(Date.parse(value.submittedAt))) return null;
    return value as Pending;
  });
}

export interface AgentContinuousMandatesPanelProps {
  role?: import('../workbench/agent-capabilities').AssistantProfile;
  /** 消息中心只显示本页提醒摘要。打开原委托后才重新读取并提供操作。 */
  onOpenUpdates?(target?: MandateLocator): void;
  /** 工作台原地核对一份委托，查看全部时进入已有持续委托页。 */
  onViewAll?(): void;
  initial?: MandateLocator;
  onClearTarget?(): void;
  identityKey: string;
  subjectId: string;
  sessionSignal: AbortSignal;
  tenantId: string;
  coreId: string;
  container?: { type: string; id: string };
  source: AgentContinuousMandatesSource;
  current(): boolean;
}

export function AgentContinuousMandatesPanel(props: AgentContinuousMandatesPanelProps) {
  const [bound, setBound] = useState({ source: props.source, signal: props.sessionSignal, revision: 0 });
  if (bound.source !== props.source || bound.signal !== props.sessionSignal) {
    setBound({ source: props.source, signal: props.sessionSignal, revision: bound.revision + 1 });
    return null;
  }
  return <MandateList key={JSON.stringify([props.identityKey, props.tenantId, props.subjectId, props.coreId,
    props.container, bound.revision, props.initial?.mandateId, props.initial?.revision])} {...props} />;
}

function MandateList({ role, identityKey, source, sessionSignal, tenantId, subjectId, coreId, container, current,
  onOpenUpdates, onViewAll, initial, onClearTarget }: AgentContinuousMandatesPanelProps) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const [page, setPage] = useState<Page>(() => ({ filter: 'all', cursors: [], originalId: source.readMandate ? initial?.mandateId : undefined }));
  const { filter, cursors, originalId } = page;
  const openAfterRead = useRef<MandateLocator | undefined>(initial);
  const activePage = useRef<Page | undefined>(undefined);
  const [next, setNext] = useState<string | null>(null);
  const [items, setItems] = useState<readonly ListedMandate[]>([]);
  const [visibleUntil, setVisibleUntil] = useState(Infinity);
  const [hostReady, setHostReady] = useState(false);
  const [watchEnabled, setWatchEnabled] = useState(false);
  const [watchLimits, setWatchLimits] = useState<AgentMandateWatchLimits>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createOpId, setCreateOpId] = useState(() => createOperationId('create', coreId));
  const [createError, setCreateError] = useState<string | null>(null);
  const flight = useRef<AbortController | null>(null);
  const live = useRef<readonly AgentContinuousMandateItem[]>([]);
  const scope = JSON.stringify(['agent-mandate', tenantId, subjectId, coreId, container?.type, container?.id]);
  const keyFor = (id: string) => scope + ':control:' + id;
  const creationKey = scope + ':create';
  const [creation, setCreation] = useState(() => creationReference(creationKey));
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const ready = useRef<Page | null>(null);
  const openOperation = useRef<string | null>(null);
  const refreshAfterFlight = useRef(false);
  const expired = performance.now() >= visibleUntil;
  const preset = source.readWatch?.preset;
  const canCreateHere = !!source.create && !!source.reconcileCreation && preset?.coreId === coreId
    && (!role || role.skills.some(skill => skill.coreId === coreId && skill.id === preset.presetId
      && skill.configuration?.templateVersion === preset.templateVersion));
  const pageReady = hostReady && !loading && !error && !expired && ready.current === page;
  const formOpen = canCreateHere && createOpen && pageReady && watchEnabled && !!locks && !creation.pending && !creation.blocked;
  // 表单校验可能晚于关闭、换页或撤权返回。只接受仍打开的原表单确认。
  useLayoutEffect(() => {
    openOperation.current = formOpen ? createOpId : null;
    return () => { openOperation.current = null; };
  }, [formOpen, createOpId]);
  const onPage = () => activePage.current === page && !sessionSignal.aborted && !document.hidden && current();
  const reload = () => {
    if (flight.current || !onPage()) return;
    // 断线仍核对同一页。原游标失效时保留筛选，从首屏重新定位。
    setPage(error && !isTransientRefreshError(error) ? { ...page, cursors: [] } : { ...page });
  };
  const showOriginal = (target: string | MandateLocator) => {
    if (!source.readMandate) {
      setPage(typeof target === 'string' ? { ...page } : { filter: 'all', cursors: [] });
      return;
    }
    // 只保存列表定位。控制后原委托可能已移出该筛选，返回时须重读，不能复用原卡片。
    openAfterRead.current = typeof target === 'string' ? undefined : target;
    setPage({ filter: 'all', cursors: [], originalId: typeof target === 'string' ? target : target.mandateId,
      returnTo: originalId ? page.returnTo : { filter, cursors } });
  };
  useAgentTaskReadExpiry(visibleUntil, () => {
    ready.current = null;
    openOperation.current = null;
    live.current = [];
    setItems([]);
    setSelectedId(null);
    setWatchEnabled(false);
    setWatchLimits(undefined);
    setCreateOpen(false);
  });

  useLayoutEffect(() => {
    const withdraw = () => {
      ready.current = null;
      openOperation.current = null;
      live.current = [];
      setItems([]);
      setSelectedId(null);
      setCreateOpen(false);
      setWatchEnabled(false);
    };
    const refresh = () => {
      // A control request may still commit while hidden. Remove the old object
      // projection immediately and recover the operation by its original key.
      if (document.hidden || sessionSignal.aborted) withdraw();
      if (sessionSignal.aborted || document.hidden || !current()) return;
      if (flight.current) { refreshAfterFlight.current = true; return; }
      setCreation(creationReference(creationKey));
      setPage(previous => ({ ...previous }));
    };
    const changed = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith(scope + ':')) refresh();
    };
    window.addEventListener('storage', changed);
    sessionSignal.addEventListener('abort', withdraw);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('storage', changed);
      sessionSignal.removeEventListener('abort', withdraw);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [scope, creationKey, sessionSignal, current]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    activePage.current = page;
    const signal = AbortSignal.any([sessionSignal, controller.signal]);
    const valid = () => !signal.aborted && onPage();
    setBusy(false);
    setLoading(true);
    setError(null);
    ready.current = null;
    refreshAfterFlight.current = false;
    setHostReady(false);
    setCreation(creationReference(creationKey));
    setWatchEnabled(false);
    setWatchLimits(undefined);
    setCreateOpen(false);
    setSelectedId(null);
    setNext(null);
    setVisibleUntil(Infinity);
    setItems([]);
    live.current = [];
    async function load() {
      if (!valid()) return;
      try {
        const started = performance.now();
        let until = started + AGENT_TASK_METADATA_READ_WINDOW_MS;
        const result = originalId && source.readMandate ? await source.readMandate({ mandateId: originalId, signal })
          : await source.list({ statusFilter: filter, cursor: cursors.at(-1), signal });
        if (!valid()) return;
        if (until <= performance.now()) throw Error('AI_SCOPE_CHANGED');
        if (result.hostReady !== true) return;
        const checked = result.checkedAt === undefined ? undefined : Date.parse(result.checkedAt);
        if (checked !== undefined && !Number.isFinite(checked)) throw Error('Invalid mandate read time');
        const seen = new Set<string>();
        if (!Array.isArray(result.items)) throw new Error('Invalid mandate page');
        if (originalId && (result.items.length !== 1 || result.items[0].mandate.mandateId !== originalId
          || result.nextCursor !== null)) throw Error('AI_RESULT_UNKNOWN');
        if (result.nextCursor !== null && (!result.nextCursor || typeof result.nextCursor !== 'string'
          || cursors.includes(result.nextCursor))) throw new Error('Invalid mandate cursor');
        const rows = result.items.map((item: AgentContinuousMandateItem) => {
          const { mandate } = item;
          if (!validateAiDelegationMandateDraft(mandate) || mandate.tenantId !== tenantId
            || mandate.principal.userId !== subjectId || mandate.principal.audience !== 'operator'
            || !Number.isSafeInteger(item.activeRunningCount) || item.activeRunningCount < 0
            || !Number.isSafeInteger(item.waitingCount) || item.waitingCount < 0
            || !Number.isSafeInteger(item.waitingCount + item.activeRunningCount)
            || !waitStateBadge(item.waitState, label) || !item.budgetUsage || !Array.isArray(item.recentWakeups)
            || mandate.presetRef.coreId !== coreId || seen.has(mandate.mandateId)
            || item.targetLabel !== undefined && (!mandate.target || typeof item.targetLabel !== 'string' || !item.targetLabel.trim())
            || (filter !== 'all' && mandateStatusBucket(mandate.status) !== filter)
            || (mandate.scope.kind === 'tenant' ? !!container : mandate.scope.coreId !== coreId
              || mandate.scope.containerType !== container?.type || mandate.scope.containerId !== container?.id)) {
            throw new Error('Invalid mandate scope');
          }
          seen.add(mandate.mandateId);
          // 用服务端观察时刻计算本地剩余时间，避免跨期仍展示上期额度或已到期的操作。
          if (checked !== undefined) {
            const period = item.budgetUsage.period;
            const deadline = item.coverage?.firstDeadline;
            const next = mandateNextTime(item);
            if (next) until = Math.min(until, started + (Date.parse(next) - checked));
            if (mandate.status === 'active' && Date.parse(mandate.validFrom) > checked)
              until = Math.min(until, started + (Date.parse(mandate.validFrom) - checked));
            if (deadline) {
              if (!item.coverage?.awaiting || !(Date.parse(deadline) > checked && Date.parse(deadline) <= Date.parse(mandate.expiresAt)))
                throw Error('Invalid trigger deadline');
              until = Math.min(until, started + (Date.parse(deadline) - checked));
            }
            if (period) {
              if (!item.budgetUsage.observed || !(Date.parse(period.start) <= checked && checked < Date.parse(period.end)))
                throw Error('Invalid mandate budget period');
              until = Math.min(until, started + (Date.parse(period.end) - checked));
            }
            if (mandate.status === 'active' || mandate.status === 'paused')
              until = Math.min(until, started + (Date.parse(mandate.expiresAt) - checked));
          } else if (mandate.status === 'active' || mandate.status === 'paused') {
            // 旧来源缺少服务端观察时间时，本地时钟只能缩短提醒窗口。
            const ends = [mandate.expiresAt, item.coverage?.firstDeadline, item.budgetUsage.period?.end, mandateNextTime(item)];
            for (const end of ends) if (end) until = Math.min(until, started + (Date.parse(end) - Date.now()));
          }
          // 一笔回执或历史分页不完整时，仅撤下这份委托的对应读数，其他委托仍可核对。
          const badRound = item.lastRound !== null && !mandateRoundMatches(item.lastRound);
          const badHistory = !validMandateWakeups(item.recentWakeups, item.hasMoreWakeups);
          if (badRound || badHistory) item = { ...item, waitState: 'unknown_reconcile_required', canResume: false,
            ...(badRound && { lastRound: null }) };
          // A damaged local reference blocks only this mandate's controls. The
          // server still owns the read permission and the original receipts.
          const local = controlReference(keyFor(mandate.mandateId));
          if (local.blocked) return { ...item, controlBlocked: true };
          const original = local.pending ?? item.pendingUnknownOperation;
          if (!original) return item;
          if (!validId(original.operationId) || !Number.isSafeInteger(original.expectedRevision) || original.expectedRevision < 1
            || !['pause', 'resume', 'revoke'].includes(original.action)) throw new Error('Invalid mandate operation');
          return { ...item, waitState: 'unknown_reconcile_required' as const, pendingUnknownOperation: original };
        });
        if (!valid()) return;
        if (!Number.isFinite(until) || until <= performance.now()) throw Error('AI_SCOPE_CHANGED');
        ready.current = page;
        setHostReady(true);
        setWatchLimits(result.watchLimits);
        setWatchEnabled(result.watchEnabled === true);
        setVisibleUntil(until);
        live.current = rows;
        setItems(rows);
        setNext(result.nextCursor);
        const target = openAfterRead.current;
        if (originalId && target?.mandateId === originalId) {
          const expected = target.notice;
          if (target.revision !== rows[0].mandate.revision) {
            setNotice(label('委托版本已变化，请核对当前状态。', 'The mandate changed. Review the current status.'));
          } else if (target.round && !mandateRoundMatches(rows[0].lastRound, target.round)) {
            setNotice(label('上轮运行已变化或暂时无法核实，请在唤醒记录中按原事件核对。',
              'The previous run changed or could not be verified. Check the original event in wakeup history.'));
          } else if (expected && (performance.now() >= expected.until || expected.status !== rows[0].mandate.status
            || expected.reason !== mandateNotice(rows[0]))) {
            setNotice(label('原提醒已过期或状态已变化，请查看当前委托。', 'The alert expired or changed. Review the current mandate.'));
          } else setSelectedId(originalId);
        }
        openAfterRead.current = undefined;
      } catch (cause) {
        if (valid()) setError(cause ?? new Error('Mandate list unavailable'));
      } finally {
        if (valid()) setLoading(false);
      }
    }
    // The parent commits the captured scope binding in its own layout effect.
    queueMicrotask(() => void load());
    return () => {
      activePage.current = undefined;
      controller.abort();
      ready.current = null;
      live.current = [];
      flight.current?.abort();
      flight.current = null;
    };
  }, [page, source, sessionSignal, tenantId, subjectId, coreId, container, current]);

  // 浏览器锁覆盖原号比对、留存、请求及收据核验。断线或撤权不会清掉未核实的原号。
  async function operate(key: string, work: (signal: AbortSignal) => Promise<void>) {
    if (flight.current || !onPage()) throw Error('AI_SCOPE_CHANGED');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, sessionSignal]);
    flight.current = controller;
    setBusy(true);
    setNotice(null);
    try {
      if (!locks) throw Error('AI_SETTINGS_REFERENCE_UNAVAILABLE');
      await locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock || signal.aborted || !onPage()) throw Error('AI_SCOPE_CHANGED');
        await work(signal);
      });
    } finally {
      if (flight.current === controller) {
        flight.current = null;
        if (!signal.aborted && current()) {
          setBusy(false);
          setCreation(creationReference(creationKey));
          if (refreshAfterFlight.current && onPage()) setPage(previous => ({ ...previous }));
        }
      }
    }
  }

  async function control(item: ListedMandate, action?: Pending['action']) {
    if (!live.current.includes(item) || performance.now() >= visibleUntil || document.hidden) throw Error('AI_SCOPE_CHANGED');
    const { mandateId, status, revision } = item.mandate;
    const key = keyFor(mandateId);
    try {
      await operate(key, async signal => {
        if (ready.current !== page || !live.current.includes(item) || performance.now() >= visibleUntil) throw Error('AI_SCOPE_CHANGED');
        const local = controlReference(key);
        if (local.blocked || item.controlBlocked) throw Error('AI_SETTINGS_REFERENCE_UNAVAILABLE');
        const previous = local.pending ?? item.pendingUnknownOperation;
        if (action && (previous || item.waitState === 'unknown_reconcile_required' || action === 'resume' && !canResumeMandate(item)
          || (status !== 'active' && status !== 'paused') || action === 'pause' && status !== 'active'
          || action === 'resume' && status !== 'paused')) throw Error('AI_REVISION_CONFLICT');
        const operation = action ? { operationId: createOperationId(action, mandateId), expectedRevision: revision,
          action, submittedAt: new Date().toISOString() } : previous;
        if (!operation || !action && (operation.operationId !== item.pendingUnknownOperation?.operationId
          || operation.action !== item.pendingUnknownOperation.action || operation.expectedRevision !== item.pendingUnknownOperation.expectedRevision))
          throw Error('AI_SCOPE_CHANGED');
        const { operationId, expectedRevision } = operation;
        if (action) retainSettingsReference(storage(), key, operation);
        const result = action
          ? await source.transition({ mandateId, operationId, expectedRevision, action, signal,
            reason: action === 'pause' ? 'Paused by operator in workbench'
              : action === 'resume' ? 'Resumed by operator in workbench' : 'Revoked by operator in workbench' })
          : await source.reconcileOperation({ mandateId, operationId, signal });
        if (signal.aborted || !onPage()) throw Error('AI_SCOPE_CHANGED');
        if ((result.status !== 'observed' && result.status !== 'rejected') || result.operationId !== operationId
          || result.mandateId !== mandateId || result.tenantId !== tenantId || result.action !== operation.action
          || (result.status === 'rejected' ? result.expectedRevision !== expectedRevision || result.reason === 'idempotency_conflict'
            : result.revision !== expectedRevision + 1 || result.outcome !== (
              operation.action === 'pause' ? 'paused' : operation.action === 'resume' ? 'active' : 'revoked')))
          throw Error('AI_RESULT_UNKNOWN');
        clearSettingsReference(storage(), key, operation);
        live.current = [];
        if (result.status === 'rejected') setNotice(label('操作被拒绝，请查看最新委托状态。', 'Request rejected. Check the current mandate.'));
        showOriginal(mandateId);
        if (result.status === 'rejected') throw Error('AI_REQUEST_REJECTED');
      });
    } catch (cause) {
      if (onPage() && !flight.current && !(cause instanceof Error && cause.message === 'AI_REQUEST_REJECTED')) {
        setNotice(label('操作尚未核实，请检查原操作或浏览器存储权限。', 'Check the original operation and browser storage access.'));
        showOriginal(mandateId);
      }
      throw cause;
    }
  }

  async function createOrCheck(input?: AgentMandateCreateInput) {
    setCreateError(null);
    try {
      await operate(creationKey, async signal => {
        const { pending, blocked } = creationReference(creationKey);
        const operationId = input?.operationId ?? pending?.operationId;
        if (blocked || !validId(operationId) || !source.reconcileCreation) throw Error('AI_SETTINGS_REFERENCE_UNAVAILABLE');
        const reference = { operationId };
        let result: AgentMandateCreateOutcome | Awaited<ReturnType<typeof source.reconcileCreation>>;
        if (input) {
          if (pending || !source.create || !canCreateHere || !watchEnabled || ready.current !== page
            || operationId !== openOperation.current || performance.now() >= visibleUntil) throw Error('AI_SCOPE_CHANGED');
          retainSettingsReference(storage(), creationKey, reference);
          result = await source.create({ ...input, signal });
        } else {
          if (operationId !== creation.pending?.operationId) throw Error('AI_SCOPE_CHANGED');
          result = await source.reconcileCreation({ operationId, signal });
        }
        if (signal.aborted || !onPage()) throw Error('AI_SCOPE_CHANGED');
        if (input && result.status === 'rejected' && (result.reason === 'invalid_command' || result.reason === 'unauthorized')) {
          clearSettingsReference(storage(), creationKey, reference);
          setCreateError(label('创建被拒绝，请核对范围、权限、期限和预算。', 'Check scope, permissions, expiry and limits.'));
          throw Error('AI_REQUEST_REJECTED');
        }
        if (result.status !== 'ok' || result.operationId !== operationId || result.revision !== 1
          || !validId(result.mandateId) || typeof result.replayed !== 'boolean' || !input && !result.replayed)
          throw Error('AI_RESULT_UNKNOWN');
        clearSettingsReference(storage(), creationKey, reference);
        setCreateOpen(false);
        showOriginal({ mandateId: result.mandateId, revision: 1 });
      });
    } catch (cause) {
      if (onPage() && !flight.current && !(cause instanceof Error && cause.message === 'AI_REQUEST_REJECTED')) {
        const saved = creationReference(creationKey);
        if (saved.pending || saved.blocked) {
          setCreateOpen(false);
          if (!input && saved.pending) setNotice(label('未查到匹配的创建收据，已保留原编号。', 'No matching creation receipt was confirmed. The original reference was kept.'));
        } else if (input) setCreateError(label('未能锁定原操作，请检查浏览器存储权限。', 'Check browser storage and lock availability.'));
      }
      throw cause;
    }
  }


  const visible = role ? items.filter(({ mandate: { presetRef } }) => role.skills.some(skill =>
    skill.coreId === presetRef.coreId && skill.id === presetRef.presetId
    && skill.configuration?.templateVersion === presetRef.templateVersion
    && skill.configuration.templateDigest === presetRef.templateDigest)) : items;
  const selectedItem = expired ? null : visible.find(entry => entry.mandate.mandateId === selectedId) ?? null;
  const pager = (next || cursors.length > 0) && !expired && <div className={styles.actions}>
    <ActionButton variant="secondary" disabled={busy || loading || !cursors.length}
      label={label('上一页', 'Previous')} onAction={async () => {
        if (!flight.current && onPage() && live.current === items && performance.now() < visibleUntil)
          setPage({ filter, cursors: cursors.slice(0, -1) });
      }} />
    <span className={styles.meta}>{label('第 ' + (cursors.length + 1) + ' 页', 'Page ' + (cursors.length + 1))}</span>
    <ActionButton variant="secondary" disabled={busy || loading || !next}
      label={label('下一页', 'Next')} onAction={async () => {
        if (!flight.current && next && onPage() && live.current === items && performance.now() < visibleUntil)
          setPage({ filter, cursors: [...cursors, next] });
      }} />
  </div>;

  if (onOpenUpdates || onViewAll && !originalId) {
    if (loading) return null;
    const open = (item?: ListedMandate) => {
      if (!onPage()) return;
      if (!item) return onOpenUpdates ? onOpenUpdates() : onViewAll?.();
      const reason = mandateNotice(item);
      if (!source.readMandate || !reason || !live.current.includes(item) || performance.now() >= visibleUntil) return;
      const target: MandateLocator = { ...locateMandate(item), notice: { reason, status: item.mandate.status, until: visibleUntil } };
      if (onOpenUpdates) return onOpenUpdates(target);
      setNotice(null);
      showOriginal(target);
    };
    const showAll = <Button onClick={() => open()}>{label('查看委托动态', 'View mandate updates')}</Button>;
    const retry = <Button onClick={reload}>{label('重新核对委托动态', 'Refresh mandate updates')}</Button>;
    if (error || !hostReady) return <Alert type="warning" title={label('暂时无法核对持续委托', 'Mandates could not be verified')}
      action={<div className={styles.actions}>{retry}{showAll}</div>} />;
    if (expired) return retry;
    const notices = visible.flatMap(item => {
      const reason = mandateNotice(item);
      return reason ? [{ reason, item } as const] : [];
    });
    const needsAttention = notices.length > 0 || !!creation.pending || creation.blocked;
    if (!needsAttention && !pager) return null;
    const reasons = {
      storage: label('请检查浏览器存储后核对原操作', 'Check browser storage for the original operation'),
      reconcile: label('原操作或结果待核对', 'Check original operations or results'),
      approval: label('等待审批', 'Approval needed'),
      missed: label('有漏检记录，已过派发窗口', 'Missed checks after the dispatch window closed'),
      coverage: label('触发记录或来源待核对', 'Check triggers or sources'),
      budget: label('下期额度生效前将错过派发', 'Dispatch due before the next budget period'),
      stopped: label('新派发已停止', 'Dispatch stopped'),
      result: label('上轮检查有跟进事项', 'Follow-up from the last check'),
    };
    const description = new Set(notices.map(({ reason }) => reasons[reason]));
    if (creation.pending) description.add(label('创建结果待核对', 'Check original creation'));
    if (creation.blocked) description.add(reasons.storage);
    return <div className={styles.section}><Alert type={needsAttention ? 'warning' : 'info'} title={needsAttention
      ? label('本页有持续委托需要核对', 'Mandates on this page need attention')
      : label('本页暂无委托提醒', 'No mandate alerts on this page')}
      description={[...description].join(' · ')} action={<div className={styles.actions}>
        {source.readMandate && notices.length === 1 && <Button onClick={() => open(notices[0].item)}>
          {label('核对原委托', 'Review mandate')}</Button>}
        {showAll}{pager}
      </div>} />
      {source.readMandate && notices.length > 1 && <details>
        <summary>{label('逐项核对本页 ' + notices.length + ' 份委托', 'Review ' + notices.length + ' mandates on this page')}</summary>
        <ol className={styles.list}>
          {notices.map(({ item, reason }, index) => <li key={item.mandate.mandateId} className={styles.rowBetween}>
            <span>{reasons[reason]}</span>
            <Button onClick={() => open(item)}>{label('核对第 ' + (index + 1) + ' 项', 'Review item ' + (index + 1))}</Button>
          </li>)}
        </ol>
      </details>}
    </div>;
  }

  return (
    <section className={styles.panel} aria-label={label('持续目标与长期委托', 'Continuous delegated goals')}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarInfo}>
          <h3 className={styles.heading}>{label('持续目标与事件委托', 'Continuous goals & event mandates')}</h3>
          <p className={styles.meta}>
            {label(
            '查看我的委托、下次触发条件和用量。完成一轮工作后，委托仍可能继续。',
            'Review your instructions, triggers and usage. A delegation may continue after a round ends.'
            )}
          </p>
        </div>
        <div className={styles.toolbarControls}>
          {canCreateHere && !creation.pending && (
            <Button
              type="primary"
              disabled={busy || !locks || !pageReady || !watchEnabled || creation.blocked}
              onClick={() => {
                if (flight.current || !onPage() || ready.current !== page || live.current !== items || performance.now() >= visibleUntil) return;
                setCreateError(null);
                setCreateOpId(createOperationId('create', coreId));
                setCreateOpen(true);
              }}
            >
              {label('新建持续委托', 'New mandate')}
            </Button>
          )}
          {originalId ? <Button disabled={busy} onClick={() => {
            if (flight.current || !onPage()) return;
            if (onClearTarget) return onClearTarget();
            openAfterRead.current = undefined;
            setNotice(null);
            setPage(page.returnTo ?? { filter: 'all', cursors: [] });
          }}>
            {onViewAll ? label('返回委托提醒', 'Back to alerts') : page.returnTo && page.returnTo.filter !== 'all'
              ? label('返回委托列表', 'Back to mandates') : label('返回全部委托', 'All mandates')}
          </Button> : <Segmented
            aria-label={label('委托状态筛选', 'Filter mandates by status')}
            value={filter}
            disabled={busy}
            onChange={value => { if (!flight.current && onPage()) setPage({ filter: value as StatusFilter, cursors: [] }); }}
            options={[
              { value: 'all', label: label('全部', 'All') },
              { value: 'active_waiting', label: label('运行与等待中', 'Active & waiting') },
              { value: 'paused', label: label('已暂停', 'Paused') },
              { value: 'ended', label: label('已结束或撤销', 'Ended / revoked') }
            ]}
          />}
          <ActionButton
            variant="secondary"
            disabled={busy || loading}
            label={label('刷新委托', 'Refresh')}
            onAction={async () => { if (!flight.current) reload(); }}
          />
        </div>
      </div>

      {source.readWatch && !watchEnabled && pageReady && (
        <Alert type="info" title={watchLimits
          ? label('企业已停用可选的触发方式或预算周期。已有委托仍可查看、暂停或撤销。', 'No trigger or budget period is enabled. You can still review, pause or revoke mandates.')
          : label('当前无法新建巡检，请核对后台开关、岗位授权和企业权益。已有委托仍可查看、暂停或撤销。', 'Check the background service, role and subscription. You can still review, pause or revoke existing mandates.')} />
      )}
      {!locks && <Alert type="warning" title={label('浏览器无法锁定原操作，暂时只能查看委托。', 'Mandates are read-only until browser locks are available.')} />}
      {creation.blocked && <Alert type="warning" title={label('无法读取原创建编号，已暂停新建。请检查浏览器存储。', 'The original creation reference is unavailable. Check browser storage.')} />}
      {creation.pending && <Alert type="warning" title={label('委托创建结果待核对，请勿重复提交。', 'Creation unconfirmed. Do not submit again.')}
        description={creation.pending.operationId} action={typeof source.reconcileCreation === 'function' && <ActionButton disabled={busy || !locks}
          variant="secondary" label={label('核对原创建结果', 'Check original creation')} onAction={() => createOrCheck()} />} />}
      {notice && <Alert type="warning" title={notice} />}

      {!hostReady && !loading && !error ? (
        <EmptyScene
          scene="empty"
          title={label('当前业务宿主尚未接通持续事件委托服务', 'Continuous event delegation is not enabled on this host')}
          description={label(
            '现在无法查看或变更委托。请联系管理员确认服务状态。',
            'Mandates cannot be viewed or changed right now. Ask your administrator to check the service.'
          )}
        />
      ) : (
        <QueryState loading={loading} error={error} onRetry={reload} transitionKey={`${identityKey}:${filter}`}>
          {expired ? <Alert type="info" title={label('委托状态已过期，请刷新核对。', 'Refresh to check the latest status.')} /> : visible.length === 0 ? (
            <EmptyScene
              scene="empty"
              title={originalId ? label('当前岗位无法显示这条委托', 'Unavailable in this role')
                : label('本页没有匹配的持续委托', 'No matching mandates on this page')}
              description={originalId ? label('请到「我的工作」中核对本人委托。', 'Check your mandates in My work.') : label(
                '可切换筛选条件，查看其他状态的委托。',
                'Change the filter to see mandates in other states.'
              )}
            />
          ) : (
            <div className={styles.cardList}>
              {visible.map(item => {
                const status = mandateStatusBadge(item.mandate.status, label);
                const wait = waitStateBadge(item.waitState, label);
                const { coverage } = item;
                const calls = mandateCalls(item);
                const nextAt = mandateNextTime(item);
                const controlLocked = busy || !locks || item.controlBlocked || Boolean(item.pendingUnknownOperation)
                  || item.waitState === 'unknown_reconcile_required';
                return (
                  <article key={JSON.stringify([item.mandate.mandateId, item.mandate.revision])} className={styles.mandateCard}>
                    <div className={styles.rowBetween}>
                      <div className={styles.cardTitleGroup}>
                        <strong className={styles.itemPrimary}>{item.mandate.title}</strong>
                        {item.targetLabel && <span>{item.targetLabel} · {item.mandate.target?.objectId}</span>}
                        <span className={styles.meta}>
                          {item.mandate.presetRef.coreId}/{item.mandate.presetRef.presetId}@{item.mandate.presetRef.templateVersion}
                          {' · '}
                          {item.mandate.scope.kind === 'tenant'
                            ? label('租户范围', 'Tenant scope')
                            : `${item.mandate.scope.containerType}:${item.mandate.scope.containerId}`}
                        </span>
                      </div>
                      <div className={styles.badges}>
                        <DataTableStatus variant="soft" tone={status.tone}>{status.text}</DataTableStatus>
                        <DataTableStatus variant="soft" tone={wait.tone}>{wait.text}</DataTableStatus>
                        {item.mandate.status === 'active' && item.lastRound?.review === 'result' &&
                          <DataTableStatus variant="soft" tone="warning">{label('上轮有跟进事项', 'Review last round')}</DataTableStatus>}
                      </div>
                    </div>

                    <div className={styles.mandateSplit}>
                      <dl className={styles.factsGrid}>
                        <div>
                          <dt>{label('上次执行结果', 'Last round')}</dt>
                          <dd>
                            {item.lastRound
                              ? [item.lastRound.finishedAt && new Date(item.lastRound.finishedAt).toLocaleString(locale), item.lastRound.receiptSummary].filter(Boolean).join(' · ')
                              : label('暂无可核对的执行结果', 'No verified round result available')}
                          </dd>
                        </div>
                        <div>
                          <dt>{label('下次触发条件', 'Next trigger')}</dt>
                          <dd>{item.nextWakeupSummary}</dd>
                          {nextAt && <dd>{item.waitState === 'waiting_budget' ? label('下期开始', 'Next period') : label('下次计划', 'Next schedule')}
                            {' · '}{new Date(nextAt).toLocaleString(locale, { timeZoneName: 'short' })}</dd>}
                        </div>
                        <div>
                          <dt>{label('执行中 / 并发上限', 'Running / concurrency')}</dt>
                          <dd>{item.occupancyObserved === false ? label('未核实', 'Unavailable')
                            : `${item.activeRunningCount} / ${item.mandate.concurrency.maxActiveRuns}`}</dd>
                        </div>
                        <div>
                          <dt>{label('等待处理', 'Waiting')}</dt>
                          <dd>{item.occupancyObserved === false ? label('未核实', 'Unavailable')
                            : `${item.waitingCount} ${label('项', 'items')}`}</dd>
                          {!!coverage?.awaiting && <dd>{label('待派发触发记录', 'Triggers awaiting dispatch')} · {coverage.awaiting}</dd>}
                          {!!coverage?.interrupted && <dd>{label('派发前已暂停或撤销', 'Paused or revoked before dispatch')} · {coverage.interrupted}</dd>}
                          {coverage?.firstDeadline && <dd>{label('最早派发截止', 'Earliest dispatch deadline')} · {new Date(coverage.firstDeadline).toLocaleString(locale)}</dd>}
                        </div>
                      </dl>

                      <div className={styles.budgetPanel}>
                        <span className={styles.budgetHeading}>{label('本期用量与上限', 'Usage and limits this period')}</span>
                        {calls.ceiling === null && <p className={styles.meta}>{label('企业上限待核对，委托原上限为 ', 'Tenant limit unverified. Original limit ')}{calls.original}</p>}
                        {calls.ceiling !== null && calls.ceiling < calls.original && <p className={styles.meta}>
                          {label('企业限制生效，本期原上限为 ', 'Tenant limit applied. Original period limit was ')}{calls.original}
                        </p>}
                        {calls.available && calls.remaining !== null && <p className={styles.meta}>
                          {label('本期剩余次数', 'Calls remaining')} · {calls.remaining}</p>}
                        {!item.budgetUsage.observed ? (
                          <p className={styles.meta}>{label('原账用量待核对', 'Ledger usage unverified')}</p>
                        ) : (
                          <div className={styles.meterList}>
                            {[
                              { key: 'calls', label: label('调用次数', 'Calls'), used: calls.used, max: calls.ceiling, unit: label('次', ''), tone: 'accent' as const },
                              { key: 'in', label: label('输入', 'Input'), used: item.budgetUsage.periodInputTokensUsed, max: item.mandate.budget.period.maxInputTokens, unit: 'tokens', tone: 'violet' as const },
                              { key: 'out', label: label('输出', 'Output'), used: item.budgetUsage.periodOutputTokensUsed, max: item.mandate.budget.period.maxOutputTokens, unit: 'tokens', tone: 'success' as const },
                              ...(item.mandate.budget.period.maxMoneyMinorUnits !== undefined && item.mandate.budget.period.currencyCode && item.budgetUsage.currencyCode === item.mandate.budget.period.currencyCode
                                ? [{ key: 'money', label: label('费用', 'Money'), used: item.budgetUsage.periodMoneyMinorUnitsUsed, max: item.mandate.budget.period.maxMoneyMinorUnits, unit: item.mandate.budget.period.currencyCode, tone: 'warning' as const }]
                                : []),
                            ].filter(meter => meter.key === 'calls' || (meter.max ?? 0) > 0 || meter.used !== 0).map(meter => {
                              const pct = meter.max === null ? null : budgetBar(meter.used, meter.max);
                              return (
                                <div key={meter.key} className={styles.meterRow}>
                                  <div className={styles.meterLabel}>
                                    <span>{meter.label}</span>
                                    <strong>{meter.used ?? label('待核', 'Unverified')} / {meter.max ?? label('待核', 'Unverified')} {meter.unit}</strong>
                                  </div>
                                  {pct !== null && <span className={styles.meterTrack} aria-hidden="true">
                                    <span className={styles.meterFill} data-tone={meter.tone} style={{ width: pct + '%' }} />
                                  </span>}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>

                    {item.controlBlocked && <Alert type="warning" title={label('本条委托的原操作定位不可读，请检查浏览器存储后刷新。',
                      'The original operation reference is unavailable. Check browser storage and refresh.')} />}
                    {coverage && (coverage.missed > 0 || coverage.unverified > 0 || coverage.partial || coverage.historyTruncated) && (
                      <Alert type="warning" title={label('巡检覆盖有缺口', 'Incomplete watch coverage')}
                        description={[
                          coverage.missed > 0 && label('已过窗口未见派发 ' + coverage.missed + ' 次', coverage.missed + ' missed dispatches'),
                          coverage.unverified > 0 && label('待核对 ' + coverage.unverified + ' 项', coverage.unverified + ' unverified triggers'),
                          coverage.partial && label('仅覆盖当前可见范围', 'Limited to visible sources'),
                          coverage.historyTruncated && label('仅核对近期生效记录', 'Limited to recent active periods'),
                        ].filter(Boolean).join(' · ')} />
                    )}
                    <div className={styles.actions}>
                      <ActionButton
                        variant="secondary"
                        label={label('查看详情', 'Details')}
                        onAction={async () => {
                          if (!onPage() || !live.current.includes(item) || performance.now() >= visibleUntil)
                            throw Error('AI_SCOPE_CHANGED');
                          setSelectedId(item.mandate.mandateId);
                        }}
                      />
                      {item.mandate.status === 'active' && (
                        <ActionButton
                          variant="secondary"
                          disabled={controlLocked}
                          label={label('暂停', 'Pause')}
                          onAction={() => control(item, 'pause')}
                        />
                      )}
                      {item.mandate.status === 'paused' && (
                        <ActionButton
                          variant="primary"
                          disabled={controlLocked || !canResumeMandate(item)}
                          label={label('恢复', 'Resume')}
                          onAction={() => control(item, 'resume')}
                        />
                      )}
                      {(item.mandate.status === 'active' || item.mandate.status === 'paused') && (
                        <ConfirmAction
                          label={label('撤销', 'Revoke')}
                          confirmLabel={label('确认撤销', 'Confirm revoke')}
                          tone="danger"
                          disabled={controlLocked}
                          onConfirm={() => control(item, 'revoke')}
                        />
                      )}
                      {item.pendingUnknownOperation && (
                        <ActionButton
                          variant="secondary"
                          label={label('核对原操作键', 'Reconcile key')}
                          disabled={busy || !locks || item.controlBlocked}
                          onAction={() => control(item)}
                        />
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {pager}
        </QueryState>
      )}

      <AgentMandateDetailDrawer
        busy={busy}
        controlBlocked={selectedItem?.controlBlocked}
        locksAvailable={!!locks}
        targetAction={selectedItem?.mandate.target && source.readWatch?.targetPage && <MandateTargetAction
          item={selectedItem} source={source} sessionSignal={sessionSignal} busy={busy}
          current={() => onPage() && live.current.includes(selectedItem) && performance.now() < visibleUntil}
          withdraw={() => {
            setSelectedId(null);
            setNotice(label('请重新核对委托对象和业务页面权限。', 'Check the mandate target and business page access again.'));
            reload();
          }} />}
        readWakeup={source.readWakeup}
        listWakeups={source.listWakeups}
        onRecheckLast={source.readMandate && selectedItem?.lastRound ? () => {
          if (!onPage() || !live.current.includes(selectedItem) || performance.now() >= visibleUntil || flight.current) return;
          setNotice(null);
          showOriginal(locateMandate(selectedItem));
        } : undefined}
        onReadLost={() => {
          if (!selectedItem || !live.current.includes(selectedItem) || !onPage() || flight.current) return;
          setSelectedId(null);
          setNotice(label('暂时无法核实原记录或读取权限，请核对当前委托。', 'The record or access could not be verified. Check the current mandate.'));
          showOriginal(selectedItem.mandate.mandateId);
        }}
        sessionSignal={sessionSignal}
        current={() => !!selectedItem && onPage() && live.current.includes(selectedItem) && performance.now() < visibleUntil}
        item={selectedItem}
        open={Boolean(selectedItem)}
        onClose={() => setSelectedId(null)}
        onTransition={async action => {
          if (selectedItem) await control(selectedItem, action);
        }}
        onReconcile={async () => { if (selectedItem) await control(selectedItem); }}
      />
      {canCreateHere && (
        <CreateMandateDrawer
          key={createOpId}
          open={formOpen}
          operationId={createOpId}
          busy={busy}
          error={createError}
          watch={source.readWatch}
          limits={watchLimits}
          sessionSignal={sessionSignal}
          onClose={() => { if (!flight.current) { openOperation.current = null; setCreateOpen(false); } }}
          onSubmit={createOrCheck}
        />
      )}
    </section>
  );
}

type CreateDraft = {
  title: string;
  purpose: string;
  triggerIndex: number;
  objectId: string;
  periodWindow: AgentMandateCreateInput['periodWindow'];
  periodCalls: number;
  expiresLocal: string;
};

function MandateTargetAction({ item, source, sessionSignal, current, busy, withdraw }: {
  item: AgentContinuousMandateItem; source: AgentContinuousMandatesSource; sessionSignal: AbortSignal;
  current(): boolean; busy: boolean; withdraw(): void;
}) {
  const { locale } = useLocale(), navigate = useNavigate(), options = usePlatformApplication(), cores = useCoreSession();
  const { mandate } = item;
  const scope = cores.data?.cores.find(entry => entry.core.id === mandate.presetRef.coreId)?.core.scope;
  const resolve = (value: typeof mandate) => mandateTargetPage(source, value, options, scope, cores.canAccess);
  const link = resolve(mandate);
  const flight = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => flight.current?.abort(), [item, source, sessionSignal, busy, link?.page, link?.path]);
  if (!link) return null;
  const title = corePageText(link.page.definition.title, locale);
  return <ActionButton variant="secondary" label={locale === 'en-US' ? 'Open ' + title : '查看' + title} disabled={busy}
    onAction={async () => {
      if (!source.readMandate || busy || !current() || document.hidden || sessionSignal.aborted) return;
      flight.current?.abort();
      const controller = new AbortController();
      flight.current = controller;
      const signal = AbortSignal.any([controller.signal, sessionSignal]);
      try {
        const result = await source.readMandate({ mandateId: mandate.mandateId, signal });
        if (signal.aborted || document.hidden || !current()) return;
        const latest = result.items[0]?.mandate;
        if (!result.hostReady || result.nextCursor !== null || result.items.length !== 1 || !validateAiDelegationMandateDraft(latest)
          || latest.mandateId !== mandate.mandateId || latest.tenantId !== mandate.tenantId || latest.revision !== mandate.revision
          || latest.principal.userId !== mandate.principal.userId || latest.principal.audience !== 'operator'
          || latest.presetRef.templateDigest !== mandate.presetRef.templateDigest || latest.target?.revision !== mandate.target?.revision)
          throw Error('AI_SCOPE_CHANGED');
        const checked = resolve(latest);
        if (checked?.page !== link.page || checked.path !== link.path) throw Error('AI_SCOPE_CHANGED');
        navigate(checked.path);
      } catch {
        if (!signal.aborted && current() && !document.hidden) withdraw();
      }
    }} />;
}

function defaultExpiryLocal(): string {
  const target = new Date(Date.now() + 30 * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T18:00`;
}

function CreateMandateDrawer({
  open,
  operationId,
  busy,
  error,
  watch,
  limits,
  sessionSignal,
  onClose,
  onSubmit
}: {
  open: boolean;
  operationId: string;
  busy: boolean;
  error: string | null;
  watch: AgentContinuousMandatesSource['readWatch'];
  limits?: AgentMandateWatchLimits;
  sessionSignal: AbortSignal;
  onClose(): void;
  onSubmit(input: AgentMandateCreateInput): Promise<void>;
}) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const [form] = Form.useForm<CreateDraft>();
  const triggers = (watch?.triggers ?? []).filter(item => !limits || limits.triggerKinds.includes(item.value.kind));
  const periods = [
    { value: 'hourly', label: label('每小时', 'Hourly') },
    { value: 'daily', label: label('每天', 'Daily') },
    { value: 'weekly', label: label('每周', 'Weekly') },
    { value: 'monthly', label: label('每月', 'Monthly') },
  ] as const;
  const choices = periods.filter(item => !limits || limits.periodCalls[item.value] > 0);
  const initialPeriod = choices.find(item => item.value === 'daily')?.value ?? choices[0]?.value;
  const period = Form.useWatch('periodWindow', form) ?? initialPeriod;
  const maxCalls = limits ? limits.periodCalls[period] : 200;
  const [term, setTerm] = useState('');
  const [validUntil, setValidUntil] = useState(Infinity);
  const [page, setPage] = useState<Awaited<ReturnType<NonNullable<typeof watch>['targets']>>>();
  const [searchError, setSearchError] = useState(false);
  const [searching, setSearching] = useState(false);
  const flight = useRef<AbortController | null>(null);
  const [reviewRevision, setReviewRevision] = useState(0);
  const reviewed = useRef<string | null>(null);
  const withdraw = () => {
    reviewed.current = null;
    setReviewRevision(previous => previous + 1);
  };
  const reset = () => {
    withdraw();
    flight.current?.abort();
    flight.current = null;
    setValidUntil(Infinity);
    setSearching(false);
    setSearchError(false);
    setPage(undefined);
    form.resetFields(['objectId']);
  };
  useAgentTaskReadExpiry(validUntil, reset);
  useLayoutEffect(() => {
    if (!open) return;
    const hide = () => { if (document.hidden) reset(); };
    document.addEventListener('visibilitychange', hide);
    return () => { reviewed.current = null; flight.current?.abort(); document.removeEventListener('visibilitychange', hide); };
  }, [open, sessionSignal, watch]);
  async function search(offset = 0) {
    if (!watch || !open || sessionSignal.aborted || document.hidden) return;
    reset();
    const controller = new AbortController();
    flight.current = controller;
    const signal = AbortSignal.any([sessionSignal, controller.signal]);
    setSearching(true);
    try {
      const until = performance.now() + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
      const result = await watch.targets({ search: term, offset, signal });
      if (signal.aborted || document.hidden) return;
      if (until <= performance.now()) throw Error('AI_SCOPE_CHANGED');
      setValidUntil(until);
      setPage(result);
    } catch (cause) {
      if (!signal.aborted) { setSearchError(true); throw cause; }
    } finally {
      if (controller === flight.current) setSearching(false);
    }
  }
  const numEvent = (event: ChangeEvent<HTMLInputElement>) => event.target.value === '' ? undefined : Number(event.target.value);

  const handleConfirm = async () => {
    const lookup = flight.current;
    const snapshot = reviewed.current;
    const values = await form.validateFields();
    if (busy || !snapshot || snapshot !== reviewed.current || snapshot !== JSON.stringify(values)
      || snapshot !== JSON.stringify(form.getFieldsValue())) throw Error('AI_SCOPE_CHANGED');
    const parsedExpiry = new Date(values.expiresLocal);
    if (!Number.isFinite(parsedExpiry.getTime()) || parsedExpiry.getTime() <= Date.now()) {
      throw new Error(label('请选择有效的未来到期时间', 'Choose a valid future expiry time'));
    }
    const target = page?.items.find(item => item.objectId === values.objectId);
    const trigger = triggers[values.triggerIndex]?.value;
    if (!lookup || lookup !== flight.current || lookup.signal.aborted || !target || !trigger || searching
      || !choices.some(item => item.value === values.periodWindow) || values.periodCalls > (limits?.periodCalls[values.periodWindow] ?? 200)
      || validUntil <= performance.now() || sessionSignal.aborted || !open || document.hidden)
      throw Error('AI_SCOPE_CHANGED');
    // 同一确认只消费一次。明确拒绝后重新核对，失联时由原操作号恢复。
    reviewed.current = null;
    await onSubmit({
      operationId,
      target: { objectId: target.objectId, revision: target.revision },
      title: values.title.trim(),
      purpose: values.purpose.trim(),
      trigger,
      periodWindow: values.periodWindow,
      perWakeupCalls: 1,
      periodCalls: values.periodCalls,
      perWakeupInputTokens: 0,
      periodInputTokens: 0,
      perWakeupOutputTokens: 0,
      periodOutputTokens: 0,
      maxActiveRuns: 1,
      maxTotalPendingTasks: 1,
      coalesceWindowMs: trigger.kind === 'domain_event' ? 60000 : 0,
      maxCoalescedEventsPerBatch: trigger.kind === 'domain_event' ? 10 : 1,
      expiresAt: parsedExpiry.toISOString(),
    });
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      destroyOnHidden
      width={560}
      title={label('新建持续委托', 'New continuous mandate')}
    >
      <div className={styles.drawerBody}>
        <Alert type="info" title={label('每轮只读核对一次，每次最多一轮。分析与业务操作需另行交办。',
          'One read-only check per round, one round at a time. Analysis and business actions need a separate request.')} />
        {error && <Alert type="warning" title={error} />}
        <Form
          form={form}
          onValuesChange={withdraw}
          layout="vertical"
          initialValues={{
            title: watch && label(...watch.title),
            purpose: watch && label(...watch.purpose),
            triggerIndex: 0,
            periodWindow: initialPeriod,
            periodCalls: Math.min(10, limits?.periodCalls[initialPeriod] ?? 200),
            expiresLocal: defaultExpiryLocal(),
          }}
        >
          <Form.Item name="title" label={label('委托名称', 'Title')} rules={[{ required: true, whitespace: true, max: 160 }]}>
            <Input maxLength={160} disabled={busy} />
          </Form.Item>
          <Form.Item name="purpose" label={label('核对内容', 'Goal & boundary')} rules={[{ required: true, whitespace: true, max: 500 }]}>
            <Input.TextArea rows={3} maxLength={500} readOnly />
          </Form.Item>
          <div className={styles.actions}>
            <Input value={term} maxLength={160} disabled={busy} aria-label={label('搜索授权对象', 'Find a target')}
              placeholder={watch && label(...watch.targetLabel)} onChange={event => { reset(); setTerm(event.target.value); }} />
            <ActionButton variant="secondary" label={label('查找', 'Search')} disabled={busy || searching} onAction={() => search()} />
            {page?.nextOffset != null && <ActionButton variant="secondary" label={label('下一页', 'Next')}
              disabled={busy || searching} onAction={() => search(page.nextOffset ?? 0)} />}
          </div>
          {searchError && <Alert type="warning" title={label('无法读取对象，请重新查找。', 'Target lookup failed. Search again.')} />}
          {page && !page.items.length && <p role="status">{label('本页没有可选对象', 'No eligible targets on this page')}</p>}
          <Form.Item name="objectId" label={watch && label(...watch.targetLabel)} rules={[{ required: true }]}>
            <Select<string> disabled={busy || searching || !page?.items.length}
              options={page?.items.map(item => ({ value: item.objectId, label: item.label })) ?? []} />
          </Form.Item>
          <Form.Item name="triggerIndex" label={label('触发条件', 'Trigger')} rules={[{ required: true }]}>
            <Select<number> disabled={busy} options={triggers.map((item, value) => ({ value, label: label(...item.label) }))} />
          </Form.Item>
          <Form.Item name="expiresLocal" label={label('委托到期时间', 'Expires at') + ' · ' + Intl.DateTimeFormat().resolvedOptions().timeZone} rules={[{ required: true }]}>
            <Input type="datetime-local" disabled={busy} />
          </Form.Item>
          <Form.Item name="periodWindow" label={label('预算统计周期', 'Budget window')} rules={[{ required: true }]}>
            <Select<AgentMandateCreateInput['periodWindow']> disabled={busy} options={choices} />
          </Form.Item>
          <Form.Item name="periodCalls" label={label('周期调用上限', 'Period calls') + ' · 1–' + maxCalls} dependencies={['periodWindow']}
            getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 1, max: maxCalls }]}>
            <Input type="number" min={1} max={maxCalls} step={1} disabled={busy} />
          </Form.Item>
          <p className={styles.meta}>{label('按北京时间统计次数。同一批次最多合并 10 条业务事件。', 'Limits use China time. Up to 10 events per batch.')}</p>
          <div className={styles.actions}>
            <Button disabled={busy} onClick={onClose}>{label('取消', 'Cancel')}</Button>
            <ConfirmAction
              key={reviewRevision}
              label={label('确认创建委托', 'Create mandate')}
              onStateChange={state => {
                if (state === 'confirming') reviewed.current = JSON.stringify(form.getFieldsValue());
                if (state === 'idle') reviewed.current = null;
                if (state === 'error') withdraw();
              }}
              prompt={label('按以上触发条件、有效期限和独立预算上限创建持续委托？', 'Create this mandate with the specified trigger, expiry and separate limits?')}
              disabled={busy || searching || !page?.items.length}
              onConfirm={handleConfirm}
            />
          </div>
        </Form>
      </div>
    </Drawer>
  );
}
