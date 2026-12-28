/** 同一任务的原记录和办理入口。请求按用户、页面和 Task 定位隔离，过期后撤下正文。 */
import { useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CoreAdminContribution } from "@rental-os/core-contracts";
import { bindAiTaskMetadataWindow, type AiTaskStatusDraft } from "@rental-os/platform-contracts";
import { useAdminRuntime } from "@rental-os/platform-admin/runtime";
import { CorePage, DataTableText, ListSection, QueryState, Table, useCorePageHost, useCoreRequest, useCoreSession,
  OriginalTaskWorkspace, type AgentWorkspaceAttention,
  ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useOriginalTaskReadExpiry, useOriginalTaskReadLifetime,
  useOriginalTaskReadRecorder, useOriginalTaskRoute } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, Button, ConfirmAction, RecordFacts } from "@rental-os/platform-admin/ui";
import { Id } from "@rental-os/multimodal-core/contracts";
import { freightHttp, FreightRecord } from "../src/ai/transport/workbench-contracts";
import { RouteSearchReceipt, RouteSearchReceiptLookup, RouteSearchObservation } from "../src/optimization/route-contracts";
import { RoutePlanAssociations } from "./optimization/route-plan";
import { routeRankingLabel } from "./optimization/route-shared";
import { at, modeLabels, permit, useTransportNavigation } from "./transport-resources/shared";
import { transportUnit } from "./waybills/shared";
import { useFreightOperation } from "./freight-journal";
import { FreightProgress } from "./freight-progress";
import { FreightRegistration } from "./freight-preparation";
import { freightAttention, freightFocus, freightMetadata, freightReturnPosition, type FreightProgressPosition } from "./freight-source";

export function freightTaskPages(): CoreAdminContribution<ComponentType>["pages"] {
  const permissions = permit("optimization:read");
  return [
    { id: "freight-task", path: "/agent/transport", title: "运输安排", permissions, originalReadPage: "freight-record", component: FreightTask },
    { id: "freight-record", path: "/agent/transport/record", title: "运输方案记录", permissions, purpose: "original_read", component: FreightTask },
  ];
}

function FreightTask() {
  const host = useCorePageHost(), route = useOriginalTaskRoute("freight");
  const lifetime = useOriginalTaskReadLifetime(useAdminRuntime());
  const taskId = Id.safeParse(route.taskId).data;
  if (!route.search.size && host.page.definition.id === "freight-task") return lifetime.visible
    ? <CorePage><FreightRegistration key={host.lifetimeKey + lifetime.revision} current={lifetime.current} /></CorePage> : null;
  if (!taskId) return <CorePage><Alert type="info" title="请从「我的任务」打开运输安排" /></CorePage>;
  if (!lifetime.visible) return null;
  const key = JSON.stringify([host.lifetimeKey, lifetime.revision, route.search.toString()]);
  if (host.page.definition.purpose === "original_read" && !route.openManagement)
    return <CorePage><TaskSummary key={key} taskId={taskId} current={lifetime.current} /></CorePage>;
  return <TaskRecord key={key} taskId={taskId} route={route} current={lifetime.current} />;
}

const stateLabels: Record<AiTaskStatusDraft, string> = {
  queued: "已登记", running: "运行中", waiting_input: "等待补充", waiting_confirmation: "等待确认",
  waiting_external: "等待外部核对", cancel_requested: "取消已请求", cancelled: "已取消",
  succeeded: "已完成", partially_succeeded: "部分完成", failed: "失败",
};

/** 停新或原方案不可读时，只按本人任务列表的授权与展示期限核对状态。 */
function TaskSummary({ taskId, current }: { taskId: string; current(): boolean }) {
  const { request, queryKey } = useCoreRequest(), host = useCorePageHost();
  const record = useOriginalTaskReadRecorder(host.page.coreId, host.page.definition.id);
  const query = useQuery({ queryKey: [...queryKey, "freight-status", taskId], retry: false,
    gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const started = performance.now(), filter = { taskIds: [taskId], limit: 1 };
      const page = freightMetadata(await request("/" + freightHttp.freightQuery.path, { signal, method: "post", data: filter }), filter);
      const [row] = bindAiTaskMetadataWindow(page, started, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS).records;
      if (!row || page.nextCursor !== null || row.until <= performance.now() || signal.aborted || !current()) throw Error("AI_SCOPE_CHANGED");
      return row;
    } });
  const until = query.data?.until ?? Infinity;
  const valid = () => current() && performance.now() < until && !query.error && !query.isFetching && !query.isPlaceholderData;
  const task = valid() ? query.data?.task : undefined;
  useOriginalTaskReadExpiry(until, () => { if (current() && !query.error) void query.refetch(); });
  useLayoutEffect(() => { if (task) record(task.taskId, valid); }, [task, record, until]);
  return <QueryState loading={query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
    {task && <ListSection title="原运输任务">
      <Alert type="info" title="当前仅能核对任务状态。线路方案和实际采用情况需在原业务中核实。" />
      <RecordFacts items={[
        { key: "task", label: "任务号", value: task.taskId }, { key: "status", label: "任务状态", value: stateLabels[task.status] },
        { key: "revision", label: "任务修订", value: task.revision }, { key: "time", label: "更新时间", value: at(task.updatedAt) },
      ]} />
    </ListSection>}
  </QueryState>;
}

