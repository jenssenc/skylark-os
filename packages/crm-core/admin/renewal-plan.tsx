/** 在原任务内核对模型成果并补全 CRM 字段。未保存输入只留在本人当前页面，
 * 原草稿、提审和执行分别以相应的服务端收据为准。 */
import { createContext, useContext, useImperativeHandle, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { CRM_CORE_ID, crmRenewalAwaitingSummary, crmRenewalProgressBlocker, CrmRenewalDraftHistorySchema, CrmRenewalResultSchema,
  CrmRenewalProgressSchema, CrmRenewalProgressReceiptSchema, CRM_RENEWAL_ARTIFACTS,
  type CrmRenewalTaskRecord, type CrmRenewalProgress, type CrmRenewalFollowupDraft } from "@rental-os/crm-core/contracts";
import { renewalScheduleTime, type CrmRenewalBasisSchema } from "@rental-os/crm-core/contracts";
import { AgentRegisteredStructuredArtifactView, Form, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useCorePageHost, useCoreRequest, useLocale, useCoreForm,
  useCoreViewLifetime, useOriginalTaskReadExpiry } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, Button, ConfirmAction, Input, ListSection, QueryState, RecordDisclosure, RecordFacts, SaveButton } from "@rental-os/platform-admin/ui";
import { isTransientRefreshError } from "@rental-os/platform-admin/runtime";
import { taskTimeFromZone, taskWallTime, useCrmTaskSchedule } from "./task-schedule-time";
import { RenewalExcerpts, renewalRoleNames } from "./renewal-review";

type Result = ReturnType<typeof CrmRenewalResultSchema.parse>;
type Action<T> = T extends CrmRenewalProgress ? Omit<T, "expectedRevision" | "taskRevision"> : never;
type Draft = CrmRenewalFollowupDraft["fields"];
export type RenewalDraft = {
  resultId: string; contentHash: string; timeZone: string; fields: Draft; base?: string;
  // 夏令时回拨时，同一墙上时间可能对应两个时刻，必须沿编辑开始时的偏移量核实。
  prior?: Pick<Draft, "dueAt" | "remindAt">;
};
export type RenewalEdits = {
  draft: RefObject<RenewalDraft | undefined>;
  update(value?: RenewalDraft): void;
  saving(value: boolean): void;
};
const path = (id: string) => "/agent/renewals/" + encodeURIComponent(id);

/** 分工、方案、草稿和审批可能同时展示同一来源。原接口明确拒绝时一并撤下，
 * 当前页仍可按独立的任务权限查看进度和原业务收据。 */
export const RenewalMaterialDenied = createContext<((error: unknown) => void) | undefined>(undefined);

export function useRenewalMaterialRequest() {
  const { request, queryKey } = useCoreRequest();
  const withdraw = useContext(RenewalMaterialDenied);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const read = <T,>(url: string, options?: Parameters<typeof request>[1]) => request<T>(url, options).catch(error => {
    // 切走页签会取消等待，但已返回的明确拒绝仍适用于这一批材料。
    if (mounted.current) withdraw?.(error);
    throw error;
  });
  return { request: read, queryKey };
}

