/** 复开前按现权核原结案，复开后沿所看修订回看前次结案。只读复用原历史，异议沿原命令与收据保存。 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Checkbox } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, type CrmMatter, type CrmMatterScope, type CrmMatterVersion } from "@rental-os/crm-core/contracts";
import { readMatterReopeningHistory, type MatterReopenReview } from "./matter-reopening-history";

type Props = { row: CrmMatter; scope: CrmMatterScope; expanded?: boolean;
  renderVersion(version: CrmMatterVersion): ReactNode; onAccessLost(): void;
  review?: { reason: string; disabled: boolean; onChange(value?: MatterReopenReview): void } };

export function MatterReopening(props: Props) {
  const host = useCorePageHost(), { tenant, user } = useAdminSession();
  const epoch = JSON.stringify([host.lifetimeKey, tenant?.tenantId, user?.id, props.scope, props.row.id, props.row.revision]);
  return <Reopening key={epoch} {...props} epoch={epoch} />;
}
function Reopening({ row, scope, expanded = false, renderVersion, onAccessLost, review, epoch }: Props & { epoch: string }) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), { locale } = useLocale(), { tenant, user } = useAdminSession();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const [open, setOpen] = useState(expanded || Boolean(review)), [checked, setChecked] = useState<string>();
  const allowed = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID, [{ resource: scope.objectType, action: "read" }]));
  const result = useQuery({ queryKey: [...queryKey, "matter-reopening-history", epoch], enabled: allowed && open,
    retry: false, gcTime: 0, staleTime: 0, meta: { liveRefresh: false }, queryFn: ({ signal }) => readMatterReopeningHistory(row, query =>
      request("/" + (scope.objectType === "customer" ? "customers" : "leads") + "/" + encodeURIComponent(scope.objectId)
        + "/matters/records/" + encodeURIComponent(row.id) + "/history", { method: "post", data: query, signal, retryAuthentication: false })) });
  const status = (result.error as { response?: { status?: number } })?.response?.status;
  useEffect(() => { if (!allowed || status === 401 || status === 403 || status === 404) onAccessLost(); }, [allowed, status, onAccessLost]);
  const source = allowed && open && result.isSuccess && !result.isFetching ? result.data : undefined;
  const reason = review?.reason.trim(), selection = JSON.stringify([epoch, source?.closure.matter.revision, reason]);
  const accepted = useMemo((): MatterReopenReview | undefined => source && review && reason && checked === selection
    ? { matterId: row.id, revision: row.revision, closureRevision: source.closure.matter.revision, reason } : undefined,
  [source, Boolean(review), reason, checked, selection, row.id, row.revision]);
  const onChange = review?.onChange;
  useEffect(() => { onChange?.(accepted); }, [onChange, accepted]);
  const reload = () => { setChecked(undefined); onChange?.(undefined); void result.refetch(); };
  if (!allowed || status === 401 || status === 403 || status === 404) return null;
  return <section className="crm-uxd-stack" aria-label={t("原结案与后续异议", "Original closure and later objection")}>
    {!open ? <Button onClick={() => setOpen(true)}>{row.state === "resolved" ? t("核对当次结案原版", "Review this original closure")
      : t("核对前次结案与异议", "Review the preceding closure and objection")}</Button> : <>
      {result.isFetching && <p role="status">{t("正在按现权核对原结案修订…", "Checking the original closure revision under current access…")}</p>}
      {result.isError && <Alert type="warning" title={t("原结案或异议依据仍待核", "Original closure or objection evidence is unverified")}
        description={t("未完成本次读取，旧内容已隐藏。保留原事项和操作号，不以其他轮次的结案代替。", "This read did not complete. Previous content is hidden. Keep the original matter and operation ID. Another closure does not replace this one.")}
        action={<Button disabled={review?.disabled} onClick={reload}>{t("重读原历史", "Read original history again")}</Button>} />}
      {source && <>
        <p><strong>{t("当次原结案", "The original closure for this cycle")}</strong> · {row.id} · v{source.closure.matter.revision}</p>
        {source.reopening && <>
          <p>{t("本次异议原因", "Objection recorded in this reopening")} · {source.reopening.reason}</p>
          <p>{t("本次复开修订及登记人", "Reopening revision and recording member")} · v{source.reopening.matter.revision - 1} → v{source.reopening.matter.revision}
            {" · "}{source.reopening.actorId} · {source.reopening.at}</p>
        </>}
        {renderVersion(source.closure)}
        <p>{t("以上保留当时结案与交付核对依据。当前行业结果仍须沿原业务现权读取，复开不重做交付、另案接收或恢复外发。",
          "This retains the closure and delivery evidence recorded at that time. Current industry results require current access to the original business. Reopening repeats no delivery or continuation acceptance and resumes no messages.")}</p>
        {review && <>
          <p><strong>{t("本次异议原因", "Reason for this objection")}</strong> · {reason || t("请填写本次异议原因后核对", "Enter the objection reason before reviewing")}</p>
          <Checkbox disabled={review.disabled || !reason} checked={Boolean(accepted)} onChange={event => setChecked(event.target.checked ? selection : undefined)}>
            {t("已核对上述原结案修订、交付依据和本次异议，仅沿原事项重新跟进。原承诺处置与营销暂停保持。",
              "I reviewed this original closure revision, delivery evidence and objection. Only this matter resumes follow-up. Original commitment dispositions and marketing holds remain.")}</Checkbox>
        </>}
      </>}
      {result.isSuccess && !result.isFetching && !source && <p>{t("截至所看修订未登记复开，不推定存在前次结案或异议。", "No reopening is recorded by the viewed revision. No preceding closure or objection is inferred.")}</p>}
      {result.isSuccess && <Button disabled={review?.disabled || result.isFetching} onClick={reload}>{t("按现权重读此轮历史", "Recheck this cycle under current access")}</Button>}
    </>}
  </section>;
}
