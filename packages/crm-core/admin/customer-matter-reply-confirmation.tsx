/** 从原事项历史逐条选答复，确认活动独立选择。会话或原修订变化即清空选择，结果未知仍由原操作收据恢复。 */
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isCoreVersionSupported } from "@rental-os/core-contracts";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Checkbox, Input } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CRM_DATA_READABLE, CRM_MATTER_REPLY_CONFIRMATION_DATA_VERSION, CrmMatterHistorySchema,
  CrmMatterReplyEvidenceSchema, type CrmMatter, type CrmMatterReply, type CrmMatterReplyConfirmation,
  type CrmMatterActivity, type CrmMatterScope } from "@rental-os/crm-core/contracts";
import { MatterActivityChoice, MatterActivityEvidence, type ActivityChoice } from "./customer-matter-activity";

export type MatterReplyConfirmationInput = { replyId: string; replyRevision: number; replyRecipient: string;
  at: string; evidence: string; activity: CrmMatterActivity };

export function MatterReplyConfirmationFields({ row, scope, disabled, onChange }: {
  row: CrmMatter; scope: CrmMatterScope; disabled: boolean; onChange(value?: MatterReplyConfirmationInput): void;
}) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), { tenant, user } = useAdminSession(), { locale } = useLocale();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const epoch = JSON.stringify([host.lifetimeKey, tenant?.tenantId, user?.id, scope, row.id, row.revision]);
  const blank = () => ({ epoch, before: undefined as number | undefined, reply: undefined as CrmMatterReply | undefined,
    activity: undefined as ActivityChoice | undefined, evidence: "", reviewed: false });
  const [draft, setDraft] = useState(blank), live = draft.epoch === epoch ? draft : blank();
  useEffect(() => { setDraft(previous => previous.epoch === epoch ? previous : blank()); }, [epoch]);
  const update = (fields: Partial<typeof live>) => setDraft({ ...live, ...fields });
  const allowed = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID, [{ resource: scope.objectType, action: "read" }]));
  const available = Boolean(host.binding && isCoreVersionSupported(host.binding.dataVersion,
    { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_REPLY_CONFIRMATION_DATA_VERSION }));
  const activityAccess = host.canAccess(CRM_CORE_ID, [{ resource: "activity", action: "read" }]);
  const base = "/" + (scope.objectType === "customer" ? "customers" : "leads") + "/" + encodeURIComponent(scope.objectId)
    + "/matters/records/" + encodeURIComponent(row.id);
  const key = [...queryKey, "matter-reply-confirmation", epoch];
  const history = useQuery({ queryKey: [...key, "history", live.before], enabled: allowed, retry: false, gcTime: 0, staleTime: 0,
    meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const page = CrmMatterHistorySchema.parse(await request(base + "/history", { method: "post", signal,
        data: { before: live.before, limit: 8 }, retryAuthentication: false }));
      if (page.entries.some(entry => entry.matter.id !== row.id || entry.matter.revision > row.revision)) throw Error("Original reply history changed");
      return page;
    } });
  const checked = useQuery({ queryKey: [...key, "selected", live.reply?.id, live.reply?.revision], enabled: allowed && Boolean(live.reply),
    retry: false, gcTime: 0, staleTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const chosen = live.reply;
      if (!chosen) throw Error("Select original reply");
      const proof = CrmMatterReplyEvidenceSchema.parse(await request(base + "/reply-evidence", { method: "post", signal,
        data: { replyId: chosen.id, replyRevision: chosen.revision, revision: row.revision }, retryAuthentication: false }));
      if (proof.replyId !== chosen.id || proof.replyRevision !== chosen.revision || proof.revision !== row.revision
        || proof.recipient !== chosen.recipient || proof.employeeRecord.by !== chosen.recordedBy || proof.employeeRecord.at !== chosen.recordedAt)
        throw Error("Selected reply revision or recipient changed");
      return proof;
    } });
  const proof = allowed && checked.isSuccess && !checked.isFetching ? checked.data : undefined;
  const ready = useMemo((): MatterReplyConfirmationInput | undefined => {
    if (!allowed || !available || !activityAccess || !history.isSuccess || history.isFetching || !proof
      || proof.customerConfirmation !== "unavailable" || !live.reply || !live.activity || !live.reviewed
      || live.activity.occurredAt < live.reply.at || !live.evidence.trim()) return;
    return { replyId: live.reply.id, replyRevision: live.reply.revision, replyRecipient: live.reply.recipient,
      at: live.activity.occurredAt, evidence: live.evidence.trim(), activity: { scope, id: live.activity.id, revision: live.activity.revision } };
  }, [allowed, available, activityAccess, history.isSuccess, history.isFetching, proof, live, epoch]);
  useEffect(() => { onChange(ready); }, [ready, onChange]);
  const page = allowed && history.isSuccess && !history.isFetching ? history.data : undefined;
  const replies = (page?.entries ?? []).filter(entry => entry.action === "reply" && entry.matter.lastReply?.revision === entry.matter.revision)
    .flatMap(entry => entry.matter.lastReply ? [entry.matter.lastReply] : []);
  const choose = (reply: CrmMatterReply | undefined, before: number | undefined) => {
    onChange(undefined); setDraft({ ...blank(), before, reply });
  };
  if (!allowed) return <p>{t("当前无权读取原答复，确认仍待核。", "Original replies are unavailable under current access. Confirmation remains unverified.")}</p>;
  return <section className="crm-uxd-stack" aria-label={t("逐条选择原答复确认", "Confirm a selected original reply")}>
    <p>{t("先按原答复号与创建修订选择一条，再单独核本次客户确认活动与对象。确认较早答复不会覆盖最新答复，也不结束索赔或其他承诺。",
      "Select an original reply by ID and creation revision, then separately check the customer's confirmation activity and recipient. Confirming an earlier reply preserves the latest reply, claims and other commitments.")}</p>
    {!available && <Alert type="warning" title={t("逐条答复确认的数据版本尚未准备", "The data version for individual reply confirmations is not ready")} />}
    {history.isFetching && <p role="status">{t("正在读取原答复历史…", "Loading original reply history…")}</p>}
    {history.isError && <Alert type="warning" title={t("原答复历史读取未完成", "Reply history could not be read")}
      action={<Button disabled={disabled} onClick={() => void history.refetch()}>{t("重试", "Retry")}</Button>} />}
    {page && !replies.length && <p>{t("本页没有原答复登记，可继续翻页核对。", "No original replies on this page. Check another page.")}</p>}
    {replies.map(reply => <div className="crm-followup-item" key={reply.id}>
      <strong>{reply.recipient} · {reply.id} · v{reply.revision}</strong><p>{reply.at} · {reply.summary}</p>
      <Button disabled={disabled || checked.isFetching} onClick={() => choose(reply, live.before)}>{t("核对这条原答复", "Review this original reply")}</Button>
    </div>)}
    <div className="crm-uxd-pager">
      {live.before && <Button disabled={disabled} onClick={() => choose(undefined, undefined)}>{t("首页", "First")}</Button>}
      {page?.next && <Button disabled={disabled} onClick={() => choose(undefined, page.next)}>{t("下一页", "Next")}</Button>}
    </div>
    {checked.isFetching && <p role="status">{t("正在核对所选原答复与已有确认…", "Checking the selected reply and existing confirmation…")}</p>}
    {live.reply && checked.isError && <Alert type="warning" title={t("所选答复仍待核，不能提交确认", "The selected reply remains unverified")}
      action={<Button disabled={disabled} onClick={() => void checked.refetch()}>{t("按原号重读", "Read the original again")}</Button>} />}
    {live.reply && proof && <>
      <p><strong>{t("本次只确认这条答复", "Only this reply is selected for confirmation")}</strong> · {live.reply.id} · v{live.reply.revision}
        {" · "}{live.reply.recipient} · {live.reply.summary}</p>
      {live.reply.activity && <MatterActivityEvidence reference={live.reply.activity} current={scope} />}
      {proof.customerConfirmation === "employee_recorded" ? <>
        <p>{t("这条答复已有客户确认，请查原依据，不重复登记。", "Confirmation is already recorded for this reply. Review its original evidence.")}</p>
        {proof.confirmation && <MatterActivityEvidence reference={proof.confirmation.activity} current={scope} />}
        {proof.confirmationRecord && <MatterReplyConfirmationRecord record={proof.confirmationRecord} scope={scope} />}
      </> : <>
        <MatterActivityChoice scope={scope} value={live.activity} disabled={disabled} onChange={activity => update({ activity, reviewed: false })} />
        {live.activity && live.activity.occurredAt < live.reply.at && <p role="alert">{t("确认活动早于所选答复，请核对原活动。", "The confirmation activity predates the selected reply. Check the original activity.")}</p>}
        {!activityAccess && <p>{t("当前无权核对确认活动，保留待核。", "Confirmation activity is unavailable under current access.")}</p>}
        <label className="crm-uxd-field"><span>{t("客户明确确认的内容", "What the customer explicitly confirmed")}</span>
          <Input.TextArea disabled={disabled} rows={2} maxLength={500} value={live.evidence} onChange={event => update({ evidence: event.target.value, reviewed: false })} /></label>
        <Checkbox disabled={disabled || !live.activity} checked={live.reviewed} onChange={event => update({ reviewed: event.target.checked })}>
          {t("已核对该活动中客户确认的是上面这条答复及原对象，其他答复和未结责任保持。", "I checked that this activity confirms the selected reply and recipient. Other replies and outstanding responsibilities remain unchanged.")}</Checkbox>
      </>}
    </>}
    <p>{t("员工登记、渠道收妥、客户确认和业务解决分别核对。缺旧依据继续待核，提交失联只查原操作号。", "Staff records, channel acceptance, customer confirmation and business resolution are checked separately. Missing historical evidence remains unverified. Check the original operation ID after a lost response.")}</p>
  </section>;
}

export function MatterReplyConfirmationRecord({ record, scope }: { record: CrmMatterReplyConfirmation; scope: CrmMatterScope }) {
  const { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  return <section className="crm-uxd-stack">
    <p><strong>{t("员工登记的这条客户确认", "Customer confirmation recorded by staff for this reply")}</strong>
      {" · "}{record.replyId} · v{record.replyRevision} · {record.recipient}</p>
    <p>{record.evidence} · {record.by} · {record.at}</p>
    <p>{t("原确认操作", "Original confirmation operation")} · {record.operationId} · {t("事项修订", "Matter revision")}
      {" · "}v{record.expectedRevision} → v{record.expectedRevision + 1}</p>
    <MatterActivityEvidence reference={record.activity} current={scope} />
    <p>{t("这是当时登记的确认，当前依据须按现权重读，不代表其他答复已确认或原业务已解决。", "This retains the confirmation recorded at that time. Recheck its evidence under current access. Other replies and original business results remain separate.")}</p>
  </section>;
}