export function useRenewalProgress(task: CrmRenewalTaskRecord | undefined, current: () => boolean,
  available: () => boolean, refresh: () => Promise<CrmRenewalTaskRecord>,
  materials: { current(): boolean; withdraw(error: unknown): void }) {
  const { request } = useCoreRequest(), host = useCorePageHost();
  const [pendingAction, setAction] = useState<CrmRenewalProgress["action"]>(), [failed, setFailed] = useState(false);
  const [analysisRequested, setAnalysisRequested] = useState(false);
  const running = useRef(false);
  const authorized = task?.role === "coordinator" && !task.workBlocker && task.business.state === "unconfirmed" && !task.cancellationRequested
    && ["queued", "running", "waiting_input", "waiting_confirmation"].includes(task.status)
    && !task.control.manualSaved && Date.parse(task.expiresAt) > Date.parse(task.checkedAt)
    && host.canAccess(CRM_CORE_ID, [{ resource: "agent", action: "run" }, { resource: "customer", action: "read" },
      { resource: "customer-field-name", action: "read" }, { resource: "task", action: "read" },
      { resource: "task", action: "create" }, { resource: "task", action: "process" }]);
  const blocker = task && crmRenewalProgressBlocker(task);
  const sessionCurrent = !task?.grantState || task.grantState === "current";
  const canDraft = authorized && sessionCurrent && task.control.state === "active" && task.status === "waiting_input" && !task.approval;
  const allowed = authorized && task.control.state === "active" && !blocker;
  const canReconcile = task?.role === "coordinator" && !task.control.manualSaved
    && host.canAccess(CRM_CORE_ID, [{ resource: "agent", action: "run" }]);
  // 续签只更新本次交办的会话。暂停和接管仍需成员另行恢复。
  const canRenew = authorized && (!blocker || blocker === "reauthorize") && (["queued", "waiting_input", "waiting_confirmation"].includes(task.status)
    || task.status === "running" && task.approval?.state === "approved" && task.approval.expiresAt > task.checkedAt);
  async function submit(action: Action<CrmRenewalProgress>) {
    const settlement = action.action === "reconcile" && !action.approval;
    const permitted = action.action === "reconcile" ? canReconcile : action.action === "reauthorize" ? canRenew
      : action.action === "save_draft" ? canDraft : allowed;
    if (!task || !permitted || !available() || running.current || !settlement && !materials.current()) throw Error("AI_SCOPE_CHANGED");
    const data = CrmRenewalProgressSchema.parse({ ...action, expectedRevision: task.collaborationRevision, taskRevision: task.revision });
    running.current = true;
    setAction(action.action);
    setFailed(false);
    try {
      const receipt = CrmRenewalProgressReceiptSchema.parse(await request(path(task.taskId) + (settlement ? "/settlement" : "/progress"), {
        method: "post", retryAuthentication: false, data }));
      if (receipt.taskId !== task.taskId || !current()) throw Error("AI_RESULT_UNKNOWN");
      if (action.action === "save_draft") {
        if (receipt.state !== "draft_saved" || receipt.resultId !== action.resultId || receipt.contentHash !== action.contentHash
          || receipt.draft.revision !== (action.base?.revision ?? 0) + 1 || !sameFields(receipt.draft.fields, action.fields)) throw Error("AI_RESULT_UNKNOWN");
        return receipt.draft;
      }
      const expected = action.action === "propose" ? "awaiting_approval" : action.action === "reauthorize" ? "reauthorized" : "read_original";
      if (receipt.state !== expected) throw Error("AI_RESULT_UNKNOWN");
      if (action.action === "analyze") setAnalysisRequested(true);
    } catch (error) {
      if (action.action === "save_draft") materials.withdraw(error);
      if (current() && action.action !== "save_draft") setFailed(true);
      throw error;
    } finally {
      try { if (current() && action.action !== "save_draft") await refresh(); }
      finally { running.current = false; setAction(undefined); }
    }
  }
  const watching = pendingAction === "analyze" || pendingAction === "specialists" || pendingAction === "supplement" || pendingAction === "execute";
  return { busy: !!pendingAction, watching, analysisRequested, failed, allowed, blocker, canDraft, canRenew, canReconcile, submit };
}
export type Progress = ReturnType<typeof useRenewalProgress>;

const sameFields = (a: Draft, b: Draft) => a.title === b.title && a.dueAt === b.dueAt && a.remindAt === b.remindAt
  && a.planText === b.planText;
const version = ({ revision, fingerprint }: CrmRenewalFollowupDraft) => ({ revision, fingerprint });
function localFields(fields: Draft, zone: string): Draft {
  return { title: fields.title, planText: fields.planText ?? "", dueAt: fields.dueAt ? taskWallTime(fields.dueAt, zone) : "",
    remindAt: fields.remindAt ? taskWallTime(fields.remindAt, zone) : "" };
}

function sameLocalTime(value: string | undefined, saved: string | undefined, zone: string, prior?: string) {
  if (!value || !saved) return !value && !saved;
  try { return taskTimeFromZone(value, zone, prior) === saved; }
  catch { return false; }
}

function matchesDraft(edit: RenewalDraft, saved: CrmRenewalFollowupDraft) {
  return edit.fields.title.trim() === saved.fields.title
    && (edit.fields.planText?.trim() || undefined) === saved.fields.planText
    && sameLocalTime(edit.fields.dueAt, saved.fields.dueAt, edit.timeZone, edit.prior?.dueAt)
    && sameLocalTime(edit.fields.remindAt, saved.fields.remindAt, edit.timeZone, edit.prior?.remindAt);
}

/** 同一当地时刻可能对应两个原时间。审批、草稿与历史均标明偏移量，保留原有毫秒。 */
function DraftSummary({ taskId, resultId, saved, latestRevision, current, zone = "UTC" }: {
  taskId: string; resultId: string; saved: CrmRenewalFollowupDraft; latestRevision: number; current(): boolean; zone?: string;
}) {
  const { locale } = useLocale(), registration = CRM_RENEWAL_ARTIFACTS.draft;
  return <div className="crm-uxd-stack">
    <AgentRegisteredStructuredArtifactView key={[locale, zone, latestRevision, saved.fingerprint].join(":")}
      registration={registration} binding={{ coreId: CRM_CORE_ID, taskId, artifactId: resultId, revision: saved.revision, current }}
      artifact={{ kind: registration.kind, payload: { resultId, saved, latestRevision, display: { locale, timeZone: zone } } }} />
    {saved.fields.planText && <RecordDisclosure title={(locale === "en-US" ? "My plan" : "本人方案") + " · v" + saved.revision}>
      <div className="crm-renewal-recommendation">{saved.fields.planText}</div>
    </RecordDisclosure>}
  </div>;
}

