/** 只按原合同查询执行事实。运输进度、轨迹和签收各自复核，合同履约由原结论裁定。 */
import { useQuery } from "@tanstack/react-query";
import { ListSection, QueryState, useCoreRequest, useCoreSession, useOriginalTaskReadExpiry,
  ORIGINAL_TASK_DETAIL_READ_WINDOW_MS } from "@rental-os/platform-admin/core";
import { Alert, Button, RecordFacts, Select, Table } from "@rental-os/platform-admin/ui";
import type { FreightRequest } from "../src/ai/transport/workbench-contracts";
import { fulfillmentLabel } from "../src/ai/transport/watch-contracts";
import { WaybillsPage } from "../src/waybills/contracts";
import { ExceptionsPage, FulfillmentStatusSchema } from "../src/exceptions/contracts";
import { CargoTrackingPage } from "../src/handovers/containers/contracts";
import { PlansPage } from "../src/transport-plans/contracts";
import { PlanEtaPage } from "../src/optimization/eta-contracts";
import { etaStates } from "./optimization/eta-shared";
import { ContractFulfillmentItems, exceptionStates } from "./exceptions/shared";
import { planStates, planUnit } from "./transport-plans/shared";
import { useEnterpriseWorkAccess } from "./directory-shared";
import { waybillStates } from "./waybills/shared";
import { at, modeLabels, useTransportNavigation } from "./transport-resources/shared";
import { freightPageSize as limit, type FreightProgressPosition } from "./freight-source";

const sections = [
  { value: "fulfillment", label: "履约及异常", permission: "exceptions:read" },
  { value: "plan", label: "合同计划", permission: "plans:read" },
  { value: "commission", label: "分段委托", permission: "plans:read" },
  { value: "waybills", label: "分段运单", permission: "waybills:read" },
  { value: "tracking", label: "原轨迹", permission: "handovers:read" },
  { value: "eta", label: "到达观察", permission: "optimization:read" },
  { value: "delivery", label: "签收记录", permission: "exceptions:read" },
] as const;
const quality = { reported: "已上报", verified: "已核实", suspect: "存疑", invalid: "无效" };
const events = { position: "定位", station_event: "站点事件", manual: "人工记录" };
type Section = typeof sections[number]["value"];

function checkPage(rows: readonly { id: string }[], total: number, offset: number) {
  if (!Number.isSafeInteger(total) || rows.length !== Math.min(limit, Math.max(0, total - offset))
    || new Set(rows.map(row => row.id)).size !== rows.length) throw Error("AI_REVISION_CONFLICT");
}

