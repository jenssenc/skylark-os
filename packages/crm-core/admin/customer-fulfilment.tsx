/** 从当前客户分别核对已关联业务。每条来源独立刷新、撤下和回到原单，不按客户合并项目。 */
import { useState, useSyncExternalStore } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { Button, useCorePageHost, useCoreSession } from "@rental-os/platform-admin/core";
import { CrmRenewalReviewSchema, CrmTransportReviewSchema, type CrmCustomer, type CrmTransportReview } from "@rental-os/crm-core/contracts";
import { Reading, useLabels, subscribe, visible } from "./record-reading";

type Source = { customer: CrmCustomer; scope: string };
type Summary = NonNullable<CrmTransportReview["selected"]>;
type Contract = CrmTransportReview["contracts"][number];
function TransportLinks({ source, details = false }: { source: Pick<Contract, "enterpriseId" | "orderId">; details?: boolean }) {
  const { text } = useLabels(), host = useCorePageHost(), cores = useCoreSession();
  const { enterpriseId, orderId } = source;
  const link = (pageId: string, params: Record<string, string>, title: string) => {
    const target = host.pages.get(corePageKey("multimodal", pageId));
    const canRead = () => target && cores.canAccess("multimodal", target.definition.permissions);
    if (!canRead()) return null;
    return <Button type="link" onClick={() => {
      if (visible() && canRead()) host.navigate(resolveCorePageLocation(host.pages, { coreId: "multimodal", pageId, params }));
    }}>{title}</Button>;
  };
  return <div className="crm-uxd-row-actions">
    {details ? link("exceptions-order", { enterpriseId, orderId, side: "owner" }, text("核对签收与异常", "Review deliveries and incidents"))
      : link("orders-detail", { enterpriseId, kind: "order", recordId: orderId }, text("查看运输合同", "View contract"))}
  </div>;
}
function TransportStatus({ summary: row }: { summary: Summary }) {
  const { time, text } = useLabels();
  const issue = { refusal: text("拒收", "Refusal"), shortage: text("短少", "Shortage"), damage: text("货损", "Damage"),
    delay: text("延误", "Delay"), loss: text("丢失", "Loss"), return: text("退回", "Return"), other: text("其他异常", "Other incident") };
  const delivery = { offered: text("待签收", "Offered"), confirmed: text("已签收", "Signed"), cancelled: text("已取消", "Cancelled"),
    proxy_pending_verify: text("代签待核验", "Proxy verification pending"), proxy_disputed: text("代签有争议", "Proxy disputed") };
  const priority = row.incidentState === "open" || (row.openIncidents ?? 0) > 0 || row.deliveryState === "proxy_disputed" || (row.disputedDeliveries ?? 0) > 0;
  return <div className="crm-followup-item">
    {priority && <strong role="status">{text("有未解决异常或签收争议，先找履约负责人核实，再决定是否回访。",
      "An incident or signature dispute is open. Check with the service owner before follow-up.")}</strong>}
    {row.incidentCoverage === "partial" ? <p>{text("异常记录仅显示一部分，未结总数待核。", "Incident coverage is partial. The open count is unknown.")}</p>
      : <p>{text("未解决异常 ", "Open incidents ")}{row.openIncidents}</p>}
    {row.incidentCategory && row.incidentOccurredAt && <p>{text("最近更新的异常", "Last updated incident")} · {issue[row.incidentCategory]}
      {" · "}{time(row.incidentOccurredAt)} · {row.incidentResolvedAt ? text("已处理于 ", "Resolved ") + time(row.incidentResolvedAt) : text("待处理", "Open")}</p>}
    {row.deliveryCoverage === "partial" ? <p>{text("签收记录仅显示一部分，待核与争议总数未知。", "Partial delivery records. Pending and dispute totals are unknown.")}</p>
      : <p>{text("待签收或核验 ", "Pending or under review ")}{row.pendingDeliveries} · {text("签收争议 ", "Disputed ")}{row.disputedDeliveries}</p>}
    {row.deliveryState && <p>{text("最近更新的签收记录", "Last updated delivery")} · {delivery[row.deliveryState]}{row.signedAt && " · " + time(row.signedAt)}</p>}
    <p className="crm-uxd-note">{text("单批签收只对应这一批。客户是否认可处理结果，请查原沟通。",
      "A signature covers one delivery. Check the conversation for customer acceptance of the resolution.")}</p>
    <TransportLinks source={row} details />
  </div>;
}
function Transport({ customer, scope }: Source) {
  const { text, time } = useLabels(), [selection, setSelection] = useState<string>();
  return <Reading title={text("运输合同", "Transport contracts")} scope={scope} path={"/customers/" + customer.id + "/transport-review"}
    body={{ expectedRevision: customer.revision }} schema={CrmTransportReviewSchema}
    matches={data => data.customerId === customer.id && data.revision === customer.revision && data.selected === null}
    unavailable={<p role="status">{text("无法核实当前合同。请检查客户关联、合同版本和运输读权。", "Check the customer link, contract revision and transport access.")}</p>}>
    {data => <>
      <p className="crm-uxd-note">{time(data.observedAt)} · {data.coverage === "partial" ? text("仅部分可核实合同", "Partial contract coverage")
        : text("已关联且有权查看的确认合同", "Linked and accessible confirmed contracts")}</p>
      {!data.contracts.length && <p>{text("本次未读到可核对的合同，不能据此判断客户已停止发运。", "No contract was available. Shipping activity remains unknown.")}</p>}
      {selection && !data.contracts.some(row => row.selection === selection) && <p role="status">
        {text("原合同选择已失效，请按当前名单重新选择。", "The previous selection is no longer valid. Choose from the current list.")}</p>}
      {data.contracts.map(row => <article className="crm-followup-item" key={row.selection}>
        <div className="crm-followup-head"><strong>{row.internalNumber} · v{row.orderRevision}</strong>
          <Button onClick={() => setSelection(value => value === row.selection ? undefined : row.selection)}>
            {selection === row.selection ? text("收起履约", "Hide fulfilment") : text("核对履约", "Review fulfilment")}</Button></div>
        <span>{text("客户确认合同", "Contract accepted")} · {time(row.acceptedAt)}</span>
        <TransportLinks source={row} />
        {selection === row.selection && <Reading key={row.selection} title={text("所选合同履约", "Selected contract fulfilment")}
          scope={scope} path={"/customers/" + customer.id + "/transport-review"}
          body={{ expectedRevision: customer.revision, selection }} schema={CrmTransportReviewSchema}
          matches={detail => detail.customerId === customer.id && detail.revision === customer.revision
            && detail.selected?.selection === row.selection && detail.selected.enterpriseId === row.enterpriseId
            && detail.selected.orderId === row.orderId && detail.selected.orderRevision === row.orderRevision
            && detail.selected.acceptedAt === row.acceptedAt && detail.contracts.filter(item => item.selection === row.selection
              && item.enterpriseId === row.enterpriseId && item.orderId === row.orderId && item.orderRevision === row.orderRevision
              && item.acceptedAt === row.acceptedAt).length === 1}
          unavailable={<p role="status">{text("履约依据暂不可核实或读权已变化。合同名单仍单独核权，请返回原单或重新选择。",
            "Fulfilment is unavailable or access has changed. The contract list is checked separately. Open the original order or choose again.")}</p>}>
          {detail => detail.selected && <TransportStatus summary={detail.selected} />}
        </Reading>}
      </article>)}
    </>}
  </Reading>;
}
function Rental({ customer, scope }: Source) {
  const { text, time } = useLabels();
  return <Reading title={text("租赁归还", "Rental returns")} scope={scope} path={"/customers/" + customer.id + "/renewal-review"}
    body={{ expectedRevision: customer.revision }} schema={CrmRenewalReviewSchema}
    matches={data => data.customerId === customer.id && data.revision === customer.revision}
    unavailable={<p role="status">{text("暂时无法读取租赁依据，请检查客户关联、租赁空间和订单读权。", "Check the customer link, rental workspace and order access.")}</p>}>
    {data => <>
      <p className="crm-uxd-note">{time(data.observedAt)} · {data.mappingCoverage === "partial" ? text("仅部分关联可核实", "Partial link coverage")
        : text("已明确关联的可读订单", "Explicitly linked readable orders")}</p>
      {!data.orders.length && <p>{text("本次没有可核对的关联订单。", "No linked orders available for this review.")}</p>}
      {data.orders.map(row => <article className="crm-followup-item" key={row.hash}>
        <strong>{row.returnDue?.state === "pending" ? (row.returnDue.at < data.observedAt ? text("已过应还时间", "Past due") : text("应还时间", "Due")) + " · " + time(row.returnDue.at)
          : row.returnDue?.state === "not_pending" ? text("此单当前不在待还范围", "Return not pending") : text("应还时间待核实", "Return date unverified")}</strong>
        <p>{text("空间", "Workspace")} {row.workspaceId} · {text("订单", "Order")} {row.orderId}</p>
        {row.completedAt && <p>{text("订单完成时间", "Order completed")} · {time(row.completedAt)}</p>}
      </article>)}
    </>}
  </Reading>;
}
export function CustomerFulfilment({ customer }: { customer: CrmCustomer }) {
  const cores = useCoreSession(), host = useCorePageHost(), { text } = useLabels();
  const active = useSyncExternalStore(subscribe, visible, () => false), [expanded, setExpanded] = useState(false);
  const rental = cores.canAccess("rental", []), transport = cores.canAccess("multimodal", []);
  if (!active || cores.error || !cores.data || !rental && !transport) return null;
  const scope = (coreId: string) => JSON.stringify([host.lifetimeKey, customer.tenantId, customer.id, customer.revision,
    cores.data?.subjectId, cores.data?.cores.find(entry => entry.core.id === coreId)]);
  const rentalKey = scope("rental"), transportKey = scope("multimodal");
  return <section className="crm-uxd-stack">
    <div className="crm-followup-head"><h3 className="crm-uxd-card-title">{text("关联业务", "Linked business")}</h3>
      <Button aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? text("收起", "Collapse") : text("核对履约", "Review fulfilment")}</Button></div>
    {expanded && <>
      {rental && transport && <p className="crm-uxd-note">{text("这里只核对同一客户的业务。是否属于同一项目、能否更改时间，需查双方原单。",
        "These records share a customer. Verify project links and any schedule changes in the original orders.")}</p>}
      {transport && <Transport key={transportKey} customer={customer} scope={transportKey} />}
      {rental && <Rental key={rentalKey} customer={customer} scope={rentalKey} />}
    </>}
  </section>;
}