/** 历史只读。翻页不替换编辑表单的基版，也不能把旧稿带进提审。 */
export function DraftHistory({ taskId, revision, resultId, current, zone }: {
  taskId: string; revision: number; resultId?: string; current(): boolean; zone?: string;
}) {
  const { request, queryKey } = useRenewalMaterialRequest(), en = useLocale().locale === "en-US";
  const [selected, select] = useState(revision);
  const read = useQuery({ queryKey: [...queryKey, "renewal-drafts", taskId, resultId, selected],
    retry: false, gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!current()) throw Error("AI_SCOPE_CHANGED");
      const started = performance.now();
      const data = CrmRenewalDraftHistorySchema.parse(await request(path(taskId) + "/drafts/" + selected + "/history", { signal }));
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(data.visibleUntil) - Date.parse(data.checkedAt));
      if (signal.aborted || !current() || performance.now() >= until || data.taskId !== taskId || resultId && resultId !== data.resultId
        || data.latestRevision < selected || data.drafts.length !== Math.min(2, selected)
        || data.drafts.some((version, index) => version.revision !== selected - index)) throw Error("AI_REVISION_CONFLICT");
      return { data, until };
    } });
  const until = read.data?.until ?? Infinity;
  useOriginalTaskReadExpiry(until, () => { if (current() && !read.isFetching && !read.error) void read.refetch(); });
  const page = current() && !read.isFetching && !read.error && performance.now() < until ? read.data?.data : undefined;
  return <ListSection title={en ? "Saved follow-up drafts" : "已保存的跟进草稿"}>
    <QueryState loading={read.isFetching} error={read.error} onRetry={read.refetch}>
      {page && <>
        <div className="crm-uxd-pager">
          <span>{en ? "Latest" : "最新版本"} · v{page.latestRevision}</span>
          <div className="crm-uxd-row-actions">
            <Button disabled={selected <= 2} onClick={() => select(selected - 1)}>{en ? "Earlier" : "更早版本"}</Button>
            <Button disabled={selected === page.latestRevision} onClick={() => select(selected + 1)}>{en ? "Newer" : "更新版本"}</Button>
            {selected < page.latestRevision - 1 && <Button onClick={() => select(page.latestRevision)}>{en ? "Latest" : "查看最新"}</Button>}
          </div>
        </div>
        {page.drafts.map(saved => <DraftSummary key={saved.fingerprint} taskId={taskId} resultId={page.resultId} saved={saved}
          latestRevision={page.latestRevision} zone={zone} current={() => current() && performance.now() < until} />)}
      </>}
    </QueryState>
  </ListSection>;
}

function SavedVersions({ result, versions, current, zone }: { result: Result; versions: CrmRenewalFollowupDraft[]; current(): boolean; zone?: string }) {
  const en = useLocale().locale === "en-US", [earlier, showEarlier] = useState(false);
  const [latest, previous] = versions;
  if (!latest) return null;
  return <RecordDisclosure title={(en ? "View saved versions" : "查看已保存版本") + " · v" + latest.revision}>
    {versions.map(saved => <DraftSummary key={saved.fingerprint} taskId={result.taskId} resultId={result.resultId}
      saved={saved} latestRevision={latest.revision} zone={zone} current={current} />)}
    {previous && previous.revision > 1 && (earlier
      ? <DraftHistory key={latest.fingerprint} taskId={result.taskId} revision={previous.revision} resultId={result.resultId} current={current} zone={zone} />
      : <Button onClick={() => showEarlier(true)}>{en ? "View earlier versions" : "查看更早版本"}</Button>)}
  </RecordDisclosure>;
}

