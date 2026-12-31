/** Registered UIArc structured artifact views.
 * Strictly uses shared platform UI adapters and semantic CSS tokens; never
 * injects raw HTML, never navigates to model-provided URLs, and never renders
 * missing amounts as zero or unknown states as success. */
import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { corePageKey, CoreIdSchema, CorePageDescriptorSchema } from '@rental-os/core-contracts';
import type { CoreAiContribution } from '@rental-os/core-contracts/ai';
import { ActionButton, Alert, ConfirmAction, DataTableStatus, RecordFacts, type DataTableStatusTone } from '../../components/ui';
import { useLocale } from '../../app/locale';
import { WorkspaceHeaderActiveContext } from '../../components/workspace/WorkspaceHeaderContext';
import { useAgentTaskReadExpiry } from '../../features/workbench/useAgentTaskReadExpiry';
import { useAdminRuntime } from '../../runtime';
import { useCorePageHost } from '../CorePage';
import { useCoreSession } from '../useCoreSession';
import {
  parseRegisteredStructuredArtifact,
  registeredViewRole,
  safeId,
  type ParsedStructuredArtifact,
  type AgentApprovalDiffArtifact,
  type AgentDraftFieldSource,
  type AgentExecutionReceiptArtifact,
  type AgentMoneyDisplay,
  type AgentRegisteredRouteLocator,
  type AgentSchemeComparisonArtifact,
  type AgentSegmentScheduleArtifact,
  type AgentStructuredDraftArtifact,
  type AgentVerificationSummaryArtifact
} from './artifact-view-schemas';
import styles from './AgentStructuredArtifactViews.module.css';

/** Supplied by the original authorized read, never derived from model text. */
export interface AgentStructuredArtifactBinding {
  coreId: string;
  taskId: string;
  runId?: string;
  artifactId: string;
  revision: number;
  /** The source rechecks object/field access and the exact displayed revision. */
  current(): boolean;
  signal?: AbortSignal;
  /** Local expiry of the authorized projection, measured against performance.now(). */
  deadline?: number;
}

export interface AgentStructuredArtifactCallbacks {
  onSelectSchemeOption?(optionId: string): Promise<void>;
  onApprovalDecision?(input: { proposalId: string; proposalRevision: number; payloadHash: string; decision: 'approve' | 'reject' }): Promise<void>;
  onReconcileReceipt?(input: { actionId: string; businessIdempotencyKey: string }): Promise<void>;
  onOpenRegisteredRoute?(locator: AgentRegisteredRouteLocator): Promise<void> | void;
}

type ViewActions = AgentStructuredArtifactCallbacks & {
  generation: number;
  canOpen(route: AgentRegisteredRouteLocator): boolean;
};

function formatMoney(money: AgentMoneyDisplay | null, label: (zh: string, en: string) => string): string {
  if (!money) return label('未提供（不等于 0）', 'Unavailable (not zero)');
  return `${money.amountText} ${money.currencyCode}`;
}

function sourceBadge(source: AgentDraftFieldSource, label: (zh: string, en: string) => string): { text: string; tone: DataTableStatusTone } {
  switch (source) {
    case 'fact': return { text: label('权威事实', 'Authoritative fact'), tone: 'success' };
    case 'user_input': return { text: label('人工输入', 'Human input'), tone: 'info' };
    case 'inferred': return { text: label('模型推断', 'Inferred'), tone: 'warning' };
    case 'unverified_candidate': return { text: label('待人工确认跨 Core 关联', 'Unverified cross-Core link'), tone: 'warning' };
  }
}

