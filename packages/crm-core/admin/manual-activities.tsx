/** 手工活动页面共用原对象权限、修订和原操作。浏览器只保存不透明操作编号，
 * 会话/对象变化卸载整页；未知结果保留原键，确认收据与重新读取分别处理。 */
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CoreAdminContribution } from "@rental-os/core-contracts";
import { Alert, Button, CorePage, CorePageActions, Form, Input, QueryState, Select, UnsavedChangesGuard,
  useCoreForm, useCorePageHost, useCoreRequest, useLocale, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { ActionButton, DataTableStatus, Drawer, Modal, FormSection, ListSection, RecordFacts, Table } from "@rental-os/platform-admin/ui";
import { isTransientRefreshError, useAdminSession } from "@rental-os/platform-admin/runtime";
import { useRecordOperation, type RecordOperation } from "./record-operation";
import { CRM_CORE_ID, CrmCustomerSchema, CrmLeadSchema, CrmIdSchema, ChangeCrmManualActivitySchema, CreateCrmManualActivitySchema,
  CrmManualActivityScopeSchema, CrmManualActivityPageSchema, CrmManualActivityHistorySchema,
  CrmManualActivityReceiptSchema, CrmManualActivityReceiptLookupSchema, type CrmManualActivity,
  type CrmManualActivityVersion, type CrmManualActivityScope, type CrmManualActivityReceipt } from "@rental-os/crm-core/contracts";
import { CrmOpportunityDetailSchema } from "@rental-os/crm-core/opportunity-contracts";
import { CrmActivityAttachments } from "./activity-attachments";
import "./crm-admin.css";

const readPermissions = [{ resource: "customer", action: "read" }, { resource: "activity", action: "read" }];
type Values = { kind: CrmManualActivity["kind"]; occurredAt: string; summary: string; participantsText?: string; reason: string };
type Draft = { action: "create" } | { action: "correct" | "revoke"; activity: CrmManualActivity };
const sameScope = (left: CrmManualActivityScope, right: CrmManualActivityScope) =>
  left.objectType === right.objectType && left.objectId === right.objectId;
function rejected(error: unknown) {
  const response = (error as { response?: { status?: number; data?: { code?: string } } })?.response;
  return response?.status === 400 && response.data?.code === "input_invalid"
    || response?.status === 403 && response.data?.code === "denied"
    || response?.status === 404 && response.data?.code === "not_found"
    || response?.status === 409 && ["revision_conflict", "state_conflict"].includes(response.data?.code ?? "");
}

export function CrmManualActivitiesPage() {
  const host = useCorePageHost(), session = useAdminSession();
  const customer = CrmIdSchema.safeParse(host.params?.customerId);
  const opportunity = CrmIdSchema.optional().safeParse(host.params?.opportunityId);
  if (!customer.success || !opportunity.success || !session.user?.id || !session.tenant?.tenantId)
    return <CorePage><p>活动主关联不可用。</p></CorePage>;
  const scope: CrmManualActivityScope = opportunity.data
    ? { objectType: "opportunity", objectId: opportunity.data } : { objectType: "customer", objectId: customer.data };
  return <ManualActivities key={JSON.stringify([host.lifetimeKey, session.tenant.tenantId, session.user.id, customer.data, scope])}
    scope={scope} customerId={customer.data} tenantId={session.tenant.tenantId} userId={session.user.id} />;
}
export function CrmLeadActivitiesPage() {
  const host = useCorePageHost(), session = useAdminSession(), lead = CrmIdSchema.safeParse(host.params?.leadId);
  if (!lead.success || !session.user?.id || !session.tenant?.tenantId) return <CorePage><p>线索活动入口不可用。</p></CorePage>;
  return <ManualActivities key={JSON.stringify([host.lifetimeKey, session.tenant.tenantId, session.user.id, "lead", lead.data])}
    scope={{ objectType: "lead", objectId: lead.data }} tenantId={session.tenant.tenantId} userId={session.user.id} />;
}

function ManualActivities({ scope, customerId, tenantId, userId }: {
  scope: CrmManualActivityScope; customerId?: string; tenantId: string; userId: string;
}) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), client = useQueryClient(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const at = (value: string) => new Date(value).toLocaleString(locale);
  const kindName = (value: CrmManualActivity["kind"]) => value === "call" ? text("电话", "Call")
    : value === "meeting" ? text("会议", "Meeting") : text("沟通", "Communication");
  const actionName = (value: CrmManualActivityVersion["action"]) => value === "created" ? text("登记", "Recorded")
    : value === "corrected" ? text("修正", "Corrected") : value === "merged" ? text("客户合并", "Customer merge") : text("撤销", "Revoked");
  const base = `/activities/manual/${scope.objectType}/${encodeURIComponent(scope.objectId)}`;
  const pageKey = [...queryKey, "manual-activities", scope.objectType, scope.objectId, customerId];
  const journalKey = JSON.stringify(["core-operation", tenantId, userId, CRM_CORE_ID, "manual-activity", scope]);
  const { journal, reload: loadJournal, clear, retain } = useRecordOperation(journalKey);
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState(false);
  const [draft, setDraft] = useState<Draft>(), [confirmed, setConfirmed] = useState<CrmManualActivityReceipt>();
  const [conflict, setConflict] = useState(false), [discard, setDiscard] = useState(false);
  const { user } = useAdminSession();
  const [before, setBefore] = useState<{ occurredAt: string; id: string }>(), [includeRevoked, setIncludeRevoked] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false), [selected, setSelected] = useState<string>(), [historyBefore, setHistoryBefore] = useState<number>();
  const [attachmentOf, setAttachmentOf] = useState<string>();
  const [form] = Form.useForm<Values>(), active = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const can = (action: string) => host.canAccess(CRM_CORE_ID, [{ resource: "activity", action }]);
  const canReadAttachments = host.canAccess(CRM_CORE_ID, [{ resource: "attachment", action: "read" }]);
  const context = useQuery({ queryKey: [...pageKey, "parent"], retry: false, gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (scope.objectType === "lead") {
        const lead = CrmLeadSchema.parse(await request(`/leads/${encodeURIComponent(scope.objectId)}`, { signal }));
        if (lead.id !== scope.objectId || lead.tenantId !== tenantId || lead.ownerId !== userId) throw Error("CRM activity lead unavailable");
        return { title: lead.name, archived: lead.archived, readOnly: lead.archived || !["new", "following"].includes(lead.state) };
      }
      if (!customerId) throw Error("CRM activity customer unavailable");
      const customer = CrmCustomerSchema.parse(await request(`/customers/${encodeURIComponent(customerId)}`, { signal }));
      if (customer.id !== customerId || customer.tenantId !== tenantId || customer.ownerId !== userId) throw Error("CRM activity parent unavailable");
      if (scope.objectType === "customer") return { title: customer.name, archived: customer.archived, readOnly: customer.archived };
      const detail = CrmOpportunityDetailSchema.parse(await request(`/customers/${encodeURIComponent(customerId)}/opportunities/records/${encodeURIComponent(scope.objectId)}`, { signal }));
      if (detail.opportunity.id !== scope.objectId || detail.opportunity.customerId !== customerId || detail.opportunity.ownerId !== userId)
        throw Error("CRM activity opportunity mismatch");
      return { title: detail.opportunity.title, archived: customer.archived, readOnly: customer.archived };
    } });
  const query = useQuery({ queryKey: [...pageKey, "list", before, includeRevoked, includeArchived], enabled: context.isSuccess, gcTime: 0,
    retry: false, refetchOnWindowFocus: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const page = CrmManualActivityPageSchema.parse(await request(`${base}/query`, {
        method: "post", data: { before, includeRevoked, includeArchived, limit: 30 }, signal }));
      if (page.rows.some(row => !sameScope(row.scope, scope))) throw Error("CRM activity scope mismatch");
      return page;
    } });
  const attachmentActivity = !context.isError && !query.isError && canReadAttachments
    ? query.data?.rows.find(row => row.id === attachmentOf) : undefined;
  const history = useQuery({ queryKey: [...pageKey, "history", selected, historyBefore], enabled: Boolean(selected) && context.isSuccess, gcTime: 0,
    retry: false, refetchOnWindowFocus: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const page = CrmManualActivityHistorySchema.parse(await request(`${base}/records/${encodeURIComponent(selected!)}/history`, {
        method: "post", data: { before: historyBefore, limit: 30 }, signal }));
      // 客户旧版本保留原ID；服务端已经核定不可变合并来源，浏览器不改写历史主关联。
      if (page.entries.some(row => row.activity.id !== selected || (scope.objectType === "customer"
        ? row.activity.scope.objectType !== "customer" : !sameScope(row.activity.scope, scope)))) throw Error("CRM activity history mismatch");
      return page;
    } });
  // 以原记录查询最新一版。列表可能正在翻页，或已过滤掉被撤销的活动。
  const conflictId = conflict && draft && draft.action !== "create" ? draft.activity.id : undefined;
  const latest = useQuery({ queryKey: [...pageKey, "conflict", conflictId], enabled: Boolean(conflictId) && context.isSuccess,
    retry: false, refetchOnWindowFocus: false, gcTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const versions = CrmManualActivityHistorySchema.parse(await request(`${base}/records/${encodeURIComponent(conflictId!)}/history`,
        { method: "post", data: { limit: 1 }, signal }));
      const record = versions.entries[0]?.activity;
      if (!record || record.id !== conflictId || !sameScope(record.scope, scope)) throw Error("CRM activity revision mismatch");
      return record;
    } });
  const withLock = async <T,>(work: () => Promise<T>) => {
    setBusy(true); setFailure(false);
    try {
      if (!navigator.locks) throw Error("CRM operation lock unavailable");
      return await navigator.locks.request(journalKey, { ifAvailable: true }, async lock => {
        if (!lock || !active.current) throw Error("CRM activity operation busy");
        return work();
      });
    } catch (error) {
      if (active.current) {
        setFailure(true);
        const status = (error as { response?: { status?: number } } | null)?.response?.status;
        if (status === 403 || status === 404) {
          // 客户交接会同时改变活动、附件和历史的可见范围。先撤下原内容，再按当前身份读取。
          clearEditor();
          await client.resetQueries({ queryKey: pageKey });
        }
      }
      throw error;
    }
    finally { if (active.current) setBusy(false); }
  };
  const confirm = async (receipt: CrmManualActivityReceipt, reference: RecordOperation) => {
    if (receipt.operationId !== reference.operationId || !sameScope(receipt.scope, scope)) throw Error("CRM activity receipt mismatch");
    if (!active.current) return receipt;
    const submittedHere = clear(reference);
    // 操作号跨标签共享，草稿属于本窗口。核对另一窗口的收据不能关闭当前编辑器。
    if (draft && !submittedHere) {
      await client.invalidateQueries({ queryKey: pageKey });
      return receipt;
    }
    setConfirmed(receipt); setDraft(undefined);
    setBefore(undefined); setSelected(receipt.id); setHistoryBefore(undefined);
    await client.invalidateQueries({ queryKey: pageKey });
    return receipt;
  };
  const save = (values: Values) => withLock(async () => {
    const original = loadJournal();
    if (original.blocked || original.pending || conflict || !draft || !context.isSuccess || context.data.readOnly) throw Error("CRM activity cannot be dispatched");
    const reference = { operationId: crypto.randomUUID() };
    const command = draft.action === "create" ? CreateCrmManualActivitySchema.parse({ operationId: reference.operationId,
      kind: values.kind, occurredAt: new Date(values.occurredAt).toISOString(), summary: values.summary,
      participants: (values.participantsText ?? "").split(/[,，、\n]/).map(value => value.trim()).filter(Boolean) })
      : ChangeCrmManualActivitySchema.parse({ operationId: reference.operationId, action: draft.action,
        expectedRevision: draft.activity.revision, reason: values.reason, ...(draft.action === "correct" ? { summary: values.summary } : {}) });
    const url = draft.action === "create" ? base : `${base}/records/${encodeURIComponent(draft.activity.id)}/change`;
    retain(reference);
    setConfirmed(undefined);
    let result: CrmManualActivityReceipt;
    try {
      result = CrmManualActivityReceiptSchema.parse(await request(url, { method: "post", data: command, retryAuthentication: false }));
      if (result.action !== (draft.action === "create" ? "created" : draft.action === "correct" ? "corrected" : "revoked")
        || draft.action !== "create" && result.id !== draft.activity.id) throw Error("CRM activity result mismatch");
    } catch (error) {
      if (rejected(error) && active.current) {
        clear(reference);
        const status = (error as { response?: { status?: number } }).response?.status;
        if (status === 409 && draft.action !== "create") setConflict(true);
      }
      throw error;
    }
    // 收据核对之后才清除引用；刷新失败只影响读取，不再派发活动。
    return confirm(result, reference);
  });
  const disabled = busy || journal.blocked || Boolean(journal.pending) || context.isError || context.isFetching || query.isError || !context.data;
  const editor = useCoreForm({ form, onSave: save, permissions: [{ resource: "activity", action: draft?.action === "create" ? "create" : "update" }], disabled: disabled || conflict || context.data?.readOnly });
  useEffect(() => {
    // 保存钩子先核对原表单快照，再清理已经关闭的编辑区，避免把重置误报为未保存输入。
    if (confirmed && !draft && !editor.busy) { form.resetFields(); editor.markClean(); }
  }, [confirmed, draft, editor.busy, form]);
  const reconcile = () => withLock(async () => {
    const reference = loadJournal().pending;
    if (!reference || reference.operationId !== journal.pending?.operationId) throw Error("CRM original activity reference unavailable");
    const result = CrmManualActivityReceiptLookupSchema.parse(await request(`${base}/operations/${encodeURIComponent(reference.operationId)}`, { retryAuthentication: false }));
    if (result.status !== "recorded") {
      if (active.current) await context.refetch();
      throw Error("CRM original activity result unavailable");
    }
    return confirm(result.receipt, reference);
  });
  const begin = (value: Draft) => {
    setConflict(false); setDiscard(false);
    form.resetFields(); setConfirmed(undefined); setFailure(false); setDraft(value);
    form.setFieldsValue(value.action === "create" ? { kind: "communication", summary: "", occurredAt: "", participantsText: "", reason: "" }
      : { summary: value.activity.summary, reason: "" });
    editor.markClean();
  };
  const clearEditor = () => {
    setDraft(undefined); setConflict(false); setDiscard(false);
    form.resetFields(); editor.markClean();
  };
  const cancel = () => {
    if (busy || editor.busy) return;
    clearEditor(); setFailure(false);
  };
  const detailDenied = [history.error, latest.error].some(error => error && !isTransientRefreshError(error));
  const restricted = detailDenied || [context.error, query.error].some(error => error && !isTransientRefreshError(error));
  useLayoutEffect(() => {
    if (!restricted && !context.isPending) return;
    setSelected(undefined); setHistoryBefore(undefined); setAttachmentOf(undefined); setConfirmed(undefined);
    if (draft) clearEditor();
    if (detailDenied && context.isSuccess) {
      // 历史或冲突读取被拒时，交接可能已撤销父对象读权。撤下旧列表，按当前归属重新取数。
      void client.resetQueries({ queryKey: [...pageKey, "parent"], exact: true });
      void client.resetQueries({ queryKey: [...pageKey, "list"] });
    }
  }, [restricted, detailDenied, context.isPending]);
  const close = () => {
    if (busy || editor.busy) return;
    if (editor.dirty) setDiscard(true);
    else cancel();
  };
  const useCurrentRevision = () => {
    if (!draft || draft.action === "create" || !latest.isSuccess || latest.isFetching || latest.data.revoked
      || latest.data.revision <= draft.activity.revision || disabled || !can("update") || context.data?.readOnly) return;
    setDraft({ ...draft, activity: latest.data });
    setConflict(false); setFailure(false);
  };
  const reload = async () => {
    loadJournal();
    if (!(await context.refetch()).isSuccess) return;
    await query.refetch();
    if (selected) await history.refetch();
  };
  const actions: CoreAdminPageAction<Values>[] = [{ id: "back", kind: "navigate", label: text("返回对象", "Back to record"),
    to: { coreId: CRM_CORE_ID, pageId: scope.objectType === "lead" ? "lead-detail" : scope.objectType === "customer" ? "customer-detail" : "customer-opportunity",
      params: scope.objectType === "lead" ? { leadId: scope.objectId }
        : { customerId: customerId!, ...(scope.objectType === "opportunity" ? { opportunityId: scope.objectId } : {}) } } },
    { id: "reload", kind: "command", intent: "review", label: text("重新读取", "Reload"), disabled: busy || editor.busy || Boolean(draft), execute: reload }];
  if (journal.pending) actions.push({ id: "reconcile", kind: "command", slot: draft ? "content:editor" : "actions", intent: "review", emphasis: "primary",
    label: text("核对原操作", "Read original operation"), disabled: busy, execute: reconcile });
  else if (draft) {
    actions.push({ id: "cancel", kind: "command", slot: "content:editor", intent: "review", label: text("取消编辑", "Cancel editing"),
      disabled: busy || editor.busy, execute: async () => close() });
    actions.push({ id: "save", kind: "save", slot: "content:editor", emphasis: "primary", label: draft.action === "create" ? text("登记活动", "Record activity")
      : draft.action === "correct" ? text("保存修正", "Save correction") : text("确认撤销", "Confirm revocation"), form, onSave: editor.submit,
      disabled: disabled || conflict || context.data?.readOnly || editor.busy });
  } else if (can("create")) actions.push({ id: "create", kind: "command", intent: "review", emphasis: "primary",
    label: text("记录活动", "Record activity"), disabled: disabled || context.data?.readOnly, execute: async () => begin({ action: "create" }) });
  const feedback = <>
    {journal.blocked && <Alert type="error" title={text("无法保存原操作编号，已暂停提交", "Operation reference storage is unavailable. Submission is paused.")} />}
    {journal.pending && <Alert type="warning" title={text("活动结果待核对", "Activity result needs confirmation")} description={journal.pending.operationId} />}
    {failure && !conflict && <Alert type="warning" title={text("操作未确认，请检查输入、权限或核对原操作", "Check input, access or the original operation")} />}
  </>;
  return <Form form={form} layout="vertical" {...editor.formProps}>
    <UnsavedChangesGuard dirty={editor.dirty || Boolean(journal.pending)} busy={busy || editor.busy} />
    <CorePage<Values> summary={!restricted && !context.error && !context.isFetching ? context.data?.title : undefined} actions={actions}>
      {!draft && feedback}
      {confirmed && <Alert type="success" title={`${actionName(confirmed.action)}${text("已确认", " confirmed")}`} />}
      <QueryState loading={context.isPending || detailDenied} error={context.error} onRetry={reload}>
        {context.data?.archived && <Alert type="info" title={text("客户已归档，仅可读取历史活动", "The customer is archived; activities are read-only")} />}
        {scope.objectType === "lead" && context.data?.readOnly && !context.data.archived &&
          <Alert type="info" title={text("线索已无效或转化，仅可读取原活动及附件", "This lead is invalid or converted; its activities and attachments are read-only")} />}
        <div className="crm-uxd-stack">
          <div className="crm-uxd-toolbar">
            <Select<"active" | "all"> aria-label={text("活动状态", "Activity status")} value={includeRevoked ? "all" : "active"} disabled={busy || Boolean(draft)}
              options={[{ value: "active", label: text("有效活动", "Active activities") }, { value: "all", label: text("包含撤销活动", "Include revoked activities") }]}
              onChange={value => { setIncludeRevoked(value === "all"); setBefore(undefined); }} />
            {context.data?.archived && <Button disabled={busy || Boolean(draft) || includeArchived} onClick={() => { setIncludeArchived(true); setBefore(undefined); }}>
              {text("读取归档历史", "Read archived history")}</Button>}
          </div>
          <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch()}>
            <ListSection title={text("活动记录", "Activities")}><Table<CrmManualActivity> rowKey="id" size="small" scroll={{ x: "max-content" }} dataSource={query.data?.rows ?? []} pagination={false} columns={[
              { title: text("类型", "Type"), render: (_, row) => kindName(row.kind) },
              { title: text("发生时间", "Occurred"), render: (_, row) => at(row.occurredAt) },
              { title: text("沟通摘要", "Summary"), dataIndex: "summary" },
              { title: text("参与者", "Participants"), render: (_, row) => row.participants.join("、") || "—" },
              { title: text("状态", "Status"), render: (_, row) => <DataTableStatus variant="soft" tone={row.revoked ? "neutral" : "success"}>{row.revoked ? text("已撤销", "Revoked") : text("有效", "Active")}</DataTableStatus> },
              { title: text("操作", "Actions"), render: (_, row) => <span className="crm-uxd-row-actions">
                <Button type="link" size="small" style={{ paddingInline: 0 }} disabled={busy || Boolean(draft)} onClick={() => { setSelected(row.id); setHistoryBefore(undefined); }}>{text("版本历史", "History")}</Button>
                {canReadAttachments && <Button type="link" size="small" style={{ paddingInline: 0 }} disabled={busy || Boolean(draft) || query.isFetching}
                  onClick={() => setAttachmentOf(row.id)}>{text("附件", "Attachments")}</Button>}
                {!row.revoked && !context.data?.readOnly && can("update") && <>
                  <Button type="link" size="small" style={{ paddingInline: 0 }} disabled={disabled || Boolean(draft) || query.isFetching} onClick={() => begin({ action: "correct", activity: row })}>{text("修正摘要", "Correct summary")}</Button>
                  <Button type="link" danger size="small" style={{ paddingInline: 0 }} disabled={disabled || Boolean(draft) || query.isFetching} onClick={() => begin({ action: "revoke", activity: row })}>{text("撤销", "Revoke")}</Button>
                </>}
              </span> }
            ]} /></ListSection>
            {(before || query.data?.next) && <div className="crm-uxd-pager">
              {before && <Button disabled={busy || Boolean(draft)} onClick={() => setBefore(undefined)}>{text("第一页", "First page")}</Button>}
              {query.data?.next && <Button disabled={busy || Boolean(draft)} onClick={() => setBefore(query.data?.next)}>{text("更早活动", "Earlier activities")}</Button>}
            </div>}
          </QueryState>
        </div>
      </QueryState>
      {!restricted && attachmentActivity && !draft && <CrmActivityAttachments key={attachmentActivity.id} activityId={attachmentActivity.id}
        tenantId={tenantId} userId={userId} readOnly={Boolean(attachmentActivity.revoked || context.data?.readOnly)}
        close={() => setAttachmentOf(undefined)} />}
      <Drawer open={Boolean(draft) && !restricted} size={640} destroyOnHidden onClose={close} keyboard={!discard} maskClosable={!discard}
        title={draft?.action === "correct" ? text("修正活动摘要", "Correct summary") : draft?.action === "revoke" ? text("撤销活动", "Revoke activity") : text("登记已发生的活动", "Record an activity")}
        headerDescription={context.isSuccess ? context.data.title : undefined}
        footer={<div className="crm-uxd-row-actions"><CorePageActions slot="content:editor" /></div>}>
        {draft && !restricted && <div className="crm-uxd-stack">
          {feedback}
          {(context.isError || query.isError || context.data?.readOnly) && <Alert type="warning" title={text("原对象暂不可编辑，请重新读取", "Refresh the record to check access")}
            action={<ActionButton label={text("重新读取", "Reload")} disabled={busy || editor.busy || context.isFetching} onAction={reload} />} />}
          {conflict && draft.action !== "create" && <>
            <Alert type="warning" title={text("活动已经变化，请核对最新版本", "The activity changed. Review the current version.")}
              description={text("已保留你的输入，核对后需再次确认保存。", "Your edits are preserved. Review them before saving again.")} />
            <QueryState loading={latest.isPending} error={latest.error} onRetry={() => latest.refetch()}>
              {latest.isSuccess && <div className="crm-followup-item">
                <strong>{text("最新记录", "Latest record")} · v{latest.data.revision}</strong>
                <p>{latest.data.summary}</p>
                {latest.data.revoked ? <span>{text("已撤销，无法再次修改", "Revoked. No further changes are available.")}</span>
                  : latest.data.revision > draft.activity.revision && <Button disabled={disabled || latest.isFetching || !can("update") || context.data?.readOnly}
                    onClick={useCurrentRevision}>{text("基于此版本继续编辑", "Continue with this version")}</Button>}
                <ActionButton label={text("重新核对", "Check again")} disabled={latest.isFetching} onAction={() => latest.refetch({ throwOnError: true })} />
              </div>}
            </QueryState>
          </>}
          {draft.action !== "create" && <RecordFacts items={[
            { key: "revision", label: text("原版本", "Original revision"), value: `v${draft.activity.revision}` },
            { key: "summary", label: text("原摘要", "Original summary"), value: draft.activity.summary }
          ]} />}
          <div className="crm-uxd-form-grid">
            {draft.action === "create" && <>
              <Form.Item name="kind" label={text("活动类型", "Type")} rules={[{ required: true }]}><Select disabled={disabled || editor.busy}
                options={["call", "meeting", "communication"].map(value => ({ value, label: kindName(value as CrmManualActivity["kind"]) }))} /></Form.Item>
              <Form.Item name="occurredAt" label={text("发生时间 · 本机时区", "Occurred at (your local time)")} rules={[{ required: true },
                { validator: async (_, value: string) => { const time = new Date(value); if (!Number.isFinite(time.valueOf()) || time > new Date()) throw Error(text("请输入已发生的时间", "Enter a time in the past")); } }]}>
                <Input type="datetime-local" disabled={disabled || editor.busy} /></Form.Item>
              <Form.Item className="crm-uxd-form-full" name="participantsText" label={text("参与者（逗号分隔）", "Participants (comma-separated)")}><Input maxLength={2420} disabled={disabled || editor.busy} /></Form.Item>
            </>}
            {draft.action !== "revoke" && <Form.Item className="crm-uxd-form-full" name="summary" label={text("沟通摘要", "Summary")} rules={[{ required: true, whitespace: true, max: 1000 }]}>
              <Input.TextArea rows={3} maxLength={1000} disabled={disabled || editor.busy} /></Form.Item>}
            {draft.action !== "create" && <Form.Item className="crm-uxd-form-full" name="reason" label={text("修改原因", "Reason")} rules={[{ required: true, whitespace: true, max: 240 }]}>
              <Input maxLength={240} disabled={disabled || editor.busy} /></Form.Item>}
          </div>
          {draft.action === "create" && <p className="crm-uxd-note">{text("这条记录不会自动完成今天的跟进待办。", "Recording an activity does not automatically complete pending follow-up tasks.")}</p>}
          {draft.action === "create" && context.isSuccess && <RecordFacts items={[
            { key: "parent", label: text("关联对象", "Related record"), value: context.data.title },
            { key: "author", label: text("记录人", "Recorded by"), value: user?.displayName || user?.account || "—" }
          ]} />}
        </div>}
      </Drawer>
      <Modal open={discard} title={text("放弃未保存的修改？", "Discard unsaved changes?")} okText={text("放弃并关闭", "Discard and close")}
        cancelText={text("继续编辑", "Keep editing")} onCancel={() => setDiscard(false)} onOk={cancel}>
        {journal.pending ? text("操作编号将保留，仍可核对原结果。", "The operation reference will be kept for reconciliation.")
          : text("关闭后将清除本次未保存的输入。", "Closing will discard your unsaved edits.")}
      </Modal>
      {selected && context.isSuccess && query.isSuccess && <QueryState loading={history.isPending} error={history.error} onRetry={() => history.refetch()}>
        <ListSection title={text("版本历史", "Version history")}><Table<CrmManualActivityVersion> rowKey={row => String(row.activity.revision)} dataSource={history.data?.entries ?? []} scroll={{ x: "max-content" }} pagination={false} columns={[
          { title: text("版本", "Revision"), render: (_, row) => row.activity.revision },
          { title: text("变动", "Change"), render: (_, row) => actionName(row.action) },
          { title: text("摘要", "Summary"), render: (_, row) => row.activity.summary },
          { title: text("原因", "Reason"), dataIndex: "reason" },
          { title: text("登记时间", "Recorded at"), render: (_, row) => at(row.at) },
          { title: text("记录人", "Recorded by"), dataIndex: "actorId" }
        ]} /></ListSection>
        {history.data?.entries[0] && <RecordFacts items={[
          { key: "occurred", label: text("活动发生时间", "Activity occurred"), value: at(history.data.entries[0].activity.occurredAt) },
          { key: "recorded", label: text("首次登记时间", "First recorded"), value: at(history.data.entries[0].activity.recordedAt) }
        ]} />}
        {historyBefore && <Button disabled={busy || Boolean(draft)} onClick={() => setHistoryBefore(undefined)}>{text("最新版本", "Latest versions")}</Button>}
        {history.data?.next && <Button disabled={busy || Boolean(draft)} onClick={() => setHistoryBefore(history.data?.next)}>{text("更早版本", "Earlier versions")}</Button>}
      </QueryState>}
    </CorePage>
  </Form>;
}

export function crmManualActivityPages(): CoreAdminContribution<ComponentType>["pages"] {
  return [{ id: "customer-activities", path: "/customers/:customerId/activities", title: { default: "客户活动", translations: { "en-US": "Customer activities" } },
    permissions: readPermissions, component: CrmManualActivitiesPage },
  { id: "opportunity-activities", path: "/customers/:customerId/opportunities/:opportunityId/activities", title: { default: "商机活动", translations: { "en-US": "Opportunity activities" } },
    permissions: [...readPermissions, { resource: "opportunity", action: "read" }], component: CrmManualActivitiesPage },
  { id: "lead-activities", path: "/leads/:leadId/activities", title: { default: "线索活动", translations: { "en-US": "Lead activities" } },
    permissions: [{ resource: "lead", action: "read" }, { resource: "activity", action: "read" }], component: CrmLeadActivitiesPage }];
}