export function FreightProgress({ request: input, openBusiness, current, position, onPosition }: { request: FreightRequest;
  position?: FreightProgressPosition; onPosition(position: FreightProgressPosition): void;
  openBusiness(pageId: string, params: Record<string, string>, position: FreightProgressPosition): void; current(): boolean }) {
  const { enterpriseId, query: { orderId } } = input;
  const session = useCoreSession(), { request, queryKey } = useCoreRequest(), { can } = useTransportNavigation();
  const dispatch = useEnterpriseWorkAccess(enterpriseId, "dispatch");
  const choices = sections.filter(item => can(item.permission) && (item.value !== "eta" || can("waybills:read") && can("plans:read") && can("orders:read")));
  const offset = position?.offset ?? 0;
  const selected = position ? choices.find(item => item.value === position.section) : choices[0];
  const tenant = session.data?.tenantId;
  const active = () => !!selected && !!tenant && current() && session.isCurrent("multimodal") && can(selected.permission);
  const path = "/enterprises/" + enterpriseId;
  const page = useQuery({ queryKey: [...queryKey, "freight-progress", enterpriseId, orderId, selected?.value, offset],
    enabled: !!selected && !!tenant, gcTime: 0, meta: { liveRefresh: false }, retry: false,
    queryFn: async ({ signal }) => {
      if (!selected || !active()) throw Error("AI_SCOPE_CHANGED");
      const until = performance.now() + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
      const params = { orderId, offset, limit };
      const section = selected.value;
      if (section === "fulfillment") {
        const record = FulfillmentStatusSchema.parse(await request(path + "/transport-fulfillment", { signal, params: { orderId } }));
        if (record.orderId !== orderId) throw Error("AI_SCOPE_CHANGED");
        return { section, record, total: 1, until } as const;
      }
      if (section === "plan" || section === "commission") {
        const result = PlansPage.parse(await request(path + "/transport-plans", { signal, params: { ...params, kind: section } }));
        const rows = result.rows.map(row => {
          if (row.kind !== section || row.value.tenantId !== tenant || row.value.enterpriseId !== enterpriseId
            || row.value.orderId !== orderId) throw Error("AI_SCOPE_CHANGED");
          return row.value;
        });
        checkPage(rows, result.total, offset);
        return { section, rows, total: result.total, until } as const;
      }
      if (section === "tracking") {
        const result = CargoTrackingPage.parse(await request(path + "/transport-tracking", { signal, params }));
        if (result.orderId !== orderId) throw Error("AI_SCOPE_CHANGED");
        checkPage(result.points, result.total, offset);
        return { section, rows: result.points, total: result.total, until } as const;
      }
      if (section === "eta") {
        const result = PlanEtaPage.parse(await request(path + "/plan-etas", { signal, params }));
        const rows = result.rows.map(({ id, tenantId, enterpriseId: owner, preview }) => {
          if (tenantId !== tenant || owner !== enterpriseId || preview.tenantId !== tenant || preview.enterpriseId !== enterpriseId
            || preview.orderId !== orderId || preview.request.orderId !== orderId || preview.planId !== preview.request.planId)
            throw Error("AI_SCOPE_CHANGED");
          return { id, planVersion: preview.planVersion, revision: preview.request.expectedOrderRevision,
            evaluatedAt: preview.evaluatedAt, status: preview.status, arrival: preview.latestEstimatedArrivalAt,
            visibility: preview.visibility, promised: preview.promisedArrivalAt, late: preview.late, coverage: preview.coverage };
        });
        checkPage(rows, result.total, offset);
        return { section, rows, total: result.total, until } as const;
      }
      if (section === "waybills") {
        const result = WaybillsPage.parse(await request(path + "/transport-execution", {
          signal, params: { ...params, kind: "waybill", summary: "dispatch" },
        }));
        const summaries = new Map(result.dispatch?.map(item => [item.waybillId, item]));
        if (result.dispatch && (summaries.size !== result.dispatch.length || summaries.size !== result.rows.length))
          throw Error("AI_REVISION_CONFLICT");
        const rows = result.rows.map(row => {
          if (row.kind !== "waybill" || row.value.orderId !== orderId || row.value.tenantId !== tenant
            || row.value.enterpriseId !== enterpriseId || row.value.state === "deleted"
            || row.value.operatorEnterpriseId !== enterpriseId && row.value.state === "draft") throw Error("AI_SCOPE_CHANGED");
          const summary = summaries.get(row.value.id);
          if (result.dispatch && (summary?.revision !== row.value.revision || summary.segmentId !== row.value.segmentId))
            throw Error("AI_REVISION_CONFLICT");
          return { ...row.value, summary };
        });
        checkPage(rows, result.total, offset);
        return { section, rows, total: result.total, until } as const;
      }
      const result = ExceptionsPage.parse(await request(path + "/transport-exceptions", { signal, params: { ...params, kind: "delivery" } }));
      const rows = result.rows.map(row => {
        if (row.kind !== "delivery" || row.value.orderId !== orderId || row.value.tenantId !== tenant
          || row.value.enterpriseId !== enterpriseId) throw Error("AI_SCOPE_CHANGED");
        return row.value;
      });
      checkPage(rows, result.total, offset);
      return { section, rows, total: result.total, until } as const;
    } });
  const until = page.data?.until ?? Infinity;
  useOriginalTaskReadExpiry(until, () => { if (active() && !page.error) void page.refetch(); });
  const visible = () => active() && performance.now() < until && page.isSuccess && !page.isFetching && !page.isPlaceholderData;
  const data = visible() && page.data?.section === selected?.value ? page.data : undefined;
  const open = (id: string, params: Record<string, string>) => {
    if (!visible() || !selected) throw Error("AI_SCOPE_CHANGED");
    openBusiness(id, { enterpriseId, ...params }, { section: selected.value, offset });
  };
  if (!choices.length) return <Alert type="info" title="当前没有可读取的履约记录权限" />;
  return <ListSection title="原合同执行进度" extra={<Select aria-label="执行记录" value={selected?.value} options={choices}
    onChange={(section: Section) => onPosition({ section, offset: 0 })} />}>
    {!selected && <Alert type="info" title="执行记录读取权限已变更，请重新选择" />}
    <QueryState loading={page.isFetching} error={page.error} onRetry={() => page.refetch({ throwOnError: true })}>
      {(data?.section === "plan" || data?.section === "commission") && <>
        <Table rowKey="id" pagination={false} dataSource={data.rows} columns={[
          { title: "版本", key: "version", render: (_, row) => ("segment" in row && row.reverseExecution ? "逆向委托 " : "版本 ") + row.version },
          { title: "运输段", key: "segment", render: (_, row) => "segment" in row ? row.segment.title
            : row.segments.map(segment => segment.title).join(" → ") },
          { title: "状态", key: "state", render: (_, row) => planStates[row.state] },
          { title: "确认或应答时间", key: "time", render: (_, row) => at("segment" in row ? row.respondedAt : row.confirmedAt) },
          { title: "执行依据", key: "basis", render: (_, row) => "segment" in row ? <>
            <div>{row.arrangement === "self" ? "自营" : row.supplier?.legalName ?? "承运方待核"}</div>
            <div>{row.cargo.map(item => item.quantity + " " + planUnit(item.unit)).join("、")}</div>
            {row.arrangement === "delegated" && (row.calculation?.totals
              ? "采购含税 " + row.calculation.totals.gross + " " + row.calculation.currency : "采购价待核")}
          </> : row.flows.length + " 批次" },
          { title: "办理", key: "action", render: (_, row) => <>
            <Button onClick={() => open("transport-plans-detail", { kind: data.section, recordId: row.id })}>
              {"segment" in row ? "查看原委托" : "核对原计划"}
            </Button>
            {"segment" in row && !row.reverseExecution && row.state === "accepted" && row.respondedAt
              && (row.supplierEnterpriseId ?? row.enterpriseId) === enterpriseId && dispatch.active && dispatch.allowed
              && can("waybills:read") && can("waybills:manage") && <Button onClick={() => open("waybills-edit",
                { kind: "waybill", recordId: "new", commissionId: row.id })}>准备本段运单</Button>}
          </> },
        ]} />
        <Button onClick={() => open("transport-plans-order", { orderId })}>合同运输工作台</Button>
      </>}
      {data?.section === "fulfillment" && <>
        <RecordFacts items={[
          { key: "status", label: "货物履约", value: fulfillmentLabel(data.record) },
          { key: "delivery", label: "待签收批次", value: data.record.pendingDeliveryIds.length },
          { key: "incidents", label: "未决异常", value: data.record.openIncidentIds.length },
          { key: "disposition", label: "待处置事项", value: data.record.pendingDispositionIds.length },
          { key: "originReturns", label: "首接退回待处置", value: data.record.pendingOriginReturnDispositionIds?.length ?? 0 },
          { key: "uncollectedReturns", label: "末段退回待处置", value: data.record.pendingUncollectedReturnDispositionIds?.length ?? 0 },
          { key: "changes", label: "待定变更", value: data.record.pendingChangeRequestIds.length },
          { key: "claims", label: "理赔未结", value: data.record.pendingClaimIds.length },
          { key: "emergencies", label: "应急处置", value: data.record.pendingEmergencyIds.length },
        ]} />
        <ContractFulfillmentItems enterpriseId={enterpriseId} status={data.record} locked={!visible()}
          openRecord={(kind, recordId) => open("exceptions-detail", { kind, recordId })} />
        <Button onClick={() => open("exceptions-order", { orderId, side: "owner" })}>核对签收与处置异常</Button>
      </>}
      {data?.section === "eta" && <>
        <Table rowKey="id" pagination={false} dataSource={data.rows} columns={[
          { title: "观察时间", key: "at", render: (_, row) => at(row.evaluatedAt) },
          { title: "当时依据", key: "version", render: (_, row) => "合同修订 " + row.revision + " · 计划版本 " + row.planVersion },
          { title: "当时结果", key: "state", render: (_, row) => etaStates[row.status] + (row.coverage === "limited" ? " · 覆盖有限" : "") },
          { title: "观察到达", key: "arrival", render: (_, row) => at(row.arrival) },
          { title: "合同承诺", key: "promise", render: (_, row) => row.visibility === "coordination" ? "分属各合同" : at(row.promised) },
          { title: "履约时限", key: "late", render: (_, row) => row.visibility === "coordination" ? "按合同核对"
            : row.status === "needs_review" || row.late === null ? "待核对" : row.late ? "超出承诺" : "承诺内" },
          { title: "原观察", key: "detail", render: (_, row) => <Button onClick={() => open("plan-eta-detail", { etaId: row.id })}>核对衔接依据</Button> },
        ]} />
        <Button onClick={() => open("plan-eta-create", { orderId })}>观察当前到达</Button>
      </>}
      {data?.section === "waybills" && <Table rowKey="id" pagination={false} dataSource={data.rows} columns={[
        { title: "原运单", key: "bill", render: (_, row) => <Button onClick={() => open("waybills-detail", { kind: "waybill", recordId: row.id })}>{row.number}</Button> },
        { title: "运输段", key: "segment", render: (_, row) => <>{row.summary?.segmentTitle ?? "运输段待核"} · {modeLabels[row.mode]}</> },
        { title: "承运企业", key: "operator", render: (_, row) => row.summary?.operatorName ?? "待核对" },
        { title: "依据", key: "basis", render: (_, row) => row.reverseExecution ? "逆向执行"
          : row.commissionId && can("plans:read") ? <Button onClick={() => open("transport-plans-detail",
            { kind: "commission", recordId: row.commissionId! })}>原委托 v{row.commissionVersion}</Button> : row.commissionId ? "分段委托" : "项目直签" },
        { title: "本单货量", key: "cargo", render: (_, row) => row.cargo.map(item => item.title + " " + item.quantity + " " + planUnit(item.unit)).join("、") },
        { title: "进度", key: "state", render: (_, row) => waybillStates[row.state] },
        { title: "实际发运", key: "departed", render: (_, row) => at(row.departedAt) },
        { title: "实际到达", key: "arrived", render: (_, row) => at(row.arrivedAt) },
      ]} />}
      {data?.section === "tracking" && <><Alert type="info" title="只列本合同获权承载区间内的登记记录，外部定位未接入" />
        <Table rowKey="id" pagination={false} dataSource={data.rows} columns={[
          { title: "事件", key: "event", render: (_, row) => events[row.kind] }, { title: "来源", dataIndex: "provider" },
          { title: "发生时间", key: "at", render: (_, row) => at(row.occurredAt) },
          { title: "核验状态", key: "quality", render: (_, row) => quality[row.quality] },
        ]} /></>}
      {data?.section === "delivery" && <Table rowKey="id" pagination={false} dataSource={data.rows} columns={[
        { title: "交付时间", key: "at", render: (_, row) => at(row.occurredAt) },
        { title: "状态", key: "state", render: (_, row) => exceptionStates[row.state] },
        { title: "签收时间", key: "signed", render: (_, row) => at(row.signature?.signedAt ?? null) },
        { title: "原记录", key: "open", render: (_, row) => <Button onClick={() => open("exceptions-detail", { kind: "delivery", recordId: row.id })}>查看签收</Button> },
      ]} />}
      {data && (offset > 0 || data.total > limit) && <>
        <Button disabled={!offset} onClick={() => onPosition({ section: data.section, offset: offset - limit })}>上一页</Button>
        <span>第 {offset / limit + 1} 页 · 共 {data.total} 条</span>
        <Button disabled={offset + limit >= data.total || offset >= 1000000}
          onClick={() => onPosition({ section: data.section, offset: offset + limit })}>下一页</Button>
      </>}
    </QueryState>
  </ListSection>;
}
