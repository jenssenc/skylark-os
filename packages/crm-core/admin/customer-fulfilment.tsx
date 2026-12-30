/** 从当前客户或原事项分别核对业务与时间。每条来源独立刷新和撤下，
 * 同一项目、批次或区段及设备的正式关系未核明前，不拼单、不计算跨来源时间差。 */
import { useCallback, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { Alert, Button, CorePage, useCorePageHost, useCoreSession } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { CrmCustomerSchema, CrmIdSchema, CrmRevisionSchema, CrmMatterPageSchema,
  CrmRenewalReviewSchema, CrmTransportReviewSchema, type CrmCustomer, type CrmTransportReview } from "@rental-os/crm-core/contracts";
import { Reading, useLabels, subscribe, visible } from "./record-reading";
import { CustomerRentalFollowup } from "./rental-followup";
import { LinkedBusiness, canReviewLinkedBusiness } from "./business-availability";

type Source = { customer: CrmCustomer; scope: string };
type Summary = NonNullable<CrmTransportReview["selected"]>;
type Contract = CrmTransportReview["contracts"][number];
function ContractTiming({ row }: { row: Pick<Summary, "orderRevision" | "contractTiming"> & { orderUpdatedAt?: string } }) {
  const { text, time } = useLabels(), timing = row.contractTiming;
  if (!timing) return <p role="status">{text("当前运输读口未提供合同时间和项目修订，请从原合同核实。",
    "This transport reader does not provide contract timing or project revisions. Check the original contract.")}</p>;
  const project = timing.project;
  return <>
    <p>{text("合同修订", "Contract revision")} · v{row.orderRevision}{row.orderUpdatedAt && " · " + time(row.orderUpdatedAt, "UTC") + " · UTC"}</p>
    {project ? <p>{text("原运输项目与范围", "Original transport project and scope")} · {project.id} v{project.configurationRevision}
      {" · "}{project.scopeId} v{project.scopeRevision}{project.segmentId && " · " + text("区段 ", "Segment ") + project.segmentId}
      <br />{text("原范围约定时间", "Original scope schedule")} · {time(project.fromAt, "UTC")} — {time(project.untilAt, "UTC")} · UTC</p>
      : <p>{text("原合同未提供项目及区段依据。", "The contract does not provide project or segment evidence.")}</p>}
    <p>{text("客户要求到货", "Customer requested arrival")} · {timing.requestedArrivalAt ? time(timing.requestedArrivalAt, "UTC") + " · UTC" : text("未提供", "Not provided")}</p>
    <p>{text("已接受报价的约定到货", "Accepted quote arrival commitment")} · {timing.promisedArrivalAt ? time(timing.promisedArrivalAt, "UTC") + " · UTC" : text("未提供", "Not provided")}</p>
    <p className="crm-uxd-note">{text("以上为原需求和合同约定。当前 CRM 读口尚未装配运输预估，可回原合同另行核对。批次签收不代表整单实际到货。来源未提供业务时区，统一按 UTC 显示。",
      "These are source requirements and contract commitments. A current arrival estimate is not connected to CRM. Review it in the source business. A signature covers its batch. The business time zone is not provided, so source times are shown in UTC.")}</p>
  </>;
}
function TransportLinks({ source, details = false }: { source?: Pick<Contract, "enterpriseId" | "orderId">; details?: boolean }) {
  const { text } = useLabels(), host = useCorePageHost(), cores = useCoreSession();
  const link = (pageId: string, params: Record<string, string>, title: string) => {
    const key = corePageKey("multimodal", pageId), target = host.pages.get(key);
    const canRead = () => target && host.pages.get(key) === target && host.canAccess("multimodal", target.definition.permissions)
      && cores.canAccess("multimodal", target.definition.permissions);
    if (!canRead()) return null;
    return <Button type="link" onClick={() => {
      if (visible() && canRead()) host.navigate(resolveCorePageLocation(host.pages, { coreId: "multimodal", pageId, params }));
    }}>{title}</Button>;
  };
  if (!source) return <div className="crm-uxd-row-actions">
    {link("orders", {}, text("打开 MM 原合同入口", "Open original MM contracts"))}
  </div>;
  const { enterpriseId, orderId } = source;
  return <div className="crm-uxd-row-actions">
    {details ? link("exceptions-order", { enterpriseId, orderId, side: "owner" }, text("核对签收与异常", "Review deliveries and incidents"))
      : link("orders-detail", { enterpriseId, kind: "order", recordId: orderId }, text("查看运输合同", "View contract"))}
    {!details && link("plan-eta-create", { enterpriseId, orderId }, text("按原合同核对预计到达", "Review arrival estimate in the source business"))}
  </div>;
}
function TransportStatus({ summary: row }: { summary: Summary }) {
  const { time, text } = useLabels();
  const issue = { refusal: text("拒收", "Refusal"), shortage: text("短少", "Shortage"), damage: text("货损", "Damage"),
    delay: text("延误", "Delay"), loss: text("丢失", "Loss"), return: text("退回", "Return"), other: text("其他异常", "Other incident") };
  const delivery = { offered: text("待签收", "Offered"), confirmed: text("已签收", "Signed"), cancelled: text("已取消", "Cancelled"),
    proxy_pending_verify: text("代签待核验", "Proxy verification pending"), proxy_disputed: text("代签有争议", "Proxy disputed") };
  const observed = row.observedWindow;
  const priority = row.incidentState === "open" || (row.openIncidents ?? 0) > 0 || (observed?.openIncidents ?? 0) > 0
    || row.deliveryState === "proxy_disputed" || (row.disputedDeliveries ?? 0) > 0 || (observed?.disputedDeliveries ?? 0) > 0;
  return <div className="crm-followup-item">
    {priority && <strong role="status">{text("有未解决异常或签收争议，先找履约负责人核实，再决定是否回访。",
      "An incident or signature dispute is open. Check with the service owner before follow-up.")}</strong>}
    {observed ? <p>{text("本次可读窗口已见未结异常 ", "Open incidents observed in this readable window ")}{observed.openIncidents ?? text("待核", "Unverified")}
      {" · "}{text("签收争议 ", "Signature disputes observed ")}{observed.disputedDeliveries ?? text("待核", "Unverified")}</p>
      : <p>{text("当前读口未提供窗口风险观察，较早记录仍需回原服务核实。",
      "This reader does not provide window risk observations. Check earlier records in the original service.")}</p>}
    {row.incidentCoverage === "unavailable" ? <p role="status">{text("异常原版本或证据暂不可核实，状态和数量待核。已获权签收仍可单独核对。",
      "Incident versions or evidence cannot be verified. State and counts are unknown. Authorized delivery evidence remains independent.")}</p>
      : row.incidentCoverage === "partial" ? <p>{text("异常记录仅显示一部分，未结总数待核。", "Incident coverage is partial. The open count is unknown.")}</p>
      : <p>{text("未解决异常 ", "Open incidents ")}{row.openIncidents}</p>}
    {row.incidentCategory && row.incidentOccurredAt && <p>{text("最近更新的异常", "Last updated incident")} · {issue[row.incidentCategory]}
      {" · "}{time(row.incidentOccurredAt, "UTC")} · UTC · {row.incidentResolvedAt ? text("已处理于 ", "Resolved ") + time(row.incidentResolvedAt, "UTC") + " · UTC" : text("待处理", "Open")}</p>}
    {row.deliveryCoverage === "unavailable" ? <p role="status">{text("签收原版本或证据暂不可核实，状态和数量待核。已获权异常仍可单独核对。",
      "Delivery versions or evidence cannot be verified. State and counts are unknown. Authorized incidents remain independent.")}</p>
      : row.deliveryCoverage === "partial" ? <p>{text("签收记录仅显示一部分，待核与争议总数未知。", "Partial delivery records. Pending and dispute totals are unknown.")}</p>
      : <p>{text("待签收或核验 ", "Pending or under review ")}{row.pendingDeliveries} · {text("签收争议 ", "Disputed ")}{row.disputedDeliveries}</p>}
    {row.deliveryState && <p>{text("最近更新的签收记录", "Last updated delivery")} · {delivery[row.deliveryState]}{row.signedAt && " · " + time(row.signedAt, "UTC") + " · UTC"}</p>}
    <p className="crm-uxd-note">{text("窗口没有已见风险不证明全合同无风险。单批签收、原服务处理、投诉解决、客户认可与恢复成交分别核对，签收不能关闭投诉或证明业务恢复。",
      "A window without observed risks does not establish a risk-free contract. Verify delivery, service handling, complaint resolution, customer acceptance and resumed trade separately.")}</p>
    <TransportLinks source={row} details />
  </div>;
}
function ContractSelection({ contracts, selection, onLost }: { contracts: readonly Contract[]; selection?: string; onLost(): void }) {
  // 原行退出获权窗口后清除选择，之后名单恢复时仍须本人重新选入。
  const missing = selection !== undefined && !contracts.some(row => row.selection === selection);
  useLayoutEffect(() => { if (missing) onLost(); }, [missing, onLost]);
  return null;
}
function Transport({ customer, scope }: Source) {
  const { text, time } = useLabels(), [selection, setSelection] = useState<string>();
  const cores = useCoreSession(), fulfilment = canReviewLinkedBusiness(cores.data, "transport_fulfilment");
  const [listVersion, setListVersion] = useState(0), [failed, setFailed] = useState(false);
  const reset = useCallback(() => { setSelection(undefined); setListVersion(value => value + 1); }, []);
  const forget = useCallback(() => { setSelection(undefined); setFailed(true); }, []);
  const invalidate = useCallback(() => { forget(); setListVersion(value => value + 1); }, [forget]);
  return <div className="crm-uxd-stack">
    <div className="crm-uxd-row-actions">
      <TransportLinks />
      <Button onClick={() => { if (visible()) { setFailed(false); reset(); } }}>{text("重新选择合同", "Choose a contract again")}</Button>
    </div>
    {failed && <p role="status">{text("当前无法沿用原合同选择。请按当前名单重新选择，或在已获权的原合同入口核实。其他来源与答复期限分别保留。",
      "The previous contract selection cannot be reused. Choose from the current list or review authorized original contracts. Other sources and reply commitments remain independent.")}</p>}
    <Reading key={listVersion} title={text("运输合同", "Transport contracts")} scope={JSON.stringify([scope, listVersion])} path={"/customers/" + customer.id + "/transport-review"}
      body={{ expectedRevision: customer.revision }} schema={CrmTransportReviewSchema}
      onUnavailable={forget}
      matches={data => data.customerId === customer.id && data.revision === customer.revision && data.selected === null}
      unavailable={<p role="status">{text("无法核实名单，依赖名单的选择已关闭。请重新核对客户关联、合同版本和运输读权。已获权的原合同入口独立保留，不输入或猜测单号。",
        "The contract list is unavailable and list-based selection is closed. Recheck the customer link, contract revision and access. Authorized original-contract entries remain independent. Do not enter or guess contract numbers.")}</p>}>
      {data => <>
        <ContractSelection contracts={data.contracts} selection={selection} onLost={forget} />
        <p className="crm-uxd-note">{text("观察时间", "Observed")} · {time(data.observedAt, "UTC")} · UTC · {data.coverage === "partial" ? text("仅部分可核实合同", "Partial contract coverage")
          : text("已关联且有权查看的确认合同", "Linked and accessible confirmed contracts")}</p>
        {!data.contracts.length && <p>{data.coverage === "complete"
          ? text("本次已核对的获权合同集合为空，不能据此判断客户全部业务或已停止发运。", "The authorized contract set checked in this read is empty. This does not cover all business or establish a shipping halt.")
          : text("本次未读到可核对的合同，覆盖仍待核，不能据此判断客户已停止发运。", "No contract was available. Coverage and shipping activity remain unverified.")}</p>}
        <p className="crm-uxd-note">{text("当前名单没有可比期间和全部发运覆盖，销售沉默不能证明客户停运或成交恢复。",
          "This list does not cover comparable periods or all shipments. Sales silence does not establish a shipping halt or resumed trade.")}</p>
        {data.contracts.map(row => <article className="crm-followup-item" key={row.selection}>
          <div className="crm-followup-head"><strong>{row.internalNumber} · v{row.orderRevision}</strong>
            {fulfilment && <Button onClick={() => { if (visible() && cores.isCurrent("multimodal")) { setFailed(false); setSelection(value => value === row.selection ? undefined : row.selection); } }}>
              {selection === row.selection ? text("收起履约", "Hide fulfilment") : text("核对履约", "Review fulfilment")}</Button>}
          </div>
          <span>{text("客户确认合同", "Contract accepted")} · {time(row.acceptedAt, "UTC")} · UTC</span>
          <ContractTiming row={row} />
          <TransportLinks source={row} />
          {fulfilment && selection === row.selection && <LinkedBusiness customer={customer} use="transport_fulfilment" scope={scope}>
            {availability => <Reading key={row.selection} title={text("所选合同履约", "Selected contract fulfilment")}
              scope={JSON.stringify([availability, listVersion])} path={"/customers/" + customer.id + "/transport-review"}
              body={{ expectedRevision: customer.revision, selection }} schema={CrmTransportReviewSchema}
              onUnavailable={invalidate}
              matches={detail => detail.customerId === customer.id && detail.revision === customer.revision
                && detail.selected?.selection === row.selection && detail.selected.enterpriseId === row.enterpriseId
                && detail.selected.orderId === row.orderId && detail.selected.orderRevision === row.orderRevision
                && detail.selected.acceptedAt === row.acceptedAt && detail.contracts.filter(item => item.selection === row.selection
                  && item.enterpriseId === row.enterpriseId && item.orderId === row.orderId && item.orderRevision === row.orderRevision
                  && item.acceptedAt === row.acceptedAt).length === 1}
              unavailable={<p role="status">{text("履约依据暂不可核实或读权已变化。合同名单仍单独核权，请返回原单或重新选择。",
                "Fulfilment is unavailable or access has changed. The contract list is checked separately. Open the original order or choose again.")}</p>}>
              {detail => detail.selected && <>
                <p>{text("履约观察时间", "Fulfilment observed")} · {time(detail.observedAt, "UTC")} · UTC</p>
                <TransportStatus summary={detail.selected} />
              </>}
            </Reading>}
          </LinkedBusiness>}
        </article>)}
      </>}
    </Reading>
  </div>;
}
function Rental({ customer, scope }: Source) {
  const { text, time } = useLabels();
  return <Reading title={text("租赁归还", "Rental returns")} scope={scope} path={"/customers/" + customer.id + "/renewal-review"}
    body={{ expectedRevision: customer.revision }} schema={CrmRenewalReviewSchema}
    matches={data => data.customerId === customer.id && data.revision === customer.revision}
    unavailable={<p role="status">{text("暂时无法读取租赁依据，请检查客户关联、租赁空间和订单读权。", "Check the customer link, rental workspace and order access.")}</p>}>
    {data => <>
      <p className="crm-uxd-note">{text("观察时间", "Observed")} · {time(data.observedAt, "UTC")} · UTC · {data.mappingCoverage === "partial" ? text("仅部分关联可核实", "Partial link coverage")
        : text("已明确关联的可读订单", "Explicitly linked readable orders")}</p>
      {!data.orders.length && <p>{data.mappingCoverage === "complete"
        ? text("本次已核对的显式关联集合为空，不代表没有其他订单或预订。", "The explicit link set checked in this read is empty. Other orders or bookings remain unknown.")
        : text("本次没有可核对的关联订单，关联覆盖仍待核。", "No linked orders were available. Link coverage remains unverified.")}</p>}
      {data.orders.map(row => <article className="crm-followup-item" key={row.hash}>
        <strong>{row.returnDue?.state === "pending" ? (row.returnDue.at < data.observedAt ? text("已过应还时间", "Past due") : text("应还时间", "Due")) + " · " + time(row.returnDue.at, "UTC") + " · UTC"
          : row.returnDue?.state === "not_pending" ? text("此单当前不在待还范围", "Return not pending") : text("应还时间待核实", "Return date unverified")}</strong>
        <p>{text("空间", "Workspace")} {row.workspaceId} · {text("订单", "Order")} {row.orderId}</p>
        <p>{text("原订单修订时间", "Order revision time")} · {time(row.revision, "UTC")} · UTC · {text("映射修订", "Mapping revision")} v{row.mappingRevision}</p>
        {row.actualRentalStartAt && <p>{text("实际起租时间", "Actual rental start")} · {time(row.actualRentalStartAt, "UTC")} · UTC</p>}
        {row.completedAt && <p>{text("订单完成时间", "Order completed")} · {time(row.completedAt, "UTC")} · UTC</p>}
        <p className="crm-uxd-note">{text("当前读口未提供设备及搬厂项目关联，不能据此判断可续租或设备可用。来源未提供业务时区，按 UTC 显示。",
          "Equipment and relocation project links are not provided. Renewal eligibility and equipment availability remain unverified. Source times are shown in UTC.")}</p>
      </article>)}
    </>}
  </Reading>;
}
export function CustomerFulfilment({ customer, matterCheck = false }: { customer: CrmCustomer; matterCheck?: boolean }) {
  const cores = useCoreSession(), host = useCorePageHost(), { text } = useLabels();
  const active = useSyncExternalStore(subscribe, visible, () => false), [expanded, setExpanded] = useState(matterCheck);
  const rental = canReviewLinkedBusiness(cores.data, "rental_returns"), transport = canReviewLinkedBusiness(cores.data, "transport_contracts");
  if (!active) return null;
  const scope = (coreId: string) => JSON.stringify([host.lifetimeKey, customer.tenantId, customer.id, customer.revision,
    cores.data?.subjectId, cores.data?.cores.find(entry => entry.core.id === "crm"), cores.data?.cores.find(entry => entry.core.id === coreId)]);
  const rentalKey = scope("rental"), transportKey = scope("multimodal");
  return <section className="crm-uxd-stack">
    <div className="crm-followup-head"><h3 className="crm-uxd-card-title">{text("关联业务", "Linked business")}</h3>
      <Button aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? text("收起", "Collapse") : text("核对履约", "Review fulfilment")}</Button></div>
    {expanded && <>
      {!matterCheck && <MatterChoices customer={customer} scope={JSON.stringify([rentalKey, transportKey])} />}
      <p className="crm-uxd-note">{text("关联业务按当前角色、人工只读用途和本宿主实际接线分别核对。未显示或暂不可核的来源不表示没有业务，原事项、答复期限与手工工作仍可继续。",
        "Linked business is checked by current role, manual read purpose and actual host assembly. Hidden or unavailable sources do not establish an absence of business. Original requests, reply commitments and manual work remain available.")}</p>
      {rental && transport && <p className="crm-uxd-note">{text("这里只核对同一客户的业务。是否属于同一项目、能否更改时间，需查双方原单。",
        "These records share a customer. Verify project links and any schedule changes in the original orders.")}</p>}
      {transport && <LinkedBusiness key={transportKey} customer={customer} use="transport_contracts" scope={transportKey}>
        {availability => <Transport customer={customer} scope={availability} />}
      </LinkedBusiness>}
      {rental && <LinkedBusiness key={rentalKey} customer={customer} use="rental_returns" scope={rentalKey}>
        {availability => <Rental customer={customer} scope={availability} />}
      </LinkedBusiness>}
      {rental && !cores.error && cores.isCurrent("rental") && <>
        <CustomerRentalFollowup key={"followup:" + rentalKey} customer={customer} scope={rentalKey} />
      </>}
    </>}
  </section>;
}