function FollowupFields({ result, progress, current, edits, zone, reload }: { result: Result; progress: Progress; zone: string;
  current(): boolean; edits: RenewalEdits; reload(): Promise<void> }) {
  const { locale } = useLocale();
  const [form] = Form.useForm<Draft>();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const { contentHash, resultId } = result;
  const { draft } = edits;
  const [restored] = useState(() => draft.current?.resultId === resultId && draft.current.contentHash === contentHash && draft.current.timeZone === zone
    ? draft.current : undefined);
  const [versions, setVersions] = useState(result.drafts ?? []);
  const [latest] = versions;
  const section = useCoreViewLifetime(JSON.stringify([result.taskId, resultId, contentHash, zone, latest?.fingerprint]));
  const canEdit = () => section.isCurrent() && current();
  // datetime-local 会省略空值、零秒和尾随零。按原时区和已保存时刻核对，避免失联后误判为另一份修改。
  const [matchesSaved] = useState(() => !!restored && !!latest && matchesDraft(restored, latest));
  const [changed, setChanged] = useState(!!restored && !matchesSaved);
  const [failed, setFailed] = useState(false);
  const [conflict, setConflict] = useState(!!restored && !matchesSaved && restored.base !== latest?.fingerprint);
  const blocked = !section.active || failed || conflict || progress.busy;
  const initial = restored?.fields ?? (latest ? localFields(latest.fields, zone) : { title: text("确认客户续租意向", "Confirm renewal plans") });
  const editFor = (fields: Draft, base?: CrmRenewalFollowupDraft): RenewalDraft => ({ resultId, contentHash, timeZone: zone,
    fields, base: base?.fingerprint, prior: base && { dueAt: base.fields.dueAt, remindAt: base.fields.remindAt } });
  const fieldsFor = (fields: Draft): Draft => {
    const prior = draft.current ? draft.current.prior : latest?.fields;
    return { title: fields.title.trim(),
      ...(fields.planText?.trim() && { planText: fields.planText.trim() }),
      ...(fields.dueAt && { dueAt: taskTimeFromZone(fields.dueAt, zone, prior?.dueAt) }),
      ...(fields.remindAt && { remindAt: taskTimeFromZone(fields.remindAt, zone, prior?.remindAt) }) };
  };
  const editor = useCoreForm({ form, disabled: blocked || !!latest && !changed, permissions: [{ resource: "agent", action: "run" }],
    async onSave(fields) {
      if (!canEdit() || !sameFields(form.getFieldsValue(), fields)) throw Error("AI_SCOPE_CHANGED");
      // 发出后只按原任务核对保存结果。收起工作区不会撤销已经提交的保存。
      try {
        const saved = await progress.submit({ action: "save_draft", resultId, contentHash,
          base: latest ? version(latest) : null, fields: fieldsFor(fields) });
        if (!current() || !saved) throw Error("AI_RESULT_UNKNOWN");
        setVersions(latest ? [saved, latest] : [saved]);
        const local = form.getFieldsValue();
        const edited = !sameFields(local, fields);
        edits.update(edited ? editFor(local, saved) : undefined);
        setChanged(edited);
      } catch (error) {
        if (current()) setFailed(true);
        throw error;
      }
    } });
  useLayoutEffect(() => {
    edits.saving(editor.busy || progress.busy);
    return () => edits.saving(false);
  }, [edits, editor.busy, progress.busy]);
  useLayoutEffect(() => {
    if (matchesSaved && !changed && restored && draft.current === restored) edits.update();
  }, [changed, matchesSaved, restored, draft, edits]);
  // 另一窗口保存了新版本时保留当前输入和焦点，只更新供本人核对的基版。
  useLayoutEffect(() => {
    const incoming = result.drafts?.[0];
    if (!incoming || !result.drafts || incoming.revision <= (latest?.revision ?? 0)) return;
    setVersions(result.drafts);
    if (draft.current && !matchesDraft(draft.current, incoming)) {
      setConflict(draft.current.base !== incoming.fingerprint);
      return;
    }
    form.setFieldsValue(localFields(incoming.fields, zone));
    edits.update();
    editor.markClean(); setChanged(false); setConflict(false); setFailed(false);
  }, [result.drafts, latest, draft, form, zone]);
  const useLatest = async () => {
    if (!canEdit() || !latest) throw Error("AI_SCOPE_CHANGED");
    form.setFieldsValue(localFields(latest.fields, zone));
    edits.update();
    editor.markClean(); setChanged(false); setConflict(false);
  };
  const submit = async () => {
    if (!canEdit() || blocked || !latest || changed) throw Error("AI_SCOPE_CHANGED");
    const validated = await form.validateFields();
    if (!canEdit() || !sameFields(form.getFieldsValue(), validated)) throw Error("AI_SCOPE_CHANGED");
    const fields = fieldsFor(validated);
    if (!fields.dueAt || !sameFields(latest.fields, fields)) throw Error("AI_SCOPE_CHANGED");
    const { title, dueAt, remindAt } = fields;
    await progress.submit({ action: "propose", resultId, contentHash, draft: version(latest),
      command: { title, dueAt, ...(remindAt && { remindAt }) } });
  };
  const validateTime = async (_: unknown, value?: string) => {
    if (!value || !zone) return;
    try { taskTimeFromZone(value, zone); }
    catch { throw Error(text("请填写有效的本地时间", "Enter a valid local time")); }
  };
  const change = (delta: Partial<Draft>, fields: Draft) => {
    if (!canEdit()) return;
    editor.formProps.onValuesChange?.(delta, fields);
    const edit = draft.current ? { ...draft.current, fields } : editFor(fields, latest);
    const dirty = !latest || !matchesDraft(edit, latest);
    edits.update(dirty ? edit : undefined);
    setChanged(dirty);
    if (!dirty) setConflict(false);
  };
  const suggestion = result.recommendation.trim();
  const planText = Form.useWatch("planText", form);
  return <ListSection title={text("安排本人跟进", "Plan my follow-up")}>
    {changed && <span role="status">{text("本页有未保存的修改", "Unsaved changes on this page")}</span>}
    {failed && <Alert type="warning" title={text("保存结果待核对，已保留本页输入。", "Save unverified. Your edits are retained.")}
      action={<ActionButton label={text("核对原草稿", "Check saved draft")} onAction={reload} />} />}
    <SavedVersions result={result} versions={versions} current={current} zone={zone} />
    {conflict && latest && <Alert type="warning" title={text("已保存版本有变化，请核对后选择。", "The saved version changed. Compare before continuing.")}
      description={<><DraftSummary saved={latest} taskId={result.taskId} resultId={resultId} latestRevision={latest.revision}
        zone={zone} current={current} /><div className="crm-uxd-row-actions">
        <ActionButton label={text("采用已保存版", "Use saved version")} onAction={useLatest} />
        <ActionButton variant="secondary" label={text("保留我的修改继续编辑", "Keep editing my changes")} onAction={async () => {
          if (!canEdit() || !draft.current) throw Error("AI_SCOPE_CHANGED");
          edits.update({ ...draft.current, base: latest.fingerprint }); setConflict(false);
        }} />
      </div></>} />}
    <Form form={form} layout="vertical" initialValues={initial} {...editor.formProps} onValuesChange={change}>
        <Form.Item name="planText" label={text("本人方案（选填）", "My plan (optional)")}
          extra={text("随草稿保存并在审批时核对，仅供本人查阅。CRM 待办只写入下方跟进内容和排期。",
            "Saved for your review at approval. Only the follow-up and schedule below go to CRM.")}
          rules={[{ max: 4000 }]}>
          <Input.TextArea rows={5} maxLength={4000} disabled={progress.busy}
            placeholder={text("写下核实后的跟进方案、仍需确认的问题和下一步。", "Record the follow-up plan, open questions and next steps.")} />
        </Form.Item>
        {!planText && suggestion && suggestion.length <= 4000 && <Button disabled={progress.busy} onClick={() => {
          if (!canEdit() || form.getFieldValue("planText")) return;
          form.setFieldsValue({ planText: suggestion });
          change({ planText: suggestion }, form.getFieldsValue());
        }}>{text("带入助手建议后修改", "Edit a copy of the recommendation")}</Button>}
        <Form.Item name="title" label={text("跟进内容", "Follow-up")} rules={[{ required: true, whitespace: true, max: 160 }]}>
          <Input maxLength={160} disabled={progress.busy} />
        </Form.Item>
        <Form.Item name="dueAt" label={text("截止时间（提审前必填）", "Due at (required for approval)") + " · " + zone} rules={[{ validator: validateTime }]}>
          <Input type="datetime-local" step="0.001" disabled={progress.busy} />
        </Form.Item>
        <Form.Item name="remindAt" dependencies={["dueAt"]} label={text("提醒时间（选填，默认在截止时提醒）", "Reminder (defaults to deadline)")}
          rules={[{ validator: validateTime }, { validator: async (_, value?: string) => {
            const due = form.getFieldValue("dueAt");
            if (value && due && taskTimeFromZone(value, zone, latest?.fields.remindAt) > taskTimeFromZone(due, zone, latest?.fields.dueAt))
              throw Error(text("提醒时间须在截止时间以内", "Reminder must be no later than the deadline"));
          } }]}>
          <Input type="datetime-local" step="0.001" disabled={progress.busy} />
        </Form.Item>
      <div className="crm-uxd-row-actions">
        <SaveButton form={form} onSave={async fields => {
          if (!canEdit()) throw Error("AI_SCOPE_CHANGED");
          return editor.submit(fields);
        }} disabled={blocked || editor.busy || !!latest && !changed} label={text("保存草稿", "Save draft")} />
        <ActionButton disabled={!progress.allowed || blocked || editor.busy || changed || !latest?.fields.dueAt}
          label={text("提交已保存版供审批", "Submit saved draft for approval")} onAction={submit} />
      </div>
    </Form>
  </ListSection>;
}

