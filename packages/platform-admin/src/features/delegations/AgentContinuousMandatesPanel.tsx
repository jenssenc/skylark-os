/** Continuous delegated goals & event-wakeup workbench panel (AGW-07.3).
 * Enforces identity/scope cancellation fences, keeps single-round status distinct
 * from long-lived mandate status, never coerces missing budget ledgers to zero,
 * and reconciles creation and control operations only by the original operationId. */
import { useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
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
import type {
  AgentContinuousMandateItem,
  AgentContinuousMandatesSource,
  AgentMandateCreateInput,
  AgentMandateWaitState
} from './mandate-types';
import { validateAiDelegationMandateDraft } from '@rental-os/platform-contracts';
import { mandateStatusBucket } from './mandate-types';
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

function formatBudgetSummary(item: AgentContinuousMandateItem, label: (zh: string, en: string) => string): string {
  const { budgetUsage, mandate } = item;
  if (!budgetUsage.observed) return label('原账暂不可观察（不等于 0）', 'Ledger unavailable (not zero)');
  const limit = mandate.budget.period;
  const fraction = (used: number | null, max: number) => used !== null && Number.isSafeInteger(used) && used >= 0
    ? used + '/' + max : label('未观察', 'N/A');
  const parts = [
    label('调用', 'Calls') + ' ' + fraction(budgetUsage.periodCallsUsed, limit.maxCalls),
    label('输入 token', 'Input tokens') + ' ' + fraction(budgetUsage.periodInputTokensUsed, limit.maxInputTokens),
    label('输出 token', 'Output tokens') + ' ' + fraction(budgetUsage.periodOutputTokensUsed, limit.maxOutputTokens)
  ];
  if (limit.maxMoneyMinorUnits !== undefined && limit.currencyCode) {
    parts.push(budgetUsage.currencyCode === limit.currencyCode
      ? label('金额', 'Money') + ' ' + fraction(budgetUsage.periodMoneyMinorUnitsUsed, limit.maxMoneyMinorUnits)
        + ' ' + limit.currencyCode + label('（最小货币单位）', ' (minor units)')
      : label('金额未核实', 'Amount unverified'));
  }
  return parts.join(' · ');
}

type Pending = NonNullable<AgentContinuousMandateItem['pendingUnknownOperation']>;
type Page = { filter: StatusFilter; cursors: readonly string[] };
type MandateRow = AgentContinuousMandateItem & { controlReferenceBlocked?: boolean };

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
  return <MandateList key={JSON.stringify([props.identityKey, props.tenantId, props.subjectId, props.coreId, props.container, bound.revision])} {...props} />;
}

