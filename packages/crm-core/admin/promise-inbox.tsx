/** 今日经营与待办提醒复用原承诺。客户、线索各走各的授权查询，跳转后由原详情重读。 */
import { useEffect, useRef, useState, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, isCoreVersionSupported, resolveCorePageLocation, type CoreAdminContribution } from "@rental-os/core-contracts";
import { CorePage, useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CRM_DATA_READABLE, CRM_MATTER_DATA_VERSION, CrmPromiseInboxPageSchema, CrmLeadPromiseInboxPageSchema,
  type CrmPromiseInboxQuery, type CrmPromiseInboxRow, type CrmLeadPromiseInboxRow, type CrmMatterScope } from "@rental-os/crm-core/contracts";
import { matterTime } from "./customer-matter-editor";
import { crmMatterLocation, crmPromiseInboxLocation } from "./matter-location";
import { usePromiseListReturn } from "./promise-list-return";

function PromiseInboxPage({ objectType }: Pick<CrmMatterScope, "objectType">) {
  const host = useCorePageHost(), { locale } = useLocale(), customer = objectType === "customer";
  const title = customer ? locale === "en-US" ? "Customer list" : "客户列表" : locale === "en-US" ? "Lead list" : "线索列表";
  const supported = host.binding && isCoreVersionSupported(host.binding.dataVersion,
    { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_DATA_VERSION });
  return <CorePage actions={[{ id: "parent-list", kind: "navigate",
    label: title,
    to: { coreId: CRM_CORE_ID, pageId: customer ? "customers" : "leads" } }]}>
    {supported ? <CrmPromiseInbox objectType={objectType} /> : <Alert type="warning"
      title={locale === "en-US" ? "Commitments are unavailable for this data version" : "当前数据版本未开放答复清单"} />}
  </CorePage>;
}

export function crmPromiseInboxPages(): CoreAdminContribution<ComponentType>["pages"] {
  return (["customer", "lead"] as const).map(objectType => ({ id: crmPromiseInboxLocation(objectType).pageId,
    path: objectType === "customer" ? "/customer-promises" : "/lead-promises",
    title: { default: objectType === "customer" ? "我的客户待答复" : "我的线索待答复",
      translations: { "en-US": objectType === "customer" ? "My customer commitments" : "My lead commitments" } },
    permissions: [{ resource: objectType, action: "read" }], component: () => <PromiseInboxPage objectType={objectType} /> }));
}

export function CrmPromiseInbox({ objectType = "customer" }: { objectType?: "customer" | "lead" } = {}) {
  const host = useCorePageHost(), { tenant, user } = useAdminSession();
  if (!tenant?.tenantId || !user?.id || !host.binding || !isCoreVersionSupported(host.binding.dataVersion,
    { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_DATA_VERSION }) || !host.canAccess(CRM_CORE_ID, [{ resource: objectType, action: "read" }])) return null;
  const account = JSON.stringify([host.lifetimeKey, tenant.tenantId, user.id, objectType]);
  return <Inbox key={account} account={account} lead={objectType === "lead"} />;
}

