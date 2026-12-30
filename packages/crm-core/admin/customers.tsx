/** 本人客户列表与编辑贡献。浏览器仅保存原操作引用，未知结果先核对，业务范围由服务端裁定。 */
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation, type CoreAdminContribution } from "@rental-os/core-contracts";
import { Alert, Button, CoreAgentReference, CoreList, CorePage, CorePageActions, DataTableText, Form, Input, QueryState, Select, UnsavedChangesGuard,
  useCoreForm, useCorePageHost, useCoreRequest, useLocale, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { DataTableStatus, FormSection, Modal, RecordFacts, useCompactList, type DataTableStatusTone } from "@rental-os/platform-admin/ui";
import "./crm-admin.css";
import { isTransientRefreshError, useAdminSession } from "@rental-os/platform-admin/runtime";
import { CrmExportPreparation, crmExportPermissions, useCrmExportAccess } from "./exports";
import { CustomerMatters, CrmCustomerMatterPage } from "./customer-matters";
import { CustomerFulfilment, CrmMatterFulfilmentPage } from "./customer-fulfilment";
import { useRecordOperation, type RecordOperation } from "./record-operation";
import { contactPointPermissions } from "./contact-points";
import { customerAccessPermissions } from "./customer-access";
import { crmOpportunityPagePermissions } from "./opportunities";
import { crmCustomerHandoffPermissions } from "./customer-handoff";
import { crmCustomerMergePermissions } from "./customer-merge";
import { CRM_CORE_ID, CreateCrmCustomerSchema, CrmCustomerOptionsSchema, CrmCustomerPageSchema,
  CrmCustomerReceiptLookupSchema, CrmCustomerReceiptSchema, CrmCustomerSchema,
  CrmCustomerTaskPageSchema, CrmManualActivityPageSchema,
  UpdateCrmCustomerSchema, type CrmCustomer, type CrmCustomerReceipt } from "@rental-os/crm-core/contracts";
import { CrmOpportunityListSchema } from "@rental-os/crm-core/opportunity-contracts";

const permissions = (action: string) => [{ resource: "customer", action }];
const page = (pageId: string, customerId?: string) => ({ coreId: CRM_CORE_ID, pageId, ...(customerId ? { params: { customerId } } : {}) });
const lifecycleNames = { prospect: ["潜在客户", "Prospect"], customer: ["成交客户", "Customer"], inactive: ["暂不经营", "Inactive"] } as const;
const lifecycleTones: Record<CrmCustomer["lifecycle"], DataTableStatusTone> = {
  customer: "success",
  prospect: "info",
  inactive: "neutral",
};
const customerAvatarTones = [undefined, "violet", "jade", "success", "warning"] as const;
function customerAvatarTone(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return customerAvatarTones[hash % customerAvatarTones.length];
}
function useText() { const { locale } = useLocale(); return (zh: string, en: string) => locale === "en-US" ? en : zh; }
function useNavigation() {
  const host = useCorePageHost();
  return (customerId: string) => {
    const target = host.pages.get(corePageKey(CRM_CORE_ID, "customer-detail"));
    if (!target || !host.canAccess(CRM_CORE_ID, target.definition.permissions)) throw new Error("CRM customer page unavailable");
    host.navigate(resolveCorePageLocation(host.pages, page("customer-detail", customerId)));
  };
}

function CustomerReference({ customer, compact }: { customer: CrmCustomer; compact?: boolean }) {
  const text = useText();
  if (customer.archived || customer.mergedIntoId) return null;
  // 姓名、联系信息、备注和未保存表单均不随草稿带出。客户由本人在原读口重新选择。
  return <CoreAgentReference kind="record" resourceType="customer" id={customer.id} revision={customer.revision}
    compact={compact} label={text("客户", "Customer") + " · " + customer.id} facts={[
      { label: text("类型", "Type"), value: customer.kind === "person" ? text("个人", "Person") : text("企业", "Organization") },
      { label: text("经营阶段", "Lifecycle"), value: text(lifecycleNames[customer.lifecycle][0], lifecycleNames[customer.lifecycle][1]) },
    ]} />;
}

export function CrmCustomersPage() {
  const { request, queryKey } = useCoreRequest(), text = useText(), navigate = useNavigation();
  const { compact, toggle } = useCompactList();
  const canExport = useCrmExportAccess(), [exporting, setExporting] = useState(false);
  const [offset, setOffset] = useState(0), [limit, setLimit] = useState(30), [search, setSearch] = useState("");
  const [kind, setKind] = useState<"organization" | "person">();
  const [includeArchived, setIncludeArchived] = useState(false);
  const key = [...queryKey, "customers", offset, limit, search.trim(), kind, includeArchived];
  const query = useQuery({ queryKey: key, queryFn: async ({ signal }) => CrmCustomerPageSchema.parse(await request("/customers/query", {
    method: "post", data: { offset, limit, search: search.trim() || undefined, kind, ...(includeArchived ? { includeArchived: true } : {}) }, signal, retryAuthentication: false
  })), retry: false, meta: { liveRefresh: false } });
  const identity = (row: CrmCustomer) => <div className="crm-customer-identity">
    <span className="uxd-symbol" data-shape="circle" data-tone={row.archived ? "neutral" : customerAvatarTone(row.name || row.id)} aria-hidden="true">
      {(row.name || "?").slice(0, 1)}
    </span>
    <DataTableText primary={row.name} secondary={row.archived ? text("已归档", "Archived") : row.region || undefined} />
    {query.isSuccess && !query.isFetching && <CustomerReference customer={row} compact />}
  </div>;
  const stage = (value: CrmCustomer["lifecycle"]) => <DataTableStatus variant="soft" tone={lifecycleTones[value]}>
    {text(lifecycleNames[value][0], lifecycleNames[value][1])}
  </DataTableStatus>;
  const details = (row: CrmCustomer) => <Button type="link" style={{ paddingInline: 0 }} onClick={() => navigate(row.id)}>{text("查看详情", "View")}</Button>;
  return <CorePage summary={text("当前获权的客户", "Customers you can access")} actions={[
    { id: "create", kind: "navigate", label: text("新建客户", "Create customer"), emphasis: "primary", permissions: permissions("create"), to: page("customer-create") },
    { id: "imports", kind: "navigate", label: text("导入批次", "Import batches"), permissions: [{ resource: "data", action: "import" }], to: page("imports") },
    ...(canExport ? [{ id: "export", kind: "open" as const, label: text("导出当前筛选", "Export applied filter"), permissions: crmExportPermissions,
      disabled: query.isFetching || Boolean(query.error), open: () => setExporting(true) }] : [])
  ]}>
    {exporting && canExport && query.data && !query.error && !query.isFetching && <CrmExportPreparation recordType="customer"
      filters={{ search: search.trim() || undefined, kind, includeArchived }} close={() => setExporting(false)} />}
    <CoreList<CrmCustomer> query={query} queryKey={key} rowKey="id"
      toolbarAction={toggle} compactRow={compact ? row => <div className="crm-customer-compact">
        {identity(row)}
        <div className="crm-followup-head">
          {stage(row.lifecycle)}
          <span className="crm-uxd-note">{[row.kind === "person" ? text("个人", "Person") : text("企业", "Organization"), row.industry].filter(Boolean).join(" · ")}</span>
          {details(row)}
        </div>
      </div> : undefined}
      pagination={{ offset, limit, onChange: (next, size) => { setOffset(next); setLimit(size); } }}
      controls={<><Input aria-label={text("客户名称", "Customer name")} placeholder={text("搜索客户名称", "Search customer name")}
        allowClear maxLength={160} value={search} onChange={event => { setSearch(event.target.value); setOffset(0); }} />
        <Select aria-label={text("客户类型", "Customer type")} placeholder={text("全部类型", "All types")} allowClear value={kind}
          options={[{ value: "organization", label: text("企业", "Organization") }, { value: "person", label: text("个人", "Person") }]}
          onChange={value => { setKind(value); setOffset(0); }} />
        <Select<"current" | "history"> value={includeArchived ? "history" : "current"} aria-label={text("归档范围", "Archive scope")}
          options={[{ value: "current", label: text("经营中客户", "Active customers") }, { value: "history", label: text("包含归档客户", "Include archived customers") }]}
          onChange={value => { setIncludeArchived(value === "history"); setOffset(0); }} /></>}
      columns={[
        { title: text("客户名称", "Customer"), key: "name", minWidth: 226, render: (_, row) => identity(row) },
        { title: text("类型", "Type"), dataIndex: "kind", render: value => value === "person" ? text("个人", "Person") : text("企业", "Organization") },
        { title: text("经营阶段", "Lifecycle"), dataIndex: "lifecycle", render: stage },
        { title: text("行业", "Industry"), dataIndex: "industry", render: value => value || "—" },
        { title: text("标签", "Tags"), dataIndex: "tags", render: (value: string[]) => value.length ? value.join("、") : "—" },
        { title: text("操作", "Actions"), key: "actions", render: (_, row) => details(row) }
      ]} />
  </CorePage>;
}

type Values = { name: string; kind: "organization" | "person"; sourceId: string; lifecycle: CrmCustomer["lifecycle"]; region: string; industry: string; tagsText: string };
function customerValues(customer: CrmCustomer): Values {
  return { name: customer.name, kind: customer.kind, sourceId: customer.sourceId, lifecycle: customer.lifecycle,
    region: customer.region ?? "", industry: customer.industry ?? "", tagsText: customer.tags.join("、") };
}

// 未编辑的字段沿用新资料。双方都改过的字段只在经办人看过差异、明确保留草稿后带入。
function compareCustomer(base: CrmCustomer, current: CrmCustomer, draft: Values) {
  const before = customerValues(base), latest = customerValues(current);
  const fields = ["name", "sourceId", "lifecycle", "region", "industry", "tagsText"] as const;
  const changes = fields.filter(field => before[field] !== latest[field]);
  const merged = { ...latest };
  for (const field of fields) {
    if (draft[field] !== before[field]) Object.assign(merged, { [field]: draft[field] });
  }
  return { latest, merged, changes, revision: current.revision };
}

function rejected(error: unknown) {
  const response = (error as { response?: { status?: number; data?: { code?: string } } })?.response;
  return response?.status === 400 && response.data?.code === "input_invalid"
    || response?.status === 403 && response.data?.code === "denied"
    || response?.status === 404 && response.data?.code === "not_found"
    || response?.status === 409 && ["revision_conflict", "state_conflict", "not_initialized"].includes(response.data?.code ?? "");
}
export function CrmCustomerEditorPage() {
  const host = useCorePageHost(), { tenant, user } = useAdminSession(), text = useText();
  if (!tenant?.tenantId || !user?.id) return <CorePage><Alert type="error" title={text("当前身份不可用", "Current identity is unavailable")} /></CorePage>;
  return <CustomerEditor key={JSON.stringify([host.lifetimeKey, host.params?.customerId, tenant.tenantId, user.id])}
    customerId={host.params?.customerId} tenantId={tenant.tenantId} userId={user.id} />;
}

// 只在本人的有效客户档案内装载小结，各区沿用原页面的权限和读取合同。
function CustomerFollowUp({ customer, userId }: { customer: CrmCustomer; userId: string }) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), text = useText(), { locale } = useLocale();
  const read = (resource: string) => host.canAccess(CRM_CORE_ID, [...permissions("read"), { resource, action: "read" }]);
  const tasksAllowed = read("task"), activitiesAllowed = read("activity");
  const id = encodeURIComponent(customer.id);
  const key = [...queryKey, "customer-follow-up", customer.id, customer.revision, userId];
  const task = useQuery({ queryKey: [...key, "next"], enabled: tasksAllowed, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      const page = CrmCustomerTaskPageSchema.parse(await request(`/customers/${id}/tasks/query`, {
        method: "post", data: { state: "pending", limit: 1 }, signal }));
      const first = page.rows[0];
      if (first && (first.customerId !== customer.id || first.assigneeId !== userId || first.state !== "pending"))
        throw Error("CRM task summary scope mismatch");
      return first ?? null;
    } });
  const activities = useQuery({ queryKey: [...key, "recent"], enabled: activitiesAllowed, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      const page = CrmManualActivityPageSchema.parse(await request(`/activities/manual/customer/${id}/query`, {
        method: "post", data: { includeRevoked: false, limit: 3 }, signal }));
      if (page.rows.some(row => row.scope.objectType !== "customer" || row.scope.objectId !== customer.id || row.revoked))
        throw Error("CRM activity summary scope mismatch");
      return page.rows;
    } });
  const time = (value: string) => <time dateTime={value}>{new Date(value).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}</time>;
  const kinds = { call: text("电话沟通", "Call"), meeting: text("会议", "Meeting"), communication: text("沟通", "Communication") };
  return <>
    {tasksAllowed && <section className="crm-uxd-card">
      <div className="crm-followup-head"><h3 className="crm-uxd-card-title">{text("下一步行动", "Next action")}</h3><CorePageActions slot="content:tasks" /></div>
      <QueryState loading={task.isPending} error={task.error} onRetry={() => task.refetch()}>
        {task.data ? <div className="crm-followup-item">
          <div className="crm-followup-head"><strong>{task.data.title}</strong>
            <DataTableStatus variant="soft" tone="warning">{text("待跟进", "Pending")}</DataTableStatus></div>
          {time(task.data.dueAt)}
        </div> : <p className="crm-uxd-note">{text("暂无待跟进事项", "No pending tasks")}</p>}
      </QueryState>
    </section>}
    {activitiesAllowed && <section className="crm-uxd-card">
      <div className="crm-followup-head"><h3 className="crm-uxd-card-title">{text("近期跟进", "Recent activities")}</h3><CorePageActions slot="content:activities" /></div>
      <QueryState loading={activities.isPending} error={activities.error} onRetry={() => activities.refetch()}>
        {activities.data?.length ? activities.data.map(row => <div key={row.id} className="crm-followup-item">
          <div className="crm-followup-head"><strong>{kinds[row.kind]}{row.participants.length ? ` · ${row.participants.join("、")}` : ""}</strong>{time(row.occurredAt)}</div>
          <p>{row.summary}</p>
        </div>) : <p className="crm-uxd-note">{text("暂无活动记录", "No activities yet")}</p>}
      </QueryState>
    </section>}
  </>;
}

