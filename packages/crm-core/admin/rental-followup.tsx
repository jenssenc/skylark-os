/** 从关联业务核对复租、续租与原服务回访。只读原页和原操作，
 * 不推算租赁资格、财务结清或联系许可，不补建服务记录与待办。 */
import { useState, type ReactNode } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { Button, useCorePageHost, useCoreSession } from "@rental-os/platform-admin/core";
import { CRM_CORE_ID, type CrmCustomer } from "@rental-os/crm-core/contracts";
import { CrmTimelinePageSchema, CrmTimelineReceiptLookupSchema, type CrmTimelineReceipt } from "@rental-os/crm-core/timeline-contracts";
import { Reading, useLabels, visible } from "./record-reading";

function OriginalPage({ pageId, customerId, children }: { pageId: string; customerId: string; children: ReactNode }) {
  const host = useCorePageHost(), cores = useCoreSession(), target = host.pages.get(corePageKey(CRM_CORE_ID, pageId));
  const current = () => target && host.canAccess(CRM_CORE_ID, target.definition.permissions)
    && cores.canAccess(CRM_CORE_ID, target.definition.permissions);
  if (!current()) return null;
  return <Button type="link" onClick={() => {
    if (visible() && current()) host.navigate(resolveCorePageLocation(host.pages, { coreId: CRM_CORE_ID, pageId, params: { customerId } }));
  }}>{children}</Button>;
}

function OriginalReceipt({ reference, scope }: { reference: Omit<CrmTimelineReceipt, "revision">; scope: string }) {
  const { text } = useLabels(), [open, setOpen] = useState(false);
  const activity = reference.action === "activity.recordService";
  const title = activity ? text("核对服务登记原结果", "Check the original service registration")
    : text("核对回访待办原结果", "Check the original follow-up creation");
  return <div>
    <Button aria-expanded={open} onClick={() => setOpen(value => !value)}>{title}</Button>
    {open && <Reading title={title} scope={scope} method="get" path={"/timeline-operations/" + encodeURIComponent(reference.operationId)}
      schema={CrmTimelineReceiptLookupSchema} matches={value => value.status === "unavailable"
        || value.receipt.operationId === reference.operationId && value.receipt.customerId === reference.customerId
        && value.receipt.action === reference.action && value.receipt.objectId === reference.objectId && value.receipt.revision === 1}
      unavailable={<p role="status">{text("原操作暂不可核实。保留原键，不重新登记或创建。",
        "The original operation cannot be verified. Keep its key. Do not register or create it again.")}</p>}>
      {value => value.status === "recorded" ? <p>{activity ? text("服务登记原收据已核实", "Original service registration receipt verified")
        : text("回访待办创建原收据已核实", "Original follow-up creation receipt verified")} · {value.receipt.operationId}</p>
        : <p role="status">{text("原结果未知，请从原服务记录页核实；不会重发。",
          "The original result is unknown. Verify it on the original service page. No operation is resubmitted.")}</p>}
    </Reading>}
  </div>;
}