function Inbox({ account, lead }: { account: string; lead: boolean }) {
  const { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest();
  const objectType = lead ? "lead" : "customer", inbox = crmPromiseInboxLocation(objectType);
  const { initial, remember } = usePromiseListReturn(objectType, host.page.definition.id === inbox.pageId);
  const [filter, setFilter] = useState<CrmPromiseInboxQuery["filter"]>(initial?.filter ?? "pending");
  const [pages, setPages] = useState<NonNullable<CrmPromiseInboxQuery["after"]>[]>(initial?.pages ?? []);
  const restore = useRef(initial?.focusId), buttons = useRef(new Map<string, HTMLButtonElement>());
  const [moved, setMoved] = useState(false);
  const after = pages.at(-1);
  const query = useQuery({ queryKey: [...queryKey, "promise-inbox", account, filter, after], retry: false, gcTime: 0,
    meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const response = await request(lead ? "/lead-promises/query" : "/customer-promises/query", {
        method: "post", data: { filter, limit: 5, after }, signal, retryAuthentication: false });
      const page = lead ? CrmLeadPromiseInboxPageSchema.parse(response) : CrmPromiseInboxPageSchema.parse(response);
      if (filter === "overdue" && page.rows.some(row => row.dueAt >= page.asOf)) throw Error("Unexpected promise deadline");
      return page;
    } });
  const page = query.isSuccess && !query.isFetching ? query.data : undefined;
  const inboxPage = host.pages.get(corePageKey(CRM_CORE_ID, inbox.pageId));
  useEffect(() => {
    const id = restore.current;
    if (!id || !page || !host.canAccess(CRM_CORE_ID, [{ resource: objectType, action: "read" }])) return;
    restore.current = undefined;
    if (!page.rows.some(row => row.id === id)) {
      setMoved(true);
      if (pages.length) setPages([]);
      return;
    }
    const button = buttons.current.get(id);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: "nearest" });
  }, [page, host, objectType, pages.length]);
  const pageId = lead ? "lead-matter" : "customer-matter", target = host.pages.get(corePageKey(CRM_CORE_ID, pageId));
  const open = (row: CrmPromiseInboxRow | CrmLeadPromiseInboxRow) => {
    if (!target || lead !== ("leadId" in row) || !host.canAccess(CRM_CORE_ID, target.definition.permissions)) return;
    const scope = "leadId" in row ? { objectType: "lead" as const, objectId: row.leadId }
      : { objectType: "customer" as const, objectId: row.customerId };
    remember({ filter, pages, focusId: row.id });
    host.navigate(resolveCorePageLocation(host.pages, crmMatterLocation(scope, row.id, row.revision)));
  };
  const title = lead ? t("我的线索承诺", "My lead commitments") : t("我的客户承诺", "My customer commitments");
  return <section className="crm-uxd-card" aria-label={title}>
    <h3 className="crm-uxd-card-title">{title}</h3>
    <div className="crm-uxd-row-actions">
      {(["pending", "overdue"] as const).map(value => <Button key={value} aria-pressed={filter === value}
        type={filter === value ? "primary" : "default"} onClick={() => { restore.current = undefined; setMoved(false); setFilter(value); setPages([]); }}>
        {value === "pending" ? t("全部待答复", "All pending") : t("仅超期", "Overdue only")}</Button>)}
      <Button disabled={query.isFetching} onClick={() => { restore.current = undefined; setMoved(false); if (pages.length) setPages([]); else void query.refetch(); }}>{t("重新读取", "Refresh")}</Button>
      {host.page.definition.id !== inbox.pageId && inboxPage && host.canAccess(CRM_CORE_ID, inboxPage.definition.permissions) && <Button onClick={() => {
        if (host.canAccess(CRM_CORE_ID, inboxPage.definition.permissions)) host.navigate(resolveCorePageLocation(host.pages, inbox));
      }}>{t("打开本人答复清单", "Open my commitments")}</Button>}
    </div>
    {moved && <p role="status">{t("原事项已不在返回页，已重新核对当前清单。可从原事项核实办理结果。",
      "The original item is no longer on the return page. Review the current list or check the original request.")}</p>}
    {query.isError && <Alert type="warning" title={t("未能读取承诺，请核对当前权限和数据版本后重试。", "Check access and data version, then retry.")} />}
    {query.isFetching && <p role="status">{t("正在核对答复期限…", "Checking deadlines…")}</p>}
    {page && <>
      {page.rows.length === 0 && <p>{t("本页没有符合条件的承诺", "No matching commitments on this page")}</p>}
      {page.rows.map(row => <article className="crm-followup-item" key={row.id}>
        <strong>{"leadName" in row ? row.leadName : row.customerName}</strong>
        <p>{row.kind === "progress" ? t("回复进度", "Progress reply") : row.kind === "delivery" ? t("实际交付", "Business delivery") : t("历史类别未核", "Historical type unconfirmed")} · {row.reply}</p>
        <time dateTime={row.dueAt}>{row.dueAt < page.asOf ? t("已超期", "Overdue") : t("约定答复", "Due")} · {matterTime(row.dueAt, row.timeZone)}</time>
        <div className="crm-uxd-row-actions"><Button ref={button => { if (button) buttons.current.set(row.id, button); else buttons.current.delete(row.id); }}
          disabled={!target || !host.canAccess(CRM_CORE_ID, target.definition.permissions)}
          onClick={() => open(row)}>{t("打开原事项", "Open request")} · v{row.revision}</Button></div>
      </article>)}
    </>}
    <div className="crm-uxd-pager">
      {pages.length > 0 && <Button disabled={query.isFetching} onClick={() => { restore.current = undefined; setMoved(false); setPages(pages.slice(0, -1)); }}>{t("上一页", "Previous")}</Button>}
      {page?.next && <Button onClick={() => { restore.current = undefined; setMoved(false); setPages([...pages, page.next!]); }}>{t("下一页", "Next")}</Button>}
    </div>
  </section>;
}