function CustomerOpportunities({ customer, userId }: { customer: CrmCustomer; userId: string }) {
  const { request, queryKey } = useCoreRequest(), text = useText();
  const list = useQuery({ queryKey: [...queryKey, "customer-opportunities", customer.id, customer.revision, userId], retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      const page = CrmOpportunityListSchema.parse(await request(`/customers/${encodeURIComponent(customer.id)}/opportunities/query`, {
        method: "post", data: { limit: 20 }, signal }));
      if (page.customerArchived || page.rows.some(row => row.customerId !== customer.id || row.ownerId !== userId))
        throw Error("CRM opportunity summary scope mismatch");
      const open = page.rows.filter(row => row.status === "open");
      return { rows: open.slice(0, 3), more: Boolean(page.next) || open.length > 3 };
    } });
  return <section className="crm-uxd-card">
    <div className="crm-followup-head"><h3 className="crm-uxd-card-title">{text("进行中的商机", "Open opportunities")}</h3><CorePageActions slot="content:opportunities" /></div>
    <QueryState loading={list.isPending} error={list.error} onRetry={() => list.refetch()}>
      {list.data?.rows.map(row => <div key={row.id} className="crm-followup-item">
        <strong>{row.title}</strong>
        {row.expectedCloseDate && <span>{text("预计成交", "Expected close")} · {row.expectedCloseDate}</span>}
      </div>)}
      {list.data?.more ? <p className="crm-uxd-note">{text("更多记录请查看商机列表", "Open the list for more opportunities")}</p>
        : !list.data?.rows.length && <p className="crm-uxd-note">{text("暂无进行中的商机", "No open opportunities")}</p>}
    </QueryState>
  </section>;
}

