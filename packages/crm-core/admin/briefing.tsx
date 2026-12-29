/** 首页按当前成员重读原工作。阅读不保存委托、联系客户或确认审批。 */
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { CorePage, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useCorePageHost, useCoreRequest, useCoreSession, useLocale,
  useOriginalTaskReadExpiry } from "@rental-os/platform-admin/core";
import { Button, Input, QueryState } from "@rental-os/platform-admin/ui";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { CRM_CORE_ID, CrmPendingTaskPageSchema, CrmReturnWindowSchema } from "@rental-os/crm-core/contracts";
import { CrmOpportunityDuePageSchema } from "@rental-os/crm-core/opportunity-contracts";
import { CrmPromiseInbox } from "./promise-inbox";
import "./crm-admin.css";

const visible = () => !document.hidden && navigator.onLine;
function subscribe(refresh: () => void) {
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("online", refresh);
  window.addEventListener("offline", refresh);
  return () => {
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("online", refresh);
    window.removeEventListener("offline", refresh);
  };
}
function useLabels() {
  const { locale } = useLocale();
  return { text: (zh: string, en: string) => locale === "en-US" ? en : zh,
    time: (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) };
}
function PageLink({ pageId, params, children }: { pageId: string; params?: Record<string, string>; children: ReactNode }) {
  const host = useCorePageHost(), target = host.pages.get(corePageKey(CRM_CORE_ID, pageId));
  if (!target || !host.canAccess(CRM_CORE_ID, target.definition.permissions)) return null;
  return <Button type="link" onClick={() => host.navigate(resolveCorePageLocation(host.pages, { coreId: CRM_CORE_ID, pageId, params }))}>
    {children}</Button>;
}

function Reading<T>({ title, path, body, schema, children, filters }: {
  title: string; path: string; body: object; schema: z.ZodType<T>; children(data: T): ReactNode; filters?: ReactNode;
}) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), { text } = useLabels();
  const query = useQuery({ queryKey: [...queryKey, "briefing", host.lifetimeKey, path, body], retry: false, gcTime: 0,
    refetchOnMount: "always", refetchOnWindowFocus: "always", meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const deadline = performance.now() + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
      const data = schema.parse(await request(path, { method: "post", data: body, signal, retryAuthentication: false }));
      if (signal.aborted || !visible() || performance.now() >= deadline) throw new Error("CRM observation expired");
      return { data, deadline };
    } });
  const deadline = query.data?.deadline ?? Infinity;
  const reload = () => query.refetch();
  useOriginalTaskReadExpiry(deadline, () => { if (visible() && query.isSuccess && !query.isFetching) void reload(); });
  return <section className="crm-uxd-card" aria-label={title}>
    <div className="crm-followup-head"><h2 className="crm-uxd-card-title">{title}</h2>
      <Button onClick={reload} disabled={query.isFetching}>{text("重新核对", "Recheck")}</Button></div>
    {filters}
    <QueryState loading={query.isFetching} error={query.error} onRetry={reload}>
      {query.isSuccess && !query.isFetching && performance.now() < deadline && children(query.data.data)}
    </QueryState>
  </section>;
}

function Returns() {
  const { text, time } = useLabels();
  const [after, setAfter] = useState<string>(), [draft, setDraft] = useState(""), [search, setSearch] = useState("");
  return <Reading title={text("租赁应还", "Rental returns")} path="/customers/return-window" schema={CrmReturnWindowSchema}
    body={{ after, search: search || undefined }} filters={<form className="crm-briefing-filter" onSubmit={event => {
      event.preventDefault(); setSearch(draft.trim()); setAfter(undefined);
    }}>
      <Input aria-label={text("本人客户名称", "My customer's name")} placeholder={text("按客户名称核对", "Find my customer")}
        maxLength={160} value={draft} onChange={event => setDraft(event.target.value)} />
      <Button htmlType="submit">{text("查找", "Find")}</Button>
      {(after || search) && <Button onClick={() => { setSearch(""); setDraft(""); setAfter(undefined); }}>{text("重置", "Reset")}</Button>}
    </form>}>
    {data => <>
      <p className="crm-uxd-note">{search && ("“" + search + "” · ")}{text(
        "本批核对本人客户 " + data.examined + " 家，查看截至 " + time(data.through) + " 的应还时间。每家最多核对 10 条显式关联。",
        "Checked " + data.examined + " of my customers. Due by " + time(data.through) + ". Up to 10 linked orders each.")}</p>
      {[...data.rows].sort((a, b) => a.firstDue && b.firstDue ? a.firstDue.localeCompare(b.firstDue) : Number(!!b.firstDue) - Number(!!a.firstDue)).map(row =>
        <article key={row.customerId} className="crm-followup-item">
          <div className="crm-followup-head"><strong>{row.name}</strong>
            <PageLink pageId="customer-tasks" params={{ customerId: row.customerId }}>{text("核对订单与跟进", "Review orders and tasks")}</PageLink></div>
          {row.firstDue && <p>{row.firstDue < data.observedAt ? text("已过应还时间", "Past due time") : text("七天内应还", "Due within 7 days")} · {text(
            "已核 " + row.due + " 笔，最早 " + time(row.firstDue), row.due + " verified, earliest " + time(row.firstDue))}</p>}
          {row.coverage === "unverified" ? <span>{text("关联或时间依据不足，请查原订单。", "Some links or dates could not be verified. Check the source orders.")}</span>
            : !row.firstDue && <span>{text("已核关联订单中没有本期应还记录。", "No returns due in the linked orders checked.")}</span>}
          <div><PageLink pageId="customer-detail" params={{ customerId: row.customerId }}>{text("客户资料", "Customer details")}</PageLink></div>
        </article>)}
      {data.next && <Button onClick={() => setAfter(data.next)}>{text("核对下一批客户", "Check next customers")}</Button>}
    </>}
  </Reading>;
}