function MatterChoices({ customer, scope }: Source) {
  const host = useCorePageHost(), { text, time } = useLabels();
  const page = host.pages.get(corePageKey("crm", "customer-fulfilment"));
  if (!page || !host.canAccess("crm", page.definition.permissions)) return null;
  return <Reading title={text("按原事项核对", "Review by original request")} scope={scope}
    path={"/customers/" + customer.id + "/matters/query"} body={{ state: "open", limit: 10 }} schema={CrmMatterPageSchema}
    matches={data => data.parentRevision === customer.revision && !data.archived
      && data.rows.every(row => row.scope.objectType === "customer" && row.scope.objectId === customer.id && row.state === "open")}
    unavailable={<p role="status">{text("原事项暂不可读，行业原单仍分别核权。", "Requests are unavailable. Business sources are checked independently.")}</p>}>
    {data => <>
      {!data.rows.length && <p>{text("本次未读到开放事项，请先回原沟通核对。", "No open request was read. Check the original conversation.")}</p>}
      {data.rows.map(row => <article className="crm-followup-item" key={row.id}>
        <strong>{row.request}</strong>
        <p>{text("事项修订", "Request revision")} · v{row.revision}</p>
        {row.commitment && !row.commitment.settlement && <p>{text("约定答复期限", "Reply commitment")} · {time(row.commitment.dueAt, row.commitment.timeZone)} · {row.commitment.timeZone}</p>}
        <Button onClick={() => { if (visible() && host.canAccess("crm", page.definition.permissions))
          host.navigate(resolveCorePageLocation(host.pages, { coreId: "crm", pageId: page.definition.id,
            params: { customerId: customer.id, matterId: row.id, revision: String(row.revision) } })); }}>
          {text("核对项目与时间", "Review project and timing")}
        </Button>
      </article>)}
      {data.next && <p>{text("这里只显示当前十项，可从原事项列表继续核对其余项目。", "This window contains ten requests. Use the original request list for the rest.")}</p>}
    </>}
  </Reading>;
}