/** 当次依据只来自原请求已留存的结论，当前应还由原读取口另行核权。缺证不回填。 */
export function RenewalReturnBasis({ orders, assignedReturn }: Pick<ReturnType<typeof CrmRenewalBasisSchema.parse>, "orders" | "assignedReturn">) {
  const { locale } = useLocale(), en = locale === "en-US";
  const due = (value: Result["sources"]["orders"][number]["returnDue"]) => value?.state === "pending"
    ? renewalScheduleTime(value.at, locale, "UTC") : value?.state === "not_pending" ? en ? "Outside pending returns" : "不在待还范围" : en ? "Unverified" : "待核";
  return <div className="crm-uxd-stack">
    <p>{assignedReturn ? (en ? "Verified when the original assignment was registered" : "原交办登记时核实") + " · " + renewalScheduleTime(assignedReturn.assignedAt, locale, "UTC")
      : en ? "No Rental return decision was retained in this assignment. Its historical return basis remains unverified." : "原交办未留存当次 Rental 应还结论，历史应还依据仍待核。"}</p>
    {orders.orders.map(row => {
      const original = assignedReturn?.orders.find(saved => saved.orderId === row.orderId && saved.workspaceId === row.workspaceId);
      return <RecordFacts key={row.hash} items={[
        { key: "order", label: en ? "Order / workspace" : "订单 / 空间", value: row.orderId + " · " + row.workspaceId },
        { key: "assigned", label: en ? "Return basis at assignment" : "交办当次应还依据", value: due(original?.returnDue) },
        { key: "current", label: en ? "Current verified return" : "当前核实的有效应还", value: due(row.returnDue) },
        { key: "revision", label: en ? "Original order / mapping revisions" : "当次订单 / 映射修订",
          value: original ? original.revision + " · " + original.mappingRevision : en ? "Unverified" : "待核" },
      ]} />;
    })}
    <p className="crm-uxd-note">{en ? "Current return decisions do not fill missing history. Return timing does not establish renewal eligibility. A CRM follow-up creation or completion does not establish a formal renewal."
      : "当前应还不补成历史。应还时间不证明续租资格，CRM 待办创建或完成不证明正式续租。"}</p>
  </div>;
}