function DueOpportunities() {
  const { text } = useLabels();
  const [after, setAfter] = useState<z.infer<typeof CrmOpportunityDuePageSchema>["next"]>();
  return <Reading title={text("预计成交日临近或已过", "Deals due soon or past forecast")} path="/opportunity-board/due"
    schema={CrmOpportunityDuePageSchema} body={{ after, limit: 5 }}
    filters={after && <Button onClick={() => setAfter(undefined)}>{text("从头查看", "Back to first")}</Button>}>
    {data => <>
      <p className="crm-uxd-note">{text("截至 " + data.through + " 的本人开放商机，含旧流程", "My open deals through " + data.through + ", including older pipelines")} · {data.timeZone}</p>
      {!data.rows.length && <span>{text("当前范围没有待核对的成交日期。", "No matching close dates.")}</span>}
      {data.rows.map(row => <article key={row.opportunityId} className="crm-followup-item">
        <div className="crm-followup-head"><strong>{row.customerName} · {row.title}</strong>
          <PageLink pageId="customer-opportunity" params={{ customerId: row.customerId, opportunityId: row.opportunityId }}>
            {text("核实进展", "Review deal")}</PageLink></div>
        <p>{row.stageName} · {row.expectedCloseDate} · {row.expectedCloseDate < data.today ? text("已过预计日期，需确认新进展", "Past forecast, check progress")
          : row.expectedCloseDate === data.today ? text("预计今天成交", "Expected today") : text("确认下一步", "Confirm next step")}</p>
      </article>)}
      {data.next && <Button onClick={() => setAfter(data.next)}>{text("下一批商机", "More deals")}</Button>}
    </>}
  </Reading>;
}

function MyTasks() {
  const { text, time } = useLabels();
  return <Reading title={text("先处理的待办", "Next tasks")} path="/tasks/mine/query" schema={CrmPendingTaskPageSchema} body={{ limit: 5 }}>
    {data => <>
      {!data.rows.length && <span>{text("当前没有未完的客户或商机待办。", "No pending customer or deal tasks.")}</span>}
      {data.rows.map(row => <article className="crm-followup-item" key={[row.kind, row.parentId, row.taskId].join(":")}>
        <strong>{row.title}</strong>
        <div className="crm-followup-head"><time dateTime={row.dueAt}>{row.dueAt < data.asOf && text("已逾期 · ", "Overdue · ")}{time(row.dueAt)}</time>
          {row.kind === "customer" ? <PageLink pageId="customer-tasks" params={{ customerId: row.customerId }}>{text("客户待办", "Customer tasks")}</PageLink>
            : <PageLink pageId="customer-opportunity" params={{ customerId: row.customerId, opportunityId: row.parentId }}>{text("商机跟进", "Review deal")}</PageLink>}
        </div></article>)}
      {data.next && <PageLink pageId="my-tasks">{text("查看全部待办", "All tasks")}</PageLink>}
    </>}
  </Reading>;
}

function Briefing() {
  const { text } = useLabels(), host = useCorePageHost(), cores = useCoreSession();
  const canRead = (resource: string) => host.canAccess(CRM_CORE_ID, [{ resource, action: "read" }]);
  const tasks = canRead("task"), deals = canRead("opportunity");
  const names = canRead("customer-field-name");
  const returns = !cores.error && cores.canAccess("rental", []) && names;
  return <CorePage summary={text("按当前权限核对本人的客户工作。打开页面不会联系客户。", "Review my records. Opening this page never contacts a customer.")}
    actions={[{ id: "customers", kind: "navigate", label: text("客户", "Customers"), to: { coreId: CRM_CORE_ID, pageId: "customers" } },
      { id: "goals", kind: "navigate", label: text("经营目标", "Goals"), permissions: [{ resource: "agent", action: "read" }],
        to: { coreId: CRM_CORE_ID, pageId: "agent-goals" } }]}>
    {!names && !tasks && !deals && <p className="crm-uxd-note">{text("可先从客户资料查看获权的跟进记录。", "Start with your available customer records.")}</p>}
    <div className={tasks && (names || deals) ? "crm-uxd-detail-grid" : "crm-uxd-stack"}>
      {(names || deals) && <div className="crm-uxd-main-col">{names && <CrmPromiseInbox />}
        {returns && <Returns />}{deals && <DueOpportunities />}</div>}
      {tasks && <div className="crm-uxd-side-col"><MyTasks /></div>}
    </div>
  </CorePage>;
}
export function CrmBriefingPage() {
  const host = useCorePageHost(), { tenant, user } = useAdminSession(), { text } = useLabels();
  const active = useSyncExternalStore(subscribe, visible, () => false);
  if (!active || !tenant?.tenantId || !user?.id) return <CorePage>
    <p role="status">{text("连接或身份恢复后再核对今日工作。", "Reconnect and check your identity to view your work.")}</p></CorePage>;
  return <Briefing key={JSON.stringify([host.lifetimeKey, tenant.tenantId, user.id])} />;
}