type Route = ReturnType<typeof useOriginalTaskRoute>;
type Comparison = NonNullable<FreightRecord["comparison"]>;
const progress: Record<FreightRecord["next"], string> = {
  start: "待比较线路", active: "原运行正在处理", continue: "原步骤尚未启动，可核对后继续",
  recover: "原运行结果待核", closed: "原条件已失效，请核对合同及办理期限", manual: "需人工核对原运行", terminal: "运行已结束",
};
const resources = { steps: "步骤", calls: "调用", active_ms: "活动耗时（毫秒）", output_bytes: "输出（字节）" };
function ResourceUsage({ task }: { task: FreightRecord }) {
  if (task.accounting === "uninitialized") return <Alert type="info" title="原运行尚未开始计量" />;
  if (!task.resourceUsage) return <Alert type="warning" title="任务资源账暂时无法核实，请核对原任务" />;
  return <ListSection title="原任务累计用量">
    {task.accounting === "pending" && <Alert type="warning" title="部分用量仍待核，原占用已计入限额" />}
    {task.accounting === "reserved" && task.next === "terminal" && <Alert type="warning" title="运行已结束，仍有预占用量待核" />}
    <Table rowKey="resource" pagination={false} dataSource={task.resourceUsage} columns={[
      { title: "资源", key: "resource", render: (_, row) => resources[row.resource] },
      { title: "上限", dataIndex: "limit" }, { title: "已消耗", dataIndex: "consumed" },
      { title: "预占", dataIndex: "reserved" }, { title: "待核", dataIndex: "pending" }, { title: "剩余", dataIndex: "remaining" },
    ]} />
  </ListSection>;
}
function taskStatus(task: FreightRecord) {
  if (task.next !== "terminal") return progress[task.next];
  if (task.status === "failed") return "线路比较失败";
  if (task.status === "cancelled") return "已取消";
  if (task.status === "partially_succeeded") return "部分完成，请核对原运行";
  return task.comparison ? "已生成线路比较" : "运行已结束，暂无可读方案";
}
function TaskRecord({ taskId, route, current }: { taskId: string; route: Route; current(): boolean }) {
  const { request, queryKey } = useCoreRequest(), host = useCorePageHost();
  const record = useOriginalTaskReadRecorder(host.page.coreId, host.page.definition.id);
  const original = host.page.definition.purpose === "original_read";
  const [busy, setBusy] = useState(false), [unknown, setUnknown] = useState(false);
  const [view, setView] = useState<{ stage: string; tab: AgentWorkspaceAttention }>();
  const [position, setPosition] = useState<FreightProgressPosition>();
  const [selected, setSelected] = useState(() => route.search.get("candidate") ?? undefined);
  const inFlight = useRef(false);
  const query = useQuery({ queryKey: [...queryKey, "freight-record", taskId, route.search.toString()], retry: false,
    gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const started = performance.now();
      const result = FreightRecord.parse(await request("/" + freightHttp.freightResult.path, { signal, method: "post", data: { taskId } }));
      if (result.taskId !== taskId || signal.aborted || !current()) throw Error("AI_SCOPE_CHANGED");
      if (route.search.has("resultId") || route.search.has("revision") || route.search.has("candidate")) {
        if (!result.comparison || route.search.getAll("resultId").length !== 1 || route.search.get("resultId") !== result.resultId
          || route.search.getAll("revision").length !== 1 || route.search.get("revision") !== String(result.taskRevision)
          || route.search.getAll("candidate").length > 1 || route.search.has("candidate")
            && !result.comparison.page.rows.some(row => row.key === route.search.get("candidate"))) throw Error("AI_REVISION_CONFLICT");
      }
      const until = started + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(result.visibleUntil) - Date.parse(result.checkedAt));
      if (until <= performance.now()) throw Error("AI_SCOPE_CHANGED");
      return { result, until, returnTo: freightReturnPosition(route.search) };
    } });
  const until = query.data?.until ?? Infinity;
  const valid = () => current() && performance.now() < until && !query.error && !query.isFetching && !query.isPlaceholderData;
  const task = valid() && !busy ? query.data?.result : undefined;
  const focus = route.search.getAll("freightRun");
  const attention = task && freightAttention(task);
  const changed = task && focus.length > 0 && (focus.length !== 1 || !attention
    || freightFocus({ taskRevision: task.taskRevision, original: attention })?.[1] !== focus[0]);
  useOriginalTaskReadExpiry(until, () => { if (!inFlight.current && current() && !query.error) void query.refetch(); });
  useLayoutEffect(() => { if (task) record(task.taskId, valid); }, [task, record, until]);
  const refresh = async () => {
    await query.refetch({ throwOnError: true });
    if (current()) setUnknown(false);
  };
  const advance = async (action: "freightExecute" | "freightRecover" | "freightCancel") => {
    if (!valid() || original || !task || inFlight.current || unknown || changed
      || action === "freightCancel" && !task.canCancel || action === "freightRecover" && task.next !== "recover"
      || action === "freightExecute" && !["start", "continue"].includes(task.next)) throw Error("AI_SCOPE_CHANGED");
    inFlight.current = true; setBusy(true);
    try {
      const data = freightHttp[action].body.parse({ taskId, runId: task.runId, taskRevision: task.taskRevision,
        runRevision: task.runRevision, ...(action !== "freightCancel" && { intent: task.next }) });
      const response = FreightRecord.parse(await request("/" + freightHttp[action].path, { method: "post", data, retryAuthentication: false }));
      if (response.taskId !== taskId || response.runId !== task.runId || !current()) throw Error("AI_RESULT_UNKNOWN");
      await refresh();
    } catch (error) {
      if (current()) { setUnknown(true); await query.refetch(); }
      throw error;
    } finally { inFlight.current = false; setBusy(false); }
  };
  const executable = task?.next === "start" || task?.next === "continue";
  const stage = JSON.stringify([taskId, task?.taskRevision, task?.runRevision, task?.resultId]);
  const returnTo = query.data?.returnTo;
  const preferred: AgentWorkspaceAttention = !original && returnTo ? returnTo === "routes" ? "plan" : "activity"
    : task?.comparison ? "results" : "plan";
  const candidate = task?.comparison?.page.rows.find(row => row.key === selected) ?? task?.comparison?.page.rows[0];
  const presentation = (target: typeof returnTo) => task?.resultId && task.comparison ? { freightResult: { taskId, resultId: task.resultId,
    taskRevision: task.taskRevision, candidateKey: candidate?.key, returnTo: target } } : undefined;
  const openBusiness = (pageId: string, params: Record<string, string>, target: FreightProgressPosition | "routes" = "routes") => {
    if (!valid() || original || !task || changed || !route.openTakeover(pageId, params, presentation(target))) throw Error("AI_SCOPE_CHANGED");
  };
  return <CorePage>
    <ActionButton label="核对原任务" variant="secondary" disabled={busy || query.isFetching} onAction={refresh} />
    {unknown && <Alert type="warning" title="本次运行应答未核清，请先核对原任务" />}
    {query.error && !busy && !query.isFetching && <TaskSummary taskId={taskId} current={current} />}
    {changed && <Alert type="info" title="原待处理事项已变化，请核对最新任务进度" action={<Button onClick={() => {
      if (valid()) host.navigate(host.page.path + "?" + new URLSearchParams({ taskId }));
    }}>查看当前任务</Button>} />}
    <QueryState loading={busy || query.isFetching} error={query.error} onRetry={refresh}>
      {task && !changed && <><ListSection title="运输目标"><RecordFacts items={[
        { key: "goal", label: "原目标", value: task.request.query.evidence, wide: true },
        { key: "task", label: "任务号", value: taskId }, { key: "run", label: "原运行", value: task.runId },
        { key: "state", label: "任务进度", value: taskStatus(task) },
        { key: "order", label: "合同修订", value: task.request.query.expectedOrderRevision },
        { key: "sort", label: "排序", value: routeRankingLabel(task.request.query) },
        ...(task.routeWindow ? [
          { key: "from", label: "起点", value: task.routeWindow.from.id + " · 版本 " + task.routeWindow.from.version },
          { key: "to", label: "终点", value: task.routeWindow.to.id + " · 版本 " + task.routeWindow.to.version },
          { key: "ready", label: "可交货", value: at(task.routeWindow.readyFrom) },
          { key: "until", label: "要求到达", value: at(task.routeWindow.until) },
        ] : []),
        { key: "legs", label: "最多运输段", value: task.request.query.maxLegs },
        { key: "buffer", label: "每段缓冲（分钟）", value: task.request.query.bufferMinutes },
      ]} />
      {task.cargo ? <Table rowKey="lineId" dataSource={task.cargo} pagination={{ pageSize: 10 }} columns={[
        { title: "合同货物", dataIndex: "title" }, { title: "数量", dataIndex: "quantity" },
        { title: "单位", key: "unit", render: (_, item) => transportUnit(item.unit) },
      ]} /> : <Alert type="warning" title="合同修订已变化，原方案仅供核对" />}
      {task.cargo && !task.currentBasis && <Alert type="warning" title="原运输条件或企业设置已变化，请在原业务页核对" />}
      {original && route.openManagement && <ActionButton label={executable ? "进入办理并核对运行条件" : "打开原办理与履约进度"}
        onAction={async () => { if (valid()) route.openManagement?.(presentation(returnTo)); }} />}
      {!original && executable && task.currentBasis && <ConfirmAction label={task.next === "continue" ? "继续原线路比较" : "比较线路"}
        disabled={unknown} prompt="按原合同版本查询线路和费用依据？"
        onConfirm={() => advance("freightExecute")} />}
      {!original && task.next === "recover" && <ActionButton label="核对中断的原运行" disabled={unknown} onAction={() => advance("freightRecover")} />}
      {!original && task.canCancel && <ConfirmAction label="取消线路比较" disabled={unknown}
        prompt="确认结束这次尚未派发的比较？已发生的准备耗时会保留在原任务中。" onConfirm={() => advance("freightCancel")} />}
      </ListSection>
      <OriginalTaskWorkspace taskId={taskId} active={view?.stage === stage ? view.tab : preferred}
        onChange={tab => setView({ stage, tab })} update={{ key: stage, view: preferred }} sections={{
          results: task.comparison && <ComparisonFacts value={task.comparison} candidate={candidate} setSelected={setSelected} />,
          plan: <><ListSection title="比较依据"><RecordFacts items={[
            { key: "order", label: "原合同号", value: task.request.query.orderId },
            { key: "step", label: "比较步骤", value: task.stepId ?? "尚未登记" },
            { key: "revision", label: "原运行修订", value: task.runRevision },
            { key: "result", label: "原结果号", value: task.resultId ?? "尚未核实" },
          ]} /></ListSection><ResourceUsage task={task} />
            {!original && <OriginalRoutes task={task} openBusiness={openBusiness} current={valid} candidate={candidate} />}</>,
          activity: !original && <FreightProgress request={task.request} openBusiness={openBusiness} current={valid}
            position={position ?? (returnTo === "routes" ? undefined : returnTo)} onPosition={setPosition} />,
        }} />
      </>}
    </QueryState>
  </CorePage>;
}

