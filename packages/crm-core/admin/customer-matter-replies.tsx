/** 只按当前事项权限读取原答复及独立渠道证据。查询失败保留待核，不创建发送或复用旧会话结果。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmMatterReplyEvidenceSchema, type CrmMatterReply, type CrmMatterScope } from "@rental-os/crm-core/contracts";
import { MatterActivityEvidence } from "./customer-matter-activity";

export function MatterReplyEvidence({ scope, matterId, revision, reply }: { scope: CrmMatterScope; matterId: string; revision: number; reply: Pick<CrmMatterReply, "id" | "revision" | "outreach"> }) {
  const { request, queryKey } = useCoreRequest(), { tenant, user } = useAdminSession(), host = useCorePageHost(), { locale } = useLocale();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const [open, setOpen] = useState(false);
  const allowed = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID, [{ resource: scope.objectType, action: "read" }]));
  const result = useQuery({ queryKey: [...queryKey, "matter-reply-evidence", host.lifetimeKey, tenant?.tenantId, user?.id, scope, matterId, reply.id, revision],
    enabled: open && allowed, gcTime: 0, staleTime: 0, retry: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const path = "/" + (scope.objectType === "customer" ? "customers" : "leads") + "/" + encodeURIComponent(scope.objectId)
        + "/matters/records/" + encodeURIComponent(matterId) + "/reply-evidence";
      const row = CrmMatterReplyEvidenceSchema.parse(await request(path, { method: "post", data: { replyId: reply.id, revision, replyRevision: reply.revision }, signal, retryAuthentication: false }));
      if (row.replyId !== reply.id || row.revision !== revision || row.replyRevision !== reply.revision) throw Error("Reply evidence mismatch");
      return row;
    } });
  const row = open && allowed && result.isSuccess && !result.isFetching ? result.data : undefined;
  const stage = (state: NonNullable<typeof row>["delivered"]["state"]) => ({ verified: t("已核原凭据", "Original evidence verified"),
    not_accepted: t("原渠道未受理", "Not accepted by channel"), pending: t("原结果待核，不重发", "Original result unconfirmed. Do not resend."),
    unavailable: t("未核到正式依据", "Evidence unavailable"), not_applicable: t("本次为人工沟通，不适用消息回执", "Not a message receipt") })[state];
  if (!allowed) return <p>{t("当前无权核对答复", "Reply evidence unavailable")}</p>;
  return <section className="crm-uxd-stack" aria-label={t("答复证据", "Reply evidence")}>
    <div><Button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t("收起答复证据", "Hide reply evidence") : t("分别核对答复证据", "Check reply evidence")}</Button></div>
    {open && result.isFetching && <p role="status">{t("正在核对原证据…", "Checking original evidence…")}</p>}
    {open && result.isError && <Alert type="warning" title={t("答复证据读取未完成，保留待核", "Evidence remains unconfirmed")}
      action={<Button onClick={() => void result.refetch()}>{t("重新核对", "Retry")}</Button>} />}
    {row && <>
      <p>{t("员工登记", "Staff record")} · {row.employeeRecord.by} · {row.employeeRecord.at}</p>
      <p>{t("原渠道受理", "Channel acceptance")} · {stage(row.channelAccepted.state)}{row.channelAccepted.at && " · " + row.channelAccepted.at}</p>
      <p>{t("原消息送达", "Message delivery")} · {stage(row.delivered.state)}{row.delivered.at && " · " + row.delivered.at}</p>
      <p>{t("客户确认", "Customer confirmation")} · {row.customerConfirmation === "employee_recorded"
        ? t("员工已登记确认依据，请核原活动", "Confirmation recorded by staff. Review the original activity.") : t("尚无确认依据", "No confirmation evidence")}</p>
      {row.confirmation && <>
        <p>{row.recipient} · {row.confirmation.evidence} · {row.confirmation.by} · {row.confirmation.at}</p>
        <p>{t("本次原确认活动核对", "Confirmation activity checked now")} · {row.confirmationEvidence === "verified"
          ? t("原活动和引用修订相符", "The original activity and referenced revision match") : row.confirmationEvidence === "changed"
            ? t("原活动已变化，历史登记保留，当前确认依据待核", "The original activity changed. The staff record is retained and current evidence remains unverified")
            : t("当前未核到原活动依据", "Original activity evidence is unavailable")}</p>
        <MatterActivityEvidence reference={row.confirmation.activity} current={scope} />
      </>}
      {reply.outreach && <p>{t("以上只反映所引用原邮件的状态，请同时核对答复正文与对象。", "These are the referenced email results. Also verify its content and recipient.")}</p>}
    </>}
  </section>;
}
