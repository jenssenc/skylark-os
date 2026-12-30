/** Detail drawer for an individual DelegationMandate (AGW-07.3).
 * Displays live principal re-verification rules, trigger allowlist, coalescing /
 * non-blocking slot policy, recent wakeup/loop-guard records, and guarded controls. */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ActionButton, Alert, Button, ConfirmAction, DataTableStatus, Drawer, RecordFacts, type DataTableStatusTone } from '../../components/ui';
import { useLocale } from '../../app/locale';
import { isTransientRefreshError } from '../../runtime';
import { ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useAgentTaskReadExpiry } from '../workbench/useAgentTaskReadExpiry';
import { canResumeMandate, mandateCalls, mandateHandoffLabel, mandateNextTime, mandateRoundMatches, validMandateWakeups,
  type AgentContinuousMandateItem, type AgentContinuousMandatesSource,
  type AgentMandateRoundOutcomeView, type AgentMandateWakeupLogItem, type MandateLocator } from './mandate-types';
import styles from './AgentContinuousMandates.module.css';

function wakeupBadge(disposition: AgentMandateWakeupLogItem['disposition'], label: (zh: string, en: string) => string): { text: string; tone: DataTableStatusTone } {
  switch (disposition) {
    case 'dispatched': return { text: label('已派发执行', 'Dispatched'), tone: 'success' };
    case 'coalesced': return { text: label('合并至批次', 'Coalesced'), tone: 'info' };
    case 'duplicate_ignored': return { text: label('幂等去重跳过', 'Duplicate ignored'), tone: 'neutral' };
    case 'blocked_self_trigger': return { text: label('因果链阻断自触发', 'Self-trigger blocked'), tone: 'warning' };
    case 'reconcile_required': return { text: label('未知待按原键核对', 'Unknown · reconcile'), tone: 'warning' };
    case 'unavailable': return { text: label('派发状态待核', 'Dispatch unverified'), tone: 'warning' };
    default: return { text: label('已拒绝派发', 'Rejected'), tone: 'error' };
  }
}

