/** 从关联业务核对复租、续租与原服务回访。只读原页和原操作，
 * 不推算租赁资格、财务结清或联系许可，不补建服务记录与待办。 */
import { useLayoutEffect, useMemo, type ReactNode } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost, useCoreSession } from "@rental-os/platform-admin/core";
import { Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, type CrmCustomer } from "@rental-os/crm-core/contracts";
import { useLabels, visible } from "./record-reading";
import { RentalServiceResults } from "./rental-service-review";
import { RentalRenewalResults } from "./rental-renewal-review";
import type { RetainedRenewalSelection } from "./rental-renewal-evidence";

function OriginalPage({ pageId, customerId, children }: { pageId: string; customerId: string; children: ReactNode }) {
  const host = useCorePageHost(), cores = useCoreSession(), target = host.pages.get(corePageKey(CRM_CORE_ID, pageId));
  const observation = useMemo(() => ({ active: false }), [host, target, customerId]);
  useLayoutEffect(() => { observation.active = true; return () => { observation.active = false; }; }, [observation]);
  const current = () => target && host.pages.get(corePageKey(CRM_CORE_ID, pageId)) === target && cores.isCurrent(CRM_CORE_ID)
    && host.canAccess(CRM_CORE_ID, target.definition.permissions)
    && cores.canAccess(CRM_CORE_ID, target.definition.permissions);
  if (!current()) return null;
  return <Button type="link" onClick={() => {
    if (observation.active && visible() && current()) host.navigate(resolveCorePageLocation(host.pages, { coreId: CRM_CORE_ID, pageId, params: { customerId } }));
  }}>{children}</Button>;
}

export function CustomerRentalFollowup({ customer, scope, renewalSelection }: { customer: CrmCustomer; scope: string; renewalSelection: RetainedRenewalSelection }) {
  const { text } = useLabels(), host = useCorePageHost(), cores = useCoreSession();
  const timeline = host.pages.get(corePageKey(CRM_CORE_ID, "customer-timeline"));
  const canRead = cores.isCurrent(CRM_CORE_ID) && timeline && host.canAccess(CRM_CORE_ID, timeline.definition.permissions)
    && cores.canAccess(CRM_CORE_ID, timeline.definition.permissions);
  const currentScope = JSON.stringify([scope, cores.data?.cores.find(entry => entry.core.id === CRM_CORE_ID)]);
  return <>
    <section className="crm-uxd-card" aria-label={text("租赁跟进核对", "Rental follow-up review")}>
      <h3 className="crm-uxd-card-title">{text("复租需求", "Repeat rental needs")}</h3>
      <p>{text("关联订单只覆盖明确关联的原单。当前缺少全部预订、历史活动与新需求依据，不能从空列表推断未预订，也不能自动预留。复租需核对新订单原结果。",
        "Linked orders cover explicit links only. Complete bookings, past events and new demand are unavailable here. An empty list does not establish that nothing is booked. Repeat rental requires the new order result.")}</p>
      <OriginalPage pageId="customer-opportunities" customerId={customer.id}>{text("核对已记录需求与商机", "Review recorded needs and opportunities")}</OriginalPage>
      <h3 className="crm-uxd-card-title">{text("在租与续租", "Current rental and renewal")}</h3>
      <p>{text("应还时间沿上方 Rental 原判断。日期到期不代表可续租，原批准只能建立本人 CRM 待办。待办创建、待办完成与正式续租结果分别核实。",
        "Due dates come from Rental above. A due date does not establish renewal eligibility. Approval creates only a CRM task. Verify task creation, task completion and formal renewal separately.")}</p>
      <div className="crm-uxd-row-actions">
        <OriginalPage pageId="customer-tasks" customerId={customer.id}>{text("核对客户原待办", "Review original customer tasks")}</OriginalPage>
      </div>
      <RentalRenewalResults customer={customer} scope={currentScope} retained={renewalSelection} />
      <h3 className="crm-uxd-card-title">{text("结算后的服务回访", "Post-settlement service follow-up")}</h3>
      <p>{text("原服务完成、服务记录登记及回访待办分别查原结果。规则须已发布且有效，原订单须已明确关联客户。规则和巡检同时到来时先核原工作，本页不发布规则、不新增记录或联系。完成时间不能证明账款结清，也不授予续租销售许可。",
        "Verify service completion, service registration and follow-up creation separately. The original rule must be published and valid, with an explicit customer link. Check existing work when a rule and watch coincide. This page publishes no rule, creates no record and contacts nobody. Completion time does not establish financial clearance or renewal marketing permission.")}</p>
      <p className="crm-uxd-note">{text("当前读口没有规则现行状态或租赁财务结清依据，只核对已有结果，是否允许新增回访仍待原规则与业务核实。",
        "This reader does not provide current rule status or rental financial clearance. It checks existing results only. Starting a new follow-up still requires the original rule and business checks.")}</p>
      <OriginalPage pageId="customer-timeline" customerId={customer.id}>{text("打开原服务记录与跟进", "Open original services and follow-ups")}</OriginalPage>
    </section>
    {canRead && <RentalServiceResults key={currentScope} customer={customer} scope={currentScope} />}
  </>;
}
