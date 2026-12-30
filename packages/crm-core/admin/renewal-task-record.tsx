/** 销售助手原任务。页面仅用登记位置重新核权，不能借任务成功或审批状态推断已创建待办。 */
import { useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { AI_ORIGINAL_TASK_PLAN_ARTIFACT_RENDERER } from "@rental-os/platform-contracts/ai-task-plan";
import { AI_TEXT_MODEL_STEP_CODE } from "@rental-os/platform-contracts/ai-task";
import { bindAiTaskMetadataWindow, isAiTaskMetadataPage } from "@rental-os/platform-contracts";
import type { CoreAdminContribution } from "@rental-os/core-contracts";
import { useQuery } from "@tanstack/react-query";
import { CRM_CORE_ID, CrmIdSchema, CrmCustomerTaskCurrentSchema, CrmRenewalTaskRecordSchema, CrmRenewalApprovalReviewSchema, CrmRenewalBasisSchema,
  CRM_RENEWAL_SCENE, CRM_FOLLOWUP_TOOL, CRM_RENEWAL_ARTIFACTS, renewalScheduleTime, renewalCreationFields,
  renewalPlanDestination, matchesRenewalVerification, renewalCurrentFollowup,
  CrmRenewalPlanSchema, CrmRenewalRolePlansSchema, CrmRenewalVerificationSchema, CrmRenewalApprovalSnapshotSchema,
  CrmRenewalActivitySchema, matchesCrmRenewalActivity, type CrmRenewalActivity,
  CrmRenewalStopReceiptSchema, CrmRenewalControlReceiptSchema, CrmRenewalParticipantResultSchema, canPrepareCrmRenewalTakeover,
  CrmRenewalApprovalSnapshotQuerySchema, CrmRenewalDecisionReceiptSchema, CrmRenewalDecisionSchema,
  crmRenewalAwaitingSummary, crmRenewalBudgetBlocker, crmRenewalProgressBlocker,
  type CrmRenewalProgressBlocker, type CrmRenewalTaskRecord } from "@rental-os/crm-core/contracts";
import { AgentRegisteredStructuredArtifactView, AgentTaskPlan, type AgentTaskPlanProps, type AgentTaskPlanSource, CorePage,
  OriginalTaskWorkspace, useCoreViewLifetime, type AgentWorkspaceAttention,
  ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, UnsavedChangesGuard, useCorePageHost, useCoreRequest, useCoreSession, useLocale,
  useOriginalTaskReadExpiry, useOriginalTaskReadLifetime, useOriginalTaskReadRecorder, useOriginalTaskRoute } from "@rental-os/platform-admin/core";
import { useAdminRuntime, useAdminSession } from "@rental-os/platform-admin/runtime";
import { clearSettingsReference, readSettingsReference, retainSettingsReference } from "@rental-os/platform-admin/forms";
import { ActionButton, Alert, Button, ConfirmAction, DataTableStatus, ListSection, QueryState, RecordDetailStack, RecordFacts, Select, Table } from "@rental-os/platform-admin/ui";
import { useCrmTaskSchedule } from "./task-schedule-time";
import { RenewalSharing } from "./renewal-sharing";
import { RenewalComparison } from "./renewal-comparison";
import { RenewalExcerpts, RenewalLimits, renewalQuantity, renewalRoleNames as roleNames } from "./renewal-review";
import { DraftHistory, RenewalAnalyses, RenewalEvidence, RenewalReturnBasis, RenewalModel, RenewalPlan, RenewalMaterialDenied, useRenewalMaterialRequest,
  useRenewalProgress, type OpenRenewalAnalysis, type Progress, type RenewalDraft, type RenewalEdits } from "./renewal-plan";

const statuses = {
  queued: ["已登记", "Registered"], running: ["运行中", "Running"], waiting_confirmation: ["等待确认", "Awaiting confirmation"],
  waiting_input: ["等待补充", "Awaiting input"], waiting_external: ["等待外部核对", "Awaiting external result"],
  cancel_requested: ["取消已请求", "Cancellation requested"], cancelled: ["已取消", "Cancelled"],
  failed: ["失败", "Failed"], succeeded: ["运行成功", "Run succeeded"], partially_succeeded: ["部分完成", "Partly completed"],
};
const decisions = {
  pending: ["待审批", "Pending"], approved: ["已批准", "Approved"], rejected: ["已拒绝", "Rejected"],
  expired: ["已到期", "Expired"], closed: ["已关闭", "Closed"],
};
const stepFailures = {
  AI_DISABLED: ["能力已停用", "Capability disabled"], AI_PROVIDER_UNAVAILABLE: ["模型服务不可用", "Model unavailable"],
  AI_BUDGET_EXCEEDED: ["额度不足", "Budget exhausted"], AI_TOOL_UNAVAILABLE: ["工具不可用", "Tool unavailable"],
  AI_SCOPE_CHANGED: ["办理范围已变化", "Scope changed"], AI_APPROVAL_EXPIRED: ["审批已过期", "Approval expired"],
  AI_PROPOSAL_STALE: ["提案已失效", "Proposal stale"], AI_RESULT_UNKNOWN: ["结果待核实", "Check original result"],
  AI_INVALID_INPUT: ["请核对输入资料", "Check the inputs"], AI_UNSUPPORTED_VERSION: ["版本不兼容", "Version unsupported"],
  AI_ACCESS_DENIED: ["请核对当前权限", "Check access"], AI_BUSINESS_REJECTED: ["原业务拒绝办理", "Business action declined"],
};
const progressMessages: Record<CrmRenewalProgressBlocker, [string, string]> = {
  working: ["岗位正在办理，请稍后核对原任务。", "Work is in progress. Check the original task again shortly."],
  pending: ["原运行或用量尚待核实，请查看分工进度和用量记录。", "Check the original run and usage records before continuing."],
  unverified: ["无法核实全部岗位的用量，请核对当前权限和原记录。", "Usage is incomplete. Check access and the original records."],
  reserved: ["原任务仍有预占，请先核对用量记录。", "Check the outstanding reservations before continuing."],
  exhausted: ["剩余额度不足，请核对模型预算与任务资源。", "Check the remaining model and task limits."],
  ended: ["运行已结束，尚无已核实的待办创建收据。请核对分工进度和原成果。", "The run ended without a verified follow-up receipt. Check the roles and original results."],
  expired: ["交办或审批已到期，请核对原任务和待办收据。", "The assignment or approval expired. Check the task and receipt."],
  queueExpired: ["岗位排队已超时，请核对分工进度。可按权限人工接管或停止任务。", "A role exceeded the queue limit. Check role progress for takeover or cancellation."],
  reauthorize: ["请先打开「核对原目标与预算」，用当前会话重新授权本次交办。", "Open the original goal and limits to renew this assignment for your current session."],
  grantUnavailable: ["原交办授权无法核实，请核对原记录。", "Assignment authorization is unavailable. Check the original records."],
  skillUnavailable: ["当前无法继续办理。请核对原跟进技能的版本和本人权限。", "Check the original follow-up skill version and your access before continuing."],
  policyChanged: ["原协作策略已变更或停用。请核对原成果和待办收据。", "The original collaboration policy changed or was disabled. Check the results and follow-up receipt."],
  specialist: ["必要的专业分析未完成，请查看分工进度。", "Review incomplete specialist tasks before continuing."],
};
const resourceNames = {
  steps: ["步骤", "Steps"], calls: ["任务调用", "Task calls"], active_ms: ["执行时长 (ms)", "Active time (ms)"],
  output_bytes: ["输出 (B)", "Output (B)"],
};

type Approval = NonNullable<CrmRenewalTaskRecord["approval"]>;
type Review = ReturnType<typeof CrmRenewalApprovalReviewSchema.parse>;
const reference = CrmRenewalApprovalSnapshotQuerySchema;
const storage = () => { try { return window.localStorage; } catch { return undefined; } };
const sameProposal = (item: ReturnType<typeof reference.parse>, approval: Approval) => item.proposalId === approval.proposalId
  && item.proposalRevision === approval.revision && item.reviewedPayloadHash === approval.payloadHash;

/** 根任务在首次派发前已存在，按原派发记录区分领取和待核，不能只根据任务号推断。 */
function HandoffStatus({ task }: { task: CrmRenewalTaskRecord }) {
  const en = useLocale().locale === "en-US";
  const sent: string[] = [], pending: string[] = [], unsent: string[] = [];
  for (const row of task.participants) {
    const name = roleNames[row.role][en ? 1 : 0] + (row.generation === 2 ? (en ? " (supplement)" : "（补充）") : "");
    if (row.needsReconciliation || row.inProgress || row.dispatched === undefined) pending.push(name);
    else if (row.dispatched) sent.push(name);
    else unsent.push(name);
  }
  const join = (roles: string[]) => roles.join(en ? ", " : "、");
  return <RecordFacts items={[
    ...(sent.length ? [{ key: "sent", label: en ? "Dispatched" : "已派发", value: join(sent) }] : []),
    ...(unsent.length ? [{ key: "unsent", label: en ? "Not dispatched" : "尚未派发", value: join(unsent) }] : []),
    ...(pending.length ? [{ key: "pending", label: en ? "In progress or unverified" : "在途或待核", value: join(pending) }] : []),
    { key: "effect", label: en ? "CRM follow-up" : "CRM 跟进待办", value: en ? "No confirmed receipt" : "尚无已核实的创建收据" },
  ]} />;
}

/** 方案与待办字段共用保存版号。长文本按原文展示，避免混入 CRM 写入差异。 */
function SubmittedPlan({ drafts }: Pick<Review, "drafts">) {
  const en = useLocale().locale === "en-US";
  const [saved, previous] = drafts ?? [];
  const plan = saved?.fields.planText, prior = previous?.fields.planText;
  if (!plan && !prior) return null;
  return <ListSection title={(en ? "My plan at submission" : "提审时的本人方案") + " · v" + saved.revision}>
    <p>{en ? "Only the follow-up fields are written to CRM." : "CRM 待办仅写入跟进内容和排期。"}</p>
    <div className="crm-renewal-recommendation">{plan ?? (en ? "Cleared in this version" : "本版已清空本人方案")}</div>
    {prior && prior !== plan && <details>
      <summary>{(en ? "Previous plan" : "上版方案") + " · v" + previous.revision}</summary>
      <div className="crm-renewal-recommendation">{prior}</div>
    </details>}
  </ListSection>;
}

/** 仅比较原审批读口返回的相邻版本。跟进时间按编辑时使用的 CRM 时区显示。 */
function ApprovalFields({ review, target }: { review: Pick<Review, "customerName" | "command" | "drafts" | "proposalRevision">;
  target?: Pick<Review["orders"], "customerId" | "revision"> }) {
  const { locale } = useLocale(), schedule = useCrmTaskSchedule();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const zone = schedule.data?.timeZone ?? "UTC";
  const [saved, previous] = review.drafts ?? [];
  const { command } = review;
  const rows = [
    { key: "title", label: text("跟进内容", "Follow-up"), value: command.title, prior: previous?.fields.title },
    { key: "due", label: text("截止时间", "Due"), value: command.dueAt, prior: previous?.fields.dueAt },
    { key: "remind", label: text("提醒时间", "Reminder"), value: command.remindAt, prior: previous?.fields.remindAt },
  ];
  type Row = typeof rows[number];
  const show = (row: Row, value?: string) => {
    if (row.key === "title") return value;
    if (value) return renewalScheduleTime(value, locale, zone);
    return row.key === "due" ? text("待补充", "To be set") : text("截止时提醒", "At deadline");
  };
  return <>
    <RecordFacts items={[
      { key: "version", label: text("审批版本", "Proposal version"), value: "v" + review.proposalRevision },
      { key: "customer", label: text("客户", "Customer"), value: review.customerName },
      ...target ? [{ key: "target", label: text("提审时的客户编号与版本", "Customer at submission"),
        value: target.customerId + " · v" + target.revision }] : [],
      { key: "owner", label: text("办理人", "Assigned to"), value: text("我本人", "Me") },
      { key: "zone", label: text("排期显示时区", "Schedule time zone"), value: zone },
      ...saved && !previous ? [{ key: "draft", label: text("提审草稿", "Submitted draft"), value: "v" + saved.revision }] : [],
      ...previous ? [] : rows.map(row => ({ key: row.key, label: row.label, value: show(row, row.value) })),
      { key: "impact", label: text("执行范围", "Effect"), value: text("仅创建 1 条本人待办，客户联系与订单变更需另行办理。",
        "Creates one personal follow-up. Contacting the customer and changing orders are separate actions.") },
    ]} />
    {previous && <Table<Row> rowKey="key" pagination={false} dataSource={rows} scroll={{ x: "max-content" }} columns={[
      { title: text("跟进安排", "Schedule"), dataIndex: "label" },
      { title: text("上次草稿", "Previous draft") + " v" + previous.revision, render: (_, row) => show(row, row.prior) },
      { title: text("本次提交", "Submitted") + " v" + saved.revision, render: (_, row) => <>
        {show(row, row.value)} {row.prior !== row.value && <DataTableStatus tone="warning">{text("变更", "Changed")}</DataTableStatus>}
      </> },
    ]} />}
  </>;
}

function SubmittedFollowup({ data, until, current }: { data: ReturnType<typeof CrmRenewalApprovalSnapshotSchema.parse>;
  until: number; current(): boolean }) {
  const schedule = useCrmTaskSchedule(), { locale } = useLocale();
  const timeZone = schedule.data?.timeZone ?? "UTC";
  const { target, approval, command, drafts } = data;
  // 旧读口和已驳回、已关闭的提案保留 CRM 的精确状态，不能把驳回展示成用户取消。
  if (!target || approval.state === "rejected" || approval.state === "closed") {
    return <ApprovalFields review={{ ...data, proposalRevision: approval.revision }} target={target} />;
  }
  const registration = CRM_RENEWAL_ARTIFACTS.approval;
  return <>
    <RecordFacts items={[
      { key: "customer", label: locale === "en-US" ? "Customer" : "客户", value: data.customerName },
      { key: "zone", label: locale === "en-US" ? "Schedule time zone" : "排期显示时区", value: timeZone },
    ]} />
    <AgentRegisteredStructuredArtifactView key={[locale, timeZone, approval.payloadHash].join(":")} registration={registration}
      binding={{ coreId: CRM_CORE_ID, taskId: data.taskId, artifactId: approval.proposalId, revision: approval.revision, current, deadline: until }}
      artifact={{ kind: registration.kind, payload: { approval, target, command, drafts, display: { locale, timeZone } } }} />
  </>;
}

/** 历史提审内容单独按需核权。收起或离开时撤下正文，决定和原业务收据仍由外层核对。 */
function ApprovalSnapshot({ task, approval, current }: { task: CrmRenewalTaskRecord; approval: Approval; current(): boolean }) {
  const cores = useCoreSession(), { request } = useRenewalMaterialRequest(), session = useAdminSession(), en = useLocale().locale === "en-US";
  const [snapshot, setSnapshot] = useState<{ data: ReturnType<typeof CrmRenewalApprovalSnapshotSchema.parse>; until: number }>();
  const [failed, setFailed] = useState(false);
  const reading = useRef<AbortController | undefined>(undefined);
  const section = useCoreViewLifetime(approval.payloadHash);
  // 原记录页只声明任务读权。审批正文还须有正常业务准入、字段和待办读权，服务端再核本人及原来源。
  const allowed = section.active && current() && cores.canAccess(CRM_CORE_ID, [{ resource: "agent", action: "read" },
    { resource: "customer", action: "read" }, { resource: "customer-field-name", action: "read" }, { resource: "task", action: "read" }]);
  useLayoutEffect(() => {
    if (!allowed) setSnapshot(undefined);
    return () => reading.current?.abort();
  }, [allowed]);
  useOriginalTaskReadExpiry(snapshot?.until ?? Infinity, () => setSnapshot(undefined));
  if (!allowed) return null;
  const inspect = async () => {
    if (!section.isCurrent() || !current()) return;
    reading.current?.abort();
    const controller = new AbortController(), started = performance.now();
    reading.current = controller;
    setFailed(false);
    try {
      const path = "/agent/renewals/" + encodeURIComponent(task.taskId) + "/approval-snapshot";
      const data = CrmRenewalApprovalSnapshotSchema.parse(await request(path, { method: "post", signal: controller.signal,
        data: { proposalId: approval.proposalId, proposalRevision: approval.revision, reviewedPayloadHash: approval.payloadHash } }));
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(data.visibleUntil) - Date.parse(data.checkedAt));
      if (controller.signal.aborted || !section.isCurrent() || !current()) return;
      const original = data.approval;
      if (data.taskId !== task.taskId || data.ownerId !== session.user?.id || data.planRevision !== task.planRevision
        || original.proposalId !== approval.proposalId || original.revision !== approval.revision || original.payloadHash !== approval.payloadHash
        || original.state !== approval.state || original.decidedAt !== approval.decidedAt || original.expiresAt !== approval.expiresAt
        || !(until > performance.now())) throw Error("AI_REVISION_CONFLICT");
      setSnapshot({ data, until });
    } catch {
      if (!controller.signal.aborted && current()) setFailed(true);
    }
  };
  return snapshot && snapshot.until > performance.now() ? <div className="crm-uxd-stack">
    <div className="crm-uxd-row-actions">
      <strong>{en ? "Submitted follow-up · Read only" : "提审时的跟进安排 · 只读"}</strong>
      <Button onClick={() => setSnapshot(undefined)}>{en ? "Collapse" : "收起"}</Button>
    </div>
    <SubmittedFollowup data={snapshot.data} until={snapshot.until} current={current} />
    <SubmittedPlan drafts={snapshot.data.drafts} />
  </div> : <>
    {failed && <Alert type="warning" title={en ? "Refresh the task and check your access to the original proposal." : "请刷新原任务，核对提审版本与当前读取权限。"} />}
    <ActionButton label={en ? "View submitted follow-up" : "查看提审时的安排"} onAction={inspect} />
  </>;
}

