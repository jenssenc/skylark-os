/** 旧类别等待逐项选原依据。岗位请求只引用原项，提交仍由原事项事务重核。 */
import { useEffect, useState } from "react";
import { useCorePageHost, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Input, Select } from "@rental-os/platform-admin/ui";
import { CrmMatterWaitingInputSchema, crmMatterRequestPending, type CrmMatter, type CrmMatterScope,
  type CrmMatterWaitingInput, type CrmMatterWaitingDisposition, type CrmMatterReceipt } from "@rental-os/crm-core/contracts";
import { MatterActivityChoice, MatterActivityEvidence, type ActivityChoice } from "./customer-matter-activity";

export const waitingNames = { customer: ["等客户", "Customer"], internal: ["等内部协作", "Internal team"],
  business_result: ["等原业务结果", "Original result"], approval: ["等批准", "Approval"] } as const;
const targetNames = { ...waitingNames, blocker: ["原阻碍说明", "Original blocker note"] } as const;
const dispositions = { withdrawn: ["客户撤回", "Withdrawn by customer"], independent: ["本项独立解决", "Independently resolved"],
  result_verified: ["核原结果", "Original result checked"], transferred: ["另案承接", "Continued in another matter"] } as const;

export function MatterWaitingFields({ row, scope, disabled, onChange }: {
  row: CrmMatter; scope: CrmMatterScope; disabled: boolean; onChange(value?: CrmMatterWaitingInput): void;
}) {
  const { locale } = useLocale(), host = useCorePageHost(), { tenant, user } = useAdminSession();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const label = (pair: readonly [string, string]) => t(pair[0], pair[1]);
  const epoch = JSON.stringify([host.lifetimeKey, tenant?.tenantId, user?.id, scope, row.id, row.revision]);
  const blank = () => ({ epoch, target: "", mode: "", reason: "", disposition: "", activity: undefined as ActivityChoice | undefined });
  const [draft, setDraft] = useState(blank);
  const live = draft.epoch === epoch ? draft : blank();
  useEffect(() => { setDraft(previous => previous.epoch === epoch ? previous : blank()); }, [epoch]);
  const update = (value: Partial<typeof live>) => setDraft({ ...live, ...value });
  const selected = row.requests?.find(item => item.id === live.mode && !crmMatterRequestPending(item));
  const basis = live.mode === "communication" && live.activity
    ? { kind: "communication", disposition: live.disposition, activity: { scope, id: live.activity.id, revision: live.activity.revision } }
    : selected?.disposition ? { kind: "request", requestId: selected.id, expectedSourceRevision: selected.source.revision,
      expectedDispositionAt: selected.disposition.at, expectedDispositionKind: selected.disposition.kind } : undefined;
  const parsed = CrmMatterWaitingInputSchema.safeParse({ target: live.target, reason: live.reason, basis,
    at: live.mode === "communication" ? live.activity?.occurredAt : selected?.disposition?.at });
  const input = parsed.success ? parsed.data : undefined, serialized = JSON.stringify(input);
  useEffect(() => { onChange(input); }, [serialized, epoch, onChange]);
  const options = (row.requests ?? []).filter(item => !crmMatterRequestPending(item) && (live.target === "blocker" || item.waitingFor === live.target));
  return <section className="crm-uxd-stack">
    <p>{t("每次只核实一项原等待。相同类别不表示同一岗位请求，其他请求、承诺和期限保持。", "Review one original wait at a time. A shared category does not identify the same request. Other requests, commitments and deadlines remain.")}</p>
    <label className="crm-uxd-field"><span>{t("本次核实哪项原等待", "Original wait to review")}</span>
      <Select disabled={disabled} value={live.target || undefined} onChange={target => setDraft({ ...blank(), target })}
        options={[...(row.waitingFor ?? []).map(value => ({ value, label: label(waitingNames[value]) })),
          ...(row.blocker ? [{ value: "blocker", label: label(targetNames.blocker), disabled: Boolean(row.waitingFor?.length || row.requests?.some(crmMatterRequestPending)) }] : [])]} /></label>
    {row.blocker && <p>{t("原阻碍仍保留", "Original blocker remains")} · {row.blocker}</p>}
    {live.target && <>
      <label className="crm-uxd-field"><span>{t("沿原分项处置或原沟通核实", "Use an original request decision or communication")}</span>
        <Select disabled={disabled} value={live.mode || undefined} onChange={mode => update({ mode, activity: undefined, disposition: "" })}
          options={[{ value: "communication", label: t("核原沟通的客户撤回或独立解决", "Check withdrawal or independent resolution in an original communication") },
            ...options.map(item => ({ value: item.id, label: item.question + " · " + item.recipient + " · v" + item.source.revision }))]} /></label>
      {live.mode === "communication" && <>
        <label className="crm-uxd-field"><span>{t("本项处置", "Disposition for this wait")}</span>
          <Select disabled={disabled} value={live.disposition || undefined} onChange={disposition => update({ disposition })}
            options={[{ value: "withdrawn", label: label(dispositions.withdrawn) },
              ...(live.target === "business_result" ? [] : [{ value: "independent", label: label(dispositions.independent) }])]} /></label>
        <MatterActivityChoice scope={scope} disabled={disabled} value={live.activity} onChange={activity => update({ activity })} />
      </>}
      {selected?.disposition && <p>{t("只引用这条原项，提交时重核原处置及现权", "Only this original item is referenced. Its decision and current access are checked on submit")}
        {" · "}{selected.id} · v{selected.source.revision} · {label(dispositions[selected.disposition.kind])} · {selected.disposition.at}</p>}
      <label className="crm-uxd-field"><span>{t("本项解除依据", "Evidence for releasing this wait")}</span>
        <Input.TextArea disabled={disabled} rows={2} maxLength={500} value={live.reason} onChange={event => update({ reason: event.target.value })} /></label>
    </>}
    <p>{t("原阻碍说明须在分项等待与必需原结果核清后单独核实。只改检查时间或取消本次选择不会解除原责任。", "Review the blocker note separately after outstanding waits and required results. Changing the check time or clearing this selection does not release responsibilities.")}</p>
  </section>;
}