/** 项目依据只消费原事项及行业读口。通用单据编号不能证明同一项目或设备关系。 */
export function CrmMatterFulfilmentPage() {
  const host = useCorePageHost(), { tenant, user } = useAdminSession(), { text, time } = useLabels();
  const active = useSyncExternalStore(subscribe, visible, () => false);
  const customerId = CrmIdSchema.safeParse(host.params?.customerId), matterId = CrmIdSchema.safeParse(host.params?.matterId);
  const revision = CrmRevisionSchema.safeParse(Number(host.params?.revision));
  if (!customerId.success || !matterId.success || !revision.success || String(revision.data) !== host.params?.revision)
    return <CorePage><Alert type="warning" title={text("原事项定位无效", "Invalid original request location")} /></CorePage>;
  const params = { customerId: customerId.data, matterId: matterId.data, revision: String(revision.data) };
  const scope = JSON.stringify([host.lifetimeKey, tenant?.tenantId, user?.id, params]);
  return <CorePage actions={[
    { id: "matter", kind: "navigate", label: text("返回原事项", "Original request"), to: { coreId: "crm", pageId: "customer-matter", params } },
    { id: "customer", kind: "navigate", label: text("客户资料", "Customer details"), to: { coreId: "crm", pageId: "customer-detail", params: { customerId: customerId.data } } }
  ]}>
    {active && user?.id && tenant?.tenantId && <Reading title={text("当前客户", "Current customer")} method="get" scope={scope}
      path={"/customers/" + customerId.data} schema={CrmCustomerSchema}
      matches={row => row.id === customerId.data && row.tenantId === tenant.tenantId && row.ownerId === user.id && !row.archived && !row.mergedIntoId}
      unavailable={<p role="status">{text("客户归属或读权已变化，请回原事项核对。", "Customer ownership or access changed. Return to the original request.")}</p>}>
      {customer => <>
        <p>{customer.name} · v{customer.revision}</p>
        <Reading title={text("原事项及答复期限", "Original request and reply commitment")} method="get" scope={scope}
          path={"/customers/" + customer.id + "/matters/records/" + matterId.data} schema={CrmMatterPageSchema}
          matches={data => data.parentRevision === customer.revision && !data.archived && data.rows.length === 1
            && data.rows[0].id === matterId.data && data.rows[0].revision === revision.data
            && data.rows[0].scope.objectType === "customer" && data.rows[0].scope.objectId === customer.id}
          unavailable={<p role="status">{text("原事项或修订已变化，项目和时间判断待核。行业来源仍分别读取，请返回原事项。",
            "The request or revision changed. Project and timing conclusions are unavailable. Business sources remain independent.")}</p>}>
          {data => { const matter = data.rows[0], promise = matter.commitment; return <>
            <strong>{matter.request} · v{matter.revision}</strong><p>{matter.expected}</p>
            <p>{text("事项更新时间", "Request updated")} · {time(matter.updatedAt, matter.timeZone)} · {matter.timeZone}</p>
            {promise && <p>{text("原答复承诺", "Original reply commitment")} · {promise.reply} · {time(promise.dueAt, promise.timeZone)} · {promise.timeZone}
              {promise.settlement && " · " + text("答复结果已登记，请回原事项核对", "A reply result is recorded. Review the original request")}</p>}
            {matter.reference && <p>{text("原通用单据引用", "Original document reference")} · {matter.reference.reference} v{matter.reference.revision}</p>}
            <Alert type="warning" title={text("同一项目与设备关系待核", "Project and equipment relationship unverified")}
              description={text("当前事项读口尚未提供项目、货物批次或区段、租赁订单与设备之间的正式关联依据。仅同一客户或通用单据编号不能拼单，本页不计算时间差、不登记交办或修改原交易。",
                "The request reader does not provide a verified link between the project, cargo batch or segment, rental order and equipment. A shared customer or document number is insufficient. This page does not compare times, assign work or change transactions.")} />
          </>; }}
        </Reading>
        <CustomerFulfilment customer={customer} matterCheck />
      </>}
    </Reading>}
  </CorePage>;
}