/** 原任务只保留提案定位。切换页面、失去会话或撤回可见资格时立即退出审阅。 */
function ApprovalReview({ task, approval, current, refresh, progress }: { task: CrmRenewalTaskRecord; approval: Approval; progress: Progress;
  current(): boolean; refresh(): Promise<CrmRenewalTaskRecord> }) {
  const host = useCorePageHost(), { request } = useCoreRequest(), { locale } = useLocale(), session = useAdminSession();
  const { request: readMaterial } = useRenewalMaterialRequest();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const path = "/agent/renewals/" + encodeURIComponent(task.taskId);
  const key = JSON.stringify(["core-operation", session.tenant?.tenantId, session.user?.id, CRM_CORE_ID, "renewal-approval", task.taskId]);
  const read = () => readSettingsReference(storage(), key, value => reference.safeParse(value).data ?? null);
  const [journal, setJournal] = useState(read);
  const [preview, setPreview] = useState<{ review: Review; until: number; signal: AbortSignal }>();
  const [failed, setFailed] = useState(false), [busy, setBusy] = useState(false);
  const active = useRef(false);
  const reading = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = true;
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === key) {
        reading.current?.abort();
        setPreview(undefined);
        setJournal(read());
      }
    };
    window.addEventListener("storage", changed);
    return () => { active.current = false; window.removeEventListener("storage", changed); };
  }, [key]);
  useLayoutEffect(() => {
    // 应答丢失后，只有同一原版本的最终决定才可解除未决状态。
    const { pending } = read();
    if (pending && sameProposal(pending, approval) && approval.decidedAt && current()) {
      try { clearSettingsReference(storage(), key, pending); setJournal(read()); }
      catch { setJournal({ pending, blocked: true }); }
    }
  }, [key, approval]);
  useOriginalTaskReadExpiry(preview?.until ?? Infinity, () => setPreview(undefined));
  const permitted = session.user?.permissions?.includes("crm:agent:run")
    && host.canAccess(CRM_CORE_ID, [{ resource: "agent", action: "run" }, { resource: "customer", action: "read" },
      { resource: "customer-field-name", action: "read" }, { resource: "task", action: "read" },
      { resource: "task", action: "create" }, { resource: "task", action: "process" }]);
  const section = useCoreViewLifetime(JSON.stringify([key, approval.payloadHash, !!permitted]));
  useLayoutEffect(() => {
    if (!section.active || !permitted) setPreview(undefined);
    return () => reading.current?.abort();
  }, [section.isCurrent, permitted]);
  const canReview = () => active.current && section.isCurrent() && current() && permitted;
  const previewCurrent = () => !!preview && !preview.signal.aborted && preview.until > performance.now() && canReview();
  const inspect = async () => {
    if (!canReview()) throw Error("AI_ACCESS_DENIED");
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setFailed(false);
    const started = performance.now();
    try {
      const review = CrmRenewalApprovalReviewSchema.parse(await readMaterial(path + "/review", { signal: controller.signal }));
      if (controller.signal.aborted) throw Error("AI_SCOPE_CHANGED");
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS,
        Math.min(Date.parse(review.visibleUntil), Date.parse(review.expiresAt)) - Date.parse(review.checkedAt));
      if (!canReview() || review.taskId !== task.taskId || review.ownerId !== session.user?.id || !sameProposal(review, approval)
        || review.collaborationRevision !== task.collaborationRevision || review.approvalState !== approval.state
        || review.planRevision !== task.planRevision || review.expiresAt !== approval.expiresAt || until <= performance.now()) throw Error("AI_SCOPE_CHANGED");
      setPreview({ review, until, signal: controller.signal });
    } catch (error) { if (!controller.signal.aborted && canReview()) setFailed(true); throw error; }
  };
  const decide = async (decision: "approved" | "rejected") => {
    if (!preview || !previewCurrent() || !navigator.locks || decision === "approved" && !progress.allowed) throw Error("AI_ACCESS_DENIED");
    const { proposalId, proposalRevision, reviewedPayloadHash } = preview.review;
    const original = { proposalId, proposalRevision, reviewedPayloadHash };
    const data = CrmRenewalDecisionSchema.parse({ ...original, decision, expectedRevision: preview.review.collaborationRevision });
    setBusy(true);
    try {
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        const prior = read();
        if (!lock || prior.blocked || prior.pending || !previewCurrent()) throw Error("AI_SCOPE_CHANGED");
        retainSettingsReference(storage(), key, original);
        const result = await request(path + "/decision", {
          method: "post", data, retryAuthentication: false }).catch(error => {
          // 只有服务端明确尚未写入决定，才可在原锁内撤下这次定位。其余异常仍按原版本核对。
          if (error?.response?.status === 409 && error.response.data?.code === "decision_not_submitted")
            clearSettingsReference(storage(), key, original);
          throw error;
        });
        const response = CrmRenewalDecisionReceiptSchema.parse(result);
        if (!sameProposal(response, approval) || response.taskId !== task.taskId || response.decision !== decision) throw Error("AI_RESULT_UNKNOWN");
      });
    } finally {
      if (active.current) { setBusy(false); setPreview(undefined); setJournal(read()); }
      if (current()) await refresh();
    }
  };
  const approved = approval.state === "approved";
  if (!section.active) return null;
  if ((!approved && approval.state !== "pending") || task.cancellationRequested || task.business.state !== "unconfirmed" || task.control.state !== "active"
    || !["waiting_confirmation", "running"].includes(task.status)) return null;
  if (task.workBlocker || progress.blocker === "expired" || task.grantState && task.grantState !== "current" || approved && !progress.allowed) return null;
  if (journal.pending || journal.blocked) return <Alert type="warning" title={text("请先核对这笔审批的原决定，避免重复提交。",
    "Check the original decision before submitting again.")} action={<ActionButton label={text("核对原决定", "Check decision")} onAction={refresh} />} />;
  if (!permitted) return <Alert type="info" title={text("审批需要当前跟进技能和本人待办权限。", "Review requires the follow-up skill and personal task permissions.")} />;
  if (!navigator.locks) return <Alert type="info" title={text("请使用支持安全提交的浏览器审批。", "Use a browser with Web Locks to submit a decision.")} />;
  const review = previewCurrent() ? preview?.review : undefined;
  if (!review) return <div className="crm-uxd-stack">
    {failed && <Alert type="warning" title={text("提案或依据暂时无法核实，请重新核对任务和当前访问权限。",
      "Check the original task and your current access before reviewing again.")} />}
    <ActionButton label={approved ? text("核对已批准的待办", "Check approved follow-up") : text("审阅待办与依据", "Review follow-up and evidence")}
      disabled={busy || progress.busy} onAction={inspect} />
  </div>;
  const { orders, selection, knowledge } = review;
  return <div className="crm-uxd-stack">
    <div className="crm-uxd-stack">
      <div className="crm-uxd-main-col">
        <ListSection title={text("创建客户跟进待办", "Create a customer follow-up")}>
          <ApprovalFields review={review} target={review.orders} />
        </ListSection>
        <SubmittedPlan drafts={review.drafts} />
        <ListSection title={text("销售助手建议", "Sales assistant recommendation")}>
          <RenewalModel observation={review.actualModel} />
          <div className="crm-renewal-recommendation">{review.recommendation}</div>
          <RenewalAnalyses analyses={review.analyses} />
        </ListSection>
      </div>
      <div className="crm-uxd-side-col">
        <ListSection title={text("审批依据", "Evidence")}>
          <RenewalEvidence orders={orders} selection={selection} knowledge={knowledge} />
          <RenewalReturnBasis orders={orders} assignedReturn={review.assignedReturn} />
          {orders.mappingCoverage === "partial" && <Alert type="warning" title={text("仅覆盖部分关联订单", "Partial linked order coverage")} />}
          {!knowledge.length && <p>{text("本次未选知识片段，续租政策需人工确认。", "No knowledge excerpts selected. Confirm renewal terms manually.")}</p>}
        </ListSection>
      </div>
    </div>
    <div className="crm-uxd-pager">
      <span>{approved ? text("批准有效期至", "Approval valid until") : text("审批截止", "Decide by")} · {renewalScheduleTime(review.expiresAt, locale)}</span>
      <span className="crm-uxd-row-actions">
        {approved ? <ConfirmAction disabled={progress.busy} label={text("执行已批准的待办", "Create approved follow-up")}
          prompt={text("按已批准内容在 CRM 创建 1 条本人待办？", "Create one personal CRM follow-up as approved?")}
          onConfirm={async () => {
            if (!previewCurrent()) throw Error("AI_SCOPE_CHANGED");
            await progress.submit({ action: "execute", ...reference.parse({ proposalId: review.proposalId,
              proposalRevision: review.proposalRevision, reviewedPayloadHash: review.reviewedPayloadHash }) });
          }} /> : <>
        <ConfirmAction disabled={busy} label={text("驳回", "Reject")} tone="danger" prompt={text("驳回这版安排并停止后续办理？原方案会保留。", "Reject this proposal and stop further work? The analysis will be retained.")}
          onConfirm={() => decide("rejected")} />
        <ConfirmAction disabled={busy || !progress.allowed} label={text("批准创建 1 条跟进待办", "Approve one follow-up")}
          prompt={text("批准本版安排，由本人跟进客户？", "Approve this version for your own follow-up?")} onConfirm={() => decide("approved")} />
        </>}
      </span>
    </div>
  </div>;
}

