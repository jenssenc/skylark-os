/** 只显示当前事项的获权关联候选及逐项复核结果。失权、换版或局部读取失败不沿用旧行业引用。 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Select } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmMatterBusinessOptionsSchema, CrmMatterBusinessEvidenceSchema,
  type CrmMatter, type CrmMatterScope, type CrmMatterBusinessSource, type CrmMatterBusinessChoice, type CrmMatterBusinessProof } from "@rental-os/crm-core/contracts";

function useBusinessQuery(scope: CrmMatterScope, row: CrmMatter, path: "business-options" | "business-evidence", enabled: boolean) {
  const { request, queryKey } = useCoreRequest(), host = useCorePageHost(), { tenant, user } = useAdminSession();
  const allowed = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID, [{ resource: scope.objectType, action: "read" }]));
  const result = useQuery({ queryKey: [...queryKey, path, host.lifetimeKey, tenant?.tenantId, user?.id, scope, row.id, row.revision],
    enabled: enabled && allowed, gcTime: 0, staleTime: 0, retry: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const base = "/" + (scope.objectType === "customer" ? "customers" : "leads") + "/" + encodeURIComponent(scope.objectId)
        + "/matters/records/" + encodeURIComponent(row.id) + "/" + path;
      const response = await request(base, { method: "post", signal, retryAuthentication: false, data: { revision: row.revision } });
      const value = path === "business-options" ? CrmMatterBusinessOptionsSchema.parse(response) : CrmMatterBusinessEvidenceSchema.parse(response);
      if (value.matterId !== row.id || value.revision !== row.revision) throw Error("Matter association mismatch");
      return value;
    } });
  return { allowed, result, data: allowed && result.isSuccess && !result.isFetching ? result.data : undefined };
}
const reference = (value: CrmMatterBusinessSource) => value.coreId + " · " + value.objectType + " · " + value.objectId + " · v" + value.revision
  + (value.container ? " · " + value.container.type + " " + value.container.id : "");
function Proof({ value }: { value: CrmMatterBusinessProof }) {
  const { locale } = useLocale(), t = (zh: string, en: string) => locale === "en-US" ? en : zh;
  return <div className="crm-uxd-stack">
    <p>{t("项目", "Project")} · {reference(value.project)}</p>
    {value.transport.map(row => <p key={reference(row.reference)}>{row.kind === "batch" ? t("货物批次", "Cargo batch") : t("运输区段", "Transport segment")} · {reference(row.reference)}</p>)}
    {value.rentalOrder && <p>{t("租赁订单", "Rental order")} · {reference(value.rentalOrder)}</p>}
    {value.equipment.map(row => <p key={reference(row)}>{t("设备", "Equipment")} · {reference(row)}</p>)}
    <p>{t("原关联来源", "Original association source")} · {reference(value.source)}</p><p>{value.basis}</p>
  </div>;
}
export function MatterBusinessChoice({ scope, row, parentRevision, disabled, value, onChange }: {
  scope: CrmMatterScope; row: CrmMatter; parentRevision: number; disabled: boolean;
  value?: CrmMatterBusinessChoice; onChange(value: CrmMatterBusinessChoice | undefined): void;
}) {
  const { locale } = useLocale(), t = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const { allowed, result, data } = useBusinessQuery(scope, row, "business-options", true);
  const candidates = data && "candidates" in data && data.parentRevision === parentRevision ? data.candidates : undefined;
  const options = candidates?.status === "observed" ? candidates.options : [];
  const selected = value && options.findIndex(row => JSON.stringify(row.proof.source) === JSON.stringify(value.source) && row.fingerprint === value.expectedFingerprint);
  const match = typeof selected === "number" && selected >= 0 ? selected : undefined;
  useEffect(() => { if (!allowed || result.isFetching || match === undefined) onChange(undefined); }, [allowed, result.isFetching, match, onChange]);
  return <section className="crm-uxd-stack">
    {result.isFetching && <p role="status">{t("正在核对本事项的项目来源…", "Checking project sources for this request…")}</p>}
    {result.isError && <Alert type="warning" title={t("来源读取未完成，请保留原事项跟进", "Source lookup incomplete. Keep following up.")}
      action={<Button disabled={disabled} onClick={() => void result.refetch()}>{t("重查来源", "Retry source lookup")}</Button>} />}
    {candidates?.status === "unavailable" && <p>{t("正式关联来源未装配、版本未准备或当前无权核实。不能把同一客户的单据直接拼成一个项目。",
      "The formal association source is unavailable. Customer identity alone cannot link orders into one project.")}</p>}
    {candidates?.status === "observed" && !candidates.complete && <p>{t("这里只包含部分获权候选，请在原业务缩小范围后重查。", "Only some authorized options are listed. Narrow the source scope and reload.")}</p>}
    {candidates?.status === "observed" && candidates.complete && !options.length && <p>{t("当前获权范围没有已核实的项目关联。", "No verified associations in the current authorized scope.")}</p>}
    {options.length > 0 && <label className="crm-uxd-field"><span>{t("选择同一项目的原关联", "Select the original project association")}</span>
      <Select disabled={disabled || !allowed || result.isFetching} value={match === undefined ? undefined : String(match)}
        options={options.map((row, index) => ({ value: String(index), label: row.title + " · " + row.proof.project.objectId }))}
        onChange={key => { const choice = options[Number(key)]; onChange(choice ? { source: choice.proof.source, expectedFingerprint: choice.fingerprint } : undefined); }} /></label>}
    {match !== undefined && <Proof value={options[match].proof} />}
  </section>;
}
export function MatterBusinessLinks({ row, scope }: { row: CrmMatter; scope: CrmMatterScope }) {
  const { locale } = useLocale(), t = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const [open, setOpen] = useState(false), { allowed, result, data } = useBusinessQuery(scope, row, "business-evidence", open);
  const evidence = open && data && "links" in data ? data : undefined;
  if (!row.businessLinks?.length) return null;
  return <section className="crm-uxd-stack" aria-label={t("项目与原单关联", "Project and order associations")}>
    <div><Button disabled={!allowed} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t("收起关联核对", "Hide association review") : t("核对项目、批次及租赁原单关联", "Review project, cargo and rental associations")}</Button></div>
    {row.businessLinks.map(link => {
      const item = evidence?.links.find(row => row.id === link.id);
      return <article key={link.id} className="crm-followup-item">
        <strong>{t("事项关联", "Request association")} · {link.id}</strong><p>{link.recordedBy} · {link.recordedAt} · {link.reason}</p>
        {link.released ? <p>{t("已解除原关联，依赖它的旧结论与未执行提案须重新核实。", "Association released. Dependent conclusions and unexecuted proposals need review.")} {link.released.reason}</p>
          : item?.status === "verified" ? <><p>{t("本次获权核实", "Verified under current authority")} · {item.observedAt}</p><Proof value={item.proof} /></>
          : <p>{item?.status === "changed" ? t("原来源或关联修订已变化，请更正关联后重新核实。", "Source or association revision changed. Correct the association and review again.")
            : t("关联仍待现权核实，不能据历史引用比较时窗或批准办理。", "Association requires current verification. Historical references cannot support a schedule comparison or approval.")}</p>}
      </article>;
    })}
    {open && result.isFetching && <p role="status">{t("正在复核原来源…", "Rechecking original sources…")}</p>}
    {open && result.isError && <Alert type="warning" title={t("关联读取未完成，其他等待与答复期限保留", "Association lookup incomplete. Other waits and reply deadlines remain.")}
      action={<Button onClick={() => void result.refetch()}>{t("重新核对", "Retry")}</Button>} />}
    <p>{t("关联更正不改变原合同、租赁订单或对客承诺。行业办理仍回原业务。", "Association corrections do not change contracts, rental orders or customer commitments. Industry work stays in its original service.")}</p>
  </section>;
}
