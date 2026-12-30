/** 交接只展示当前获权责任及原发送最小结果，不接管原岗位或继承外发批准。 */
import type { CrmCustomerHandoffScope } from "@rental-os/crm-core/contracts";
import { useLocale } from "@rental-os/platform-admin/core";
import { matterTime } from "./customer-matter-editor";
export function HandoffGroups({ matters = [], outreach, serviceHandoffRequired }: Pick<CrmCustomerHandoffScope, "matters" | "outreach" | "serviceHandoffRequired">) {
  const { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  return <section className="crm-uxd-stack" aria-label={t("未结责任和原结果", "Responsibilities and original results")}>
    <h3>{t("可改派的事项与承诺", "Requests and commitments for reassignment")}</h3>
    {!matters.length && <p>{t("本次未核到待交接事项，其他范围仍须分别核实。", "No transferable request found. Other scopes remain separate.")}</p>}
    {matters.map(row => <article className="crm-followup-item" key={row.id}>
      <strong>{row.id} · v{row.revision}</strong>
      {row.promiseAt && <p>{t("答复期限", "Reply deadline")} · {row.promiseAt}</p>}
      {row.nextAt && <p>{t("下次核对", "Next check")} · {row.nextAt}</p>}
      {row.pendingRequests !== undefined && <p>{t("待追办岗位请求", "Team follow-ups")} · {row.pendingRequests}</p>}
      {row.marketingPaused && <p>{t("营销暂停保持", "Marketing hold remains")}</p>}
    </article>)}
    <h3>{t("须重新审查", "Requires fresh review")}</h3>
    <p>{t("旧委托、排期、待批草稿和联系许可不转移。交接后按现权重新准备，不能沿前任批准发送。", "Delegations, schedules, drafts and contact permissions do not transfer. Prepare under current authority.")}</p>
    {outreach?.coverage === "available" ? <p>{t("待审或已批未派发意图", "Pending approval or approved unsent intents")} · {outreach.reviewCount}</p>
      : <p>{t("权限未覆盖触达资料，不能据此判断没有待发工作。", "Outreach unavailable. This does not establish that no pending work exists.")}</p>}
    <h3>{t("仅核对原发送", "Read original sending results only")}</h3>
    {outreach?.coverage === "available" && <>
      {outreach.sending.map(row => <p key={row.intentId}>{t("原意图", "Intent")} · {row.intentId} · {t("原操作", "Operation")} · {row.operationId}
        {" · "}{row.state === "accepted" ? t("渠道已受理，送达另核", "Accepted by channel. Delivery separate") : row.state === "not_accepted" ? t("渠道未受理", "Not accepted")
          : t("结果待核，只查原号", "Unknown. Read original operation only")} · {matterTime(row.at, "UTC")}</p>)}
      {!outreach.sending.length && <p>{t("本次获权范围未核到原发送", "No original sending record found in scope")}</p>}
      {outreach.more && <p>{t("仅列前五十笔，余项仍须原获权来源核实。", "Only the first fifty sends are shown. Remaining results require source review.")}</p>}
    </>}
    <h3>{t("原岗位处理或待追办", "Original team work or follow-up")}</h3>
    <p>{t("岗位请求及租赁、运输、结算、票据的经办不随客户移动。拒接和待核保留原责任与期限。", "Industry processing does not transfer with customer ownership. Refusal and unknown results retain responsibilities and deadlines.")}</p>
    {serviceHandoffRequired && <p>{t("原服务跟进尚未处理，不能认定全部交接完成。", "Source service follow-up remains outstanding. Full handoff is incomplete.")}</p>}
  </section>;
}