/** 正文单独核权。来源撤下后仍保留本人原任务的核对和停止操作。 */
function OriginalBasis({ task, current, progress }: { task: CrmRenewalTaskRecord; current(): boolean; progress: Progress }) {
  const { request } = useRenewalMaterialRequest(), { locale } = useLocale(), en = locale === "en-US";
  const [basis, setBasis] = useState<{ data: ReturnType<typeof CrmRenewalBasisSchema.parse>; until: number }>();
  const [failed, setFailed] = useState(false);
  useOriginalTaskReadExpiry(basis?.until ?? Infinity, () => setBasis(undefined));
  const inspect = async () => {
    if (!current()) throw Error("AI_SCOPE_CHANGED");
    const started = performance.now();
    setFailed(false);
    try {
      const data = CrmRenewalBasisSchema.parse(await request("/agent/renewals/" + encodeURIComponent(task.taskId) + "/basis"));
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(data.visibleUntil) - Date.parse(data.limits.checkedAt));
      if (!current() || data.taskId !== task.taskId || data.limits.mode !== task.mode || until <= performance.now()) throw Error("AI_SCOPE_CHANGED");
      setBasis({ data, until });
    } catch (error) { setFailed(true); throw error; }
  };
  const data = basis && basis.until > performance.now() && current() ? basis.data : undefined;
  const at = (value: string) => new Date(value).toLocaleString(locale);
  return data ? <ListSection title={en ? "Original assignment" : "原交办内容"}>
    <RecordFacts items={[
      { key: "goal", label: en ? "Goal" : "任务目标", value: data.goal },
      { key: "customer", label: en ? "Customer" : "客户", value: data.customerName },
      { key: "period", label: en ? "Selected dates" : "选定日期", value: at(data.selection.from) + " – " + at(new Date(Date.parse(data.selection.until) - 1).toISOString()) },
      { key: "orders", label: en ? "Orders / workspaces" : "订单 / 空间", value: data.orders.orders.map(row => row.orderId + " / " + row.workspaceId).join("、") },
    ]} />
    <RenewalReturnBasis orders={data.orders} assignedReturn={data.assignedReturn} />
    <RenewalExcerpts items={data.knowledge} />
    {data.orders.mappingCoverage === "partial" && <Alert type="warning" title={en ? "Only part of the order history is covered." : "本次只覆盖部分订单关联。"} />}
    <RenewalLimits review={data.limits} />
    {data.limits.organizationModel && <RenewalComparison task={task} current={current}
      status={value => statuses[value][en ? 1 : 0]} decision={value => decisions[value][en ? 1 : 0]} />}
    {data.needsReauthorization && progress.canRenew
      && <ConfirmAction disabled={progress.busy} label={en ? "Renew this assignment" : "重新授权本次交办"}
        prompt={en ? "Authorize this session for the original task and its remaining budget? Resume and execution require separate confirmation." : "用当前会话续签原任务，沿用剩余额度和期限？恢复与执行需另行确认。"}
        onConfirm={async () => {
          if (!current() || !basis || basis.until <= performance.now()) throw Error("AI_SCOPE_CHANGED");
          await progress.submit({ action: "reauthorize", reviewedHash: data.limits.reviewedHash });
        }} />}
  </ListSection> : <>
    {failed && <Alert type="warning" title={en ? "Check access and the original customer and order versions." : "请核对访问权限、原客户和订单版本。"} />}
    <ActionButton label={en ? "Check original goal and limits" : "核对原目标与预算"} onAction={inspect} />
  </>;
}

type Participant = CrmRenewalTaskRecord["participants"][number];

function ResourceUsage({ task }: { task: CrmRenewalTaskRecord }) {
  const { locale } = useLocale(), index = locale === "en-US" ? 1 : 0;
  const text = (zh: string, en: string) => index ? en : zh;
  const [scope, select] = useState("total");
  const options = [{ value: "total", label: text("全部岗位合计", "All roles"), rows: task.resourceUsage }];
  if (task.roleUsage) {
    if (task.mode === "multi") options.push({ value: "professional", label: text("专业岗位合计", "All specialists"),
      rows: task.roleUsage.professional });
    for (const item of task.roleUsage.roles) {
      options.push({ value: item.role, label: roleNames[item.role][index], rows: item.resources });
    }
  }
  const selected = options.find(item => item.value === scope) ?? options[0];
  return <ListSection title={text("任务资源用量", "Task resource usage")}>
    {options.length > 1 && <Select aria-label={text("查看岗位用量", "Usage by role")}
      options={options.map(({ value, label }) => ({ value, label }))} value={selected.value} onChange={select} />}
    {selected.rows ? <Table<NonNullable<CrmRenewalTaskRecord["resourceUsage"]>[number]>
      rowKey="resource" dataSource={selected.rows} pagination={false} scroll={{ x: "max-content" }} columns={[
        { title: text("资源", "Resource"), render: (_, row) => resourceNames[row.resource][index] },
        { title: text("上限", "Limit"), render: (_, row) => row.limit.toLocaleString(locale) },
        { title: text("已消耗", "Used"), render: (_, row) => row.consumed.toLocaleString(locale) },
        { title: text("已预占", "Reserved"), render: (_, row) => row.reserved.toLocaleString(locale) },
        { title: text("待核占用", "Pending"), render: (_, row) => row.pending.toLocaleString(locale) },
        { title: text("可用余额", "Available"), render: (_, row) => row.remaining.toLocaleString(locale) },
      ]} /> : <p>{text("任务资源记录尚未核清。", "Task usage is unverified.")}</p>}
  </ListSection>;
}

