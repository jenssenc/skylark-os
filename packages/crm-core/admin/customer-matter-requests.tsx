/** CRM 只保留对客追办与原请求引用，逐项回读受理事实。未装配时保留未交接，不代岗位接单。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmMatterRequestEvidenceSchema, crmMatterRequestPending, type CrmMatter, type CrmMatterScope } from "@rental-os/crm-core/contracts";
import { MatterActivityEvidence } from "./customer-matter-activity";
import { matterTime, waitingNames } from "./customer-matter-editor";

const requestStateNames = { submitted: ["原请求已提交，尚未受理", "Submitted, awaiting acceptance"],
  accepted: ["原岗位已受理", "Accepted by the original team"], needs_information: ["原岗位待补充", "Information needed"],
  returned: ["原岗位已退回，仍需追办", "Returned, follow-up required"], refused: ["原岗位已拒绝，仍需追办", "Refused, follow-up required"],
  answered: ["原岗位已有答复，须核结果", "Original reply available, verify result"] } as const;
export function MatterRequests({ row, current, asOf }: { row: CrmMatter; current: CrmMatterScope; asOf: string }) {
  return <>{row.requests?.map(item => <MatterRequest key={item.id} row={row} item={item} scope={current} asOf={asOf} />)}</>;
}
function MatterRequest({ row, item, scope, asOf }: { row: CrmMatter; item: NonNullable<CrmMatter["requests"]>[number]; scope: CrmMatterScope; asOf: string }) {
  const { request, queryKey } = useCoreRequest(), host = useCorePageHost(), { tenant, user } = useAdminSession(), { locale } = useLocale();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const [open, setOpen] = useState(false);
  const allowed = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID, [{ resource: scope.objectType, action: "read" }]));
  const result = useQuery({ queryKey: [...queryKey, "matter-request-evidence", host.lifetimeKey, tenant?.tenantId, user?.id, scope, row.id, row.revision, item.id],
    enabled: open && allowed, gcTime: 0, staleTime: 0, retry: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const path = "/" + (scope.objectType === "customer" ? "customers" : "leads") + "/" + encodeURIComponent(scope.objectId)
        + "/matters/records/" + encodeURIComponent(row.id) + "/request-evidence";
      const data = CrmMatterRequestEvidenceSchema.parse(await request(path, { method: "post", signal, retryAuthentication: false,
        data: { requestId: item.id, revision: row.revision } }));
      if (data.requestId !== item.id || data.revision !== row.revision) throw Error("Request evidence mismatch");
      return data.observation;
    } });
  const observed = open && allowed && result.isSuccess && !result.isFetching ? result.data : undefined;
  const disposition = item.disposition;
  return <section className="crm-uxd-stack" aria-label={t("岗位原请求", "Original team request")}>
    <p><strong>{item.question}</strong> · {t(waitingNames[item.waitingFor][0], waitingNames[item.waitingFor][1])}</p>
    <p>{item.source.coreId} · {item.source.objectType} · {item.source.objectId} · v{item.source.revision}</p>
    <p>{t("登记的接收岗位（仍须核原受理）", "Recorded receiving team, verify acceptance")} · {item.recipient}</p>
    <p>{t("对客追办人", "Customer follow-up owner")} · {row.ownerId} · {item.basis}</p>
    <p>{crmMatterRequestPending(item) && item.dueAt < asOf ? t("本项追办已到期", "This follow-up is due") : t("本项跟进期限", "Follow-up deadline")}
      {" · "}{matterTime(item.dueAt, item.timeZone)}{item.requiredResult && " · " + t("必需原结果", "Original result required")}</p>
    {disposition ? <>
      <p>{t("本项追办处置", "This follow-up decision")} · {disposition.kind === "withdrawn" ? t("客户撤回", "Withdrawn by customer")
        : disposition.kind === "independent" ? t("已据原沟通核本项独立解决", "Independently resolved per original communication")
          : disposition.kind === "transferred" ? t("已登记另案接收，仍须核原结果与当前责任", "Continuation recorded. Verify original results and current responsibility") : t("已核原岗位结果", "Original result verified")}
        {" · "}{disposition.reason} · {disposition.by} · {disposition.at}</p>
      {disposition.activity && <MatterActivityEvidence reference={disposition.activity} current={scope} />}
      {disposition.kind === "transferred" && item.requiredResult && !disposition.result && <p>{t("必需原结果仍待核，不因另案接收认定已履约或解决。", "Required original result remains unverified. Continuation does not fulfill or resolve it.")}</p>}
      {disposition.result && <p>{t("处置时结果引用", "Result reference at decision")} · {disposition.result.coreId} · {disposition.result.objectId} · v{disposition.result.revision ?? "—"}</p>}
    </> : <p>{t("尚未解除本项追办，拒绝、退回或无人受理均不转移对客责任。", "This follow-up remains open. Refusal, return or lack of acceptance does not transfer customer responsibility.")}</p>}
    <div><Button disabled={!allowed} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t("收起原请求核对", "Hide request check") : t("核对原受理、责任与结果", "Check original acceptance, responsibility and result")}</Button></div>
    {open && result.isFetching && <p role="status">{t("正在核对原请求…", "Checking original request…")}</p>}
    {open && result.isError && <Alert type="warning" title={t("原请求暂不可核，继续保留追办", "Original request unavailable. Follow-up remains.")}
      action={<Button onClick={() => void result.refetch()}>{t("重新核对", "Retry")}</Button>} />}
    {observed?.status === "unavailable" && <p>{t("未装配正式读口或未核到结果，尚不能确认已交接。", "No formal result is available. Handoff is unconfirmed.")}</p>}
    {observed?.status === "observed" && <>
      <p>{t(requestStateNames[observed.state][0], requestStateNames[observed.state][1])} · {t("核到的原责任", "Original responsibility")} · {observed.responsible}</p>
      <p>{t("核实时间", "Observed at")} · {observed.observedAt} · v{observed.source.revision}</p>
      {observed.source.revision !== item.source.revision && <p>{t("原请求已有新修订，请核当前结果。", "Original request revision changed. Review the current result.")}</p>}
      {observed.dueAt && <p>{t("原岗位期限", "Original team deadline")} · {observed.dueAt}</p>}
      {observed.shareableSummary && <p>{t("原读口允许转述的摘要", "Summary permitted by the source")} · {observed.shareableSummary}</p>}
      {observed.evidence && <p>{t("原结果引用", "Original result reference")} · {observed.evidence.coreId} · {observed.evidence.objectType} · {observed.evidence.objectId}</p>}
    </>}
  </section>;
}
