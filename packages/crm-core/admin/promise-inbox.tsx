/** 今日经营与待办提醒复用原承诺。客户、线索各走各的授权查询，跳转后由原详情重读。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, isCoreVersionSupported, resolveCorePageLocation } from "@rental-os/core-contracts";
import { ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useCorePageHost, useCoreRequest, useLocale, useOriginalTaskReadExpiry } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CRM_DATA_READABLE, CRM_MATTER_DATA_VERSION, CrmPromiseInboxPageSchema, CrmLeadPromiseInboxPageSchema,
  type CrmPromiseInboxQuery, type CrmPromiseInboxRow, type CrmLeadPromiseInboxRow } from "@rental-os/crm-core/contracts";
import { matterTime } from "./customer-matter-editor";

export function CrmPromiseInbox({ objectType = "customer" }: { objectType?: "customer" | "lead" } = {}) {
  const host = useCorePageHost(), { tenant, user } = useAdminSession();
  if (!tenant?.tenantId || !user?.id || !host.binding || objectType === "customer" && !host.canAccess(CRM_CORE_ID, [{ resource: "customer-field-name", action: "read" }])
    || !isCoreVersionSupported(host.binding.dataVersion,
    { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_DATA_VERSION }) || !host.canAccess(CRM_CORE_ID, [{ resource: objectType, action: "read" }])) return null;
  const account = JSON.stringify([host.lifetimeKey, tenant.tenantId, user.id, objectType]);
  return <Inbox key={account} account={account} lead={objectType === "lead"} />;
}

function Inbox({ account, lead }: { account: string; lead: boolean }) {
  const { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest();
  const [filter, setFilter] = useState<CrmPromiseInboxQuery["filter"]>("pending");
  const [pages, setPages] = useState<NonNullable<CrmPromiseInboxQuery["after"]>[]>([]);
  const after = pages.at(-1);
  const query = useQuery({ queryKey: [...queryKey, "promise-inbox", account, filter, after], retry: false, gcTime: 0,
    meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const deadline = performance.now() + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
      const response = await request(lead ? "/lead-promises/query" : "/customer-promises/query", {
        method: "post", data: { filter, limit: 5, after }, signal, retryAuthentication: false });
      const page = lead ? CrmLeadPromiseInboxPageSchema.parse(response) : CrmPromiseInboxPageSchema.parse(response);
      if (filter === "overdue" && page.rows.some(row => row.dueAt >= page.asOf)) throw Error("Unexpected promise deadline");
      if (signal.aborted || document.hidden || !navigator.onLine || deadline <= performance.now()) throw Error("CRM observation expired");
      return { page, deadline };
    } });
  const deadline = query.data?.deadline ?? Infinity;
  useOriginalTaskReadExpiry(deadline, () => {
    if (!document.hidden && navigator.onLine && query.isSuccess && !query.isFetching) void query.refetch();
  });
  const page = query.isSuccess && !query.isFetching && performance.now() < deadline ? query.data.page : undefined;
  const pageId = lead ? "lead-matter" : "customer-matter", target = host.pages.get(corePageKey(CRM_CORE_ID, pageId));
  const open = (row: CrmPromiseInboxRow | CrmLeadPromiseInboxRow) => {
    if (document.hidden || !navigator.onLine || performance.now() >= deadline || !target || lead !== ("leadId" in row) || !host.canAccess(CRM_CORE_ID, target.definition.permissions)) return;
    const params = { matterId: row.id, revision: String(row.revision) };
    host.navigate(resolveCorePageLocation(host.pages, { coreId: CRM_CORE_ID, pageId,
      params: "leadId" in row ? { ...params, leadId: row.leadId } : { ...params, customerId: row.customerId } }));
  };
  const title = lead ? t("我的线索答复承诺", "My lead commitments") : t("我的客户答复承诺", "My customer commitments");
  return <section className="crm-uxd-card" aria-label={title}>
    <h3 className="crm-uxd-card-title">{title}</h3>
    <div className="crm-uxd-row-actions">
      {(["pending", "overdue"] as const).map(value => <Button key={value} aria-pressed={filter === value}
        type={filter === value ? "primary" : "default"} onClick={() => { setFilter(value); setPages([]); }}>
        {value === "pending" ? t("全部待答复", "All pending") : t("仅超期", "Overdue only")}</Button>)}
      <Button disabled={query.isFetching} onClick={() => pages.length ? setPages([]) : void query.refetch()}>{t("重新读取", "Refresh")}</Button>
    </div>
    {query.isError && <Alert type="warning" title={t("未能读取承诺，请核对当前权限和数据版本后重试。", "Check access and data version, then retry.")} />}
    {query.isFetching && <p role="status">{t("正在核对答复期限…", "Checking deadlines…")}</p>}
    {page && <>
      {page.rows.length === 0 && <p>{t("本页没有符合条件的承诺", "No matching commitments on this page")}</p>}
      {page.rows.map(row => <article className="crm-followup-item" key={row.id}>
        <strong>{"leadName" in row ? row.leadName : row.customerName}</strong>
        <p>{row.reply}</p>
        <time dateTime={row.dueAt}>{row.dueAt < page.asOf ? t("已超期", "Overdue") : t("约定答复", "Due")} · {matterTime(row.dueAt, row.timeZone)}</time>
        <div className="crm-uxd-row-actions"><Button disabled={!target || !host.canAccess(CRM_CORE_ID, target.definition.permissions)}
          onClick={() => open(row)}>{t("打开原事项", "Open request")} · v{row.revision}</Button></div>
      </article>)}
    </>}
    <div className="crm-uxd-pager">
      {pages.length > 0 && <Button onClick={() => setPages(pages.slice(0, -1))}>{t("上一页", "Previous")}</Button>}
      {page?.next && <Button onClick={() => setPages([...pages, page.next!])}>{t("下一页", "Next")}</Button>}
    </div>
  </section>;
}