function ParticipantAnalysis({ task, row, progress, current, close }: { task: CrmRenewalTaskRecord; row: Participant; progress: Progress;
  current(): boolean; close(): void }) {
  const { request, queryKey } = useRenewalMaterialRequest(), { locale } = useLocale(), en = locale === "en-US";
  const read = useQuery({ queryKey: [...queryKey, "renewal-analysis", task.taskId, task.collaborationRevision,
    row.taskId, row.runId, row.stepId], retry: false, gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!row.taskId || !row.runId || !row.stepId || !current()) throw Error("AI_SCOPE_CHANGED");
      const started = performance.now();
      const path = "/agent/renewals/" + encodeURIComponent(task.taskId) + "/participants/" + encodeURIComponent(row.taskId) + "/result";
      const data = CrmRenewalParticipantResultSchema.parse(await request(path, { signal }));
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(data.visibleUntil) - Date.parse(data.checkedAt));
      const model = data.actualModel;
      if (signal.aborted || !current() || !(until > performance.now()) || data.taskId !== task.taskId
        || data.participantTaskId !== row.taskId || data.collaborationRevision !== task.collaborationRevision
        || data.role !== row.role || data.roleVersion !== row.roleVersion || data.generation !== row.generation
        || data.planRevision > task.planRevision || data.runId !== row.runId || data.stepId !== row.stepId
        || model.state !== "observed" || model.resultStatus !== "completed" || model.evidence !== "live"
        || model.runId !== row.runId || model.stepId !== row.stepId) throw Error("AI_SCOPE_CHANGED");
      return { data, until };
    } });
  useOriginalTaskReadExpiry(read.data?.until ?? Infinity, close);
  const result = !read.isFetching && !read.error && read.data && read.data.until > performance.now() && current() ? read.data.data : undefined;
  const maySupplement = progress.allowed && task.supplementsPerRole === 1 && crmRenewalAwaitingSummary(task)
    && row.generation === 1 && !task.participants.some(item => item.role === row.role && item.generation === 2)
    && !crmRenewalBudgetBlocker({ ...task, participants: [...task.participants, { role: row.role, required: true, status: null }] }, true);
  const stages = { prospect: en ? "Prospect" : "潜在客户", customer: en ? "Customer" : "成交客户", inactive: en ? "Inactive" : "暂不经营" };
  return <div className="crm-uxd-stack">
    <div className="crm-uxd-row-actions">
      <strong>{roleNames[row.role][en ? 1 : 0]} · v{row.roleVersion}</strong>
      <Button onClick={close}>{en ? "Close analysis" : "收起分析"}</Button>
    </div>
    {read.error ? <Alert type="warning" title={en ? "Refresh the task and check access to the original sources." : "请刷新原任务，核对专业分析的来源与当前权限。"} />
      : read.isFetching && <span role="status">{en ? "Checking the original analysis…" : "正在核对原岗位分析…"}</span>}
    {result && <>
      <RenewalModel observation={result.actualModel} />
      <RecordFacts items={[
        { key: "result", label: en ? "Original output" : "原成果", value: result.resultId },
        { key: "plan", label: en ? "Plan version" : "原计划版本", value: "v" + result.planRevision },
        { key: "time", label: en ? "Generated" : "生成时间", value: new Date(result.generatedAt).toLocaleString(locale) },
      ]} />
      <div className="crm-renewal-recommendation">{result.text}</div>
      {result.role === "customer_analysis" && <RecordFacts items={[
        { key: "customer", label: en ? "Customer" : "客户编号", value: result.customer.id + " · v" + result.customer.revision },
        { key: "kind", label: en ? "Type" : "客户类型", value: result.customer.kind === "person" ? (en ? "Individual" : "个人") : (en ? "Organization" : "组织") },
        { key: "stage", label: en ? "Lifecycle" : "经营阶段", value: stages[result.customer.lifecycle] },
      ]} />}
      {result.role === "rental_analysis" && <RenewalEvidence orders={result.orders} selection={result.selection} knowledge={[]} />}
      {result.role === "policy_knowledge" && <RenewalExcerpts items={result.knowledge} />}
      {maySupplement && <ConfirmAction disabled={progress.busy} label={en ? "Request a second check" : "请该岗位补充核对"}
        prompt={en ? "Use one call from the original budget to check this analysis against its sources? Both versions will be kept."
          : "从原预算使用一次模型调用，对照本岗位首版和原依据核对遗漏与矛盾？两版均会保留。"}
        onConfirm={async () => {
          if (!current() || !read.data || read.data.until <= performance.now()) throw Error("AI_SCOPE_CHANGED");
          await progress.submit({ action: "supplement", participantTaskId: result.participantTaskId, resultId: result.resultId });
        }} />}
    </>}
  </div>;
}

function activityLabel(entry: CrmRenewalActivity["entries"][number], index: number) {
  switch (entry.type) {
    case "task.transition": return statuses[entry.from][index] + " → " + statuses[entry.to][index];
    case "task.output_ready": return ["已登记原结果", "Original result recorded"][index];
    case "task.input_refreshed": return ["已更新补充问题", "Input request updated"][index] + " · v" + entry.revision;
    case "step.registered":
    case "step.changed": {
      const step = entry.sequence === 1 ? ["方案分析", "Analysis"] : ["跟进待办", "Follow-up"];
      const states = { pending: ["待执行", "Pending"], running: ["执行中", "Running"], succeeded: ["步骤成功", "Step succeeded"],
        failed: ["步骤失败", "Step failed"], unknown: ["结果待核对", "Outcome unknown"], cancelled: ["已取消", "Cancelled"] };
      return step[index] + " · " + (entry.type === "step.registered" ? statuses.queued : states[entry.status])[index];
    }
  }
}

/** 每页只保留上一页定位。后退和重新打开均回到原任务读口核权。 */
function RoleActivity({ task, row, current }: { task: CrmRenewalTaskRecord; row: Participant; current(): boolean }) {
  const { request, queryKey } = useCoreRequest(), { locale } = useLocale(), index = locale === "en-US" ? 1 : 0;
  const [positions, setPositions] = useState([{ after: "0", revision: 0 }]);
  const position = positions[positions.length - 1];
  const { taskId: participantTaskId, runId, activity } = row;
  const read = useQuery({ queryKey: [...queryKey, "renewal-activity", task.taskId, task.collaborationRevision,
    participantTaskId, runId, activity, position], retry: false, gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!participantTaskId || !runId || !activity || !current()) throw Error("AI_SCOPE_CHANGED");
      const started = performance.now();
      const query = { participantTaskId, runId, revision: activity.revision, cursor: activity.cursor,
        collaborationRevision: task.collaborationRevision, after: position.after };
      const data = CrmRenewalActivitySchema.parse(await request("/agent/renewals/" + encodeURIComponent(task.taskId) + "/activity",
        { method: "post", signal, data: query }));
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(data.visibleUntil) - Date.parse(data.checkedAt));
      if (signal.aborted || !current() || performance.now() >= until || !matchesCrmRenewalActivity(task.taskId, query, data)
        || data.visibleUntil > activity.visibleUntil || data.entries.some(entry => entry.taskRevision < position.revision
          || row.role !== "coordinator" && "sequence" in entry && entry.sequence !== 1)) throw Error("AI_REVISION_CONFLICT");
      return { data, until };
    } });
  const until = read.data?.until ?? Infinity;
  useOriginalTaskReadExpiry(until, () => { if (current() && !read.isFetching && !read.error) void read.refetch(); });
  const page = current() && !read.isFetching && !read.error && performance.now() < until ? read.data?.data : undefined;
  const last = page?.entries.at(-1);
  return <RecordDetailStack>
    <QueryState loading={read.isFetching} hasData={!!page} error={read.error} onRetry={() => read.refetch()}>
      {page?.reset ? <Alert type="warning" title={index ? "Refresh the task to check the available history." : "原记录位置已失效，请重新核对任务。"} />
        : page && (last ? <RecordFacts items={page.entries.map(entry => ({ key: entry.cursor,
          label: new Date(entry.occurredAt).toLocaleString(locale) + " · v" + entry.taskRevision, value: activityLabel(entry, index) }))} />
          : <p>{index ? "No activity recorded yet." : "暂无执行记录。"}</p>)}
      {page && <div>
        {positions.length > 1 && <Button onClick={() => setPositions(positions.slice(0, -1))}>{index ? "Previous" : "上一页"}</Button>}
        {page.nextAfter && last && <Button onClick={() => setPositions([...positions, { after: last.cursor, revision: last.taskRevision }])}>
          {index ? "Next" : "下一页"}</Button>}
      </div>}
    </QueryState>
  </RecordDetailStack>;
}

function RenewalActivity({ task, current }: { task: CrmRenewalTaskRecord; current(): boolean }) {
  const index = useLocale().locale === "en-US" ? 1 : 0;
  const [activityId, selectActivity] = useState<string>();
  const roles = task.participants.filter(row => row.taskId && row.activity && row.runId);
  const selected = roles.find(row => row.taskId === activityId) ?? roles[0];
  return <RecordDetailStack>
    {task.mode === "multi" && task.planCursor !== undefined &&
      <RolePlanHistory key={JSON.stringify([task.taskId, task.planRevision, task.participants.length])} task={task} current={current} />}
    {selected && <ListSection title={index ? "Run history" : "执行记录"}>
      <Select aria-label={index ? "Select role" : "选择岗位"} value={selected.taskId} onChange={selectActivity}
        options={roles.map(row => ({ value: row.taskId!, label: roleNames[row.role][index]
          + (row.generation === 2 ? ["（补充）", " (supplement)"][index] : "") }))} />
      <RoleActivity key={JSON.stringify([task.taskId, task.collaborationRevision, selected.taskId, selected.runId, selected.activity])}
        task={task} row={selected} current={current} />
    </ListSection>}
  </RecordDetailStack>;
}