export function MatterWaitingDecision({ decision, scope }: { decision: CrmMatterWaitingDisposition; scope: CrmMatterScope }) {
  const { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const label = (pair: readonly [string, string]) => t(pair[0], pair[1]);
  return <section className="crm-uxd-stack">
    <p>{t("原等待解除时登记的依据", "Evidence recorded when the wait was released")} · {label(targetNames[decision.target])}
      {" · "}v{decision.expectedRevision} → v{decision.expectedRevision + 1} · {decision.by} · {decision.at} · {decision.reason}</p>
    {decision.blocker && <p>{decision.blocker}</p>}
    {decision.basis.kind === "communication" ? <>
      <p>{label(dispositions[decision.basis.disposition])}</p>
      <MatterActivityEvidence reference={decision.basis.activity} current={scope} />
    </> : <p>{t("引用原请求处置，原结果须按现权复核", "Original request decision referenced. Recheck results under current access")}
      {" · "}{decision.basis.requestId} · v{decision.basis.expectedSourceRevision} · {label(dispositions[decision.basis.expectedDispositionKind])} · {decision.basis.expectedDispositionAt}</p>}
  </section>;
}

export function MatterRequestDecision({ decision, scope }: {
  decision: NonNullable<CrmMatterReceipt["requestFollowup"]>; scope: CrmMatterScope;
}) {
  const { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const proof = decision.disposition;
  return <section className="crm-uxd-stack">
    <p>{t("同次原请求处置", "Request decision recorded in this operation")} · {decision.requestId}
      {" · "}{t("原事项修订", "Matter revision")} · v{decision.expectedRevision} → v{decision.expectedRevision + 1}</p>
    <p>{t("原请求引用", "Original request reference")} · {decision.source.coreId} · {decision.source.objectType}
      {" · "}{decision.source.objectId} · v{decision.source.revision}</p>
    {proof ? <>
      <p>{dispositions[proof.kind][locale === "en-US" ? 1 : 0]} · {proof.by} · {proof.at} · {proof.reason}</p>
      {proof.activity && <MatterActivityEvidence reference={proof.activity} current={scope} />}
      {proof.result && <p>{t("当时核到的原结果", "Original result recorded at that time")} · {proof.result.coreId}
        {" · "}{proof.result.objectType} · {proof.result.objectId} · v{proof.result.revision ?? t("未留修订", "No revision recorded")}</p>}
      {proof.continuationId && <p>{t("原另案接收号", "Original continuation operation")} · {proof.continuationId}</p>}
    </> : <p>{t("本项已恢复追办，其他责任保持。", "This follow-up was resumed. Other responsibilities remain.")}</p>}
  </section>;
}