export function RenewalEvidence({ orders, selection, knowledge }: {
  orders: Result["sources"]; selection: Result["selection"]; knowledge: Result["knowledge"];
}) {
  const { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const at = (time: string | null) => time ? new Date(time).toLocaleString(locale) : text("待核对", "Unconfirmed");
  const field = { endAt: text("约定结束", "Scheduled end"), effectiveEndAt: text("有效结束", "Effective end"),
    carrierRentalDueAt: text("承租到期", "Rental due") }[selection.timeField];
  return <>
    <p>{orders.customerId} · {text("客户版本", "Customer version")} {orders.revision}</p>
    <p>{field} · {at(selection.from)} – {at(new Date(Date.parse(selection.until) - 1).toISOString())}</p>
    <p>{text("核对时间", "Checked")} · {at(orders.observedAt)}</p>
    {orders.orders.map(row => <RecordFacts key={row.hash} items={[
      { key: "order", label: text("订单 / 空间", "Order / workspace"), value: row.orderId + " · " + row.workspaceId },
      { key: "status", label: text("状态", "Status"), value: row.status },
      { key: "date", label: field, value: at(row[selection.timeField]) },
      { key: "revision", label: text("订单修订", "Order updated"), value: at(row.revision) },
      { key: "mapping", label: text("关联版本", "Mapping version"), value: row.mappingRevision },
    ]} />)}
    <RenewalExcerpts items={knowledge} />
  </>;
}

export function RenewalModel({ observation }: { observation: Result["actualModel"] }) {
  const en = useLocale().locale === "en-US";
  if (observation?.state !== "observed" || observation.evidence !== "live" || observation.resultStatus !== "completed")
    return <p>{en ? "Actual model unverified" : "实际模型尚未核实"}</p>;
  const source = observation.serviceMode === "tenant_managed"
    ? observation.model + (en ? " · Billed by provider" : " · 供应商直接计费")
    : (en ? "Platform AI" : "平台 AI 计费");
  return <p>{en ? "Actual model" : "实际调用"} · {source} · {en ? "Configuration" : "配置"} v{observation.configRevision}</p>;
}

export function RenewalAnalyses({ analyses }: Pick<Result, "analyses">) {
  const { locale } = useLocale(), en = locale === "en-US";
  return <>{analyses.map(item => <RecordDisclosure key={item.resultId}
    title={renewalRoleNames[item.role][en ? 1 : 0] + " v" + item.roleVersion
      + (item.generation === 2 ? (en ? " · Supplement" : " · 补充分析") : "")}
    description={(en ? "Plan v" : "计划 v") + item.planRevision + " · " + new Date(item.generatedAt).toLocaleString(locale)}>
    <RenewalModel observation={item.actualModel} />
    <div className="crm-renewal-recommendation">{item.text}</div>
  </RecordDisclosure>)}</>;
}

export type OpenRenewalAnalysis = (step: { runId: string; stepId: string; resultId: string; contentHash?: string },
  selected: () => boolean) => Promise<void>;

export function RenewalPlan({ task, progress, current, showResult, showDrafts, edits, openAnalysis }: {
  task: CrmRenewalTaskRecord; progress: Progress; openAnalysis: RefObject<OpenRenewalAnalysis | null>;
  current(): boolean; showResult: boolean; showDrafts: boolean; edits: RenewalEdits }) {
  const { request } = useRenewalMaterialRequest(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const [visible, setVisible] = useState<{ data: Result; until: number; editorKey: string }>();
  const [failed, setFailed] = useState(false);
  const active = useRef(false), output = useRef<HTMLDivElement>(null);
  const flight = useRef<AbortController | null>(null);
  useOriginalTaskReadExpiry(visible?.until ?? Infinity, () => setVisible(undefined));
  const readable = () => active.current && current();
  const read = async (step?: Parameters<OpenRenewalAnalysis>[0], selected = readable, background = false) => {
    if (!readable() || !selected()) throw Error("AI_SCOPE_CHANGED");
    flight.current?.abort();
    const controller = new AbortController(), { signal } = controller;
    flight.current = controller;
    const started = performance.now();
    setFailed(false);
    try {
      const data = CrmRenewalResultSchema.parse(await request(path(task.taskId) + "/result", { signal }));
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(data.visibleUntil) - Date.parse(data.checkedAt));
      if (signal.aborted || !readable() || until <= performance.now() || data.taskId !== task.taskId) throw Error("AI_SCOPE_CHANGED");
      if (!selected()) {
        // 移走焦点只取消定位。服务端已撤下的草稿不能留在另一页签继续编辑。
        if (!data.drafts || !visible || data.resultId !== visible.data.resultId || data.contentHash !== visible.data.contentHash) setVisible(undefined);
        throw new DOMException("AI_SCOPE_CHANGED", "AbortError");
      }
      const model = data.actualModel;
      if (step && (model?.state !== "observed" || model.evidence !== "live" || model.resultStatus !== "completed"
        || model.runId !== step.runId || model.stepId !== step.stepId || data.resultId !== step.resultId
        || step.contentHash && data.contentHash !== step.contentHash)) throw Error("AI_REVISION_CONFLICT");
      setVisible(previous => {
        // 从计划定位同一原成果时，保留编辑器和未保存字段，沿已有草稿版号检测并发修改。
        const same = (background || !!step) && previous?.data.resultId === data.resultId && previous.data.contentHash === data.contentHash;
        return { data, until, editorKey: same ? previous.editorKey : data.checkedAt };
      });
    } catch (error) {
      if (!signal.aborted && flight.current === controller && readable() && !(error instanceof DOMException && error.name === "AbortError")
        && (selected() || !isTransientRefreshError(error))) {
        setVisible(undefined);
        setFailed(true);
      }
      throw error;
    }
  };
  useImperativeHandle(openAnalysis, () => async (step, selected) => {
    if (progress.busy) throw Error("AI_SCOPE_CHANGED");
    await read(step, selected);
    const signal = flight.current?.signal;
    requestAnimationFrame(() => {
      if (signal?.aborted || !selected() || !readable()) return;
      output.current?.focus({ preventScroll: true });
      output.current?.scrollIntoView({ block: "nearest" });
    });
  });
  // 只为已经打开的编辑器提前重核。原可见期是硬上限，慢应答或撤权时先撤下旧材料。
  const renewAt = progress.canDraft && visible && Date.parse(visible.data.visibleUntil) - Date.parse(visible.data.checkedAt) >= ORIGINAL_TASK_DETAIL_READ_WINDOW_MS
    ? visible.until - 5000 : Infinity;
  useOriginalTaskReadExpiry(renewAt, () => {
    if (visible && visible.until > performance.now() && readable() && navigator.onLine && !progress.busy)
      void read(undefined, readable, true).catch(() => { /* 失败时通过原入口重新核权。 */ });
  });
  const openResult = showResult || !!progress.canDraft && (progress.analysisRequested || !!edits.draft.current);
  useLayoutEffect(() => {
    active.current = true;
    if (openResult) void read().catch(() => { /* 原读口失败时保留重读入口。 */ });
    return () => { active.current = false; flight.current?.abort(); };
  }, [task.taskId, task.revision]);
  if (task.status === "queued" && progress.allowed && !task.approval) {
    const specialists = task.participants.filter(item => item.role !== "coordinator");
    const pending = specialists.filter(item => item.status !== "succeeded");
    const ready = specialists.length > 0 && !pending.length;
    return <div className="crm-uxd-stack">
      {crmRenewalAwaitingSummary(task) && <p>{text("专业分析已完成，可在分工进度中查看各岗位依据。汇总后将锁定本次分工。",
        "Review the completed analyses under role progress. Summarizing will lock the assignments.")}</p>}
      <div className="crm-uxd-row-actions">
        <ConfirmAction label={ready ? text("汇总跟进方案", "Summarize analyses") : text("生成跟进方案", "Generate follow-up plan")}
          disabled={progress.busy} prompt={text("按本次交办的分工和预算调用模型生成方案？待办需另行批准。",
            "Use the assigned roles and budget to generate a plan? The follow-up requires approval.")}
          onConfirm={() => progress.submit({ action: "analyze" })} />
        {pending.length > 0 && <ConfirmAction disabled={progress.busy} label={text("先做专业分析", "Run specialists first")}
          prompt={text("按原预算完成尚未办理的专业分析，等我核对后再汇总？",
            "Run the remaining analyses within the original budget and wait for my review before summarizing?")}
          onConfirm={() => progress.submit({ action: "specialists" })} />}
      </div>
    </div>;
  }
  if (!(task.hasAnalysis ?? (task.approval || ["waiting_input", "succeeded", "partially_succeeded"].includes(task.status)))) return null;
  if (!visible || visible.until <= performance.now() || !current()) return <div className="crm-uxd-stack">
    {failed && <Alert type="warning" title={text("请核对原成果及客户、订单的读取权限。", "Check access to the original analysis, customer and orders.")} />}
    <ActionButton label={progress.canDraft ? text("查看方案并安排跟进", "Review plan and schedule follow-up")
      : text("查看原方案", "Open original analysis")} onAction={() => read()} />
  </div>;
  const { data: result, until } = visible;
  return <div className="crm-uxd-stack" ref={output} tabIndex={-1}>
    <ListSection title={text("销售助手建议", "Sales assistant recommendation")}>
      <RecordFacts items={[
        { key: "customer", label: text("客户", "Customer"), value: result.customerName },
        { key: "goal", label: text("原目标", "Goal"), value: result.goal },
        { key: "time", label: text("生成时间", "Generated"), value: new Date(result.generatedAt).toLocaleString(locale) },
        { key: "orders", label: text("所选订单", "Selected orders"), value: result.sources.orders.map(order => order.orderId).join("、") },
      ]} />
      {result.sources.mappingCoverage === "partial" && <Alert type="warning" title={text("仅覆盖部分关联订单", "Partial linked order coverage")} />}
      {!result.knowledge.length && <p>{text("本次未选知识片段，续租政策需人工确认。", "No knowledge excerpts selected. Confirm renewal terms manually.")}</p>}
      <RenewalModel observation={result.actualModel} />
      <div className="crm-renewal-recommendation">{result.recommendation}</div>
      <RecordDisclosure title={text("查看客户与订单依据", "Customer and order evidence")}>
        <RenewalEvidence orders={result.sources} selection={result.selection} knowledge={result.knowledge} />
        <RenewalReturnBasis orders={result.sources} assignedReturn={result.assignedReturn} />
      </RecordDisclosure>
      <RenewalAnalyses analyses={result.analyses} />
    </ListSection>
    {progress.canDraft ? <ScheduledFollowup key={visible.editorKey} result={result}
      progress={progress} edits={edits} current={() => readable() && until > performance.now()} reload={() => read()} />
      : showDrafts && result.drafts && <SavedVersions result={result} versions={result.drafts} current={() => readable() && until > performance.now()} />}
  </div>;
}

function ScheduledFollowup(props: Omit<Parameters<typeof FollowupFields>[0], "zone">) {
  const schedule = useCrmTaskSchedule(), { locale } = useLocale();
  const section = useCoreViewLifetime(props.result.resultId);
  if (!props.result.drafts) return <Alert type="warning" title={locale === "en-US" ? "Check access to your saved drafts." : "请核对本人草稿读取权限。"} />;
  const held = props.edits.draft.current, en = locale === "en-US";
  if (held && schedule.data && (held.resultId !== props.result.resultId || held.contentHash !== props.result.contentHash
    || held.timeZone !== schedule.data.timeZone)) {
    return <Alert type="warning" title={en ? "The result or time zone changed. Your unsaved edits are held separately."
      : "成果或时区已变更，已单独保留本页未保存的修改。"}
      action={<ConfirmAction tone="danger" disabled={!section.active || props.progress.busy} label={en ? "Discard edits" : "放弃修改"}
        prompt={en ? "Discard the unsaved follow-up text and schedule?" : "放弃尚未保存的跟进内容和排期？"}
        onConfirm={async () => {
          if (!section.isCurrent() || !props.current() || held !== props.edits.draft.current) throw Error("AI_SCOPE_CHANGED");
          props.edits.update();
        }} />} />;
  }
  return <QueryState loading={schedule.isPending} error={schedule.error} onRetry={() => schedule.refetch()}>
    {schedule.data && <FollowupFields {...props} key={schedule.data.timeZone} zone={schedule.data.timeZone} />}
  </QueryState>;
}