function RolePlanHistory({ task, current }: { task: CrmRenewalTaskRecord; current(): boolean }) {
  const { request } = useCoreRequest(), { locale } = useLocale(), en = locale === "en-US";
  type Versions = ReturnType<typeof CrmRenewalRolePlansSchema.parse>["versions"];
  const [history, setHistory] = useState<{ versions: Versions; until: number }>();
  const [failed, setFailed] = useState(false);
  const reading = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => reading.current?.abort(), []);
  useOriginalTaskReadExpiry(history?.until ?? Infinity, () => setHistory(undefined));
  const inspect = async () => {
    if (!current()) throw Error("AI_SCOPE_CHANGED");
    reading.current?.abort();
    const controller = new AbortController(), started = performance.now();
    reading.current = controller;
    setFailed(false);
    try {
      const data = CrmRenewalRolePlansSchema.parse(await request("/agent/renewals/" + encodeURIComponent(task.taskId) + "/role-plans",
        { signal: controller.signal }));
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(data.visibleUntil) - Date.parse(data.checkedAt));
      if (controller.signal.aborted || !current() || performance.now() >= until || data.taskId !== task.taskId
        || data.planRevision !== task.planRevision || data.versions.length !== task.planRevision
        || data.versions.some((row, index) => row.revision !== index + 1)) throw Error("AI_REVISION_CONFLICT");
      setHistory({ versions: data.versions, until });
    } catch (error) {
      if (!controller.signal.aborted) setFailed(true);
      throw error;
    }
  };
  const describe = (row: Versions[number]) => {
    if (row.change === "initial") {
      const names = row.specialists.map(role => roleNames[role][en ? 1 : 0]).join(en ? ", " : "、");
      return en ? "Assigned the first review to " + names + "." : "首轮由" + names + "分别核对。";
    }
    if (row.change === "supplement") {
      const name = roleNames[row.role][en ? 1 : 0];
      return en ? "Requested a second check of the first analysis from " + name + "." : "请" + name + "依据本岗首轮成果补充核对。";
    }
    return en ? "Locked the verified analyses for the sales assistant to summarize." : "锁定已核实的专业分析，交销售助手汇总。";
  };
  if (history && current() && history.until > performance.now()) return <>
    <Button type="text" onClick={() => setHistory(undefined)}>{en ? "Hide role plan history" : "收起分工历史"}</Button>
    <RecordFacts items={history.versions.map(row => ({ key: String(row.revision),
      label: "v" + row.revision + " · " + new Date(row.createdAt).toLocaleString(locale), value: describe(row) }))} />
  </>;
  return <>
    {failed && <Alert type="warning" title={en ? "Refresh the task to verify the original plan versions." : "分工版本暂时无法核实，请刷新原任务。"} />}
    <ActionButton variant="secondary" label={en ? "View role plan history" : "查看分工历史"} onAction={inspect} />
  </>;
}

function OriginalPlan({ task, current, refresh, resultNavigation }: { task: CrmRenewalTaskRecord;
  current(): boolean; refresh(): Promise<unknown>; resultNavigation: AgentTaskPlanProps["resultNavigation"] }) {
  const { request, queryKey } = useCoreRequest();
  const hasReceiptBinding = task.business.state !== "recorded" || !!task.business.receiptHash;
  const source = useMemo<AgentTaskPlanSource>(() => ({
    async plans(id, signal) {
      return CrmRenewalPlanSchema.parse(await request("/agent/renewals/" + encodeURIComponent(id) + "/plan", { signal }));
    },
    async verification(id, signal) {
      const report = CrmRenewalVerificationSchema.parse(await request("/agent/renewals/" + encodeURIComponent(id) + "/verification", { signal }));
      if (report.state === "observed" && hasReceiptBinding && !matchesRenewalVerification(report, task)) throw Error("AI_REVISION_CONFLICT");
      return report;
    },
  }), [request, task, hasReceiptBinding]);
  if (task.planCursor === undefined) return null;
  return <AgentTaskPlan taskId={task.taskId} source={source} current={current} resultNavigation={resultNavigation}
    identity={JSON.stringify([...queryKey, task.taskId, task.collaborationRevision, task.control.revision])}
    taskBasis={{ taskId: task.taskId, revision: task.revision, cursor: task.planCursor, status: task.status,
      sceneCode: CRM_RENEWAL_SCENE.code, sceneVersion: CRM_RENEWAL_SCENE.version }}
    artifactRenderer={AI_ORIGINAL_TASK_PLAN_ARTIFACT_RENDERER}
    verificationArtifact={!hasReceiptBinding ? undefined : {
      coreId: CRM_CORE_ID, registration: CRM_RENEWAL_ARTIFACTS.verification, context: task,
    }}
    toolLabels={{ [AI_TEXT_MODEL_STEP_CODE]: ["续租分析", "Renewal analysis"],
      [CRM_FOLLOWUP_TOOL.code]: ["本人跟进待办", "My follow-up task"] }}
    onAccessDenied={() => { if (current()) void refresh().catch(() => { /* 原任务读口显示当前权限状态。 */ }); }} />;
}

export function renewalTaskPages(): CoreAdminContribution<ComponentType>["pages"] {
  const permissions = [{ resource: "agent", action: "read" }];
  return [
    { id: "renewal-task", path: "/agent/renewals", title: { default: "续租跟进", translations: { "en-US": "Renewal follow-up" } },
      permissions, originalReadPage: "renewal-record", component: RenewalTaskRecord },
    { id: "renewal-record", path: "/agent/renewals/record", title: { default: "续租任务记录", translations: { "en-US": "Renewal record" } },
      permissions, purpose: "original_read", component: RenewalTaskRecord },
    { id: "renewal-shared", path: "/agent/renewals/shared", title: { default: "共享的续租任务", translations: { "en-US": "Shared renewal" } },
      permissions, purpose: "original_read", component: RenewalTaskRecord },
  ];
}

function RenewalTaskRecord() {
  const runtime = useAdminRuntime(), session = useAdminSession();
  const lifetime = useOriginalTaskReadLifetime(runtime), host = useCorePageHost(), { locale } = useLocale();
  const shared = host.page.definition.id === "renewal-shared";
  const route = useOriginalTaskRoute(shared ? "renewals-shared" : "renewals"), taskId = CrmIdSchema.safeParse(route.taskId).data;
  if (!taskId) return <CorePage><Alert type="info" title={locale === "en-US" ? "Open a task from My tasks." : "请从「我的任务」打开原任务。"} /></CorePage>;
  if (!session.sessionVerified || !session.tenant || !session.user) return null;
  const key = JSON.stringify([runtime.currentSessionEpoch(), session.tenant.tenantId, session.user.id,
    host.lifetimeKey, taskId, route.search.toString()]);
  if (shared) return lifetime.visible ? <SharedSummary key={key + lifetime.revision} taskId={taskId} current={lifetime.current} /> : null;
  return <OwnerTask key={key} taskId={taskId} route={route} lifetime={lifetime} />;
}

/** 切到其他标签时立即撤下获权正文。只保留本会话本人在这项任务尚未保存的编辑，重新核权后才能恢复。 */
function OwnerTask({ taskId, route, lifetime }: { taskId: string; route: ReturnType<typeof useOriginalTaskRoute>;
  lifetime: ReturnType<typeof useOriginalTaskReadLifetime> }) {
  const draft = useRef<RenewalDraft | undefined>(undefined);
  const [dirty, setDirty] = useState(false), [saving, setSaving] = useState(false);
  const edits = useMemo<RenewalEdits>(() => ({ draft, saving: setSaving, update(value) {
    draft.current = value;
    setDirty(!!value);
  } }), []);
  return <>
    <UnsavedChangesGuard dirty={dirty} busy={saving} />
    {lifetime.visible && <Original key={lifetime.revision} taskId={taskId} route={route} visit={lifetime.revision}
      current={lifetime.current} edits={edits} />}
  </>;
}

/** 只读参与关系始终按原列表精确核对。原办理、工作成果和客户定位属于发起人。 */
function SharedSummary({ taskId, current }: { taskId: string; current(): boolean }) {
  const { request, queryKey } = useCoreRequest(), host = useCorePageHost(), { locale } = useLocale();
  const en = locale === "en-US", record = useOriginalTaskReadRecorder(CRM_CORE_ID, host.page.definition.id);
  const query = useQuery({ queryKey: [...queryKey, "renewal-shared", taskId], retry: false, gcTime: 0,
    meta: { liveRefresh: false }, refetchOnWindowFocus: false, queryFn: async ({ signal }) => {
      const started = performance.now(), filter = { taskIds: [taskId], relation: "participant" as const, limit: 1 };
      const page = await request("/agent/renewals/query", { method: "post", data: { filter }, signal });
      if (!current() || !isAiTaskMetadataPage(page, filter) || !page.readValidity || page.nextCursor || page.items.length !== 1
        || page.items[0].taskId !== taskId || page.items[0].sceneCode !== CRM_RENEWAL_SCENE.code
        || page.items[0].sceneVersion !== CRM_RENEWAL_SCENE.version) throw Error("AI_ACCESS_DENIED");
      return bindAiTaskMetadataWindow(page, started, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS).records[0];
    } });
  const until = query.data?.until ?? Infinity;
  const visible = () => current() && host.canAccess(CRM_CORE_ID, host.page.definition.permissions) && performance.now() < until;
  const task = !query.error && !query.isFetching && visible() ? query.data?.task : undefined;
  useLayoutEffect(() => { if (task) record(task.taskId, visible); }, [record, task, until]);
  useOriginalTaskReadExpiry(until, () => { if (current() && !query.isFetching && !query.error && navigator.onLine) void query.refetch(); });
  return <CorePage summary={en ? "Shared with me · View only" : "共享给我 · 仅查看"} actions={[
    { id: "refresh", kind: "command", intent: "review", label: en ? "Refresh" : "重新核对", disabled: query.isFetching, execute: () => query.refetch() },
  ]}>
    <QueryState loading={query.isFetching} error={query.error} onRetry={() => query.refetch()}>
      {task ? <RecordFacts items={[
        { key: "id", label: en ? "Original task" : "原任务", value: task.taskId },
        { key: "state", label: en ? "Progress" : "任务进度", value: statuses[task.status][en ? 1 : 0] },
        { key: "revision", label: en ? "Revision" : "当前版本", value: task.revision },
        { key: "updated", label: en ? "Updated" : "更新于", value: new Date(task.updatedAt).toLocaleString(locale) },
      ]} /> : !query.isFetching && !query.error && <Alert type="info" title={en ? "Refresh this shared task." : "请重新核对共享任务。"} />}
    </QueryState>
  </CorePage>;
}

type CurrentFollowup = ReturnType<typeof CrmCustomerTaskCurrentSchema.parse>;

