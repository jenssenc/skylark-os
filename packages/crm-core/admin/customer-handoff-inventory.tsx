/** 按原成员逐客户盘点。候选接收人只读取本人的最小待接手记录，切换身份即卸载。 */
import { useState, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, isCoreVersionSupported, resolveCorePageLocation, type CoreAdminContribution } from "@rental-os/core-contracts";
import { CorePage, useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Input, Select } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CRM_DATA_READABLE, CRM_HANDOFF_DATA_VERSION, CrmHandoffInventorySchema,
  CrmMemberIdSchema, type CrmHandoffInventoryQuery } from "@rental-os/crm-core/contracts";
export function CrmHandoffInventoryPage() {
  const host = useCorePageHost(), { tenant, user } = useAdminSession();
  const { locale } = useLocale();
  if (!tenant?.tenantId || !user?.id || !host.binding || !isCoreVersionSupported(host.binding.dataVersion,
    { ...CRM_DATA_READABLE, minInclusive: CRM_HANDOFF_DATA_VERSION })) return <CorePage><p>{locale === "en-US"
      ? "Handoff inventory is unavailable for this identity or data version." : "当前身份或数据版本不能盘点交接。"}</p></CorePage>;
  return <Inventory key={JSON.stringify([host.lifetimeKey, tenant.tenantId, user.id])} memberId={user.id} />;
}
function Inventory({ memberId }: { memberId: string }) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), { locale } = useLocale();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const [member, setMember] = useState(memberId), [query, setQuery] = useState(memberId), [after, setAfter] = useState<string>();
  const [filter, setFilter] = useState<CrmHandoffInventoryQuery["filter"]>("pending"), [invalid, setInvalid] = useState(false);
  const page = useQuery({ queryKey: [...queryKey, "handoff-inventory", host.lifetimeKey, query, filter, after], retry: false, gcTime: 0,
    meta: { liveRefresh: false }, queryFn: async ({ signal }) => CrmHandoffInventorySchema.parse(await request("/customer-handoffs/query", {
      method: "post", data: { memberId: query, filter, after, limit: 20 }, signal, retryAuthentication: false })) });
  type Target = "customer-handoff" | "customer-handoff-receive";
  const canOpen = (pageId: Target) => {
    const target = host.pages.get(corePageKey(CRM_CORE_ID, pageId));
    return Boolean(target && host.canAccess(CRM_CORE_ID, target.definition.permissions));
  };
  function open(pageId: Target, customerId: string, requestId?: string) {
    if (!canOpen(pageId)) return;
    const path = resolveCorePageLocation(host.pages, { coreId: CRM_CORE_ID, pageId, params: requestId ? { customerId, requestId } : { customerId } });
    if (path) host.navigate(path);
  }
  const previewAllowed = canOpen("customer-handoff");
  const rows = page.isSuccess && !page.isFetching ? page.data.rows : [];
  return <CorePage summary={t("按原成员盘点，再逐客户办理。原账号撤权不等待资料交完。", "Inventory by source member, then process customers independently. Identity revocation does not wait for handoff.")}>
    <div className="crm-uxd-stack">
      <p>{t("待接手按候选成员查询，客户与追办按原管理成员查询。", "Pending handoffs use the nominated member. Customer and follow-up lists use the current managing member.")}</p>
      <Input aria-label={t("盘点成员号", "Member ID")} value={member} onChange={event => setMember(event.target.value)} maxLength={191} />
      <Button onClick={() => { const value = CrmMemberIdSchema.safeParse(member); setInvalid(!value.success); if (value.success) { setAfter(undefined); setQuery(value.data); } }}>{t("盘点该成员", "Inspect member")}</Button>
      {invalid && <p role="alert">{t("请填写有效原成员号", "Enter a valid member ID")}</p>}
      <Select value={filter} aria-label={t("交接盘点范围", "Handoff inventory scope")} options={[["pending", t("待我接手", "Awaiting acceptance")], ["member", t("成员客户与未结责任", "Member customers and responsibilities")], ["attention", t("拒接或无人接手追办", "Refused or unassigned follow-up")]].map(([value, label]) => ({ value, label }))}
        onChange={value => { setAfter(undefined); setFilter(value as CrmHandoffInventoryQuery["filter"]); }} />
      {filter !== "pending" && !previewAllowed && <Alert type="info" title={t("当前身份不能进入交接预览，原责任继续保留。", "Handoff preview is unavailable for this identity. Original responsibilities remain.")} />}
      {page.isFetching && <p role="status">{t("正在按现权盘点…", "Checking current access…")}</p>}
      {page.isError && <Alert type="warning" title={t("当前盘点不可读，责任未改变", "Inventory unavailable. Responsibilities unchanged")}
        action={<Button onClick={() => void page.refetch()}>{t("重新读取", "Retry")}</Button>} />}
      {page.isSuccess && !page.isFetching && <>
        <p>{t("所选成员状态", "Selected member state")} · {page.data.accountState === "active" ? t("启用，业务资格另核", "Active, eligibility separate")
          : page.data.accountState === "inactive" ? t("已停用，遗留责任继续追办", "Inactive, responsibilities remain") : t("暂不可核", "Unavailable")} · {page.data.asOf}</p>
        {!page.data.available && <p>{t("数据准备尚未就绪", "Data preparation incomplete")}</p>}
        {!rows.length && page.data.available && <p>{t("当前获权页没有匹配记录，其他范围未据此清结。", "No matching records on this authorized page. Other scopes remain unverified.")}</p>}
      </>}
      {rows.map(row => <article className="crm-followup-item" key={row.customerId}>
        <strong>{row.name}</strong><p>{row.customerId} · {t("原责任人", "Owner")} {row.ownerId} · v{row.revision}</p>
        <p>{t("未结事项", "Open requests")} {row.openCount} · {t("待接手", "Awaiting acceptance")} {row.awaitingCount} · {t("待追办", "Needs follow-up")} {row.attentionCount}</p>
        {row.promiseAt && <p>{t("最早答复期限", "Earliest reply deadline")} · {row.promiseAt}</p>}
        {row.nextAt && <p>{t("下一次检查", "Next check")} · {row.nextAt}</p>}
        {row.handoffRequestId && <Button disabled={!canOpen("customer-handoff-receive")}
          onClick={() => open("customer-handoff-receive", row.customerId, row.handoffRequestId)}>{t("核对原接手记录", "Review original handoff")}</Button>}
        {filter !== "pending" && <Button disabled={!previewAllowed} onClick={() => open("customer-handoff", row.customerId)}>{t("逐项预览或登记追办", "Preview or record follow-up")}</Button>}
      </article>)}
      <div className="crm-uxd-toolbar">{page.isSuccess && !page.isFetching && page.data.next && <Button onClick={() => setAfter(page.data.next)}>{t("下一页客户", "Next customers")}</Button>}
        {after && <Button onClick={() => setAfter(undefined)}>{t("返回首批", "First page")}</Button>}
        <Button disabled={page.isFetching} onClick={() => void page.refetch()}>{t("刷新当前盘点", "Refresh inventory")}</Button></div>
    </div>
  </CorePage>;
}
export function crmHandoffInventoryPages(): CoreAdminContribution<ComponentType>["pages"] {
  return [{ id: "customer-handoff-inventory", path: "/customer-handoffs", title: { default: "待接手与交接盘点", translations: { "en-US": "Handoff inventory" } },
    permissions: [{ resource: "customer", action: "read" }], component: CrmHandoffInventoryPage }];
}