function SchemeComparison({ data, callbacks }: {
  data: AgentSchemeComparisonArtifact;
  callbacks?: Pick<ViewActions, 'onSelectSchemeOption' | 'generation'>;
}) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  return (
    <section className={styles.card} aria-label={data.title}>
      <div className={styles.header}>
        <h3 className={styles.title}>{data.title}</h3>
        {data.summary && <p className={styles.meta}>{data.summary}</p>}
      </div>
      <div className={styles.optionList}>
        {data.options.map(option => (
          <div key={option.optionId} className={styles.optionCard}>
            <div className={styles.rowBetween}>
              <strong className={styles.itemTitle}>{option.title}</strong>
              <DataTableStatus tone={option.constraintsMet ? 'success' : 'warning'}>
                {option.constraintsMet ? label('满足约束', 'Constraints met') : label('存在约束缺口', 'Constraint gap')}
              </DataTableStatus>
            </div>
            <RecordFacts items={[
              { key: 'totalAmount', label: label('测算金额', 'Estimated amount'), value: formatMoney(option.totalAmount, label) },
              { key: 'etaText', label: label('预计时效', 'Estimated timeline'), value: option.etaText ?? label('未提供', 'Unavailable') },
              ...(option.recommended ? [{ key: 'recommended', label: label('建议标记', 'Recommendation'), value: label('候选优先方案（须人工确认）', 'Suggested candidate (requires human decision)') }] : [])
            ]} />
            {option.constraintNotes.length > 0 && (
              <p className={styles.meta}>{label('约束说明：', 'Constraints: ')}{option.constraintNotes.join('；')}</p>
            )}
            {option.risks.length > 0 && (
              <p className={styles.meta}>{label('风险提示：', 'Risks: ')}{option.risks.join('；')}</p>
            )}
            {option.missingFacts.length > 0 && (
              <p className={styles.meta}>{label('缺失事实：', 'Missing facts: ')}{option.missingFacts.join('；')}</p>
            )}
            {option.selectable && callbacks?.onSelectSchemeOption && (
              <div key={callbacks.generation} className={styles.actions}>
                <ActionButton
                  variant="secondary"
                  label={label('采用此方案准备草稿', 'Prepare draft from option')}
                  onAction={() => callbacks.onSelectSchemeOption!(option.optionId)}
                />
              </div>
            )}
          </div>
        ))}
      </div>
      <p className={styles.meta}>{label('方案比选仅用于只读模拟与准备草稿，选择方案不会直接执行正式业务提交。', 'Scheme comparison is read-only simulation; selecting an option prepares a draft without committing business writes.')}</p>
    </section>
  );
}

function StructuredDraft({ data, callbacks }: {
  data: AgentStructuredDraftArtifact;
  callbacks?: ViewActions;
}) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const statusMap: Record<AgentStructuredDraftArtifact['status'], { text: string; tone: DataTableStatusTone }> = {
    draft: { text: label('草稿中', 'Draft'), tone: 'neutral' },
    needs_review: { text: label('待人工核对', 'Needs review'), tone: 'warning' },
    superseded: { text: label('已被新版本取代', 'Superseded'), tone: 'error' },
    ready_for_approval: { text: label('可提交审批', 'Ready for approval'), tone: 'info' }
  };
  const status = statusMap[data.status];
  const hasCandidateLink = data.fields.some(f => f.source === 'unverified_candidate') || data.lines.some(l => l.source === 'unverified_candidate');

  return (
    <section className={styles.card} aria-label={data.title}>
      <div className={styles.rowBetween}>
        <h3 className={styles.title}>{data.title}</h3>
        <DataTableStatus tone={status.tone}>{status.text}</DataTableStatus>
      </div>
      <p className={styles.meta}>{label(`草稿编号 ${data.draftId} · 修订 v${data.revision}`, `Draft ${data.draftId} · rev v${data.revision}`)}</p>
      {hasCandidateLink && (
        <Alert
          type="warning"
          title={label('包含待人工确认的跨 Core 候选关联；未转为正式映射前禁止执行跨 Core 写入。', 'Contains unverified cross-Core candidate links; commit actions remain blocked until confirmed as formal mappings.')}
        />
      )}
      {data.fields.length > 0 && (
        <div className={styles.stack}>
          {data.fields.map(field => {
            const badge = sourceBadge(field.source, label);
            return (
              <div key={field.key} className={styles.fieldRow}>
                <div className={styles.fieldMain}>
                  <span className={styles.fieldLabel}>{field.label}</span>
                  <span className={styles.fieldValue}>{field.valueText ?? label('未提供', 'Unavailable')}</span>
                  {field.sourceRef && <span className={styles.meta}>{field.sourceRef}</span>}
                </div>
                <DataTableStatus tone={badge.tone}>{badge.text}</DataTableStatus>
              </div>
            );
          })}
        </div>
      )}
      {data.lines.length > 0 && (
        <div className={styles.stack}>
          {data.lines.map(line => {
            const badge = sourceBadge(line.source, label);
            return (
              <div key={line.lineId} className={styles.lineRow}>
                <div className={styles.rowBetween}>
                  <strong className={styles.itemTitle}>{line.title}</strong>
                  <DataTableStatus tone={badge.tone}>{badge.text}</DataTableStatus>
                </div>
                <p className={styles.meta}>{line.detailText}</p>
                <p className={styles.meta}>{label('明细金额：', 'Line amount: ')}{formatMoney(line.amount, label)}</p>
              </div>
            );
          })}
        </div>
      )}
      {data.status !== 'superseded' && data.editRoute && callbacks?.onOpenRegisteredRoute && callbacks.canOpen(data.editRoute) && (
        <div key={callbacks.generation} className={styles.actions}>
          <ActionButton
            variant="secondary"
            label={label('在业务页面打开编辑', 'Open in business GUI')}
            onAction={() => Promise.resolve(callbacks.onOpenRegisteredRoute!(data.editRoute!))}
          />
        </div>
      )}
    </section>
  );
}