/** 首版按需从原历史读取，随后复核当前主档和待办。失权时连同旧正文一起撤下。 */
function FollowupStatus({ read, current, taskId, checkedAt, receipt }: {
  read(signal: AbortSignal): Promise<CurrentFollowup>; current(): boolean; taskId: string; checkedAt: string;
  receipt: Extract<CrmRenewalTaskRecord["business"], { state: "recorded" }>["receipt"];
}) {
  const { locale } = useLocale(), en = locale === "en-US";
  const { request, queryKey } = useCoreRequest(), userId = useAdminSession().user?.id;
  const zone = useCrmTaskSchedule().data?.timeZone ?? "UTC";
  const [compare, setCompare] = useState<{ customerId: string; revision: number }>();
  const followup = useQuery({ queryKey: [...queryKey, "renewal-current", taskId, receipt.operationId, checkedAt, compare],
    retry: false, gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!userId || !current()) throw Error("AI_SCOPE_CHANGED");
      if (!compare) return { latest: await read(signal), created: undefined };
      const path = "/customers/" + encodeURIComponent(compare.customerId) + "/tasks/records/"
        + encodeURIComponent(receipt.taskId) + "/history";
      const history = await request(path, { method: "post", signal, data: { before: 2, limit: 1 } });
      const latest = await read(signal);
      if (latest.current.customerId !== compare.customerId || latest.current.revision < compare.revision)
        throw Error("AI_REVISION_CONFLICT");
      return { latest, created: renewalCreationFields(history, latest.receipt, userId) };
    } });
  if (!current()) return null;
  if (followup.isFetching || followup.isPending) return <span role="status">{en ? "Checking the follow-up…" : "正在核对待办…"}</span>;
  if (followup.isError) return <Alert type="warning" title={en ? "Check follow-up access and versions." : "暂时无法核对待办，请确认读取权限和版本。"}
    action={<ActionButton label={compare ? (en ? "Return to current version" : "回到当前版本") : (en ? "Check again" : "重新核对")}
      onAction={async () => { if (compare) setCompare(undefined); else await followup.refetch({ throwOnError: true }); }} />} />;
  const { latest, created } = followup.data;
  const task = latest.current;
  const time = (iso: string) => renewalScheduleTime(iso, locale, zone);
  const states = { pending: en ? "Pending" : "待跟进", completed: en ? "Completed" : "已完成", cancelled: en ? "Cancelled" : "已取消" };
  return <div className="crm-uxd-stack"><RecordFacts items={[
    { key: "state", label: en ? "Current follow-up" : "待办现状", value: states[task.state] + " · v" + task.revision },
    { key: "updated", label: task.revision === 1 ? (en ? "Created" : "待办创建于") : (en ? "Updated" : "待办更新于"), value: time(task.updatedAt) },
    ...(task.customerId !== receipt.customerId ? [
      { key: "originalCustomer", label: en ? "Customer at creation" : "创建时客户编号", value: receipt.customerId },
      { key: "currentCustomer", label: en ? "Current customer" : "当前客户编号", value: task.customerId },
    ] : []),
    { key: "title", label: en ? "Follow-up" : "跟进内容", value: task.title, wide: true },
    ...(task.state === "pending" || created ? [
      { key: "due", label: en ? "Due date on record" : "本版截止时间", value: time(task.dueAt) },
      { key: "remind", label: en ? "Reminder on record" : "本版提醒时间", value: time(task.remindAt ?? task.dueAt) },
    ] : []),
  ]} />
    {task.revision > 1 && <div className="crm-uxd-row-actions">
      <Button onClick={() => setCompare(created ? undefined : { customerId: task.customerId, revision: task.revision })}>{created ? (en ? "Hide original" : "收起创建记录")
        : (en ? "Compare with original" : "对照创建时的安排")}</Button>
    </div>}
    {created && <RecordFacts items={[
      { key: "created", label: en ? "Created · v1" : "待办创建于 · v1", value: time(created.createdAt) },
      { key: "originalTitle", label: en ? "Original follow-up" : "原跟进内容", value: created.title, wide: true },
      { key: "originalDue", label: en ? "Original due date" : "原截止时间", value: time(created.dueAt) },
      { key: "originalReminder", label: en ? "Original reminder" : "原提醒时间", value: time(created.remindAt ?? created.dueAt) },
    ]} />}
  </div>;
}