type Candidate = Comparison["page"]["rows"][number];
function ComparisonFacts({ value, candidate, setSelected }: { value: Comparison; candidate?: Candidate; setSelected(key: string): void }) {
  const states = { eligible: "可供复核", needs_review: "待核", rejected: "不符合" };
  return <><ListSection title="原线路方案"><RecordFacts items={[
    { key: "number", label: "合同", value: value.orderNumber }, { key: "ready", label: "可交货", value: at(value.readyFrom) },
    { key: "required", label: "要求到达", value: at(value.requestedArrivalAt) }, { key: "promised", label: "原承诺到达", value: at(value.promisedArrivalAt) },
    { key: "price", label: "原销售报价含税额", value: value.originalSalesAmount === null ? "未核定" : value.originalSalesAmount + " CNY" },
    { key: "at", label: "观察时间", value: at(value.evaluatedAt) },
  ]} />
  <Alert type={value.coverage === "limited" || !candidate ? "warning" : "info"}
    title={value.page.hasMore ? "仅展示前 20 条，全部候选请核对原线路观察" : "当前范围内的候选 " + value.page.total + " 条"}
    description={value.issues.join("；")} />
  <Table rowKey="key" dataSource={value.page.rows} pagination={{ pageSize: 10 }} columns={[
    { title: "排名", key: "rank", render: (_, row) => row.rank ?? "未参与" },
    { title: "路径", key: "route", render: (_, row) => <DataTableText primary={[row.legs[0].fromTitle, ...row.legs.map(leg => leg.toTitle)].join(" → ")}
      secondary={row.legs.map(leg => modeLabels[leg.mode]).join(" → ")} /> },
    { title: "状态", key: "status", render: (_, row) => states[row.state] },
    { title: "预计到达", key: "at", render: (_, row) => at(row.arrivalAt) },
    { title: "原采购成本", key: "cost", render: (_, row) => row.cost.amount === null ? "未核定" : row.cost.amount + " " + row.cost.currency },
    { title: "待核条件", key: "issues", render: (_, row) => row.issues.join("；") || "按原业务复验" },
    { title: "操作", key: "open", render: (_, row) => <Button disabled={candidate?.key === row.key} onClick={() => setSelected(row.key)}>
      {candidate?.key === row.key ? "当前方案" : "逐段依据"}</Button> },
  ]} /></ListSection>
  {candidate && <ListSection title="逐段安排"><RecordFacts items={[
    { key: "candidate", label: "当前路径", value: [candidate.legs[0].fromTitle, ...candidate.legs.map(leg => leg.toTitle)].join(" → ") },
    { key: "transfers", label: "中转次数", value: candidate.transfers },
    ...(candidate.score === null ? [] : [{ key: "score", label: "原排序得分", value: candidate.score }]),
    { key: "cost", label: "采购费用依据", value: candidate.cost.evidence ?? "原采购成本待核" },
    { key: "version", label: "费用来源版本", value: candidate.cost.sourceRevision ?? "待核" },
  ]} /><Table rowKey={row => [row.route.id, row.legIndex, row.trip?.id, row.schedule?.id].join(":")}
    dataSource={candidate.legs} pagination={false} columns={[
      { title: "区段", key: "nodes", render: (_, leg) => leg.fromTitle + " → " + leg.toTitle },
      { title: "方式", key: "mode", render: (_, leg) => modeLabels[leg.mode] },
      { title: "始发", key: "departure", render: (_, leg) => at(leg.departureAt) },
      { title: "到达", key: "arrival", render: (_, leg) => at(leg.arrivalAt) },
      { title: "线路版本", key: "version", render: (_, leg) => leg.route.version },
      { title: "状态", key: "state", render: (_, leg) => states[leg.state] },
    ]} /></ListSection>}
  </>;
}