function CustomerEditor({ customerId, tenantId, userId }: { customerId?: string; tenantId: string; userId: string }) {
  const { request, queryKey } = useCoreRequest(), host = useCorePageHost(), client = useQueryClient(), text = useText(), navigate = useNavigation();
  const [form] = Form.useForm<Values>(), active = useRef(false);
  const [base, setBase] = useState<CrmCustomer>();
  const [comparison, setComparison] = useState<ReturnType<typeof compareCustomer>>();
  const journalKey = JSON.stringify(["core-operation", tenantId, userId, CRM_CORE_ID, "customer", customerId ?? "create"]);
  const { journal, reload: loadJournal, clear, retain } = useRecordOperation(journalKey);
  const [reconciling, setReconciling] = useState(false), [receipt, setReceipt] = useState<CrmCustomerReceipt>();
  const [failure, setFailure] = useState(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const recordKey = [...queryKey, "customer", customerId];
  const query = useQuery({ queryKey: recordKey, enabled: Boolean(customerId), gcTime: 0, queryFn: async ({ signal }) => {
    const value = CrmCustomerSchema.parse(await request(`/customers/${encodeURIComponent(customerId!)}`, { signal }));
    if (value.tenantId !== tenantId || value.mergedIntoId) throw new Error("CRM customer scope mismatch");
    return value;
  }, retry: false, refetchOnWindowFocus: false, meta: { liveRefresh: false } });
  const options = useQuery({ queryKey: [...queryKey, "customer-options"], queryFn: async ({ signal }) =>
    CrmCustomerOptionsSchema.parse(await request("/customer-options", { signal })), retry: false, meta: { liveRefresh: false } });
  const redirected = Boolean(customerId && query.data && query.data.id !== customerId);
  const own = !redirected && !query.error && query.data?.ownerId === userId;
  const canSave = (!customerId || own) && host.canAccess(CRM_CORE_ID, permissions(customerId ? "update" : "create"));
  const changed = Boolean(own && base && query.data && base.revision !== query.data.revision);
  const blocked = !canSave || journal.blocked || Boolean(journal.pending) || reconciling || Boolean(receipt && !customerId)
    || options.isPending || options.isFetching || Boolean(options.error) || Boolean(customerId && (query.isPending || query.isFetching || query.error || !query.data || query.data.archived));
  const resetRecord = () => {
    setBase(undefined); setComparison(undefined);
    setReceipt(undefined);
    form.resetFields(); editor.markClean();
  };
  const handleFailure = async (error: unknown) => {
    if (!active.current) return;
    setFailure(true);
    const response = (error as { response?: { status?: number; data?: { code?: string } } } | null)?.response;
    const status = response?.status;
    if (customerId && status === 409 && ["revision_conflict", "state_conflict"].includes(response?.data?.code ?? "")) {
      await query.refetch();
    }
    if (customerId && (status === 403 || status === 404)) {
      // 原负责人可能已被交接。清除表单和旧档案后，重新核对当前对象的读取权。
      resetRecord();
      await client.resetQueries({ queryKey: recordKey, exact: true });
    }
  };
  const confirm = async (result: CrmCustomerReceipt, reference: RecordOperation) => {
    if (result.operationId !== reference.operationId || customerId && result.customerId !== customerId
      || result.action !== (customerId ? "updated" : "created")) throw new Error("CRM receipt mismatch");
    if (!active.current) return;
    const submittedHere = clear(reference);
    if (editor.dirty && !submittedHere) {
      // 外部标签页的收据不能把本窗口的输入标成已保存，也不能替换其原修订。
      await client.invalidateQueries({ queryKey: ["core", CRM_CORE_ID], refetchType: "none" });
      if (customerId && active.current) await query.refetch();
      return;
    }
    setReceipt(result); editor.markClean();
    await client.invalidateQueries({ queryKey: ["core", CRM_CORE_ID], refetchType: "none" });
    if (customerId) { setBase(undefined); const loaded = await query.refetch(); if (loaded.isError) setFailure(true); }
  };
  const save = async (values: Values) => {
    if (!navigator.locks) throw new Error(text("当前浏览器不支持安全保存", "This browser does not support safe saving"));
    return navigator.locks.request(journalKey, { ifAvailable: true }, async lock => {
      if (!lock || !active.current || blocked || journal.pending) throw new Error(text("请先核对当前资料和原操作", "Check current data and the original operation first"));
      const original = loadJournal(); if (original.blocked || original.pending) throw new Error("CRM unresolved operation");
      // 历史单个标签可能包含分隔符。只编辑其他字段时保留该修订的原数组。
      const tags = base && values.tagsText === base.tags.join("、")
        ? base.tags : (values.tagsText ?? "").split(/[,，、\n]/).map(value => value.trim()).filter(Boolean);
      const fields = { name: values.name, sourceId: values.sourceId, lifecycle: values.lifecycle,
        region: values.region ?? "", industry: values.industry ?? "", tags };
      const input = customerId ? UpdateCrmCustomerSchema.parse({ ...fields, operationId: crypto.randomUUID(), expectedRevision: base?.revision })
        : CreateCrmCustomerSchema.parse({ ...fields, kind: values.kind, operationId: crypto.randomUUID() });
      const reference = { operationId: input.operationId };
      retain(reference);
      setFailure(false); setReceipt(undefined);
      let result: CrmCustomerReceipt;
      try {
        result = CrmCustomerReceiptSchema.parse(await request(customerId ? `/customers/${encodeURIComponent(customerId)}/update` : "/customers", {
          method: "post", data: input, retryAuthentication: false }));
        if (result.operationId !== reference.operationId || customerId && result.customerId !== customerId
          || result.action !== (customerId ? "updated" : "created")) throw new Error("CRM receipt mismatch");
      } catch (error) {
        if (active.current) {
          if (rejected(error)) clear(reference); else loadJournal();
          await handleFailure(error);
        }
        throw error;
      }
      // 收据已经确认，后续刷新故障不重发业务。
      await confirm(result, reference); return result;
    });
  };
  const saveBlocked = blocked || changed || Boolean(customerId && !base);
  const editor = useCoreForm({ form, onSave: save, permissions: permissions(customerId ? "update" : "create"), disabled: saveBlocked });
  useLayoutEffect(() => {
    if (customerId && (query.error && !isTransientRefreshError(query.error)
      || query.isSuccess && !own && editor.dirty)) resetRecord();
  }, [customerId, query.error, query.isSuccess, own, editor.dirty]);
  const retained = redirected && !query.error && !query.isFetching && !editor.busy && !reconciling && !journal.pending && !journal.blocked
    ? query.data?.id : undefined;
  useEffect(() => {
    if (!query.data || redirected || query.error || editor.busy || editor.dirty || journal.pending || base?.revision === query.data.revision) return;
    setBase(query.data);
    form.setFieldsValue(customerValues(query.data)); editor.markClean();
  }, [query.data, query.error, editor.busy, editor.dirty, journal.pending, base]);
  const reconcile = async () => {
    if (!navigator.locks) throw new Error(text("当前浏览器不支持安全核对", "This browser does not support safe reconciliation"));
    setReconciling(true); setFailure(false);
    try {
      await navigator.locks.request(journalKey, { ifAvailable: true }, async lock => {
        if (!lock || !active.current) throw new Error("CRM customer operation busy");
        const reference = loadJournal().pending;
        if (!reference || reference.operationId !== journal.pending?.operationId) throw new Error("CRM original operation changed");
        const result = CrmCustomerReceiptLookupSchema.parse(await request(`/customer-operations/${encodeURIComponent(reference.operationId)}`));
        if (result.status !== "recorded") {
          // 交接后收据也可能只返回 unavailable。重核档案读权，保留原编号等待核实。
          if (customerId && active.current) await query.refetch();
          throw new Error(text("原结果暂不可用，请保留编号稍后核对", "Keep the reference and check again later"));
        }
        await confirm(result.receipt, reference);
      });
    } catch (error) { await handleFailure(error); throw error; }
    finally { if (active.current) setReconciling(false); }
  };
  const relatedLink = { slot: "content:related" as const, presentation: { control: "button" as const, type: "text" as const, block: true } };
  const showSummary = own && query.isSuccess && !query.isFetching && !query.data.archived;
  const followUpLink = (slot: `content:${string}`) => showSummary
    ? { slot, presentation: { control: "button" as const, type: "link" as const, size: "small" as const } } : relatedLink;
  const actions: CoreAdminPageAction<Values>[] = [{ id: "back", kind: "navigate", slot: "navigation", label: text("客户列表", "Customer list"), to: page("customers") }];
  if (customerId && own && !query.error) actions.push({ id: "tasks", kind: "navigate", ...followUpLink("content:tasks"), label: text("客户待办", "Tasks"),
    permissions: [{ resource: "customer", action: "read" }, { resource: "task", action: "read" }], to: page("customer-tasks", customerId) });
  if (customerId && own && !query.error) actions.push({ id: "activities", kind: "navigate", ...followUpLink("content:activities"), label: text("活动记录", "Activities"),
    permissions: [{ resource: "customer", action: "read" }, { resource: "activity", action: "read" }],
    to: page("customer-activities", customerId) });
  if (customerId && own && !query.error) actions.push({ id: "timeline", kind: "navigate", ...relatedLink, label: text("服务记录与跟进", "Services and follow-ups"),
    permissions: [{ resource: "customer", action: "read" }, { resource: "activity", action: "read" }, { resource: "task", action: "read" }],
    to: page("customer-timeline", customerId) });
  if (customerId && own && !query.error)
    actions.push({ id: "opportunities", kind: "navigate", ...followUpLink("content:opportunities"), label: text("商机", "Opportunities"),
      permissions: crmOpportunityPagePermissions, to: page("customer-opportunities", customerId) });
  if (customerId && own && query.data?.kind === "organization" && !query.error)
    actions.push({ id: "contacts", kind: "navigate", ...relatedLink, label: text("企业联系人", "Contacts"),
      permissions: [{ resource: "customer", action: "read" }, { resource: "contact", action: "read" }],
      to: page("customer-contacts", customerId) });
  if (customerId && own && query.data && !query.error)
    actions.push({ id: "contact-points", kind: "navigate", ...relatedLink, label: text("联系方式与偏好", "Contact points and preferences"),
      permissions: contactPointPermissions(false), to: page("customer-contact-points", customerId) });
  if (customerId && own && !query.error) actions.push({ id: "history", kind: "navigate", ...relatedLink, label: text("客户时间线", "History"),
    permissions: permissions("read"), to: page("customer-history", customerId) });
  if (customerId && own && !query.error) actions.push({ id: "maintenance-dates", kind: "navigate", ...relatedLink, label: text("到期依据", "Expiry bases"),
    permissions: [...permissions("read"), { resource: "maintenance-date", action: "read" }], to: page("customer-maintenance-dates", customerId) });
  if (customerId && own && !query.error) actions.push({ id: "lead-records", kind: "navigate", ...relatedLink, label: text("线索交接记录", "Lead handoff records"),
    permissions: permissions("read"), to: page("customer-lead-records", customerId) });
  if (customerId && !redirected && query.data && !query.error)
    actions.push({ id: "sharing", kind: "navigate", ...relatedLink, label: text("客户共享", "Customer sharing"),
      permissions: customerAccessPermissions, to: page("customer-access", customerId) });
  if (customerId && own && !query.error && !query.data?.archived)
    actions.push({ id: "merge-preview", kind: "navigate", ...relatedLink, label: text("合并预览", "Merge preview"),
      permissions: crmCustomerMergePermissions, to: page("customer-merge", customerId) });
  if (customerId && !redirected && query.data && !query.error)
    actions.push({ id: "archive", kind: "navigate", ...relatedLink, label: text("归档与恢复", "Archive and restore"),
      permissions: permissions("read"), disabled: Boolean(journal.pending) || journal.blocked || editor.busy || reconciling,
      to: page("customer-archive", customerId) });
  if (customerId && !redirected && !query.error)
    actions.push({ id: "handoff", kind: "navigate", label: text("交接客户与跟进", "Hand off customer and follow-up"),
      permissions: crmCustomerHandoffPermissions, to: page("customer-handoff", customerId) });
  if (journal.pending) actions.push({ id: "reconcile", kind: "command", intent: "review", emphasis: "primary", label: text("核对原操作", "Read original operation"), execute: reconcile, disabled: reconciling });
  else if (receipt && !customerId) actions.push({ id: "created", kind: "open", label: text("查看已创建客户", "View created customer"), emphasis: "primary", open: () => navigate(receipt.customerId) });
  else if (canSave) actions.push({ id: "save", kind: "save", emphasis: "primary", label: text("保存客户", "Save customer"), form, onSave: editor.submit, disabled: saveBlocked || editor.busy });
  const sources = [...(options.data?.sources ?? [])];
  if (query.data && !sources.some(source => source.id === query.data.sourceId)) sources.push({ id: query.data.sourceId, name: text("原来源（已停用）", "Original source (inactive)") });
  const hasRelatedActions = actions.some(item => item.slot === "content:related");
  const sourceName = query.data ? (sources.find(s => s.id === query.data?.sourceId)?.name ?? "—") : "—";
  const compareLabels = { name: text("名称", "Name"), sourceId: text("来源", "Source"), lifecycle: text("经营阶段", "Lifecycle"),
    region: text("地区", "Region"), industry: text("行业", "Industry"), tagsText: text("标签", "Tags") };
  const fieldText = (key: keyof typeof compareLabels, values: Values) => {
    if (key === "lifecycle") {
      const [zh, en] = lifecycleNames[values.lifecycle];
      return text(zh, en);
    }
    if (key === "sourceId") return sources.find(source => source.id === values.sourceId)?.name ?? values.sourceId;
    return values[key] || "—";
  };
  const applyComparison = () => {
    if (!comparison || !query.data || query.data.revision !== comparison.revision || !changed || blocked || editor.busy) return;
    setBase(query.data);
    form.setFieldsValue(comparison.latest); editor.markClean();
    form.setFieldsValue(comparison.merged);
    editor.formProps.onValuesChange?.(comparison.merged, comparison.merged);
    setFailure(false); setComparison(undefined);
  };
  return <Form form={form} layout="vertical" initialValues={{ kind: "organization", lifecycle: "prospect", region: "", industry: "", tagsText: "" }} {...editor.formProps}>
    <UnsavedChangesGuard dirty={editor.dirty || Boolean(journal.pending)} busy={editor.busy || reconciling} />
    <CorePage<Values> actions={actions}>
      <div className="crm-uxd-stack">
        {journal.blocked && <Alert type="error" title={text("无法读取原操作记录，已暂停保存", "Original operation storage is unavailable; saving is paused")} />}
        {journal.pending && <Alert type="warning" title={text("保存结果待核对", "Save result needs confirmation")} description={journal.pending.operationId} />}
        {failure && !changed && <Alert type="warning" title={text("操作未完成，请核对输入、权限或原结果", "Check the input, access or original result")} />}
        {changed && editor.dirty && base && query.data && !blocked && !editor.busy && <>
          <Alert type="warning" title={text("客户资料已更新，草稿已保留", "Customer updated. Your draft is retained.")}
            action={<Button onClick={() => setComparison(compareCustomer(base, query.data, form.getFieldsValue()))}>{text("核对新资料", "Compare changes")}</Button>} />
          {comparison && comparison.revision === query.data.revision && <Modal open destroyOnHidden title={text("核对客户资料", "Review customer changes")}
            okText={text("合并到草稿", "Merge into draft")} cancelText={text("继续编辑", "Keep editing")} onCancel={() => setComparison(undefined)} onOk={applyComparison}>
            <div className="crm-uxd-stack">
              <RecordFacts items={[
                { key: "base", label: text("打开表单时", "When opened"), value: "v" + base.revision },
                { key: "latest", label: text("当前版本", "Current revision"), value: "v" + comparison.revision },
                ...comparison.changes.flatMap(key => [
                  { key: key + "-current", label: compareLabels[key] + text(" · 当前", " · Current"), value: fieldText(key, comparison.latest) },
                  { key: key + "-draft", label: compareLabels[key] + text(" · 合并后", " · Merged"), value: fieldText(key, comparison.merged) }
                ])
              ]} />
              <p>{text("你改过的字段保留草稿值，其他字段采用当前版本。合并后请再次核对并保存。", "Edited fields keep your draft values. Other fields use the latest version. Review and save after merging.")}</p>
            </div>
          </Modal>}
        </>}
        {receipt && <Alert type="success" title={text("保存已确认", "Save confirmed")} />}
        {query.data?.archived && !query.error && <Alert type="info" title={text("客户已归档，恢复后才能继续经营", "This customer is archived; restore it before resuming business")} />}
        {redirected && <Alert type="info" title={text("客户已并入主记录", "This customer has been merged")}
          description={journal.pending ? text("先核对旧客户的原操作，再进入当前主记录。", "Reconcile the original operation before opening the retained customer.")
            : text("如有旧事项待核，请先核对原号。", "Check any pending request receipts before continuing.")} />}
        {retained && customerId && <CustomerMatters objectType="customer" objectId={customerId} readOnly
          redirect={{ customerId: retained, open: () => { if (active.current) { resetRecord(); navigate(retained); } } }} />}
        <QueryState loading={Boolean(customerId && query.isPending) || options.isPending} error={query.error || options.error}
          onRetry={async () => { await options.refetch(); if (customerId) await query.refetch(); }}>
          {!redirected && <>
            {customerId && query.data && <section className="crm-uxd-hero" data-agent-reference-scope="" aria-label={text("客户概览", "Customer summary")}>
              <div className="crm-uxd-hero-lead">
                <span className="uxd-symbol" data-shape="circle" data-tone={query.data.archived ? "neutral" : customerAvatarTone(query.data.name || query.data.id)} aria-hidden="true">
                  {(query.data.name || "?").slice(0, 1)}
                </span>
                <div className="crm-uxd-hero-copy">
                  <div className="crm-uxd-hero-title">
                    <h2>{query.data.name}</h2>
                    {query.isSuccess && !query.isFetching && !editor.busy && !journal.pending && <CustomerReference customer={query.data} />}
                    <DataTableStatus variant="soft" tone={lifecycleTones[query.data.lifecycle]}>
                      {text(lifecycleNames[query.data.lifecycle][0], lifecycleNames[query.data.lifecycle][1])}
                    </DataTableStatus>
                    {query.data.archived && <DataTableStatus variant="soft" tone="neutral">{text("已归档", "Archived")}</DataTableStatus>}
                  </div>
                  <p className="crm-uxd-hero-meta">
                    {[
                      query.data.kind === "person" ? text("个人客户", "Personal") : text("企业客户", "Enterprise"),
                      query.data.industry || null,
                      query.data.region || null,
                      `${text("修订", "Rev")} v${query.data.revision}`,
                    ].filter(Boolean).join(" · ")}
                  </p>
                </div>
              </div>
            </section>}
            <div className={customerId && query.data ? "crm-uxd-detail-grid" : "crm-uxd-stack"}>
              <div className="crm-uxd-main-col">
                {showSummary && <CustomerFollowUp customer={query.data} userId={userId} />}
                {showSummary && <CustomerFulfilment customer={query.data} />}
                {customerId && own && query.data && <CustomerMatters objectType="customer" objectId={customerId} readOnly={query.data.archived} />}
                <FormSection title={text("客户资料", "Customer details")} description={text("新客户由你负责；企业联系人和联系偏好将在对应入口维护。", "You own new customers. Contacts and contact preferences use their dedicated workflows.")}>
                  <div className="crm-uxd-form-grid">
                    <Form.Item name="kind" label={text("客户类型", "Customer type")} rules={[{ required: true }]}>
                      <Select disabled={Boolean(customerId) || blocked || editor.busy} options={[{ value: "organization", label: text("企业", "Organization") }, { value: "person", label: text("个人", "Person") }]} />
                    </Form.Item>
                    <Form.Item name="lifecycle" label={text("经营阶段", "Lifecycle")} rules={[{ required: true }]}><Select disabled={blocked || editor.busy}
                      options={Object.entries(lifecycleNames).map(([value, labels]) => ({ value, label: text(labels[0], labels[1]) }))} /></Form.Item>
                    <Form.Item className="crm-uxd-form-full" name="name" label={text("客户名称", "Customer name")} rules={[{ required: true, whitespace: true, max: 160 }]}><Input maxLength={160} disabled={blocked || editor.busy} /></Form.Item>
                    <Form.Item name="sourceId" label={text("来源", "Source")} rules={[{ required: true }]}><Select disabled={blocked || editor.busy} options={sources.map(source => ({ value: source.id, label: source.name }))} /></Form.Item>
                    <Form.Item name="industry" label={text("行业", "Industry")}><Input maxLength={120} disabled={blocked || editor.busy} /></Form.Item>
                    <Form.Item name="region" label={text("地区", "Region")}><Input maxLength={120} disabled={blocked || editor.busy} /></Form.Item>
                    <Form.Item name="tagsText" label={text("标签", "Tags")} extra={text("使用逗号分隔，最多 20 个", "Separate with commas; up to 20 tags")}><Input maxLength={820} disabled={blocked || editor.busy} /></Form.Item>
                  </div>
                </FormSection>
              </div>
              {customerId && query.data && <aside className="crm-uxd-side-col" aria-label={text("档案摘要与关联入口", "Customer summary and links")}>
                <section className="crm-uxd-card">
                  <h3 className="crm-uxd-card-title">{text("档案摘要", "Customer facts")}</h3>
                  <RecordFacts items={[
                    { key: "kind", label: text("类型", "Type"), value: query.data.kind === "person" ? text("个人", "Personal") : text("企业", "Enterprise") },
                    { key: "source", label: text("来源", "Source"), value: sourceName },
                    { key: "industry", label: text("行业", "Industry"), value: query.data.industry || "—" },
                    { key: "region", label: text("地区", "Region"), value: query.data.region || "—" },
                    { key: "tags", label: text("标签", "Tags"), value: query.data.tags.length ? query.data.tags.join("、") : "—" },
                    { key: "revision", label: text("修订版本", "Revision"), value: `v${query.data.revision}` },
                  ]} />
                </section>
                {showSummary && host.canAccess(CRM_CORE_ID, crmOpportunityPagePermissions) &&
                  <CustomerOpportunities customer={query.data} userId={userId} />}
                {hasRelatedActions && <section className="crm-uxd-card">
                  <h3 className="crm-uxd-card-title">{text("跟进与关联业务", "Related workflows")}</h3>
                  <div className="crm-uxd-action-links">
                    <CorePageActions slot="content:related" />
                  </div>
                </section>}
              </aside>}
            </div>
          </>}
        </QueryState>
      </div>
    </CorePage>
  </Form>;
}

export function crmCustomerPages(): CoreAdminContribution<ComponentType>["pages"] {
  return [
    { id: "customers", path: "/customers", title: { default: "客户", translations: { "en-US": "Customers" } }, menu: { order: 20 }, permissions: permissions("read"), component: CrmCustomersPage },
    { id: "customer-create", path: "/customers/new", title: { default: "新建客户", translations: { "en-US": "Create customer" } }, permissions: [...permissions("read"), ...permissions("create")], component: CrmCustomerEditorPage },
    { id: "customer-matter", path: "/customers/:customerId/matters/:matterId/:revision", title: { default: "客户事项", translations: { "en-US": "Customer request" } }, permissions: permissions("read"), component: CrmCustomerMatterPage },
    { id: "customer-fulfilment", path: "/customers/:customerId/fulfilment/:matterId/:revision", parent: "customer-detail",
      title: { default: "事项项目与时间核对", translations: { "en-US": "Request project and timing" } }, permissions: permissions("read"), component: CrmMatterFulfilmentPage },
    { id: "customer-detail", path: "/customers/:customerId", title: { default: "客户资料", translations: { "en-US": "Customer details" } }, permissions: permissions("read"), component: CrmCustomerEditorPage }
  ];
}