function Original({ taskId, route, current, edits, visit }: { taskId: string; route: ReturnType<typeof useOriginalTaskRoute>;
  current(): boolean; edits: RenewalEdits; visit: number }) {
  const host = useCorePageHost(), cores = useCoreSession(), { request, queryKey } = useCoreRequest(), { locale } = useLocale();
  const index = locale === "en-US" ? 1 : 0;
  const text = (zh: string, en: string) => index ? en : zh;
  const at = (time: string) => new Date(time).toLocaleString(locale);
  const record = useOriginalTaskReadRecorder(CRM_CORE_ID, host.page.definition.id);
  const readOnly = host.page.definition.purpose === "original_read";
  const delivery = readOnly ? route.search.get("delivery") : null;
  const draftRevision = delivery === "original_saved_output" ? Number(route.search.get("draftRevision")) : undefined;
  const openAnalysis = useRef<OpenRenewalAnalysis | null>(null), receiptPanel = useRef<HTMLDivElement>(null);
  const query = useQuery({ queryKey: [...queryKey, "renewal-task", taskId, route.search.toString(), visit], retry: false, gcTime: 0,
    meta: { liveRefresh: false }, refetchOnWindowFocus: false, queryFn: async ({ signal }) => {
      const started = performance.now();
      const data = CrmRenewalTaskRecordSchema.parse(await request("/agent/renewals/" + encodeURIComponent(CrmIdSchema.parse(taskId)), { signal }));
      // 交办可以早于材料读取权到期。届时撤下旧操作，按原任务重新核权。
      const deadlines = [Date.parse(data.expiresAt)];
      if (data.approval) deadlines.push(Date.parse(data.approval.expiresAt));
      if (data.shareUntil) deadlines.push(Date.parse(data.shareUntil));
      for (const role of data.participants) {
        if (role.queueDeadline) deadlines.push(Date.parse(role.queueDeadline) + 1);
      }
      const expiresAt = Math.min(...deadlines.filter(time => time > Date.parse(data.checkedAt)));
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS,
        Math.min(Date.parse(data.visibleUntil), expiresAt) - Date.parse(data.checkedAt));
      if (!current() || data.taskId !== taskId || !(until > performance.now())) throw Error("AI_SCOPE_CHANGED");
      if (delivery !== null && (route.search.size !== (draftRevision === undefined ? 3 : 4) || route.search.get("revision") !== String(data.revision)
        || data.role !== "coordinator" || !["original_model_output", "original_saved_output", "original_core_receipt"].includes(delivery)
        || delivery !== "original_core_receipt" && !data.hasAnalysis
        || draftRevision !== undefined && (!Number.isInteger(draftRevision) || draftRevision < 1 || draftRevision > 2147483647
          || route.search.get("draftRevision") !== String(draftRevision))
        || delivery === "original_core_receipt" && data.business.state !== "recorded")) throw Error("AI_REVISION_CONFLICT");
      return { data, until, started };
    } });
  const backgroundRead = useRef<number | undefined>(undefined);
  const until = query.data?.until ?? Infinity;
  const started = query.data?.started;
  const available = () => current() && host.canAccess(CRM_CORE_ID, host.page.definition.permissions) && performance.now() < until;
  const task = (!query.isFetching || backgroundRead.current === started) && !query.error && available() ? query.data?.data : undefined;
  const [participant, selectParticipant] = useState<Participant>();
  const [tab, selectTab] = useState<{ stage: string; view: AgentWorkspaceAttention }>();
  const [sharing, setSharing] = useState(false);
  const [materials, setMaterials] = useState({ restricted: false });
  const activeMaterials = useRef(materials);
  const { restricted } = materials;
  const materialCurrent = () => !restricted && activeMaterials.current === materials && available();
  const withdraw = (error: unknown) => {
    const status = (error as { response?: { status?: number } } | null)?.response?.status;
    if (!materialCurrent() || !status || ![401, 403, 404, 409].includes(status)) return;
    activeMaterials.current = { restricted: true };
    setMaterials(activeMaterials.current);
    selectParticipant(undefined);
  };
  useLayoutEffect(() => { if (!task) selectParticipant(undefined); }, [task]);
  useLayoutEffect(() => { if (task) record(task.taskId, available); }, [task, record, until]);
  useOriginalTaskReadExpiry(until, () => { if (current() && navigator.onLine && !query.isFetching && !query.error) void query.refetch(); });
  const refresh = async () => {
    backgroundRead.current = undefined;
    const result = await query.refetch();
    if (result.error || !result.data || !current()) throw Error("AI_RESOURCE_UNAVAILABLE");
    return result.data.data;
  };
  // 显式重读后才重新挂载材料，普通进度轮询不会自动反复请求被拒绝的正文。
  const recheck = async () => {
    if (activeMaterials.current !== materials || !current()) throw Error("AI_SCOPE_CHANGED");
    await refresh();
    if (activeMaterials.current !== materials) return;
    activeMaterials.current = { restricted: false };
    setMaterials(activeMaterials.current);
  };
  const progress = useRenewalProgress(readOnly ? undefined : task, current, available, refresh, { current: materialCurrent, withdraw });
  // 只刷新原任务读口。有实际在途工作时跟进岗位进度，编辑中提前核权，手动刷新和到期仍撤下旧内容。
  const running = progress.watching || task?.participants.some(row => row.inProgress);
  const nextCheck = started === undefined ? Infinity : running ? started + 5000
    : progress.canDraft && until - started >= ORIGINAL_TASK_DETAIL_READ_WINDOW_MS ? until - 5000 : Infinity;
  useOriginalTaskReadExpiry(nextCheck, () => {
    if (!task || !available() || !navigator.onLine || query.isFetching || query.error) return;
    backgroundRead.current = started;
    void query.refetch({ cancelRefetch: false });
  });
  const blocker = readOnly && task?.role === "coordinator" ? crmRenewalProgressBlocker(task) : progress.blocker;
  const receipt = task?.business.state === "recorded" ? task.business.receipt : undefined;
  const approval = task?.approval;
  const reviewing = approval && !delivery && task.business.state === "unconfirmed" && !task.cancellationRequested
    && task.control.state === "active" && task.expiresAt > task.checkedAt && approval.expiresAt > task.checkedAt
    && (task.status === "waiting_confirmation" || task.status === "running")
    && (approval.state === "pending" || approval.state === "approved");
  const hasResults = !!(receipt || task?.hasAnalysis || delivery || approval || task?.status === "waiting_input");
  const stage = receipt?.operationId ?? (reviewing ? approval.state + ":" + approval.payloadHash : hasResults ? "analysis" : "preparation");
  const preferred: AgentWorkspaceAttention = reviewing ? "reviews" : hasResults ? "results" : "activity";
  const view = tab && (tab.stage === stage || edits.draft.current) ? tab.view : preferred;
  const choose = (view: AgentWorkspaceAttention) => selectTab({ stage, view });
  const canEnd = !readOnly && task?.role === "coordinator" && !task.cancellationRequested && !receipt && !task.control.manualSaved
    && ["queued", "running", "waiting_input", "waiting_confirmation", "waiting_external"].includes(task.status)
    && host.canAccess(CRM_CORE_ID, [{ resource: "agent", action: "run" }]);
  const allowStop = canEnd && task.expiresAt > task.checkedAt;
  const closeExpired = canEnd && task.expiresAt <= task.checkedAt;
  const stop = async (interrupted?: Participant["interruptedStop"]) => {
    if (!task || !available() || (interrupted ? !progress.canReconcile || !task.cancellationRequested : !canEnd))
      throw Error("AI_SCOPE_CHANGED");
    const settle = interrupted ?? (closeExpired ? { taskRevision: task.revision, expiresAt: task.expiresAt } : undefined);
    try {
      const result = CrmRenewalStopReceiptSchema.parse(await request("/agent/renewals/" + encodeURIComponent(taskId) + "/stop", {
        method: "post", data: { expectedRevision: task.collaborationRevision, settle }, retryAuthentication: false }));
      if (result.taskId !== taskId || result.revision <= task.collaborationRevision
        || settle && result.revision !== task.collaborationRevision + 1) throw Error("AI_RESULT_UNKNOWN");
    } finally { if (current()) await refresh(); }
  };
  const canReadTask = cores.canAccess(CRM_CORE_ID, [{ resource: "task", action: "read" }, { resource: "customer", action: "read" }]);
  const canOpen = !readOnly && canReadTask;
  const readFollowup = async (signal?: AbortSignal) => {
    if (!receipt || !canReadTask || !available()) throw Error("AI_SCOPE_CHANGED");
    const path = "/customers/" + encodeURIComponent(receipt.customerId) + "/tasks/operations/" + encodeURIComponent(receipt.operationId);
    const result = renewalCurrentFollowup(await request(path + "/current", { signal }), receipt);
    if (!available()) throw Error("AI_SCOPE_CHANGED");
    return result;
  };
  const resultNavigation: AgentTaskPlanProps["resultNavigation"] = task && {
    canOpen: reference => {
      const destination = renewalPlanDestination(task, reference);
      return !progress.busy && available() && !!destination && (destination.kind === "receipt" || materialCurrent());
    },
    actionLabel: reference => reference.step.toolCode === AI_TEXT_MODEL_STEP_CODE
      ? ["查看原分析", "View original analysis"] : ["查看创建收据", "View creation receipt"],
    async open(reference, origin, selected) {
      const destination = renewalPlanDestination(task, reference);
      if (!destination || !selected() || !available()) throw Error("AI_SCOPE_CHANGED");
      const focused = () => selected() && (document.activeElement === origin || document.activeElement === document.body);
      if (destination.kind === "analysis") {
        if (!materialCurrent() || !openAnalysis.current) throw Error("AI_SCOPE_CHANGED");
        await openAnalysis.current(destination, focused);
        if (focused() && materialCurrent()) choose("results");
        return;
      }
      const fresh = CrmRenewalTaskRecordSchema.parse(await request("/agent/renewals/" + encodeURIComponent(taskId)));
      if (!focused() || !available()) throw Error("AI_SCOPE_CHANGED");
      const checked = renewalPlanDestination(fresh, reference);
      if (checked?.kind !== "receipt" || checked.receipt.operationId !== destination.receipt.operationId
        || checked.receipt.taskId !== destination.receipt.taskId || checked.receipt.customerId !== destination.receipt.customerId
        || checked.receipt.revision !== destination.receipt.revision || !receiptPanel.current) {
        await refresh();
        throw Error("AI_REVISION_CONFLICT");
      }
      choose("results");
      requestAnimationFrame(() => {
        if (!available() || !focused() || !receiptPanel.current) return;
        receiptPanel.current.focus({ preventScroll: true });
        receiptPanel.current.scrollIntoView({ block: "nearest" });
      });
    },
  };
  const human = task?.control.state === "taken_over_by_human", paused = task?.control.state === "paused";
  const canTakeOver = !restricted && canOpen && host.canAccess(CRM_CORE_ID, [{ resource: "task", action: "create" }, { resource: "task", action: "process" }])
    && task?.business.state === "unconfirmed" && task.workBlocker !== "skillUnavailable" && approval?.state !== "approved";
  const readyForManual = canTakeOver && canPrepareCrmRenewalTakeover(task);
  const control = async (action: "pause" | "human_takeover" | "resume") => {
    if (!task || !allowStop || !available() || action !== "pause" && !materialCurrent()) throw Error("AI_SCOPE_CHANGED");
    try {
      const result = CrmRenewalControlReceiptSchema.parse(await request("/agent/renewals/" + encodeURIComponent(taskId) + "/control", {
        method: "post", data: { action, expectedRevision: task.collaborationRevision, expectedControlRevision: task.control.revision },
        retryAuthentication: false }));
      const expected = { pause: "paused", human_takeover: "taken_over_by_human", resume: "active" };
      if (result.taskId !== taskId || result.revision !== task.control.revision + 1 || result.state !== expected[action])
        throw Error("AI_RESULT_UNKNOWN");
    } finally { if (current()) await refresh(); }
  };
  const openManual = async () => {
    if (!readyForManual || !materialCurrent()) throw Error("AI_SCOPE_CHANGED");
    const data = CrmRenewalBasisSchema.parse(await request("/agent/renewals/" + encodeURIComponent(taskId) + "/basis").catch(error => {
      withdraw(error);
      throw error;
    }));
    if (data.taskId !== taskId || !materialCurrent() || !route.openTakeover("customer-tasks", { customerId: data.orders.customerId }))
      throw Error("AI_SCOPE_CHANGED");
  };
  const recommendation = !restricted && task?.role === "coordinator" && <RenewalPlan key={[task.revision, task.planRevision, task.control.revision].join(":")}
    task={task} progress={progress} edits={edits} current={materialCurrent} openAnalysis={openAnalysis}
    showResult={delivery === "original_model_output"} showDrafts={draftRevision === undefined} />;
  const shareUntil = task?.shareUntil && task.shareUntil > task.checkedAt ? task.shareUntil : undefined;
  return <CorePage summary={text("客户续租跟进", "Renewal follow-up")} actions={[
    ...(shareUntil ? [{ id: "share", kind: "command" as const, intent: "review" as const,
      label: readOnly ? text("管理共享", "Manage sharing") : text("共享任务", "Share task"), execute: async () => setSharing(true) }] : []),
    { id: "refresh", kind: "command", intent: "review", label: text("重新核对", "Refresh"), disabled: query.isFetching, execute: recheck },
  ]}>
    {sharing && task && shareUntil && started !== undefined && <RenewalSharing taskId={taskId} shareUntil={shareUntil}
      checkedAt={task.checkedAt} readStarted={started} readOnly={readOnly}
      current={available} close={() => setSharing(false)} />}
    <RenewalMaterialDenied.Provider value={withdraw}>
    <QueryState loading={query.isFetching} hasData={!!task} error={query.error} onRetry={recheck}>
      {task ? <RecordDetailStack>
        {readOnly && route.openManagement && task.role === "coordinator" && <ActionButton
          label={receipt ? text("前往核对待办", "Check follow-up") : text("进入原任务办理", "Open task to continue")}
          onAction={async () => {
            if (!available() || !route.openManagement) throw Error("AI_SCOPE_CHANGED");
            route.openManagement();
          }} />}
        {receipt ? <Alert type="success" title={text("已核实创建 1 条本人跟进待办", "One follow-up task verified")}
          description={text("续租意向以客户确认为准。", "Renewal intent requires customer confirmation.")}
          action={canOpen ? <ActionButton label={text("打开原待办", "Open original task")} onAction={async () => {
            const latest = await refresh();
            if (latest.business.state !== "recorded" || latest.business.receipt.operationId !== receipt.operationId
              || latest.business.receipt.taskId !== receipt.taskId || latest.business.receipt.customerId !== receipt.customerId
              || latest.business.receipt.revision !== receipt.revision) throw Error("AI_SCOPE_CHANGED");
            // 客户合并后原收据仍指向旧主档。跳转只采用这次按原键重新获权的当前归属。
            const { current: { customerId } } = await readFollowup();
            if (!route.openReceipt("customer-tasks", { customerId }, receipt.operationId)) throw Error("AI_SCOPE_CHANGED");
          }} /> : undefined} />
          : task.business.state === "unknown" ? <Alert type="warning" title={task.business.reason === "receipt_unavailable"
            ? text("暂时无法读取 CRM 原收据，请核对客户和待办权限。", "Check customer and task access to read the original CRM receipt.")
            : text("待办创建结果待核实，请核对原操作，避免重复创建。", "The result is uncertain. Check the original operation before creating another task.")}
            action={<ActionButton label={text("核对原结果", "Check original result")} onAction={refresh} />} />
          : blocker ? <Alert type={blocker === "working" ? "info" : "warning"} title={progressMessages[blocker][index]} />
          : approval?.state === "approved" && !task.cancellationRequested && <Alert type="info" title={progress.allowed
            && (task.status === "waiting_confirmation" || task.status === "running")
            ? text("已批准，请核对安排后执行创建待办。", "Approved. Check the details before creating the follow-up.")
            : text("提案已批准，待核实 CRM 待办收据。", "Approved. Check the original CRM receipt.")} />}
        {receipt && canReadTask && <FollowupStatus key={receipt.operationId} read={readFollowup} current={available}
          receipt={receipt} taskId={taskId} checkedAt={task.checkedAt} />}
        {progress.busy && <span role="status">{text("正在办理，请等待原任务更新…", "Processing the original task…")}</span>}
        {progress.failed && <Alert type="warning" title={text("本次办理尚未核实，请核对原任务、交办授权和模型预算。",
          "Check the original task, authorization and model budget.")} />}
        {!hasResults && recommendation}
        {reviewing && approval.state === "pending" && <Alert type="info" title={text("跟进安排待本人审批", "Follow-up awaiting your review")} />}
        <RecordFacts items={[
          { key: "role", label: text("当前角色", "Role"), value: roleNames[task.role][index] },
          { key: "status", label: text("任务进度", "Task progress"), value: statuses[task.status][index] },
          { key: "settlement", label: text("模型与任务账", "Model and task accounting"), value: task.settlement === "settled"
            ? text("已核清", "Settled") : task.settlement === "pending" ? text("待核清", "Pending reconciliation") : text("尚未核清", "Unverified") },
          { key: "task", label: text("原任务", "Original task"), value: task.taskId },
          { key: "updated", label: text("更新于", "Updated"), value: at(task.updatedAt) },
          { key: "expires", label: text("协作期限", "Collaboration deadline"), value: at(task.expiresAt) },
          { key: "mode", label: text("办理方式", "Mode"), value: task.mode === "multi" ? text("多助手协作", "Multiple assistants") : text("单助手", "Single assistant") },
        ]} />
        {restricted && <Alert type="warning" title={text("原材料或访问权限已变化，请重新核对任务。", "The source or access changed. Recheck this task.")}
          action={<ActionButton label={text("重新核对任务", "Recheck task")} disabled={query.isFetching} onAction={recheck} />} />}
        {!restricted && task.role === "coordinator" && <OriginalBasis task={task} current={materialCurrent} progress={progress} />}
        {task.role === "coordinator" && <OriginalTaskWorkspace taskId={taskId} active={view} onChange={choose}
          update={{ key: JSON.stringify([stage, task.revision, task.collaborationRevision, task.planRevision]), view: preferred }} sections={{
          results: hasResults && (!restricted || !!receipt) && <RecordDetailStack>
            {receipt && <div ref={receiptPanel} tabIndex={-1}>
              <AgentRegisteredStructuredArtifactView key={locale} registration={CRM_RENEWAL_ARTIFACTS.receipt}
                binding={{ coreId: CRM_CORE_ID, taskId, artifactId: receipt.operationId, revision: receipt.revision, current: available, deadline: until }}
                artifact={{ kind: CRM_RENEWAL_ARTIFACTS.receipt.kind, payload: { taskId, receipt, locale } }} />
            </div>}
            {!restricted && draftRevision !== undefined && <DraftHistory taskId={taskId} revision={draftRevision} current={materialCurrent} />}
            {recommendation}
          </RecordDetailStack>,
          plan: task.planCursor !== undefined && (!readOnly || route.openManagement) && <OriginalPlan task={task} current={available}
            refresh={refresh} resultNavigation={resultNavigation} />,
          reviews: approval && <ListSection title={text("跟进审批", "Follow-up review")}>
            <RecordFacts items={[
              { key: "version", label: text("提案版本", "Proposal version"), value: approval.revision },
              { key: "decision", label: text("审批状态", "Approval"), value: decisions[approval.state][index] },
              { key: "time", label: approval.decidedAt ? text("决定时间", "Decision time") : text("审批期限", "Approval deadline"), value: at(approval.decidedAt ?? approval.expiresAt) },
            ]} />
            {!restricted && !readOnly && <ApprovalReview key={[approval.payloadHash, approval.state, task.collaborationRevision].join(":")}
              task={task} approval={approval} current={materialCurrent} refresh={refresh} progress={progress} />}
            {!restricted && (readOnly || !progress.allowed || approval.state !== "pending") &&
              <ApprovalSnapshot key={[approval.payloadHash, approval.state, approval.decidedAt].join(":")}
                task={task} approval={approval} current={materialCurrent} />}
          </ListSection>,
          activity: (task.participants.some(row => row.activity && row.runId) || task.mode === "multi" && task.planCursor !== undefined)
            && <RenewalActivity task={task} current={available} />,
        }} />}
        {task.role === "coordinator" && <ListSection title={text("协作模型预算", "Model budget")}>
          {task.modelUsage ? <RecordFacts items={[
            { key: "limit", label: text("上限", "Limit"), value: renewalQuantity(task.modelUsage.limit, locale) },
            { key: "consumed", label: text("已消耗", "Used"), value: renewalQuantity(task.modelUsage.consumed, locale) },
            ...task.modelUsage.reportedUsage ? [{ key: "tokens", label: text("已结算输入 / 输出", "Settled input / output"),
              value: task.modelUsage.reportedUsage.inputTokens.toLocaleString(locale) + " / "
                + task.modelUsage.reportedUsage.outputTokens.toLocaleString(locale) + " tokens" }] : [],
            ...task.modelUsage.limit.unit === "calls" ? [{ key: "charges", label: text("模型费用", "Model charges"),
              value: text("按企业模型服务商账单核对", "Check the organization's provider invoice") }] : [],
            { key: "reserved", label: text("已预占", "Reserved"), value: renewalQuantity(task.modelUsage.reserved, locale) },
            { key: "pending", label: text("待核占用", "Pending reconciliation"), value: renewalQuantity(task.modelUsage.pending, locale) },
            { key: "remaining", label: text("剩余", "Remaining"), value: renewalQuantity(task.modelUsage.remaining, locale) },
            ...task.mode === "multi" && task.modelUsage.professionalRemaining ? [{ key: "professional",
              label: text("专业岗位剩余额度", "Specialist allowance left"), value: renewalQuantity(task.modelUsage.professionalRemaining, locale) }] : [],
            ...task.modelUsage.reservationsRemaining !== undefined ? [{ key: "attempts", label: text("剩余预占次数", "Reservations left"),
              value: task.modelUsage.reservationsRemaining.toLocaleString(locale) }] : [],
          ]} /> : <p>{text("原调用与预算记录尚未核清。", "The original model usage is still being reconciled.")}</p>}
        </ListSection>}
        {task.role === "coordinator" && <ResourceUsage task={task} />}
        {task.control.manualSaved && receipt && <Alert type="info" title={text("已由本人在 CRM 办理", "Handled manually in CRM")} />}
        {allowStop && canTakeOver && <HandoffStatus task={task} />}
        {(human || paused) && task.expiresAt > task.checkedAt && !task.control.manualSaved && !task.cancellationRequested && <Alert type="info"
          title={human ? text("人工已接管，助手已停止新派发", "Human takeover in effect") : text("已暂停新派发", "New dispatches paused")}
          description={human && canTakeOver && !readyForManual
            ? text("先核清各岗位的原运行和用量，再进入 CRM 填写待办。", "Check outstanding runs and usage before preparing the follow-up in CRM.")
            : text("恢复前将重核原授权、订单、资源与已提交的动作。", "Resuming requires current access, sources and settled operations.")} />}
        {allowStop && <div className="crm-uxd-row-actions">
          {!human && !paused && <ConfirmAction label={text("暂停", "Pause")}
            prompt={text("暂停新的派发并保留在途结果？", "Pause new dispatches and retain pending results?")} onConfirm={() => control("pause")} />}
          {canTakeOver && !human && <ConfirmAction label={text("人工接管", "Take over")}
            prompt={text("CRM 待办尚未确认创建。停止助手新派发，改由本人在 CRM 核对并保存？", "Stop new dispatches and handle this follow-up in CRM?")}
            onConfirm={() => control("human_takeover")} />}
          {readyForManual && <ActionButton label={text("在 CRM 办理", "Handle in CRM")} onAction={openManual} />}
          {!restricted && (human || paused) && task.business.state === "unconfirmed" && !progress.blocker && <ConfirmAction label={text("恢复办理", "Resume")}
            prompt={text("按原任务和剩余额度恢复后续办理？", "Resume with the original task and remaining limits?")} onConfirm={() => control("resume")} />}
          <ConfirmAction label={text("停止后续办理", "Stop future work")}
          prompt={text("停止后续派发？已经提交的动作仍需核对原结果。", "Stop dispatching work? Check any actions already submitted separately.")}
            onConfirm={() => stop()} />
        </div>}
        {closeExpired && <ConfirmAction disabled={progress.busy} label={text("结束到期交办", "Close expired assignment")}
          prompt={text("结束未办理的部分？已提交的动作和待核用量仍需逐项核对。",
            "Close the remaining work? Submitted actions and pending usage still require reconciliation.")} onConfirm={() => stop()} />}
        {task.cancellationRequested && task.status !== "cancelled" && <Alert type="warning" title={text("已请求停止后续工作，请继续核对已提交的动作。", "Cancellation requested. Check submitted actions separately.")} />}
        {task.status === "cancelled" && !receipt && <Alert type="info" title={approval?.state === "rejected"
          ? text("已驳回这版安排，后续办理已停止。", "Proposal rejected. Further work has stopped.")
          : text("已停止后续办理。", "Further work has stopped.")} />}
        {task.participants.length > 0 && <ListSection title={text("分工进度", "Role progress") + " · v" + task.planRevision}>
          <Table<Participant> rowKey={row => row.role + row.generation} pagination={false}
            dataSource={task.participants} scroll={{ x: "max-content" }} columns={[
              { title: text("岗位", "Role"), render: (_, row) => roleNames[row.role][index] + " v" + row.roleVersion
                + (row.generation === 2 ? text(" · 补充分析", " · Supplement") : "") },
              { title: text("要求", "Requirement"), render: (_, row) => row.required ? text("必需", "Required") : text("可选", "Optional") },
              { title: text("状态", "Status"), render: (_, row) => {
                if (!row.needsReconciliation) {
                  if (row.queueDeadline && row.status === "queued") return (row.queueDeadline < task.checkedAt
                    ? text("排队已超时", "Queue expired") : text("排队截止", "Queue deadline")) + " · " + at(row.queueDeadline);
                  if (row.failureCode && row.status === "failed") return statuses.failed[index] + " · " + stepFailures[row.failureCode][index];
                  if (task.role === "coordinator" && row.role !== "coordinator" && row.status === "succeeded"
                    && row.taskId && row.runId && row.stepId) return <Button disabled={restricted || progress.busy} onClick={() => selectParticipant(row)}>
                    {text("查看已完成分析", "View completed analysis")}</Button>;
                  return row.status ? statuses[row.status][index] : text("尚未派发", "Not dispatched");
                }
                const { taskId, runId, stepId, reconcileRevision } = row;
                if (row.interruptedStop && progress.canReconcile) return <ConfirmAction label={text("核对停止结果", "Check cancellation")}
                  disabled={progress.busy} prompt={text("核对原运行和用量，确认没有在途动作后结束该岗位任务？",
                    "Check the original run and usage, then close this role's task if no action is outstanding?")}
                  onConfirm={() => stop(row.interruptedStop)} />;
                const runRevision = row.interruptedApprovalRunRevision;
                if (!restricted && progress.canReconcile && runRevision && taskId === task.taskId && runId && approval?.state === "approved"
                  && stepId === approval.proposalId && approval.expiresAt > task.checkedAt && task.expiresAt > task.checkedAt
                  && task.business.state === "unconfirmed" && !task.cancellationRequested) return <ConfirmAction
                  disabled={progress.busy} label={text("核对中断的执行", "Review interrupted execution")}
                  prompt={text("核对原批准、运行和用量，确认待办步骤尚未启动后回到等待执行？创建待办需另行确认。",
                    "Check the approval, run and usage. Return to waiting only if the step never started? Creation requires separate confirmation.")}
                  onConfirm={() => progress.submit({ action: "reconcile", participantTaskId: taskId, participantRevision: task.revision,
                    runId, stepId, approval: { runRevision, proposalId: approval.proposalId, proposalRevision: approval.revision,
                      reviewedPayloadHash: approval.payloadHash } })} />;
                if (!progress.canReconcile || !taskId || !runId || !stepId || !reconcileRevision)
                  return text("待核对原运行", "Check original run");
                return <ConfirmAction label={text("核对原运行", "Reconcile run")} disabled={progress.busy}
                  prompt={text("按原步骤核对已保存的结果和用量？缺少证据的部分将继续待核。",
                    "Reconcile the saved result and usage for this step? Missing evidence stays unresolved.")}
                  onConfirm={() => progress.submit({ action: "reconcile", participantTaskId: taskId,
                    participantRevision: reconcileRevision, runId, stepId })} />;
              } },
              { title: text("原任务 / 运行 / 最近步骤", "Task / run / latest step"), render: (_, row) => row.taskId
                ? <div>{[row.taskId, row.runId, row.stepId].map((id, position) => id && <div key={position}>{id}</div>)}</div> : "—" },
            ]} />
          {!restricted && participant && task.participants.includes(participant) && <ParticipantAnalysis key={participant.taskId}
            task={task} row={participant} progress={progress} current={materialCurrent} close={() => selectParticipant(undefined)} />}
        </ListSection>}
      </RecordDetailStack> : !query.isFetching && !query.error && <Alert type="info" title={text("请重新核对原任务", "Refresh the original task")} />}
    </QueryState>
    </RenewalMaterialDenied.Provider>
  </CorePage>;
}