function ApprovalDiff({ data, callbacks }: {
  data: AgentApprovalDiffArtifact;
  callbacks?: ViewActions;
}) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const actionable = data.status === 'pending_confirmation';
  const statusMap: Record<AgentApprovalDiffArtifact['status'], { text: string; tone: DataTableStatusTone }> = {
    pending_confirmation: { text: label('待人工批准', 'Pending approval'), tone: 'warning' },
    confirmed: { text: label('已确认批准', 'Confirmed'), tone: 'success' },
    superseded: { text: label('旧版本已失效', 'Superseded'), tone: 'error' },
    cancelled: { text: label('已取消', 'Cancelled'), tone: 'neutral' },
    expired: { text: label('已过期', 'Expired'), tone: 'error' }
  };
  const status = statusMap[data.status];

  return (
    <section className={styles.card} aria-label={label('审批决定材料', 'Approval decision package')}>
      <div className={styles.rowBetween}>
        <h3 className={styles.title}>{label('正式审批决定材料', 'Original approval package')}</h3>
        <DataTableStatus tone={status.tone}>{status.text}</DataTableStatus>
      </div>
      <RecordFacts items={[
        { key: 'proposal', label: label('提案编号 / 修订', 'Proposal / revision'), value: `${data.proposalId} · v${data.proposalRevision}` },
        { key: 'target', label: label('目标命名空间资源', 'Namespaced target'), value: `${data.targetResourceType} / ${data.targetResourceId} (v${data.targetVersion})` },
        { key: 'scope', label: label('受控范围', 'Scope'), value: data.scopeSummary },
        { key: 'amount', label: label('涉及金额', 'Amount'), value: formatMoney(data.amount, label) },
        { key: 'payloadHash', label: label('载荷绑定摘要 (payloadHash)', 'Payload hash'), value: data.payloadHash, wide: true }
      ]} />
      {!actionable && (
        <Alert
          type="warning"
          title={label('当前审批材料非待确认状态，已禁用批准操作；若业务依据已变请重新核对最新版本。', 'Approval actions are disabled because this package is no longer pending confirmation.')}
        />
      )}
      <div className={styles.stack}>
        {data.diffs.map(diff => (
          <div key={diff.field} className={styles.diffRow}>
            <span className={styles.fieldLabel}>{diff.field}</span>
            <span className={styles.diffBefore}>{diff.beforeText ?? label('无原值', 'None')}</span>
            <span className={styles.meta}>→</span>
            <span className={styles.diffAfter}>{diff.afterText ?? label('清空', 'Cleared')}</span>
          </div>
        ))}
      </div>
      <div key={callbacks?.generation} className={styles.actions}>
        {actionable && callbacks?.onApprovalDecision && (
          <>
            <ConfirmAction
              label={label('批准此版本', 'Approve this revision')}
              confirmLabel={label('确认批准', 'Confirm approval')}
              tone="neutral"
              onConfirm={() => callbacks.onApprovalDecision!({
                proposalId: data.proposalId,
                proposalRevision: data.proposalRevision,
                payloadHash: data.payloadHash,
                decision: 'approve'
              })}
            />
            <ConfirmAction
              tone="danger"
              label={label('拒绝提案', 'Reject proposal')}
              confirmLabel={label('确认拒绝', 'Confirm rejection')}
              onConfirm={() => callbacks.onApprovalDecision!({
                proposalId: data.proposalId,
                proposalRevision: data.proposalRevision,
                payloadHash: data.payloadHash,
                decision: 'reject'
              })}
            />
          </>
        )}
        {actionable && data.manualRoute && callbacks?.onOpenRegisteredRoute && callbacks.canOpen(data.manualRoute) && (
          <ActionButton
            variant="secondary"
            label={label('去业务页面人工处理', 'Handle in business GUI')}
            onAction={() => Promise.resolve(callbacks.onOpenRegisteredRoute!(data.manualRoute!))}
          />
        )}
      </div>
    </section>
  );
}