function MandateList({ role, identityKey, source, sessionSignal, tenantId, subjectId, coreId, container, current }: AgentContinuousMandatesPanelProps) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const [page, setPage] = useState<Page>({ filter: 'all', cursors: [] });
  const { filter, cursors } = page;
  const [next, setNext] = useState<string | null>(null);
  const [items, setItems] = useState<readonly MandateRow[]>([]);
  const [hostReady, setHostReady] = useState(false);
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
  const ready = useRef<Page | null>(null);
  const scope = JSON.stringify(['agent-mandate', tenantId, subjectId, coreId, container?.type, container?.id]);
  const keyFor = (id: string) => scope + ':control:' + id;
  const creationKey = scope + ':create';
  const [creation, setCreation] = useState(() => creationReference(creationKey));
  const openOperation = useRef<string | null>(null);
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const reload = () => setPage({ filter, cursors: [] });
  const form = source.creationForm;
  const canCreate = Boolean(form?.preset?.coreId === coreId && typeof source.create === 'function' && typeof source.reconcileCreation === 'function'
    && (!role || role.skills.some(skill => skill.coreId === coreId && skill.id === form.preset.presetId
      && skill.configuration?.templateVersion === form.preset.templateVersion)));
  const pageReady = hostReady && !error && !loading && ready.current === page;

  // Form validation can finish after a drawer was closed or replaced.
  useLayoutEffect(() => {
    openOperation.current = canCreate && createOpen && pageReady && !creation.pending && !creation.blocked ? createOpId : null;
    return () => { openOperation.current = null; };
  }, [canCreate, createOpen, pageReady, creation, createOpId]);

  useLayoutEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (sessionSignal.aborted || flight.current || !current() || event.key && !event.key.startsWith(scope + ':')) return;
      setCreation(creationReference(creationKey));
      setPage(previous => ({ ...previous }));
    };
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, [scope, creationKey, sessionSignal, current]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([sessionSignal, controller.signal]);
    const valid = () => !signal.aborted && current();
    setBusy(false);
    setLoading(true);
    setError(null);
    setHostReady(false);
    setCreateOpen(false);
    setCreation(creationReference(creationKey));
    ready.current = null;
    setSelectedId(null);
    setNext(null);
    setItems([]);
    live.current = [];
    async function load() {
      if (!valid()) return;
      try {
        const result = await source.list({ statusFilter: filter, cursor: cursors.at(-1), signal });
        if (!valid()) return;
        if (result.hostReady !== true) { setHostReady(false); return; }
        const seen = new Set<string>();
        if (!Array.isArray(result.items)) throw new Error('Invalid mandate page');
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
            || (filter !== 'all' && mandateStatusBucket(mandate.status) !== filter)
            || (mandate.scope.kind === 'tenant' ? !!container : mandate.scope.coreId !== coreId
              || mandate.scope.containerType !== container?.type || mandate.scope.containerId !== container?.id)) {
            throw new Error('Invalid mandate scope');
          }
          seen.add(mandate.mandateId);
          const saved = controlReference(keyFor(mandate.mandateId));
          // Local storage cannot tell us whether a dispatch or a control actually occurred.
          // Keep the server's observation intact and block only this row's controls.
          if (saved.blocked) return { ...item, controlReferenceBlocked: true };
          const original = saved.pending ?? item.pendingUnknownOperation;
          if (!original) return item;
          if (!validId(original.operationId) || !Number.isSafeInteger(original.expectedRevision) || original.expectedRevision < 1
            || !['pause', 'resume', 'revoke'].includes(original.action)) throw new Error('Invalid mandate operation');
          return { ...item, waitState: 'unknown_reconcile_required' as const, pendingUnknownOperation: original };
        });
        if (!valid()) return;
        ready.current = page;
        setHostReady(true);
        live.current = rows;
        setItems(rows);
        setNext(result.nextCursor);
      } catch (cause) {
        if (valid()) setError(cause ?? new Error('Mandate list unavailable'));
      } finally {
        if (valid()) setLoading(false);
      }
    }
    // The parent commits the captured scope binding in its own layout effect.
    queueMicrotask(() => void load());
    return () => {
      controller.abort();
      ready.current = null;
      live.current = [];
      flight.current?.abort();
      flight.current = null;
    };
  }, [page, source, sessionSignal, tenantId, subjectId, coreId, container, current]);

  // The browser lock covers the reference check through receipt validation. A lock,
  // a list refresh or an abort never resolves a previously dispatched command.
  async function operate(key: string, work: (signal: AbortSignal) => Promise<void>) {
    if (flight.current || sessionSignal.aborted || !current() || document.hidden) throw Error('AI_SCOPE_CHANGED');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, sessionSignal]);
    flight.current = controller;
    setBusy(true);
    setNotice(null);
    try {
      if (!locks) throw Error('AI_SETTINGS_REFERENCE_UNAVAILABLE');
      await locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock || signal.aborted || !current() || document.hidden) throw Error('AI_SCOPE_CHANGED');
        await work(signal);
      });
    } finally {
      if (flight.current === controller) {
        flight.current = null;
        if (!signal.aborted && current()) {
          setBusy(false);
          setCreation(creationReference(creationKey));
        }
      }
    }
  }

  async function control(item: MandateRow, action?: Pending['action']) {
    const { mandateId, status, revision } = item.mandate;
    const key = keyFor(mandateId);
    try {
      await operate(key, async signal => {
        if (!live.current.includes(item) || item.controlReferenceBlocked || ready.current !== page) throw Error('AI_SCOPE_CHANGED');
        const saved = controlReference(key);
        const previous = saved.pending ?? item.pendingUnknownOperation;
        if (saved.blocked || action && (previous || item.waitState === 'unknown_reconcile_required'
          || (status !== 'active' && status !== 'paused') || action === 'pause' && status !== 'active'
          || action === 'resume' && status !== 'paused')) throw Error('AI_REVISION_CONFLICT');
        const operation = action ? { operationId: createOperationId(action, mandateId), expectedRevision: revision,
          action, submittedAt: new Date().toISOString() } : previous;
        if (!operation || !action && operation.operationId !== item.pendingUnknownOperation?.operationId) throw Error('AI_SCOPE_CHANGED');
        const { operationId, expectedRevision } = operation;
        if (action) retainSettingsReference(storage(), key, operation);
        const result = action
          ? await source.transition({ mandateId, operationId, expectedRevision, action, signal,
            reason: action === 'pause' ? 'Paused by operator in workbench'
              : action === 'resume' ? 'Resumed by operator in workbench' : 'Revoked by operator in workbench' })
          : await source.reconcileOperation({ mandateId, operationId, signal });
        if (signal.aborted || !current()) throw Error('AI_SCOPE_CHANGED');
        if ((result.status !== 'observed' && result.status !== 'rejected') || result.operationId !== operationId
          || result.mandateId !== mandateId || result.tenantId !== tenantId || result.action !== operation.action
          || (result.status === 'rejected' ? result.expectedRevision !== expectedRevision || result.reason === 'idempotency_conflict'
            : result.revision !== expectedRevision + 1 || result.outcome !== (
              operation.action === 'pause' ? 'paused' : operation.action === 'resume' ? 'active' : 'revoked')))
          throw Error('AI_RESULT_UNKNOWN');
        clearSettingsReference(storage(), key, operation);
        live.current = [];
        reload();
        if (result.status === 'rejected') {
          setNotice(label('操作被拒绝，请查看最新委托状态。', 'Request rejected. Check the current mandate.'));
          throw Error('AI_REQUEST_REJECTED');
        }
      });
    } catch (cause) {
      if (!sessionSignal.aborted && current() && !flight.current && !(cause instanceof Error && cause.message === 'AI_REQUEST_REJECTED')) {
        setNotice(label('操作尚未核实，请核对原操作和浏览器存储权限。', 'Check the original operation and browser storage access.'));
        reload();
      }
      throw cause;
    }
  }

  async function createOrCheck(input?: AgentMandateCreateInput) {
    try {
      await operate(creationKey, async signal => {
        const { pending, blocked } = creationReference(creationKey);
        const operationId = input?.operationId ?? pending?.operationId;
        if (blocked || !operationId || typeof source.reconcileCreation !== 'function'
          || (input ? pending || ready.current !== page || operationId !== openOperation.current || !source.create
            : operationId !== creation.pending?.operationId)) throw Error('AI_SETTINGS_REFERENCE_UNAVAILABLE');
        const reference = { operationId };
        if (input) retainSettingsReference(storage(), creationKey, reference);
        const result = input ? await source.create!({ ...input, signal }) : await source.reconcileCreation({ operationId, signal });
        if (signal.aborted || !current()) throw Error('AI_SCOPE_CHANGED');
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
        setPage({ filter: 'all', cursors: [] });
      });
    } catch (cause) {
      if (!sessionSignal.aborted && current() && !flight.current && !(cause instanceof Error && cause.message === 'AI_REQUEST_REJECTED')) {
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
  const selectedItem = visible.find(entry => entry.mandate.mandateId === selectedId) ?? null;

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
          {canCreate && !creation.pending && (
            <Button
              type="primary"
              disabled={busy || !pageReady || creation.blocked || !locks}
              onClick={() => {
                if (flight.current || sessionSignal.aborted || !current() || ready.current !== page) return;
                setCreateError(null);
                setCreateOpId(createOperationId('create', coreId));
                setCreateOpen(true);
              }}
            >
              {label('新建持续委托', 'New mandate')}
            </Button>
          )}
          <Segmented
            aria-label={label('委托状态筛选', 'Filter mandates by status')}
            value={filter}
            disabled={busy}
            onChange={value => { if (!flight.current) setPage({ filter: value as StatusFilter, cursors: [] }); }}
            options={[
              { value: 'all', label: label('全部', 'All') },
              { value: 'active_waiting', label: label('运行与等待中', 'Active & waiting') },
              { value: 'paused', label: label('已暂停', 'Paused') },
              { value: 'ended', label: label('已结束或撤销', 'Ended / revoked') }
            ]}
          />
          <ActionButton
            variant="secondary"
            disabled={busy || loading}
            label={label('刷新委托', 'Refresh')}
            onAction={async () => { if (!flight.current) reload(); }}
          />
        </div>
      </div>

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
          {visible.length === 0 ? (
            <EmptyScene
              scene="empty"
              title={label('本页没有匹配的持续委托', 'No matching mandates on this page')}
              description={label(
                '可切换筛选条件，查看其他状态的委托。',
                'Change the filter to see mandates in other states.'
              )}
            />
          ) : (
            <div className={styles.cardList}>
              {visible.map(item => {
                const status = mandateStatusBadge(item.mandate.status, label);
                const wait = waitStateBadge(item.waitState, label);
                const controlsBlocked = busy || !locks || Boolean(item.controlReferenceBlocked);
                const lockedByUnknown = controlsBlocked || Boolean(item.pendingUnknownOperation) || item.waitState === 'unknown_reconcile_required';
                return (
                  <article key={item.mandate.mandateId} className={styles.mandateCard}>
                    <div className={styles.rowBetween}>
                      <div className={styles.cardTitleGroup}>
                        <strong className={styles.itemPrimary}>{item.mandate.title}</strong>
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
                      </div>
                    </div>

                    <div className={styles.mandateSplit}>
                      <dl className={styles.factsGrid}>
                        <div>
                          <dt>{label('上次执行结果', 'Last round')}</dt>
                          <dd>
                            {item.lastRound
                              ? `${item.lastRound.roundStatus} · ${item.lastRound.receiptSummary}`
                              : label('暂无可核对的执行结果', 'No verified round result available')}
                          </dd>
                        </div>
                        <div>
                          <dt>{label('下次触发条件', 'Next trigger')}</dt>
                          <dd>{item.nextWakeupSummary}</dd>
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
                        </div>
                      </dl>

                      <div className={styles.budgetPanel}>
                        <span className={styles.budgetHeading}>{label('本期用量与上限', 'Usage and limits this period')}</span>
                        {!item.budgetUsage.observed ? (
                          <p className={styles.meta}>{formatBudgetSummary(item, label)}</p>
                        ) : (
                          <div className={styles.meterList}>
                            {[
                              { key: 'calls', label: label('调用次数', 'Calls'), used: item.budgetUsage.periodCallsUsed, max: item.mandate.budget.period.maxCalls, unit: label('次', ''), tone: 'accent' as const },
                              { key: 'in', label: label('输入', 'Input'), used: item.budgetUsage.periodInputTokensUsed, max: item.mandate.budget.period.maxInputTokens, unit: 'tokens', tone: 'violet' as const },
                              { key: 'out', label: label('输出', 'Output'), used: item.budgetUsage.periodOutputTokensUsed, max: item.mandate.budget.period.maxOutputTokens, unit: 'tokens', tone: 'success' as const },
                              ...(item.mandate.budget.period.maxMoneyMinorUnits !== undefined && item.mandate.budget.period.currencyCode && item.budgetUsage.currencyCode === item.mandate.budget.period.currencyCode
                                ? [{ key: 'money', label: label('费用', 'Money'), used: item.budgetUsage.periodMoneyMinorUnitsUsed, max: item.mandate.budget.period.maxMoneyMinorUnits, unit: item.mandate.budget.period.currencyCode, tone: 'warning' as const }]
                                : []),
                            ].map(meter => {
                              const pct = budgetBar(meter.used, meter.max);
                              return (
                                <div key={meter.key} className={styles.meterRow}>
                                  <div className={styles.meterLabel}>
                                    <span>{meter.label}</span>
                                    <strong>{meter.used !== null ? `${meter.used} / ${meter.max}${meter.unit ? ` ${meter.unit}` : ''}` : label('未观察', 'N/A')}</strong>
                                  </div>
                                  <span className={styles.meterTrack} aria-hidden="true">
                                    <span className={styles.meterFill} data-tone={meter.tone} style={{ width: `${pct ?? 0}%` }} />
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>

                    {item.controlReferenceBlocked && <Alert type="warning" title={label(
                      '无法读取这条委托的原操作编号。请检查浏览器存储后刷新。',
                      'Cannot read this mandate’s original operation reference. Check browser storage and refresh.'
                    )} />}
                    <div className={styles.actions}>
                      <ActionButton
                        variant="secondary"
                        label={label('查看详情', 'Details')}
                        onAction={async () => setSelectedId(item.mandate.mandateId)}
                      />
                      {item.mandate.status === 'active' && (
                        <ActionButton
                          variant="secondary"
                          disabled={lockedByUnknown}
                          label={label('暂停', 'Pause')}
                          onAction={() => control(item, 'pause')}
                        />
                      )}
                      {item.mandate.status === 'paused' && (
                        <ActionButton
                          variant="primary"
                          disabled={lockedByUnknown}
                          label={label('恢复', 'Resume')}
                          onAction={() => control(item, 'resume')}
                        />
                      )}
                      {(item.mandate.status === 'active' || item.mandate.status === 'paused') && (
                        <ConfirmAction
                          label={label('撤销', 'Revoke')}
                          confirmLabel={label('确认撤销', 'Confirm revoke')}
                          tone="danger"
                          disabled={lockedByUnknown}
                          onConfirm={() => control(item, 'revoke')}
                        />
                      )}
                      {item.pendingUnknownOperation && (
                        <ActionButton
                          variant="secondary"
                          label={label('核对原操作键', 'Reconcile key')}
                          disabled={controlsBlocked}
                          onAction={() => control(item)}
                        />
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {(next || cursors.length > 0) && <div className={styles.actions}>
            <ActionButton variant="secondary" disabled={busy || loading || !cursors.length}
              label={label('上一页', 'Previous')} onAction={async () => { if (!flight.current) setPage({ filter, cursors: cursors.slice(0, -1) }); }} />
            <ActionButton variant="secondary" disabled={busy || loading || !next}
              label={label('下一页', 'Next')} onAction={async () => { if (!flight.current && next) setPage({ filter, cursors: [...cursors, next] }); }} />
          </div>}
        </QueryState>
      )}

      <AgentMandateDetailDrawer
        busy={busy || !locks || Boolean(selectedItem?.controlReferenceBlocked)}
        item={selectedItem}
        open={Boolean(selectedItem)}
        onClose={() => setSelectedId(null)}
        onTransition={async action => {
          if (selectedItem) await control(selectedItem, action);
        }}
        onReconcile={async () => { if (selectedItem) await control(selectedItem); }}
      />
      {canCreate && form && (
        <CreateMandateDrawer
          key={createOpId}
          open={createOpen && pageReady && !creation.pending && !creation.blocked}
          operationId={createOpId}
          busy={busy}
          error={createError}
          configuration={form}
          onClose={() => { if (!busy) setCreateOpen(false); }}
          onSubmit={createOrCheck}
        />
      )}
    </section>
  );
}

type CreateDraft = {
  title: string;
  purpose: string;
  triggerKind: 'schedule' | 'domain_event';
  scheduleId: string;
  eventCoreId: string;
  eventType: string;
  eventVersion: number;
  periodWindow: AgentMandateCreateInput['periodWindow'];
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
  expiresLocal: string;
};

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
  configuration,
  onClose,
  onSubmit
}: {
  open: boolean;
  operationId: string;
  busy: boolean;
  error: string | null;
  configuration: NonNullable<AgentContinuousMandatesSource['creationForm']>;
  onClose(): void;
  onSubmit(input: AgentMandateCreateInput): Promise<void>;
}) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const [form] = Form.useForm<CreateDraft>();
  const triggerKind = Form.useWatch('triggerKind', form) ?? 'schedule';
  const numEvent = (event: ChangeEvent<HTMLInputElement>) => event.target.value === '' ? undefined : Number(event.target.value);

  const handleConfirm = async () => {
    const values = await form.validateFields();
    const parsedExpiry = new Date(values.expiresLocal);
    if (!Number.isFinite(parsedExpiry.getTime()) || parsedExpiry.getTime() <= Date.now()) {
      throw new Error(label('请选择有效的未来到期时间', 'Choose a valid future expiry time'));
    }
    const trigger: AgentMandateCreateInput['trigger'] = values.triggerKind === 'domain_event'
      ? { kind: 'domain_event', coreId: values.eventCoreId, eventType: values.eventType.trim(), eventVersion: values.eventVersion }
      : { kind: 'schedule', scheduleId: values.scheduleId.trim() };
    await onSubmit({
      operationId,
      title: values.title.trim(),
      purpose: values.purpose.trim(),
      trigger,
      periodWindow: values.periodWindow,
      perWakeupCalls: values.perWakeupCalls,
      periodCalls: values.periodCalls,
      perWakeupInputTokens: values.perWakeupInputTokens,
      periodInputTokens: values.periodInputTokens,
      perWakeupOutputTokens: values.perWakeupOutputTokens,
      periodOutputTokens: values.periodOutputTokens,
      maxActiveRuns: values.maxActiveRuns,
      maxTotalPendingTasks: values.maxTotalPendingTasks,
      coalesceWindowMs: values.coalesceWindowMs,
      maxCoalescedEventsPerBatch: values.maxCoalescedEventsPerBatch,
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
        <Alert
          type="info"
          title={label(...configuration.boundary)}
        />
        {error && <Alert type="warning" title={error} />}
        <Form
          form={form}
          layout="vertical"
          initialValues={{
            title: label(...configuration.title),
            purpose: label(...configuration.purpose),
            triggerKind: 'schedule',
            periodWindow: 'daily',
            perWakeupCalls: 2,
            periodCalls: 20,
            perWakeupInputTokens: 16000,
            periodInputTokens: 160000,
            perWakeupOutputTokens: 4096,
            periodOutputTokens: 40960,
            maxActiveRuns: 1,
            maxTotalPendingTasks: 5,
            coalesceWindowMs: 60000,
            maxCoalescedEventsPerBatch: 5,
            expiresLocal: defaultExpiryLocal(),
          }}
        >
          <Form.Item name="title" label={label('委托名称', 'Title')} rules={[{ required: true, whitespace: true, max: 160 }]}>
            <Input maxLength={160} disabled={busy} />
          </Form.Item>
          <Form.Item name="purpose" label={label('持续目标与边界说明', 'Goal & boundary')} rules={[{ required: true, whitespace: true, max: 500 }]}>
            <Input.TextArea rows={3} maxLength={500} disabled={busy} />
          </Form.Item>
          <Form.Item name="triggerKind" label={label('触发方式', 'Trigger type')} rules={[{ required: true }]}>
            <Select<'schedule' | 'domain_event'>
              disabled={busy}
              options={[
                { value: 'schedule', label: label('定时计划', 'Schedule') },
                ...(configuration.eventCoreIds.length ? [{ value: 'domain_event' as const, label: label('业务事件', 'Domain event') }] : []),
              ]}
            />
          </Form.Item>
          {triggerKind === 'schedule' ? (
            <Form.Item name="scheduleId" label={label('定时标识', 'Schedule ID')} rules={[{ required: true, pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/ }]}>
              <Input maxLength={128} disabled={busy} />
            </Form.Item>
          ) : (
            <>
              <Form.Item name="eventCoreId" label={label('事件来源 Core', 'Event core')} rules={[{ required: true }]}>
                <Select<string> disabled={busy} options={configuration.eventCoreIds.map(value => ({ value, label: value }))} />
              </Form.Item>
              <Form.Item name="eventType" label={label('事件类型', 'Event type')} rules={[{ required: true, pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/ }]}>
                <Input maxLength={128} disabled={busy} />
              </Form.Item>
              <Form.Item name="eventVersion" label={label('事件版本', 'Event version')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 1, max: 100 }]}>
                <Input type="number" min={1} max={100} step={1} disabled={busy} />
              </Form.Item>
            </>
          )}
          <Form.Item name="expiresLocal" label={label('委托到期时间', 'Expires at')} rules={[{ required: true }]}>
            <Input type="datetime-local" disabled={busy} />
          </Form.Item>
          <Form.Item name="periodWindow" label={label('预算统计周期', 'Budget window')} rules={[{ required: true }]}>
            <Select<AgentMandateCreateInput['periodWindow']>
              disabled={busy}
              options={[
                { value: 'hourly', label: label('每小时', 'Hourly') },
                { value: 'daily', label: label('每天', 'Daily') },
                { value: 'weekly', label: label('每周', 'Weekly') },
                { value: 'monthly', label: label('每月', 'Monthly') },
              ]}
            />
          </Form.Item>
          <Form.Item name="perWakeupCalls" label={label('单次唤醒调用上限', 'Per-wakeup calls')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 1, max: 10 }]}>
            <Input type="number" min={1} max={10} step={1} disabled={busy} />
          </Form.Item>
          <Form.Item name="periodCalls" label={label('周期调用上限', 'Period calls')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 1, max: 200 }]}>
            <Input type="number" min={1} max={200} step={1} disabled={busy} />
          </Form.Item>
          <Form.Item name="perWakeupInputTokens" label={label('单次输入 token 上限', 'Per-wakeup input tokens')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 100, max: 200000 }]}>
            <Input type="number" min={100} max={200000} step={100} disabled={busy} />
          </Form.Item>
          <Form.Item name="periodInputTokens" label={label('周期输入 token 上限', 'Period input tokens')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 100, max: 5000000 }]}>
            <Input type="number" min={100} max={5000000} step={1000} disabled={busy} />
          </Form.Item>
          <Form.Item name="perWakeupOutputTokens" label={label('单次输出 token 上限', 'Per-wakeup output tokens')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 100, max: 32768 }]}>
            <Input type="number" min={100} max={32768} step={100} disabled={busy} />
          </Form.Item>
          <Form.Item name="periodOutputTokens" label={label('周期输出 token 上限', 'Period output tokens')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 100, max: 1000000 }]}>
            <Input type="number" min={100} max={1000000} step={1000} disabled={busy} />
          </Form.Item>
          <Form.Item name="maxActiveRuns" label={label('最大同时运行数', 'Max active runs')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 1, max: 4 }]}>
            <Input type="number" min={1} max={4} step={1} disabled={busy} />
          </Form.Item>
          <Form.Item name="maxTotalPendingTasks" label={label('最大未结束任务数', 'Max open tasks')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 1, max: 20 }]}>
            <Input type="number" min={1} max={20} step={1} disabled={busy} />
          </Form.Item>
          <Form.Item name="coalesceWindowMs" label={label('事件合并窗口（毫秒）', 'Coalesce window (ms)')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 0, max: 3600000 }]}>
            <Input type="number" min={0} max={3600000} step={1000} disabled={busy} />
          </Form.Item>
          <Form.Item name="maxCoalescedEventsPerBatch" label={label('单批合并事件上限', 'Max coalesced events')} getValueFromEvent={numEvent} rules={[{ required: true, type: 'integer', min: 1, max: 20 }]}>
            <Input type="number" min={1} max={20} step={1} disabled={busy} />
          </Form.Item>
          <div className={styles.actions}>
            <Button disabled={busy} onClick={onClose}>{label('取消', 'Cancel')}</Button>
            <ConfirmAction
              label={label('确认创建委托', 'Create mandate')}
              prompt={label('按以上触发条件、有效期限和独立预算上限创建持续委托？', 'Create this mandate with the specified trigger, expiry and separate limits?')}
              disabled={busy}
              onConfirm={handleConfirm}
            />
          </div>
        </Form>
      </div>
    </Drawer>
  );
}