/** 同一份成果对应一个线路观察操作号。只有原收据和原观察都吻合时才能进入计划选择。 */
function OriginalRoutes({ task, openBusiness, current, candidate }: { task: FreightRecord; current(): boolean; candidate?: Candidate;
  openBusiness(pageId: string, params: Record<string, string>): void }) {
  const { request, queryKey } = useCoreRequest(), { can } = useTransportNavigation();
  const { enterpriseId, query } = task.request, { orderId } = query;
  const { comparison, resultId } = task;
  const session = useCoreSession();
  const operation = useFreightOperation<RouteSearchReceipt>(`route:${resultId}`, current);
  const path = "/enterprises/" + enterpriseId + "/route-search";
  const canRead = !!comparison && !!resultId && can("operations:read");
  const read = useQuery({ queryKey: [...queryKey, "freight-observation", task.taskId, resultId, task.taskRevision], gcTime: 0,
    enabled: canRead, retry: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!canRead || !current()) throw Error("AI_SCOPE_CHANGED");
      const lookup = RouteSearchReceiptLookup.parse(await request("/operations/" + resultId, { signal }));
      if (!current() || signal.aborted) throw Error("AI_SCOPE_CHANGED");
      if (lookup.status === "unavailable") return null;
      const { receipt } = lookup;
      if (receipt.operationId !== resultId || receipt.enterpriseId !== enterpriseId || receipt.tenantId !== session.data?.tenantId)
        throw Error("AI_SCOPE_CHANGED");
      const original = RouteSearchObservation.parse(await request(path + "/" + receipt.routeSearchId, { signal }));
      if (!current() || signal.aborted || original.createdBy !== session.data?.subjectId || original.id !== receipt.routeSearchId
        || original.tenantId !== receipt.tenantId || original.enterpriseId !== enterpriseId
        || original.preview.tenantId !== receipt.tenantId || original.preview.enterpriseId !== enterpriseId
        || original.revision !== receipt.revision || original.preview.orderId !== orderId || original.preview.basisHash !== comparison.basisHash
        || original.preview.projectId !== comparison.projectId || original.evidence !== query.evidence
        || JSON.stringify(original.preview.request) !== JSON.stringify(query)
        || original.preview.candidates.length !== comparison.page.total
        || comparison.page.rows.some((row, index) => row.key !== original.preview.candidates[index]?.key)
        || original.preview.orderRevision !== query.expectedOrderRevision) throw Error("AI_REVISION_CONFLICT");
      return { id: receipt.routeSearchId, candidates: original.preview.candidates.map(row => row.key) };
    } });
  const saved = !canRead || read.isFetching || read.isPlaceholderData || read.error ? undefined : read.data;
  // 已核对同一成员、操作、不可变观察和原合同修订后，才能撤下跨页未决号。
  useLayoutEffect(() => {
    if (saved && resultId && !operation.busy && operation.pending?.operationId === resultId && current())
      operation.acknowledge(resultId);
  }, [saved, resultId, operation.busy, operation.pending?.operationId]);
  const navigate = (pageId: string, params: Record<string, string>) => {
    openBusiness(pageId, { enterpriseId, ...params });
  };
  const save = async () => {
    if (!current() || !resultId || !comparison || operation.busy || operation.pending || saved !== null || !task.currentBasis)
      throw Error("AI_SCOPE_CHANGED");
    await operation.run("submit", async (operationId, signal) => {
      const receipt = RouteSearchReceipt.parse(await request(path, { method: "post", signal, retryAuthentication: false,
        data: { operationId, request: query, observedBasisHash: comparison.basisHash, evidence: query.evidence } }));
      if (!current() || receipt.operationId !== resultId || receipt.enterpriseId !== enterpriseId || receipt.tenantId !== session.data?.tenantId)
        throw Error("AI_RESULT_UNKNOWN");
      const checked = await read.refetch({ throwOnError: true });
      if (checked.data?.id !== receipt.routeSearchId) throw Error("AI_RESULT_UNKNOWN");
      return receipt;
    });
  };
  return <><ListSection title="原业务办理">
    {can("orders:read") && <Button onClick={() => navigate("orders-detail", { kind: "order", recordId: orderId })}>原运输合同</Button>}
    {can("plans:read") && <Button onClick={() => navigate("transport-plans-order", { orderId })}>合同计划与分段执行</Button>}
    {comparison?.projectId && can("plans:read") && <Button onClick={() => navigate("transport-project-plans",
      { projectId: comparison.projectId! })}>核对项目共同计划</Button>}
    {can("optimization:read") && <Button onClick={() => navigate("route-search-create", { orderId })}>重新观察线路</Button>}
    {comparison && resultId && can("operations:read") && <QueryState loading={read.isFetching} error={read.error} onRetry={() => read.refetch({ throwOnError: true })}>
      {operation.blocked && <Alert type="error" title="原线路操作号存储不可用" />}
      {operation.pending && !saved && <Alert type="warning" title="线路保存结果待核" description={"原操作号 " + operation.pending.operationId}
        action={<ActionButton label="核对原收据" onAction={() => read.refetch({ throwOnError: true })} />} />}
      {saved === null && task.currentBasis && can("optimization:manage") && !operation.pending && <ConfirmAction disabled={operation.busy || operation.blocked}
        label="保存原线路观察" prompt="按当前来源重新核对并保存此方案？计划采用和派单须另行确认。" onConfirm={save} />}
      {saved && <Button onClick={() => navigate("route-search-detail", { routeSearchId: saved.id })}>查看原观察并选择计划</Button>}
      {saved && task.currentBasis && candidate?.state === "eligible" && can("optimization:adopt") && can("plans:manage") &&
        <Button onClick={() => navigate("route-plan-prepare", { routeSearchId: saved.id, candidateKey: candidate.key })}>
          按所选第 {candidate.rank} 名方案准备计划草稿
        </Button>}
    </QueryState>}
  </ListSection>
  {saved && comparison && can("plans:read") && <RoutePlanAssociations enterpriseId={enterpriseId} routeSearchId={saved.id}
    source={{ orderId, projectId: comparison.projectId, candidates: saved.candidates, selection: candidate?.key }}
    openPlan={routePlanId => navigate("route-plan-detail", { routePlanId })} />}</>;
}