function ExecutionReceipt({ data, callbacks }: {
  data: AgentExecutionReceiptArtifact;
  callbacks?: ViewActions;
}) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const statusMap: Record<AgentExecutionReceiptArtifact['actions'][number]['status'], { text: string; tone: DataTableStatusTone }> = {
    reserved: { text: label('执行预占中', 'Reserved'), tone: 'active' },
    committed: { text: label('已取得原收据', 'Committed (original receipt)'), tone: 'success' },
    unknown: { text: label('结果未知 · 待按原键核对', 'Unknown · needs original-key reconciliation'), tone: 'warning' },
    failed_no_effect: { text: label('未产生业务副作用', 'Failed with no effect'), tone: 'error' }
  };

  return (
    <section className={styles.card} aria-label={data.title}>
      <div className={styles.header}>
        <h3 className={styles.title}>{data.title}</h3>
        <p className={styles.meta}>{label(`关联任务：${data.taskId}`, `Task: ${data.taskId}`)}</p>
      </div>
      <div className={styles.stack}>
        {data.actions.map(action => {
          const status = statusMap[action.status];
          return (
            <div key={action.actionId} className={styles.optionCard}>
              <div className={styles.rowBetween}>
                <strong className={styles.itemTitle}>{action.label}</strong>
                <DataTableStatus tone={status.tone}>{status.text}</DataTableStatus>
              </div>
              <RecordFacts items={[
                { key: 'idempotencyKey', label: label('业务幂等原键', 'Business idempotency key'), value: action.businessIdempotencyKey },
                { key: 'receiptId', label: label('Core 原收据编号', 'Core receipt ID'), value: action.receiptId ?? label('尚未取得原收据', 'Not yet observed') }
              ]} />
              {action.detailText && <p className={styles.meta}>{action.detailText}</p>}
              {action.status === 'unknown' && (
                <Alert
                  type="warning"
                  title={label('禁止换键重发：请沿原业务幂等键向 Core 核对真实执行结果。', 'Do not retry with a new key: reconcile against the Core using the original idempotency key.')}
                />
              )}
              <div key={callbacks?.generation} className={styles.actions}>
                {action.status === 'unknown' && callbacks?.onReconcileReceipt && (
                  <ActionButton
                    variant="secondary"
                    label={label('按原键核对结果', 'Reconcile by original key')}
                    onAction={() => callbacks.onReconcileReceipt!({
                      actionId: action.actionId,
                      businessIdempotencyKey: action.businessIdempotencyKey
                    })}
                  />
                )}
                {action.detailRoute && callbacks?.onOpenRegisteredRoute && callbacks.canOpen(action.detailRoute) && (
                  <ActionButton
                    variant="secondary"
                    label={label('查看业务详情', 'Open business record')}
                    onAction={() => Promise.resolve(callbacks.onOpenRegisteredRoute!(action.detailRoute!))}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function VerificationSummary({ data }: { data: AgentVerificationSummaryArtifact }) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const taskMap: Record<AgentVerificationSummaryArtifact['taskExecutionStatus'], { text: string; tone: DataTableStatusTone }> = {
    queued: { text: label('排队中', 'Queued'), tone: 'info' },
    running: { text: label('执行中', 'Running'), tone: 'active' },
    waiting: { text: label('等待介入/回执', 'Waiting'), tone: 'warning' },
    waiting_input: { text: label('等待补充资料', 'Awaiting input'), tone: 'warning' },
    waiting_confirmation: { text: label('等待确认', 'Awaiting confirmation'), tone: 'warning' },
    waiting_external: { text: label('等待外部结果', 'Awaiting external result'), tone: 'warning' },
    cancel_requested: { text: label('已请求停止', 'Cancellation requested'), tone: 'warning' },
    partially_succeeded: { text: label('部分完成', 'Partly completed'), tone: 'warning' },
    succeeded: { text: label('运行成功', 'Run succeeded'), tone: 'success' },
    failed: { text: label('执行失败', 'Failed'), tone: 'error' },
    cancelled: { text: label('已取消', 'Cancelled'), tone: 'neutral' },
    unknown: { text: label('状态未知待核', 'Unknown'), tone: 'warning' }
  };
  const bizMap: Record<AgentVerificationSummaryArtifact['businessVerificationStatus'], { text: string; tone: DataTableStatusTone }> = {
    verified: { text: label('交付条件已核实', 'Verified'), tone: 'success' },
    partial: { text: label('部分已核实', 'Partially verified'), tone: 'warning' },
    unverified: { text: label('尚未核实', 'Unverified'), tone: 'warning' },
    failed: { text: label('业务核验未通过', 'Verification failed'), tone: 'error' }
  };
  const ledgerMap: Record<AgentVerificationSummaryArtifact['ledgerSettlementStatus'], { text: string; tone: DataTableStatusTone }> = {
    settled: { text: label('原账已结清', 'Settled'), tone: 'success' },
    pending_settlement: { text: label('存在未结清占用', 'Pending settlement'), tone: 'warning' },
    unknown: { text: label('账务未知待核对', 'Unknown'), tone: 'warning' },
    unavailable: { text: label('账务源暂不可读（不等于 0）', 'Unavailable (not zero)'), tone: 'neutral' }
  };
  const critMap: Record<AgentVerificationSummaryArtifact['criteria'][number]['status'], { text: string; tone: DataTableStatusTone }> = {
    satisfied: { text: label('已核实', 'Satisfied'), tone: 'success' },
    pending: { text: label('等待结果', 'Pending'), tone: 'info' },
    unknown: { text: label('结果待核对', 'Check original result'), tone: 'warning' },
    failed: { text: label('未达成', 'Not met'), tone: 'error' },
    stale: { text: label('依据已变化', 'Evidence changed'), tone: 'warning' },
    unavailable: { text: label('依据暂不可读', 'Evidence unavailable'), tone: 'warning' },
    unverified: { text: label('未核实', 'Unverified'), tone: 'warning' },
    degraded: { text: label('来源降级', 'Degraded'), tone: 'error' }
  };

  const fullyComplete = data.taskExecutionStatus === 'succeeded'
    && data.businessVerificationStatus === 'verified'
    && data.ledgerSettlementStatus === 'settled'
    && data.criteria.length > 0 && data.criteria.every(c => c.status === 'satisfied');

  return (
    <section className={styles.card} aria-label={data.title}>
      <h3 className={styles.title}>{data.title}</h3>
      <div className={styles.axisGrid}>
        <div className={styles.axisBox}>
          <span className={styles.meta}>{label('任务执行', 'Task execution')}</span>
          <DataTableStatus tone={taskMap[data.taskExecutionStatus].tone}>{taskMap[data.taskExecutionStatus].text}</DataTableStatus>
        </div>
        <div className={styles.axisBox}>
          <span className={styles.meta}>{label('业务核验', 'Business verification')}</span>
          <DataTableStatus tone={bizMap[data.businessVerificationStatus].tone}>{bizMap[data.businessVerificationStatus].text}</DataTableStatus>
        </div>
        <div className={styles.axisBox}>
          <span className={styles.meta}>{label('模型与资源用量', 'Model and resource usage')}</span>
          <DataTableStatus tone={ledgerMap[data.ledgerSettlementStatus].tone}>{ledgerMap[data.ledgerSettlementStatus].text}</DataTableStatus>
        </div>
      </div>
      {!fullyComplete && (
        <Alert
          type="warning"
          title={label('请逐项核对任务结果、交付条件和用量。', 'Review the task outcome, deliverables and usage.')}
        />
      )}
      {data.criteria.length > 0 && (
        <div className={styles.stack}>
          {data.criteria.map(criterion => {
            const c = critMap[criterion.status];
            return (
              <div key={criterion.criterionId} className={styles.fieldRow}>
                <div className={styles.fieldMain}>
                  <span className={styles.fieldValue}>{criterion.title}</span>
                  {criterion.sourceText && <span className={styles.meta}>{criterion.sourceText}</span>}
                </div>
                <DataTableStatus tone={c.tone}>{c.text}</DataTableStatus>
              </div>
            );
          })}
        </div>
      )}
      {data.nextStepAdvice && <p className={styles.meta}>{label('后续建议：', 'Next step: ')}{data.nextStepAdvice}</p>}
    </section>
  );
}

type RegisteredProps = {
  artifact: { kind: string; payload: unknown };
  registration?: CoreAiContribution['artifactRenderers'][number];
  binding: AgentStructuredArtifactBinding;
  callbacks?: AgentStructuredArtifactCallbacks;
};

function Unavailable({ reason }: { reason: 'unsupported' | 'invalid' | 'withdrawn' }) {
  const { locale } = useLocale();
  const en = locale === 'en-US';
  const title = reason === 'unsupported'
    ? (en ? 'This view is not registered. Open the original record.' : '此成果视图未登记，请查看原记录。')
    : reason === 'invalid'
      ? (en ? 'Could not verify the original artifact. Read the record again.' : '无法核实成果内容，请重新读取原记录。')
      : (en ? 'This view was withdrawn. Check any submitted action in the original record before proceeding.'
        : '当前成果已撤下。若已提交操作，请先回到原记录核对结果。');
  return <div className={styles.notice}><Alert type="warning" title={title} /></div>;
}

function SegmentSchedule({ data }: { data: AgentSegmentScheduleArtifact }) {
  const { locale } = useLocale(), en = locale === 'en-US';
  const missing = en ? 'Unavailable' : '未提供';
  return <section className={styles.card} aria-label={data.title}>
    <strong className={styles.itemTitle}>{data.title}</strong>
    {data.segments.map(segment => {
      const source = sourceBadge(segment.source, (zh, english) => en ? english : zh);
      return <div className={styles.lineRow} key={segment.segmentId}>
        <div className={styles.rowBetween}><strong>{segment.title}</strong>
          <DataTableStatus tone={source.tone}>{source.text}</DataTableStatus></div>
        <p className={styles.meta}>{segment.startText ?? missing} – {segment.endText ?? missing} · {segment.timeZone}</p>
      </div>;
    })}
  </section>;
}

function content(parsed: ParsedStructuredArtifact | null, callbacks?: ViewActions) {
  if (!parsed) return <Unavailable reason="invalid" />;
  switch (parsed.view) {
    case 'segment_schedule': return <SegmentSchedule data={parsed.data} />;
    case 'scheme_comparison': return <SchemeComparison data={parsed.data} callbacks={callbacks} />;
    case 'structured_draft': return <StructuredDraft data={parsed.data} callbacks={callbacks} />;
    case 'approval_diff': return <ApprovalDiff data={parsed.data} callbacks={callbacks} />;
    case 'execution_receipt': return <ExecutionReceipt data={parsed.data} callbacks={callbacks} />;
    case 'verification_summary': return <VerificationSummary data={parsed.data} />;
  }
}

// Like AgentGoalVerificationSummary, individual views display an already authorized
// projection. Only the registered host below can attach business actions.
export function AgentSchemeComparisonArtifactView({ data }: { data: AgentSchemeComparisonArtifact }) {
  return content(parseRegisteredStructuredArtifact('scheme_comparison', data));
}
export function AgentStructuredDraftArtifactView({ data }: { data: AgentStructuredDraftArtifact }) {
  return content(parseRegisteredStructuredArtifact('structured_draft', data));
}
export function AgentApprovalDiffArtifactView({ data }: { data: AgentApprovalDiffArtifact }) {
  return content(parseRegisteredStructuredArtifact('approval_diff', data));
}
export function AgentExecutionReceiptArtifactView({ data }: { data: AgentExecutionReceiptArtifact }) {
  return content(parseRegisteredStructuredArtifact('execution_receipt', data));
}
export function AgentVerificationSummaryArtifactView({ data }: { data: AgentVerificationSummaryArtifact }) {
  return content(parseRegisteredStructuredArtifact('verification_summary', data));
}

/** Replacing a revision must also discard any open confirmation for the old one. */
export function AgentRegisteredStructuredArtifactView(props: RegisteredProps) {
  const { artifact, binding, registration } = props;
  const localId = CorePageDescriptorSchema.shape.id;
  if (!registration || registration.kind !== artifact.kind || !registeredViewRole(registration.view)
    || !localId.safeParse(registration.kind).success || (registration.pageId !== undefined && !localId.safeParse(registration.pageId).success)) {
    return <Unavailable reason="unsupported" />;
  }
  if (!binding || !CoreIdSchema.safeParse(binding.coreId).success || !safeId(binding.taskId)
    || !safeId(binding.artifactId) || (binding.runId !== undefined && !safeId(binding.runId))
    || !Number.isSafeInteger(binding.revision) || binding.revision < 1) return <Unavailable reason="invalid" />;
  const key = JSON.stringify([binding.coreId, binding.taskId, binding.runId, binding.artifactId, binding.revision,
    registration.kind, registration.view, registration.pageId]);
  return <BoundArtifact key={key} {...props} registration={registration} />;
}

type BoundProps = RegisteredProps & { registration: NonNullable<RegisteredProps['registration']> };

function BoundArtifact(props: BoundProps) {
  const { binding, registration } = props;
  const host = useCorePageHost(), runtime = useAdminRuntime(), core = useCoreSession();
  const active = useContext(WorkspaceHeaderActiveContext);
  const [epoch] = useState(() => runtime.currentSessionEpoch());
  const [withdrawn, setWithdrawn] = useState(false);
  const retired = useRef(false);
  const withdraw = () => { retired.current = true; setWithdrawn(true); };
  const { signal, deadline } = binding;
  const current = () => {
    try {
      const { page, pages } = host;
      const live = runtime.getSession();
      return active && !retired.current && !document.hidden && !signal?.aborted
        && (deadline === undefined || Number.isFinite(deadline) && performance.now() < deadline)
        && epoch === runtime.currentSessionEpoch() && !runtime.currentSessionSignal().aborted
        && live.sessionVerified && !!live.user?.id && !!live.tenant?.tenantId && !live.user.isSaasAdmin && !live.user.mustChangePassword
        && page.coreId === binding.coreId && pages.get(corePageKey(page.coreId, page.definition.id)) === page
        && host.canAccess(page.coreId, page.definition.permissions) && binding.current() === true;
    } catch { return false; }
  };
  useAgentTaskReadExpiry(deadline ?? Infinity, withdraw);
  // A batched hide/show or revoke/regrant must not revive the same projection.
  useLayoutEffect(() => {
    if (withdrawn) return;
    const check = () => { if (!current()) withdraw(); };
    const session = runtime.currentSessionSignal();
    const stopSession = runtime.subscribe(check), stopDirectory = core.subscribeDirectory(check);
    session.addEventListener('abort', withdraw);
    signal?.addEventListener('abort', withdraw);
    document.addEventListener('visibilitychange', withdraw);
    check();
    return () => {
      stopSession(); stopDirectory();
      session.removeEventListener('abort', withdraw);
      signal?.removeEventListener('abort', withdraw);
      document.removeEventListener('visibilitychange', withdraw);
    };
  });

  if (withdrawn || !current()) return <Unavailable reason="withdrawn" />;
  const readOnly = host.page.definition.purpose === 'original_read';
  const canOpen = (route: AgentRegisteredRouteLocator) => {
    if (route.coreId !== binding.coreId || route.pageId !== registration.pageId) return false;
    const page = host.pages.get(corePageKey(route.coreId, route.pageId));
    return !!page && page.coreId === route.coreId && page.definition.id === route.pageId
      && (page.definition.purpose === 'original_read' ? core.canReadPage(page)
        : !readOnly && host.canAccess(route.coreId, page.definition.permissions));
  };
  return <CurrentArtifact {...props} current={current} canOpen={canOpen} withdraw={withdraw} readOnly={readOnly} />;
}

// Keep the detached display snapshot inside the revocable child, including the
// confirmation state. Revocation unmounts it even if the route is retained.
function CurrentArtifact({ artifact, registration, binding, callbacks, current, withdraw, readOnly, canOpen }: BoundProps & {
  current(): boolean; withdraw(): void; readOnly: boolean; canOpen: ViewActions['canOpen'];
}) {
  const { locale } = useLocale();
  const read = () => {
    const role = registeredViewRole(registration.view);
    if (!role || registration.kind !== artifact.kind) return null;
    try {
      const parsed = parseRegisteredStructuredArtifact(role, registration.schema.parse(artifact.payload));
      if (parsed?.view === 'execution_receipt' && parsed.data.taskId !== binding.taskId) return null;
      if (parsed?.view === 'segment_schedule'
        && (parsed.data.scheduleId !== binding.artifactId || parsed.data.revision !== binding.revision)) return null;
      if (parsed?.view === 'structured_draft'
        && (parsed.data.draftId !== binding.artifactId || parsed.data.revision !== binding.revision)) return null;
      if (parsed?.view === 'approval_diff') {
        if (parsed.data.proposalId !== binding.artifactId || parsed.data.proposalRevision !== binding.revision) return null;
        const [prefix, coreId, resource, extra] = parsed.data.targetResourceType.split(':');
        if (prefix !== 'core' || coreId !== binding.coreId || extra !== undefined || !CorePageDescriptorSchema.shape.id.safeParse(resource).success) return null;
      }
      return parsed;
    } catch { return null; }
  };
  const parsed = read();
  const snapshot = JSON.stringify(parsed);
  // ActionButton 延后取最新回调，ConfirmAction 也会保留确认状态。即使修订未变，
  // 换材料或重读后也只重置动作区；正文和已提交锁保留，React key 不带业务字段。
  const { signal, deadline } = binding;
  const [review, setReview] = useState({ snapshot, signal, deadline, generation: 0 });
  if (review.snapshot !== snapshot || review.signal !== signal || review.deadline !== deadline) {
    setReview({ snapshot, signal, deadline, generation: review.generation + 1 });
  }
  const locked = useRef(false);
  const [submitted, setSubmitted] = useState(false);
  const valid = () => current() && snapshot === JSON.stringify(read());
  const live = useRef<{ review: typeof review; valid: typeof valid } | null>(null);
  useLayoutEffect(() => {
    live.current = { review, valid };
    return () => { live.current = null; };
  });
  if (!parsed) return <Unavailable reason="invalid" />;

  // Recheck after the UI adapter's deferred click. No second decision or draft
  // on the same material, including a lost response. Only the host can re-read it.
  const invoke = async (action: () => void | Promise<void>, write = false) => {
    if (live.current?.valid !== valid || write && locked.current) throw Error('AI_SCOPE_CHANGED');
    if (!valid()) { withdraw(); throw Error('AI_SCOPE_CHANGED'); }
    if (write) { locked.current = true; setSubmitted(true); }
    try {
      await action();
      if (live.current?.review !== review || !live.current.valid()) throw Error('AI_SCOPE_CHANGED');
    } catch (error) {
      if (live.current?.review === review) withdraw();
      throw error;
    }
  };
  const actions: ViewActions = { canOpen, generation: review.generation };
  const writable = !submitted && !readOnly;
  const { onSelectSchemeOption, onApprovalDecision, onReconcileReceipt, onOpenRegisteredRoute } = callbacks ?? {};
  if (writable && onSelectSchemeOption) actions.onSelectSchemeOption = id => invoke(() => onSelectSchemeOption(id), true);
  if (writable && onApprovalDecision) actions.onApprovalDecision = input => invoke(() => onApprovalDecision(input), true);
  if (writable && onReconcileReceipt) actions.onReconcileReceipt = input => invoke(() => onReconcileReceipt(input));
  if (onOpenRegisteredRoute && (writable || parsed.view === 'execution_receipt')) actions.onOpenRegisteredRoute = route => invoke(() => {
    if (!canOpen(route)) throw Error('AI_SCOPE_CHANGED');
    return onOpenRegisteredRoute({ ...route });
  });
  return <>
    {content(parsed, actions)}
    {submitted && <Alert type="info" title={locale === 'en-US' ? 'Check the original record for the outcome.' : '请在原记录核对本次操作结果。'} />}
  </>;
}
