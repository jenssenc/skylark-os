/** 人工服务跟进只读原沟通及所选合同的已核证据。缺少可比期间时保留问题与原页，不生成联系或业务动作。 */
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost, useCoreSession } from "@rental-os/platform-admin/core";
import { Button } from "@rental-os/platform-admin/ui";
import { CrmManualActivityPageSchema, CrmManualActivityHistorySchema, type CrmCustomer,
  type CrmManualActivity, type CrmTransportReview } from "@rental-os/crm-core/contracts";
import { Reading, useLabels, visible } from "./record-reading";

function OriginalLink({ coreId, pageId, params, children }: { coreId: string; pageId: string; params: Record<string, string>; children: string }) {
  const host = useCorePageHost(), cores = useCoreSession(), { text } = useLabels();
  const key = corePageKey(coreId, pageId), page = host.pages.get(key);
  const observation = useMemo(() => ({ active: false }), [host, coreId, pageId, JSON.stringify(params)]);
  useLayoutEffect(() => { observation.active = true; return () => { observation.active = false; }; }, [observation]);
  const allowed = () => page && host.pages.get(key) === page && cores.isCurrent(coreId)
    && host.canAccess(coreId, page.definition.permissions) && cores.canAccess(coreId, page.definition.permissions);
  if (!allowed()) return <span>{text("原记录入口当前不可用", "The original record entry is unavailable")}</span>;
  return <Button type="link" onClick={() => {
    if (observation.active && visible() && allowed()) host.navigate(resolveCorePageLocation(host.pages, { coreId, pageId, params }));
  }}>{children}</Button>;
}

const communicationPermissions = [{ resource: "customer", action: "read" }, { resource: "activity", action: "read" }];
export function CustomerCommunicationReview({ customer, scope }: { customer: CrmCustomer; scope: string }) {
  const host = useCorePageHost(), cores = useCoreSession(), { text } = useLabels();
  const [readVersion, setReadVersion] = useState(0), reread = useCallback(() => setReadVersion(value => value + 1), []);
  if (!cores.isCurrent("crm") || !host.canAccess("crm", communicationPermissions) || !cores.canAccess("crm", communicationPermissions))
    return <p role="status">{text("CRM 原沟通读权暂不可核实，销售是否跟进需回原沟通核实。其他获权业务仍分别保留。",
      "CRM communication access cannot be verified. Review follow-up in the original communication. Other authorized business evidence remains independent.")}</p>;
  return <Reading key={readVersion} title={text("服务跟进 · CRM 原沟通", "Service follow-up · original CRM communication")} scope={JSON.stringify([scope, readVersion])}
    path={"/activities/manual/customer/" + customer.id + "/query"} body={{ includeRevoked: false, limit: 3 }} schema={CrmManualActivityPageSchema}
    matches={page => page.rows.length <= 3 && new Set(page.rows.map(row => row.id)).size === page.rows.length
      && page.rows.every(row => row.scope.objectType === "customer" && row.scope.objectId === customer.id && !row.revoked)}
    unavailable={<p role="status">{text("本次客户沟通读取失败，跟进情况待核。请回原沟通重读，运输事实和答复期限仍分别保留。",
      "Customer communication could not be read. Follow-up remains unverified. Recheck the original communication. Transport facts and reply commitments remain independent.")}</p>}>
    {page => <CommunicationWindow customer={customer} scope={JSON.stringify([scope, readVersion])} rows={page.rows} more={!!page.next} onStale={reread} />}
  </Reading>;
}
function CommunicationWindow({ customer, scope, rows, more, onStale }: { customer: CrmCustomer; scope: string; rows: CrmManualActivity[]; more: boolean; onStale(): void }) {
  const { text, time } = useLabels(), cores = useCoreSession(), [selected, setSelected] = useState<CrmManualActivity>();
  const observation = useMemo(() => ({ active: false }), [rows]);
  useLayoutEffect(() => { observation.active = true; return () => { observation.active = false; }; }, [observation]);
  return <>
    <p>{text("范围仅含当前客户主关联的有效手工沟通，最多三项。商机、线索和外部渠道需分别核实。原读口未提供跨渠道覆盖和查询截点，暂不判断销售沉默或比较发运变化。",
      "This read covers at most three active manual communications linked to this customer. Opportunities, leads and external channels need separate review. Cross-channel coverage and a query cutoff are unavailable, so sales silence and shipment changes remain unverified.")}</p>
    {!rows.length && <p role="status">{text("本次范围未读到有效手工沟通，请核其他主关联与渠道。", "No active manual communication was read in this scope. Check other associations and channels.")}</p>}
    {!!rows.length && <p>{text("本次已读到客户主关联的有效沟通。请按原话及发生时间核实是否覆盖当前服务与所问期间。",
      "Active customer communication was read. Check its original wording and occurrence time against this service and the period in question.")}</p>}
    {rows.map(row => <article className="crm-followup-item" key={row.id + ":" + row.revision}>
      <strong>{row.kind === "call" ? text("电话沟通", "Call") : row.kind === "meeting" ? text("会议", "Meeting") : text("沟通", "Communication")} · {row.id} · v{row.revision}</strong>
      <p>{text("发生时间", "Occurred")} · {time(row.occurredAt, "UTC")} · UTC<br />{text("登记时间", "Recorded")} · {time(row.recordedAt, "UTC")} · UTC</p>
      <p>{row.summary}</p>
      <Button onClick={() => { if (observation.active && visible() && cores.isCurrent("crm")) setSelected(row); }}>{text("核对原沟通版本", "Verify original version")}</Button>
    </article>)}
    {more && <p>{text("仍有更早的客户沟通，请回原页继续读取。", "Earlier customer communication remains. Continue in the original page.")}</p>}
    {selected && rows.some(row => row.id === selected.id && row.revision === selected.revision) && <Reading
      key={selected.id + ":" + selected.revision} title={text("所选原沟通版本", "Selected original communication version")}
      scope={JSON.stringify([scope, selected.id, selected.revision])}
      path={"/activities/manual/customer/" + customer.id + "/records/" + selected.id + "/history"} body={{ limit: 1 }} schema={CrmManualActivityHistorySchema}
      onUnavailable={onStale}
      matches={page => page.entries.length === 1 && page.entries[0].activity.id === selected.id
        && page.entries[0].activity.revision === selected.revision && !page.entries[0].activity.revoked
        && page.entries[0].activity.scope.objectType === "customer" && page.entries[0].activity.scope.objectId === customer.id}
      unavailable={<p role="status">{text("原沟通已变更、撤销或暂不可核，请重新读取当前沟通。", "The communication changed, was revoked or cannot be verified. Read the current communication again.")}</p>}>
      {page => <p>{text("原版本记录时间", "Version recorded")} · {time(page.entries[0].at, "UTC")} · UTC · v{page.entries[0].activity.revision}<br />{page.entries[0].activity.summary}</p>}
    </Reading>}
    <OriginalLink coreId="crm" pageId="customer-activities" params={{ customerId: customer.id }}>{text("回原客户沟通", "Original communication")}</OriginalLink>
  </>;
}