export function CustomerRentalFollowup({ customer, scope }: { customer: CrmCustomer; scope: string }) {
  const { text, time } = useLabels(), host = useCorePageHost(), cores = useCoreSession();
  const timeline = host.pages.get(corePageKey(CRM_CORE_ID, "customer-timeline"));
  const canRead = timeline && host.canAccess(CRM_CORE_ID, timeline.definition.permissions)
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
      <h3 className="crm-uxd-card-title">{text("结算后的服务回访", "Post-settlement service follow-up")}</h3>
      <p>{text("原服务完成、服务记录登记及回访待办分别查原结果。规则须已发布且有效，原订单须已明确关联客户。规则和巡检同时到来时先核原工作，本页不发布规则、不新增记录或联系。完成时间不能证明账款结清，也不授予续租销售许可。",
        "Verify service completion, service registration and follow-up creation separately. The original rule must be published and valid, with an explicit customer link. Check existing work when a rule and watch coincide. This page publishes no rule, creates no record and contacts nobody. Completion time does not establish financial clearance or renewal marketing permission.")}</p>
      <p className="crm-uxd-note">{text("当前读口没有规则现行状态或租赁财务结清依据，只核对已有结果，是否允许新增回访仍待原规则与业务核实。",
        "This reader does not provide current rule status or rental financial clearance. It checks existing results only. Starting a new follow-up still requires the original rule and business checks.")}</p>
      <OriginalPage pageId="customer-timeline" customerId={customer.id}>{text("打开原服务记录与跟进", "Open original services and follow-ups")}</OriginalPage>
    </section>
    {canRead && <Reading key={currentScope} title={text("已登记的租赁服务与回访", "Registered rental services and follow-ups")}
      scope={currentScope} path="/timeline/query" body={{ customerId: customer.id, offset: 0, limit: 5 }} schema={CrmTimelinePageSchema}
      matches={data => [...data.activities, ...data.tasks].every(row => row.tenantId === customer.tenantId && row.customerId === customer.id)
        && data.activities.every(row => row.source.reference.tenantId === customer.tenantId)}
      unavailable={<p role="status">{text("服务记录或来源读权暂不可核实。其他获权业务仍可单独核对，不能据此认定未登记或重新创建。",
        "Service records or source access cannot be verified. Other authorized evidence remains independent. This does not establish that records are absent or may be recreated.")}</p>}>
      {data => {
        const activities = data.activities.filter(row => !row.revoked && row.source.reference.coreId === "rental"
          && row.source.reference.objectType === "order");
        const states = { pending: text("待回访", "Pending"), completed: text("回访待办已完成", "Follow-up task completed"), cancelled: text("回访待办已取消", "Follow-up task cancelled") };
        return <>
          <p className="crm-uxd-note">{text("仅核对原页本次每类最多五条记录，不代表全部服务或全部待办。回访完成不能计成续租或复租。",
            "This review covers at most five records of each kind from the original page. It does not cover all services or tasks. Follow-up completion is not a renewal or repeat rental.")}</p>
          {!activities.length && <p>{text("本次未读到可核对的租赁服务记录，登记情况仍需回原页核实。",
            "No rental service record was available in this window. Check registration on the original page.")}</p>}
          {activities.map(activity => <article className="crm-followup-item" key={activity.id + ":" + activity.revision + ":" + activity.source.factsHash}>
            <strong>{text("原服务完成", "Original service completed")} · {time(activity.occurredAt, "UTC")} · UTC</strong>
            <p>{text("来源订单", "Source order")} · {activity.source.reference.objectId} · {text("来源容器", "Source container")} · {activity.source.reference.container?.id ?? text("待核", "Unverified")}</p>
            <p>{text("登记时原单修订", "Source revision at registration")} · {activity.source.reference.revision ?? text("待核", "Unverified")}
              {" · "}{text("服务登记时间", "Service registered")} · {time(activity.recordedAt, "UTC")} · UTC</p>
            <p>{text("原服务收据", "Original service receipt")} · {activity.source.receipt.type} · {activity.source.receipt.id}</p>
            <OriginalReceipt scope={currentScope} reference={{ customerId: customer.id, operationId: activity.operationId,
              action: "activity.recordService", objectId: activity.id }} />
            {!data.tasks.some(task => task.activityId === activity.id && task.collaborationId === activity.collaborationId)
              && <p role="status">{text("本窗口未核到该服务的关联回访待办，是否已创建仍待原页核实，不会补建。",
                "This window does not verify a follow-up task for this service. Check its creation on the original page. No task is created here.")}</p>}
            {data.tasks.filter(task => task.activityId === activity.id && task.collaborationId === activity.collaborationId).map(task =>
              <div key={task.id + ":" + task.revision}>
                <p>{task.title} · {states[task.state]} · {text("期限", "Due")} {time(task.dueAt, "UTC")} · UTC</p>
                <OriginalReceipt scope={currentScope} reference={{ customerId: customer.id, operationId: task.operationId,
                  action: "task.createFollowUp", objectId: task.id }} />
              </div>)}
          </article>)}
          {(data.nextOffset !== null || data.tasks.some(task => !activities.some(activity => activity.id === task.activityId
            && activity.collaborationId === task.collaborationId))) && <p>{text("还有后页或服务记录不在本窗口的跟进，请回原页逐项核对。",
            "More pages or follow-ups with service records outside this window remain. Review them on the original page.")}</p>}
        </>;
      }}
    </Reading>}
  </>;
}