export function AgentMandateDetailDrawer({
  item,
  open,
  readWakeup,
  listWakeups,
  onRecheckLast,
  onReadLost,
  targetAction,
  current,
  sessionSignal,
  onClose,
  busy = false,
  controlBlocked = false,
  onTransition,
  onReconcile
}: {
  item: AgentContinuousMandateItem | null;
  open: boolean;
  readWakeup?: AgentContinuousMandatesSource['readWakeup'];
  listWakeups?: AgentContinuousMandatesSource['listWakeups'];
  onRecheckLast?(): void;
  onReadLost?(): void;
  targetAction?: ReactNode;
  sessionSignal?: AbortSignal;
  current?(): boolean;
  busy?: boolean;
  controlBlocked?: boolean;
  onClose(): void;
  onTransition(action: 'pause' | 'resume' | 'revoke'): Promise<void>;
  onReconcile?(operationId: string): Promise<void>;
}) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const mandate = item?.mandate;
  const [receipt, setReceipt] = useState<{ entry: AgentMandateWakeupLogItem; until: number; round?: AgentMandateRoundOutcomeView }>();
  const [history, setHistory] = useState<{ entries: readonly AgentMandateWakeupLogItem[]; anchors: string[]; hasMore: boolean }>();
  const [loading, setLoading] = useState(false), [retryPage, setRetryPage] = useState<string[]>();
  const [checking, setChecking] = useState<AgentMandateWakeupLogItem>();
  const entries = history?.entries ?? item?.recentWakeups ?? [];
  const hasMore = history?.hasMore ?? item?.hasMoreWakeups;
  const unavailable = !!retryPage || !validMandateWakeups(entries, hasMore);
  const flight = useRef<AbortController | null>(null);
  // 合并事件可指向同一轮。仅在本次抽屉内记住已核对的定位，绝不复用上次的业务摘要。
  const runs = useRef(new Map<string, NonNullable<MandateLocator['round']>>());
  const render = Symbol(), active = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = render;
    return () => { active.current = undefined; };
  });
  const canRead = () => active.current === render && open && !busy && !flight.current && !document.hidden
    && !!sessionSignal && !sessionSignal.aborted && current?.();
  useAgentTaskReadExpiry(receipt?.until ?? Infinity, () => setReceipt(undefined));
  useLayoutEffect(() => {
    const clear = () => {
      flight.current?.abort();
      flight.current = null;
      runs.current.clear();
      setHistory(undefined); setReceipt(undefined); setLoading(false); setRetryPage(undefined); setChecking(undefined);
    };
    clear();
    sessionSignal?.addEventListener('abort', clear);
    document.addEventListener('visibilitychange', clear);
    return () => {
      flight.current?.abort();
      flight.current = null;
      sessionSignal?.removeEventListener('abort', clear);
      document.removeEventListener('visibilitychange', clear);
    };
  }, [item, open, sessionSignal, readWakeup, listWakeups, busy]);

  async function loadPage(anchors: string[]) {
    if (!mandate || !listWakeups || !sessionSignal || !current || !canRead()) return;
    const controller = new AbortController();
    flight.current = controller;
    const signal = AbortSignal.any([controller.signal, sessionSignal]);
    const { mandateId, revision } = mandate;
    const until = performance.now() + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
    setLoading(true); setReceipt(undefined); setRetryPage(undefined);
    try {
      const result = await listWakeups({ mandateId, revision, beforeEventKey: anchors.at(-1), signal });
      if (signal.aborted || !current() || document.hidden) return;
      if (result.mandateId !== mandateId || result.revision !== revision || performance.now() >= until
        || !validMandateWakeups(result.items, result.hasMore, anchors)) throw Error('AI_SCOPE_CHANGED');
      setHistory({ entries: result.items, hasMore: result.hasMore, anchors });
    } catch (error) {
      if (!signal.aborted && current() && !document.hidden) {
        setHistory(undefined);
        setRetryPage(anchors);
        if (!isTransientRefreshError(error)) onReadLost?.();
      }
    } finally {
      if (flight.current === controller) { flight.current = null; setLoading(false); }
    }
  }

  async function check(entry: AgentMandateWakeupLogItem) {
    if (!mandate || !readWakeup || !sessionSignal || !current || !canRead() || unavailable || !entries.includes(entry) || !entry.dispatchKey) return;
    const controller = new AbortController();
    flight.current = controller;
    const signal = AbortSignal.any([controller.signal, sessionSignal]);
    const { wakeupId, eventKey, dispatchKey } = entry;
    const until = performance.now() + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
    setChecking(entry); setReceipt(undefined);
    try {
      const result = await readWakeup({ mandateId: mandate.mandateId, eventKey, signal });
      if (signal.aborted || !current() || document.hidden) return;
      // 原服务在读权无法确认时也会返回 unknown。不能保留之前读到的对象和上轮摘要。
      if (result.status !== 'observed' || result.mandateId !== mandate.mandateId || result.eventKey !== eventKey
        || result.wakeupId !== wakeupId || result.dispatchKey !== dispatchKey || until <= performance.now()
        || !mandateRoundMatches(result.round, runs.current.get(dispatchKey))) throw Error('AI_RESULT_UNKNOWN');
      const { taskId, runId } = result.round;
      if (result.round.review === 'sources_changed' && item?.lastRound?.review !== 'sources_changed'
        && mandateRoundMatches(item?.lastRound ?? null, result.round)) throw Error('AI_SCOPE_CHANGED');
      runs.current.set(dispatchKey, { taskId, runId });
      setReceipt({ entry, until, round: result.round });
    } catch (error) {
      if (!signal.aborted && current() && !document.hidden) {
        setReceipt({ entry, until });
        if (!isTransientRefreshError(error)) onReadLost?.();
      }
    } finally {
      if (flight.current === controller) { flight.current = null; setChecking(undefined); }
    }
  }
  const effect = { read: label('只读', 'Read only'), simulate: label('模拟', 'Simulate'),
    draft: label('准备草稿', 'Draft'), commit: label('按授权办理', 'Perform authorized actions') };
  const roundState = { succeeded: label('本轮已完成', 'Round completed'), partial: label('本轮部分完成', 'Partial round'),
    waiting_human: label('本轮等待人工处理', 'Waiting for a person'), failed: label('本轮失败', 'Round failed'),
    unknown: label('本轮结果待核', 'Round unverified') };
  const period = { hourly: label('每小时', 'Hourly'), daily: label('每天', 'Daily'),
    weekly: label('每周', 'Weekly'), monthly: label('每月', 'Monthly') };
  const calls = item && mandateCalls(item);
  const nextAt = item && mandateNextTime(item);
  const timing = item?.continuity, handoff = timing?.handoff;
  const handoffLabel = item && mandateHandoffLabel(item, label);
  const notification = { none: label('未发出', 'Not sent'), delivered: label('已送达', 'Delivered'),
    read: label('已读', 'Read'), failed: label('投递失败', 'Delivery failed'), unknown: label('待核对', 'Unverified') };
  const local = (time: string) => new Date(time).toLocaleString(locale, { timeZoneName: 'short' });
  const status = { active: label('生效中', 'Active'), paused: label('已暂停', 'Paused'),
    expired: label('已到期', 'Expired'), revoked: label('已撤销', 'Revoked') };
  const limits = (limit: AgentContinuousMandateItem['mandate']['budget']['perWakeup']) => [
    label('调用', 'Calls') + ' ' + limit.maxCalls,
    label('输入', 'Input') + ' ' + limit.maxInputTokens + ' token',
    label('输出', 'Output') + ' ' + limit.maxOutputTokens + ' token',
    limit.maxMoneyMinorUnits !== undefined && limit.currencyCode
      ? limit.maxMoneyMinorUnits + ' ' + limit.currencyCode + label('（最小货币单位）', ' (minor units)')
      : label('未指定金额上限', 'No monetary limit specified')
  ].join(' · ');

  return (
    <Drawer
      open={open && Boolean(item)}
      onClose={onClose}
      destroyOnHidden
      width={560}
      title={mandate ? `${label('持续委托详情', 'Delegation mandate')} · ${mandate.title}` : label('持续委托详情', 'Delegation mandate')}
    >
      {item && mandate && calls && (
        <div className={styles.drawerBody}>
          <Alert
            type="info"
            title={label(
              '每次执行前都会重新核对权限和预算。暂停或撤销只停止后续派发，已开始的工作仍需核对结果。',
              'Access and budget are checked before each run. Pausing or revoking stops new runs. Check any work already in progress.'
            )}
          />
          {controlBlocked && <Alert type="warning" title={label('请检查浏览器存储后刷新，再核对原操作。',
            'Check browser storage and refresh to verify the original operation.')} />}
          {item.pendingUnknownOperation && (
            <Alert
              type="warning"
              title={label(
                `存在未核实的控制操作（原键 ${item.pendingUnknownOperation.operationId}），禁止换键重发，请先核对原操作结果。`,
                `Unverified control operation (original key ${item.pendingUnknownOperation.operationId}). Do not retry with a new key; reconcile first.`
              )}
              action={onReconcile && (
                <ActionButton
                  variant="secondary"
                  label={label('按原键核对', 'Reconcile key')}
                  disabled={busy || controlBlocked}
                  onAction={() => onReconcile(item.pendingUnknownOperation!.operationId)}
                />
              )}
            />
          )}
          <RecordFacts items={[
            { key: 'mandate', label: label('委托编号 / 修订', 'Mandate / revision'), value: `${mandate.mandateId} · v${mandate.revision}` },
            { key: 'state', label: label('委托状态', 'Mandate status'), value: status[mandate.status] },
            { key: 'purpose', label: label('委托目标', 'Goal'), value: mandate.purpose, wide: true },
            { key: 'next', label: label('下一步', 'Next step'), value: item.nextWakeupSummary, wide: true },
            ...(timing !== undefined ? [{ key: 'calendar', label: label('委托时区与计划', 'Mandate time zone and schedule'),
              value: timing ? [timing.timeZone, timing.localTime].filter(Boolean).join(' · ') : label('待核对', 'Unverified') }] : []),
            ...(timing?.catchUpHours ? [{ key: 'catchUp', label: label('补查时限', 'Catch-up window'),
              value: timing.catchUpHours + label(' 小时', ' hours') }] : []),
            ...(handoffLabel ? [{ key: 'handoff', label: label('人工接手', 'Handoff'), value: handoffLabel, wide: true }] : []),
            ...(handoff ? [
              { key: 'owner', label: label('当前负责人', 'Current owner'), value: handoff.ownerLabel ?? label('待核对', 'Unverified') },
              { key: 'due', label: label('首次应办', 'First due'), value: local(handoff.firstDueAt) },
              ...(handoff.level ? [{ key: 'level', label: label('升级级别', 'Escalation level'), value: handoff.level },
                { key: 'notice', label: label('本级通知', 'Notification'), value: notification[handoff.notification] }] : []),
              ...(handoff.nextDeadline ? [{ key: 'response', label: handoff.level ? label('本级响应截止', 'Response deadline')
                : label('首次升级时间', 'First escalation'), value: local(handoff.nextDeadline) }] : []),
              ...(handoff.acceptedAt ? [{ key: 'accepted', label: label('接手时间', 'Accepted at'), value: local(handoff.acceptedAt) }] : []),
            ] : []),
            ...(nextAt ? [{ key: 'nextAt', label: item.waitState === 'waiting_budget'
              ? label('下期开始', 'Next period') : label('下次计划', 'Next schedule'),
              value: new Date(nextAt).toLocaleString(locale, { timeZoneName: 'short' }) }] : []),
            ...(item.coverage ? [
              { key: 'interval', label: label('触发核对区间', 'Trigger review period'),
                value: [item.coverage.from, item.coverage.through].map(at => new Date(at).toLocaleString(locale)).join(' – '), wide: true },
              { key: 'awaiting', label: label('待派发', 'Awaiting dispatch'), value: item.coverage.awaiting },
              ...(item.coverage.firstDeadline ? [{ key: 'deadline', label: label('最早派发截止', 'Earliest dispatch deadline'),
                value: new Date(item.coverage.firstDeadline).toLocaleString(locale) }] : []),
              { key: 'missing', label: label('已过窗口未见派发', 'Missed dispatches'), value: item.coverage.missed },
              ...(item.coverage.interrupted ? [{ key: 'interrupted', label: label('派发前已暂停或撤销', 'Paused or revoked before dispatch'),
                value: item.coverage.interrupted }] : []),
              ...(item.coverage.historyTruncated ? [{ key: 'history', label: label('历史范围', 'Review limit'),
                value: label('仅核对近期生效记录，较早记录未计入', 'Earlier active periods are excluded'), wide: true }] : []),
              { key: 'unverified', label: label('触发依据待核对', 'Unverified triggers'), value: item.coverage.unverified },
              ...(item.coverage.firstGapAt ? [{ key: 'gap', label: label('区间内首次漏检', 'First missed trigger'),
                value: new Date(item.coverage.firstGapAt).toLocaleString(locale) }] : []),
              ...(item.coverage.partial ? [{ key: 'partial', label: label('覆盖限制', 'Coverage limit'),
                value: label('仅核对当前可见的关联记录', 'Only currently visible linked records are checked'), wide: true }] : []),
            ] : []),
            ...(item.lastRound ? [
              { key: 'round', label: label('上轮状态', 'Last round status'), value: roundState[item.lastRound.roundStatus] },
              { key: 'summary', label: label('上轮结果', 'Last round result'), value: item.lastRound.receiptSummary, wide: true },
              { key: 'task', label: label('原任务编号', 'Original task'), value: item.lastRound.taskId },
              { key: 'run', label: label('原运行编号', 'Original run'), value: item.lastRound.runId }
            ] : []),
            ...(mandate.target ? [{ key: 'target', label: label('授权对象与初始版本', 'Target and initial revision'),
              value: [item.targetLabel ?? mandate.target.objectType, mandate.target.objectId, mandate.target.revision].filter(Boolean).join(' · '), wide: true }] : []),
            { key: 'scope', label: label('工作范围', 'Scope'), value: mandate.scope.kind === 'tenant'
              ? label('当前企业内获权的业务', 'Authorized business in this organization')
              : [mandate.scope.coreId, mandate.scope.containerType, mandate.scope.containerId].join(' · '), wide: true },
            { key: 'principal', label: label('授权记录', 'Grant reference'), value: mandate.principal.grantAuditRef },
            { key: 'preset', label: label('能力模板版本', 'Capability preset'), value: `${mandate.presetRef.coreId}/${mandate.presetRef.presetId}@${mandate.presetRef.templateVersion}` },
            { key: 'autonomy', label: label('最多可自动完成', 'Maximum autonomy'), value: effect[mandate.autonomyBoundary] },
            { key: 'permissions', label: label('获准能力及版本', 'Authorized capabilities'), wide: true,
              value: mandate.allowedCapabilities.map(capability => capability.id + ' · ' + capability.version).join(' / ') },
            { key: 'validity', label: label('有效期限', 'Validity window'), value: [mandate.validFrom, mandate.expiresAt]
              .map(date => new Date(date).toLocaleString(locale, { timeZoneName: 'short' })).join(' → '), wide: true },
            { key: 'single', label: label('每次执行上限', 'Per-run limits'), value: limits(mandate.budget.perWakeup), wide: true },
            { key: 'period', label: period[mandate.budget.periodWindow] + label('约定上限', ' agreed limits'), value: limits(mandate.budget.period), wide: true },
            { key: 'ceiling', label: label('本期次数上限', 'Period call limit'), value: calls.ceiling ?? label('待核对', 'Unverified') },
            { key: 'used', label: label('本期已用次数', 'Calls used'), value: calls.used ?? label('待核对', 'Unverified') },
            ...(calls.available && calls.remaining !== null ? [{ key: 'calls', label: label('本期剩余次数', 'Calls remaining'),
              value: calls.remaining }] : []),
            ...(item.budgetUsage.period && item.budgetUsage.observed ? [
              { key: 'window', label: label('本期统计区间', 'Current budget period'), wide: true,
                value: [item.budgetUsage.period.start, item.budgetUsage.period.end]
                  .map(date => new Date(date).toLocaleString(locale, { timeZoneName: 'short' })).join(' → ') }
            ] : []),
            { key: 'slots', label: label('执行中 / 全部未结束', 'Running / all open'), value: `${item.activeRunningCount}/${mandate.concurrency.maxActiveRuns} · ${item.activeRunningCount + item.waitingCount}/${mandate.concurrency.maxTotalPendingTasks}` },
            { key: 'coalesce', label: label('合并限流窗口', 'Coalesce window'), value: `${mandate.concurrency.coalesceWindowMs} ms (${label('单批最多', 'max')} ${mandate.concurrency.maxCoalescedEventsPerBatch})` }
          ]} />
          {item.lastRound && onRecheckLast && <div className={styles.actions}>
            <Button disabled={busy || loading || !!checking} onClick={() => { if (canRead()) onRecheckLast(); }}>
              {label('重新核对上轮运行', 'Recheck last run')}</Button>
            <span className={styles.meta}>{label('此处仅核对单轮运行，业务办理结果请查看原业务收据。',
              'This verifies one run. Check the original business receipt for delivery.')}</span>
          </div>}

          <section className={styles.section} aria-label={label('触发源白名单', 'Trigger allowlist')}>
            <h4 className={styles.sectionTitle}>{label('触发条件', 'Triggers')}</h4>
            <ul className={styles.list}>
              {mandate.triggerAllowlist.map((trigger, index) => (
                <li key={index} className={styles.listItem}>
                  <span className={styles.itemPrimary}>
                    {trigger.kind === 'domain_event'
                      ? `${trigger.coreId} · ${trigger.eventType} (v${trigger.eventVersion})`
                      : `${label('定时计划', 'Schedule')} · ${trigger.scheduleId}`}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section className={styles.section} aria-label={label('唤醒记录', 'Wakeup history')} aria-busy={loading || !!checking}>
            <h4 className={styles.sectionTitle}>{label('唤醒记录', 'Wakeup history')}</h4>
            {loading ? <p role="status">{label('正在核对唤醒记录…', 'Checking wakeup history…')}</p>
              : unavailable ? <Alert type="warning" title={label('暂时无法核实这一页唤醒记录。', 'This page of wakeup history could not be verified.')} />
              : entries.length === 0 ? (
              <p className={styles.meta}>{label('暂无已记录的事件唤醒。', 'No wakeup records observed yet.')}</p>
            ) : (
              <ul className={styles.list}>
                {entries.map(entry => {
                  const badge = wakeupBadge(entry.disposition, label);
                  const checked = receipt?.entry === entry && receipt.until > performance.now() ? receipt : undefined;
                  return (
                    <li key={entry.wakeupId} className={styles.listItem}>
                      <div className={styles.rowBetween}>
                        <span className={styles.itemPrimary}>{entry.eventKey}</span>
                        <DataTableStatus variant="soft" tone={badge.tone}>{badge.text}</DataTableStatus>
                      </div>
                      <span className={styles.meta}>{new Date(entry.occurredAt).toLocaleString(locale)} · {entry.summary}</span>
                      {entry.dispatchKey && <span className={styles.meta}>{label('派发键：', 'Dispatch key: ')}{entry.dispatchKey}</span>}
                      {readWakeup && current && sessionSignal && entry.dispatchKey
                        && ['dispatched', 'coalesced', 'reconcile_required', 'duplicate_ignored'].includes(entry.disposition) && (
                        <Button disabled={busy || !!checking} loading={checking === entry} onClick={() => void check(entry)}>
                          {checked && !checked.round ? label('按原事件重新核对', 'Recheck this event') : label('核对本轮结果', 'Check round result')}
                        </Button>
                      )}
                      {checked && <div role="status">{checked.round ? <RecordFacts items={[
                        { key: 'status', label: label('本轮状态', 'Round status'), value: roundState[checked.round.roundStatus] },
                        { key: 'summary', label: label('本轮结果', 'Round result'), value: checked.round.receiptSummary, wide: true },
                        { key: 'task', label: label('原任务编号', 'Task'), value: checked.round.taskId },
                        { key: 'run', label: label('原运行编号', 'Run'), value: checked.round.runId }
                      ]} /> : label('暂无法核实本轮结果，请稍后按原事件核对。', 'Check this event again later.')}</div>}
                    </li>
                  );
                })}
              </ul>
            )}
            {listWakeups && (unavailable || hasMore || !!history?.anchors.length) && <div className={styles.actions}>
              {unavailable ? <Button disabled={busy || loading} onClick={() => void loadPage(retryPage ?? [])}>
                {label('重新核对本页', 'Recheck page')}</Button> : <>
                <Button disabled={busy || loading || !!checking || !history?.anchors.length}
                  onClick={() => void loadPage(history?.anchors.slice(0, -1) ?? [])}>{label('上一页', 'Previous')}</Button>
                <Button disabled={busy || loading || !!checking || !hasMore || !entries.length}
                  onClick={() => void loadPage([...(history?.anchors ?? []), entries[entries.length - 1].eventKey])}>{label('下一页', 'Next')}</Button>
              </>}
            </div>}
          </section>

          <div className={styles.actions}>
            {targetAction}
            {mandate.status === 'active' && (
              <ActionButton
                variant="secondary"
                disabled={busy || controlBlocked || Boolean(item.pendingUnknownOperation)}
                label={label('暂停后续唤醒', 'Pause wakeups')}
                onAction={() => onTransition('pause')}
              />
            )}
            {mandate.status === 'paused' && (
              <ActionButton
                variant="primary"
                disabled={busy || controlBlocked || !canResumeMandate(item)}
                label={label('恢复委托', 'Resume mandate')}
                onAction={() => onTransition('resume')}
              />
            )}
            {(mandate.status === 'active' || mandate.status === 'paused') && (
              <ConfirmAction
                key={JSON.stringify([mandate.mandateId, mandate.revision])}
                label={label('永久撤销委托', 'Revoke mandate')}
                confirmLabel={label('确认撤销', 'Confirm revoke')}
                tone="danger"
                disabled={busy || controlBlocked || Boolean(item.pendingUnknownOperation)}
                onConfirm={() => onTransition('revoke')}
              />
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}