export function TransportServiceReview({ customer, summary: row, observedAt }: { customer: CrmCustomer; summary: NonNullable<CrmTransportReview["selected"]>; observedAt: string }) {
  const { text, time } = useLabels(), records = row.sourceRecords, project = row.contractTiming?.project;
  const unresolved = row.incidentState === "open" || (row.openIncidents ?? 0) > 0 || (row.observedWindow?.openIncidents ?? 0) > 0
    || row.deliveryState === "proxy_disputed" || (row.disputedDeliveries ?? 0) > 0 || (row.observedWindow?.disputedDeliveries ?? 0) > 0;
  const source = (kind: "incident" | "delivery") => {
    const record = records?.[kind];
    return record ? <><p>{text("本类最近修订的原记录", "Last-updated original record in this class")} · {record.id} · v{record.revision}</p>
      <OriginalLink key={record.id + ":" + record.revision} coreId="multimodal" pageId="exceptions-detail" params={{ enterpriseId: row.enterpriseId, kind, recordId: record.id }}>
        {kind === "incident" ? text("回原异常核实处置", "Review original incident handling") : text("回原签收核实批次", "Review the original delivery batch")}
      </OriginalLink></> : <p>{text("本次没有可核实的本类原记录定位，请从原合同服务页逐项核对。", "No verifiable original record locator is available for this class. Review records in the original contract service page.")}</p>;
  };
  return <section className="crm-uxd-stack" aria-label={text("服务跟进逐项核实", "Service follow-up evidence review")}>
    <h3 className="crm-uxd-card-title">{text("服务跟进逐项核实", "Service follow-up evidence review")}</h3>
    <p role="status"><strong>{unresolved ? text("已见未结异常或签收争议，优先回原服务核实责任与处置，再评估关系恢复。",
      "An open incident or signature dispute was observed. Review responsibility and handling in the original service before assessing relationship recovery.")
      : text("本次证据尚不足以判断客户认可或交易恢复，请分别核实以下来源。", "Current evidence does not establish customer acceptance or resumed trade. Review each source below.")}</strong></p>
    <p>{text("本次合同观察", "Contract observation")} · {time(observedAt, "UTC")} · UTC<br />{text("责任企业", "Responsible enterprise")} · {row.enterpriseId}
      <br />{text("已核货主引用", "Verified shipper reference")} · {records?.partyId ?? text("当前版本未提供，回原合同核对", "Unavailable in this version. Review the original contract")}
      <br />{text("原合同及关系修订", "Original contract and mapping revisions")} · {row.orderId} · v{row.orderRevision} · {row.mappingRevision}</p>
    <p>{project ? text("原合同项目范围及所附区段", "Project scope and segment attached to the original contract") + " · " + project.scopeId + " v" + project.scopeRevision + " · "
      + (project.segmentId ?? text("合同未指定区段，需核可比线路", "No segment specified. Verify the comparable route"))
      : text("合同未提供项目与区段，跨合同或跨线路比较待核。", "Project and segment evidence is unavailable. Cross-contract and route comparisons remain unverified.")}</p>
    <p>{text("异常和签收只覆盖本合同当前可读窗口，各记录的区段与期间覆盖仍待原服务核实。",
      "Incident and delivery evidence covers the current readable window for this contract. Per-record segment and period coverage needs verification in the original service.")}</p>
    <article className="crm-followup-item"><strong>{text("销售跟进与业务变化", "Sales follow-up and business changes")}</strong>
      <p>{text("当前合同已于", "This contract was accepted at")} {time(row.acceptedAt, "UTC")} · UTC。{text("这是该合同成交时点的依据。发运频次、询价转化、时效、季节性和联系人变化仍需各自来源及同期间覆盖。请同时核对上方 CRM 原沟通。",
        "This supports acceptance of this contract at that time. Shipment frequency, inquiry conversion, timeliness, seasonality and contact changes each require source evidence and matching period coverage. Review original CRM communication separately.")}</p>
      <p>{text("需补可比起止期间、本企业同货主合同与区段覆盖、全部发运和询报价结果。当前名单行数与签收批次均不参与频次或成交恢复计算。",
        "Comparable start/end periods, enterprise/shipper contract and segment coverage, complete shipments and quotation outcomes remain required. List rows and delivery batches are excluded from frequency and trade-recovery calculations.")}</p>
    </article>
    <article className="crm-followup-item"><strong>{text("原服务处置", "Original service handling")}</strong>
      {row.incidentState === "resolved" && (row.observedWindow?.openIncidents ?? 0) > 0 && <p role="status">
        {text("本次窗口仍有未结异常", "Open incidents remain in this window")} · {row.observedWindow?.openIncidents} · {text("最近修订条的处理结果单独保留，请回原服务逐条核实。",
          "The last-updated record retains its own resolution. Review each remaining incident in the original service.")}</p>}
      <p>{row.incidentCoverage === "unavailable" ? text("异常原版暂不可核，处置待核。", "Incident versions are unavailable. Handling remains unverified.")
        : row.incidentState === "resolved" ? text("当前最近修订的异常记录了处理完成时间，其他异常、投诉结果和客户认可需另核。", "The last-updated incident records a resolution time. Other incidents, complaint outcomes and customer acceptance require separate evidence.")
        : text("按原合同逐项核未结异常、责任岗位和答复进展。窗口内未见记录时仍需核覆盖。", "Review open incidents, responsible staff and reply progress against the original contract. An empty window still requires a coverage check.")}</p>
      {row.incidentOccurredAt && <p>{text("原异常发生", "Incident occurred")} · {time(row.incidentOccurredAt, "UTC")} · UTC{row.incidentResolvedAt && " · " + text("原处理完成", "Source resolution") + " " + time(row.incidentResolvedAt, "UTC") + " UTC"}</p>}
      {source("incident")}
    </article>
    <article className="crm-followup-item"><strong>{text("批次签收", "Batch delivery")}</strong>
      {row.deliveryState === "confirmed" && (row.observedWindow?.disputedDeliveries ?? 0) > 0 && <p role="status">
        {text("本次窗口仍有其他批次签收争议", "Other batch signature disputes remain in this window")} · {row.observedWindow?.disputedDeliveries} · {text("当前批次签收时点单独保留，请回原服务逐条核实。",
          "This batch retains its own signature time. Review each dispute in the original service.")}</p>}
      <p>{row.signedAt ? text("已核到本批原签收时点，整单交付、投诉解决及客户认可仍分别取证。", "A source signature time is verified for this batch. Whole-order delivery, complaint resolution and customer acceptance require separate evidence.")
        : text("本次未核到本批有效签收时点，不能推定未发运或已停运。", "A valid signature time was not verified for this batch. Shipment status remains unverified.")}</p>
      {row.signedAt && <p>{time(row.signedAt, "UTC")} · UTC</p>}{source("delivery")}
    </article>
    <article className="crm-followup-item"><strong>{text("客户认可与交易恢复", "Customer acceptance and resumed trade")}</strong>
      <p>{text("客户是否认可服务处置需核原沟通及明确答复。合同确认与签收只保留各自事实。是否恢复交易需核中断依据、可比期间和恢复后的原合同或业务结果，当前读口未提供这些覆盖。",
        "Customer acceptance of service handling requires original communication and an explicit response. Contract acceptance and signatures retain their own meanings. Resumed trade requires evidence of interruption, comparable periods and subsequent contracts or business results. This reader does not provide that coverage.")}</p>
      <OriginalLink coreId="crm" pageId="customer-activities" params={{ customerId: customer.id }}>{text("回原沟通核客户答复", "Review customer reply")}</OriginalLink>
    </article>
    <OriginalLink coreId="multimodal" pageId="exceptions-order" params={{ enterpriseId: row.enterpriseId, orderId: row.orderId, side: "owner" }}>{text("回本合同原服务逐项核对", "Original contract service")}</OriginalLink>
  </section>;
}
