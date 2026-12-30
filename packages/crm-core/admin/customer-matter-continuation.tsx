/** 复用本人同一主关联的原事项读口选择接收去向，双边历史从登记页面重核，不从编号推断已接收。 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Checkbox, Select } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmMatterPageSchema, crmMatterRequestPending, type CrmMatter, type CrmMatterScope, type CrmMatterQuery } from "@rental-os/crm-core/contracts";
import { crmMatterLocation } from "./matter-location";

export type MatterContinuationChoice = { targetMatterId: string; expectedTargetRevision: number; accepted: boolean };
export function MatterContinuationChoice({ row, scope, parentRevision, disabled, value, onChange }: {
  row: CrmMatter; scope: CrmMatterScope; parentRevision: number; disabled: boolean;
  value?: MatterContinuationChoice; onChange(value: MatterContinuationChoice | undefined): void;
}) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), { tenant, user } = useAdminSession(), { locale } = useLocale();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const [after, setAfter] = useState<CrmMatterQuery["after"]>();
  const allowed = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID, [{ resource: scope.objectType, action: "read" }, { resource: scope.objectType, action: "update" }]));
  const result = useQuery({ queryKey: [...queryKey, "matter-continuation-options", host.lifetimeKey, tenant?.tenantId, user?.id, scope, row.id, row.revision, after],
    enabled: allowed, retry: false, gcTime: 0, staleTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const page = CrmMatterPageSchema.parse(await request("/" + (scope.objectType === "customer" ? "customers" : "leads")
        + "/" + encodeURIComponent(scope.objectId) + "/matters/query", { method: "post", signal, retryAuthentication: false,
        data: { state: "open", limit: 12, after } }));
      if (page.parentRevision !== parentRevision || page.archived || page.rows.some(item => item.scope.objectType !== scope.objectType
        || item.scope.objectId !== scope.objectId || item.ownerId !== user?.id)) throw Error("Matter continuation scope changed");
      return page;
    } });
  const page = allowed && result.isSuccess && !result.isFetching ? result.data : undefined;
  const options = page?.rows.filter(item => item.id !== row.id && item.state === "open" && (!item.handoff || item.handoff.state === "accepted")) ?? [];
  const selected = value && options.find(item => item.id === value.targetMatterId && item.revision === value.expectedTargetRevision);
  useEffect(() => { if (!selected) onChange(undefined); }, [Boolean(selected), onChange]);
  return <section className="crm-uxd-stack" aria-label={t("另案接收去向", "Receiving request")}>
    <p>{t("仅可选择同一客户或线索下由本人负责的另一在办事项。本人逐项确认接收，不代其他成员或原岗位接单。",
      "Select another open request you own under this customer or lead. Confirm each item yourself. This does not accept work for another member or team.")}</p>
    {!allowed && <Alert type="warning" title={t("当前无权核对接收去向，原追办保持。", "Receiving request unavailable. Original follow-up remains.")} />}
    {result.isFetching && <p role="status">{t("正在按现权读取原事项…", "Reading authorized requests…")}</p>}
    {result.isError && <Alert type="warning" title={t("未核到接收事项，请保留原追办并重读。", "Receiving request unconfirmed. Keep the original follow-up and reload.")} />}
    {page && <label className="crm-uxd-field"><span>{t("接收事项及当前修订", "Receiving request and revision")}</span>
      <Select aria-label={t("接收事项及当前修订", "Receiving request and revision")} disabled={disabled || !allowed} value={selected?.id}
        options={options.map(item => ({ value: item.id, label: item.request + " · " + item.id + " · v" + item.revision }))}
        onChange={id => { const item = options.find(item => item.id === id); onChange(item ? { targetMatterId: item.id, expectedTargetRevision: item.revision, accepted: false } : undefined); }} />
    </label>}
    {page && !options.length && <p>{t("本批没有可选接收事项，原追办仍保留。", "No receiving request in this batch. Original follow-up remains.")}</p>}
    {selected && <>
      <p>{t("接收负责人", "Receiving owner")} · {selected.ownerId} · {t("接收事项期望", "Expected outcome")} · {selected.expected}</p>
      <p>{t("目标原有待核项", "Other pending items at destination")} · {selected.requests?.filter(crmMatterRequestPending).length ?? 0}</p>
      <Checkbox checked={value?.accepted === true} disabled={disabled || !allowed} onChange={event => onChange({ ...value!, accepted: event.target.checked })}>
        {t("本人确认由此事项接收本次所选一项追办，继续保留原请求与期限。", "I confirm this request receives the selected follow-up with its original source and deadline.")}</Checkbox>
    </>}
    <div className="crm-uxd-row-actions">
      <Button disabled={disabled || !allowed || result.isFetching} onClick={() => { onChange(undefined); void result.refetch(); }}>{t("重读接收事项", "Reload receiving requests")}</Button>
      {page?.next && <Button disabled={disabled} onClick={() => { onChange(undefined); setAfter(page.next); }}>{t("下一批事项", "Next requests")}</Button>}
      {after && <Button disabled={disabled} onClick={() => { onChange(undefined); setAfter(undefined); }}>{t("返回首批", "First requests")}</Button>}
    </div>
  </section>;
}

export function MatterContinuations({ row, scope }: { row: CrmMatter; scope: CrmMatterScope }) {
  const host = useCorePageHost(), { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const open = (id: string, revision: number) => {
    const to = crmMatterLocation(scope, id, revision), page = host.pages.get(corePageKey(CRM_CORE_ID, to.pageId));
    if (page && host.canAccess(CRM_CORE_ID, page.definition.permissions)) host.navigate(resolveCorePageLocation(host.pages, to));
  };
  return <>{row.continuations?.map(link => <section className="crm-uxd-stack" key={link.operationId} aria-label={t("另案接收原记录", "Original continuation record")}>
    <p><strong>{link.source.matterId === row.id ? t("登记的另案接收去向", "Recorded continuation destination") : t("本事项登记的接收来源", "Recorded source received by this request")}</strong>
      {" · "}{link.acceptedBy} · {link.at} · {link.basis}</p>
    <p>{t("原操作", "Original operation")} · {link.operationId}</p>
    <p>{t("来源追办与修订", "Source follow-up and revision")} · {link.source.requestId} · v{link.source.expectedRevision} → v{link.source.revision}
      {" · "}{t("接收追办与修订", "Receiving follow-up and revision")} · {link.target.requestId} · v{link.target.expectedRevision} → v{link.target.revision}</p>
    <div className="crm-uxd-row-actions">{([link.source, link.target] as const).map((end, index) => <Button key={end.matterId}
      disabled={!host.canAccess(CRM_CORE_ID, [{ resource: scope.objectType, action: "read" }])} onClick={() => open(end.matterId, end.revision)}>
      {index === 0 ? t("核来源事项", "Review source request") : t("核接收事项", "Review receiving request")} · {end.matterId}</Button>)}</div>
    <p>{t("打开时重核当前权限和修订。另案接收不表示已答复、已履约或原业务已完成，复开也不重做接收。",
      "Opening rechecks current access and revisions. Receiving a follow-up does not verify a reply, commitment or business result. Reopening does not repeat acceptance.")}</p>
  </section>)}</>;
}
