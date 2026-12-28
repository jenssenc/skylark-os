/** 运输目标由成员显式选择合同和排序条件。原交办号先于登记保存，断线后逐步核对。 */
import { useState } from "react";
import { z } from "zod";
import { useQuery } from "@tanstack/react-query";
import type { AgentPreparationProps } from "@rental-os/platform-admin/application";
import { useAdminRuntime, useAdminSession } from "@rental-os/platform-admin/runtime";
import { useCoreSession, useOriginalTaskReadExpiry, useOriginalTaskReadLifetime, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS,
  QueryState } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, Button, ConfirmAction, Input, ListSection, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { EnterprisePage, Id } from "@rental-os/multimodal-core/contracts";
import { OrdersPage } from "../src/orders/contracts";
import { activeOrderAllocations } from "../src/orders/contract-obligations";
import { PreviewRouteSearch, RouteWeights, routeContractWindow, validRouteWeights } from "../src/optimization/route-contracts";
import { RoutePreferenceLookup } from "../src/optimization/route-preference-contracts";
import { freightHttp, type FreightReceipt, type FreightRequest } from "../src/ai/transport/workbench-contracts";
import { useFreightOperation } from "./freight-journal";
import { routeRankingLabel, routeSorts } from "./optimization/route-shared";
import { transportUnit } from "./waybills/shared";
import { at } from "./transport-resources/shared";

const root = "/cores/multimodal/";
const choices = (values: number[]) => values.map(value => ({ value, label: String(value) }));
const pageSize = 20;
const offset = z.number().int().min(0).max(1000000).multipleOf(pageSize);
const selectionSchema = z.object({ enterpriseId: Id.optional(), enterpriseOffset: offset, orderOffset: offset,
  order: z.object({ id: Id, revision: z.number().int().positive() }).strict().optional(),
  sort: PreviewRouteSearch.shape.sort, preference: PreviewRouteSearch.shape.preference,
  weights: RouteWeights.partial().optional(), maxLegs: PreviewRouteSearch.shape.maxLegs,
  bufferMinutes: PreviewRouteSearch.shape.bufferMinutes.nullable() }).strict();
const weightFields = [["arrival", "到达"], ["cost", "成本"], ["transfers", "中转"]] as const;
type Selection = z.infer<typeof selectionSchema>;
const defaults: Selection = { enterpriseOffset: 0, orderOffset: 0, sort: "earliest_arrival", maxLegs: 3, bufferMinutes: 30 };
export function FreightPreparation(props: AgentPreparationProps) {
  const runtime = useAdminRuntime(), session = useAdminSession(), cores = useCoreSession();
  const lifetime = useOriginalTaskReadLifetime(runtime);
  const scope = cores.data?.cores.find(entry => entry.core.id === "multimodal");
  if (!lifetime.visible || !props.readTask || !session.tenant || !session.user || !scope) return null;
  const identity = JSON.stringify([runtime.currentSessionEpoch(), session.tenant.tenantId, session.user.id, scope,
    props.configuration, lifetime.revision]);
  return <Assignment key={identity} {...props} readTask={props.readTask} identity={identity}
    isCurrent={() => lifetime.current() && props.isCurrent() && cores.isCurrent("multimodal")} />;
}

function useRegistration(isCurrent: () => boolean) {
  const runtime = useAdminRuntime(), operation = useFreightOperation<FreightReceipt>("assignment", isCurrent);
  const [deadline, setDeadline] = useState(Infinity);
  useOriginalTaskReadExpiry(operation.record ? deadline : Infinity, operation.withdraw);
  const read = async (action: "freightPrepare" | "freightCreate" | "freightReceipt" | "freightClose", operationId: string, signal: AbortSignal,
    preparation?: { configuration: AgentPreparationProps["configuration"]; request: FreightRequest }) => {
    const started = performance.now(), route = freightHttp[action];
    const data = action === "freightPrepare" ? { operationId, ...preparation }
      : { operationId, ...(action === "freightClose" && { unobserved: operation.record?.state === "not_observed" }) };
    const result = route.response.parse(await runtime.request(root + route.path, { method: "post", data, signal, retryAuthentication: false }));
    if (result.operationId !== operationId || signal.aborted || !isCurrent()
      || (result.state === "created") !== !!result.taskId || action === "freightClose" && result.state !== "closed")
      throw Error("AI_SCOPE_CHANGED");
    const until = started + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
    if (performance.now() >= until) throw Error("AI_RESULT_UNKNOWN");
    setDeadline(until);
    return result;
  };
  const receipt = operation.record && performance.now() < deadline ? operation.record : undefined;
  return { operation, read, receipt };
}

/** 停新后仍可查回已登记的原操作，只有当前有效的技能面板可开始创建。 */
export function FreightRegistration({ current }: { current(): boolean }) {
  const registration = useRegistration(current);
  return <Registration {...registration} />;
}

function Registration({ operation, read, receipt, readTask, onAcknowledged }: ReturnType<typeof useRegistration> & {
  readTask?: AgentPreparationProps["readTask"]; onAcknowledged?(): void;
}) {
  if (operation.blocked) return <Alert type="error" title="请恢复本机原交办号存储后再办理" />;
  if (!operation.pending) return <Alert type="info" title="本机没有待核对的运输交办，请从「我的任务」查看已创建的任务" />;
  return <ListSection title="原运输交办">
    <RecordFacts items={[{ key: "id", label: "交办号", value: operation.pending.operationId },
      { key: "state", label: "状态", value: receipt?.state === "created" ? "任务已登记" : receipt?.state === "closed" ? "原登记已关闭"
        : receipt?.state === "invalidated" ? "合同、权限或发布条件已变化，请核对后关闭原登记"
        : receipt?.state === "not_observed" ? "暂未查到登记，可再次核对或关闭原交办号"
        : receipt?.state === "prepared" ? "目标已登记，待创建任务" : "原结果待核" },
      ...(receipt?.request ? [
        { key: "goal", label: "原目标", value: receipt.request.query.evidence },
        { key: "contract", label: "原合同", value: receipt.request.query.orderId + " · 修订 " + receipt.request.query.expectedOrderRevision },
        { key: "sort", label: "排序", value: routeRankingLabel(receipt.request.query) },
        { key: "limits", label: "运输约束", value: "最多 " + receipt.request.query.maxLegs + " 段，每段缓冲 " + receipt.request.query.bufferMinutes + " 分钟" },
        { key: "expiry", label: "登记有效期至", value: at(receipt.expiresAt) },
      ] : [])]} />
    {operation.failed && <Alert type="warning" title="请按原号核对处理结果" />}
    <ActionButton label="核对原交办" disabled={operation.busy} onAction={() => operation.run("check", (id, signal) => read("freightReceipt", id, signal))} />
    {receipt?.state === "not_observed" && <ConfirmAction label="关闭原交办号" disabled={operation.busy}
      prompt="关闭后将拒绝这个交办号的迟到请求。如果登记已经受理，请重新核对原记录。"
      onConfirm={() => operation.run("continue", (id, signal) => read("freightClose", id, signal))} />}
    {(receipt?.state === "prepared" || receipt?.state === "invalidated") && receipt.request && <>
      {readTask && receipt.state === "prepared" && <ConfirmAction label="创建运输任务" disabled={operation.busy}
        prompt="按原合同修订和目标创建一项线路比较任务？" onConfirm={() => operation.run("continue", (id, signal) => read("freightCreate", id, signal))} />}
      <ConfirmAction label="关闭本次登记" disabled={operation.busy}
        prompt="关闭后这次登记不能再创建任务。确认关闭？" onConfirm={() => operation.run("continue", (id, signal) => read("freightClose", id, signal))} />
    </>}
    {receipt?.state === "closed" && <ActionButton label={readTask ? "准备下一项" : "确认已核对"} onAction={async () => {
      operation.acknowledge(); onAcknowledged?.();
    }} />}
    {receipt?.state === "created" && receipt.taskId && <>
      {readTask ? <ActionButton label="打开运输任务" onAction={() => readTask.openOriginal(receipt.taskId!)} />
        : <RecordFacts items={[{ key: "task", label: "原任务号", value: receipt.taskId }]} />}
      <ConfirmAction label={readTask ? "准备下一项" : "确认已核对"} prompt="确认已核对本次交办？原任务仍可从「我的任务」查看。" onConfirm={async () => {
        operation.acknowledge(); onAcknowledged?.();
      }} />
    </>}
  </ListSection>;
}

function Assignment({ identity, configuration, readTask, isCurrent, draft, openPage }: AgentPreparationProps & {
  identity: string; readTask: NonNullable<AgentPreparationProps["readTask"]>;
}) {
  const runtime = useAdminRuntime(), registration = useRegistration(isCurrent);
  const tenantId = useAdminSession().tenant?.tenantId;
  const { operation, read } = registration;
  // 只保留本技能选择的定位和约束，返回时重新读取企业、合同及其版本。
  const [selection, setSelection] = useState(() => selectionSchema.safeParse(draft?.read()?.freight).data ?? defaults);
  const { enterpriseId, enterpriseOffset, orderOffset, sort, maxLegs, bufferMinutes, preference } = selection;
  const change = (patch: Partial<Selection>) => {
    if (!isCurrent() || operation.busy) return;
    const freight = selectionSchema.parse({ ...selection, ...patch });
    setSelection(freight);
    draft?.update(fields => ({ ...fields, freight }));
  };
  const chooseCompany = (enterpriseId?: string, page = enterpriseOffset) =>
    change({ ...(preference ? defaults : {}), enterpriseId, enterpriseOffset: page, order: undefined, orderOffset: 0,
      preference: undefined, ...(preference && { weights: undefined }) });
  const active = !operation.pending && !operation.blocked;
  const common = { retry: false, gcTime: 0, meta: { liveRefresh: false }, refetchOnWindowFocus: false } as const;
  const companies = useQuery({ ...common, enabled: active, queryKey: ["freight-enterprises", identity, enterpriseOffset],
    queryFn: async ({ signal }) => {
      const started = performance.now();
      const page = EnterprisePage.parse(await runtime.request(root + "enterprise-pages", {
        params: { state: "active", offset: enterpriseOffset, limit: pageSize }, signal }));
      if (signal.aborted || !isCurrent() || page.rows.some(row => row.tenantId !== tenantId || row.state !== "active"))
        throw Error("AI_SCOPE_CHANGED");
      return { until: started + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, total: page.total,
        options: page.rows.map(row => ({ value: row.id, label: row.legalName })) };
    } });
  const companyPage = !companies.error && !companies.isFetching && !companies.isPlaceholderData
    && companies.data && companies.data.until > performance.now() ? companies.data : undefined;
  const company = companyPage?.options.find(row => row.value === enterpriseId);
  const orders = useQuery({ ...common, enabled: active && !!company, queryKey: ["freight-orders", identity, enterpriseId, orderOffset],
    queryFn: async ({ signal }) => {
      const started = performance.now();
      const page = OrdersPage.parse(await runtime.request(root + "enterprises/" + enterpriseId + "/orders", {
        params: { kind: "order", state: "customer_confirmed", offset: orderOffset, limit: pageSize }, signal }));
      if (signal.aborted || !isCurrent()) throw Error("AI_SCOPE_CHANGED");
      const options = page.rows.flatMap(({ kind, value }) => {
        if (kind !== "order" || value.tenantId !== tenantId || value.enterpriseId !== enterpriseId || value.state !== "customer_confirmed")
          throw Error("AI_SCOPE_CHANGED");
        const payload = value.payload;
        if (payload.kind !== "transport") return [];
        const window = routeContractWindow(value);
        const lines = activeOrderAllocations(value).map(line => {
          const item = payload.cargo.find(row => row.lineId === line.lineId && row.unit === line.unit);
          if (!item) throw Error("AI_REVISION_CONFLICT");
          return item.title + " " + line.quantity + " " + transportUnit(line.unit);
        });
        return [{ value: value.id, label: value.internalNumber, revision: value.revision, window,
          scope: value.projectScope?.service.title ?? payload.origin.region + " → " + payload.destination.region,
          cargo: lines.join("、") }];
      });
      return { until: started + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, total: page.total, options };
    } });
  const orderPage = company && !orders.error && !orders.isFetching && !orders.isPlaceholderData
    && orders.data && orders.data.until > performance.now() ? orders.data : undefined;
  const order = orderPage?.options.find(row => row.value === selection.order?.id && row.revision === selection.order.revision);
  const preferences = useQuery({ ...common, enabled: active && !!order, queryKey: ["freight-preference", identity, enterpriseId],
    queryFn: async ({ signal }) => {
      const started = performance.now();
      const lookup = RoutePreferenceLookup.parse(await runtime.request(root + "enterprises/" + enterpriseId + "/route-preferences", { signal }));
      const value = lookup.status === "configured" ? lookup.value : null;
      if (signal.aborted || !isCurrent() || value && (value.tenantId !== tenantId || value.enterpriseId !== enterpriseId
        || value.id !== enterpriseId || !validRouteWeights(value.definition))) throw Error("AI_SCOPE_CHANGED");
      return { value, until: started + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS };
    } });
  const confirmed = order && preferences.isSuccess && !preferences.isFetching && !preferences.isPlaceholderData
    && preferences.data.until > performance.now() ? preferences.data.value : undefined;
  const until = Math.min(companies.data?.until ?? Infinity, company ? orders.data?.until ?? Infinity : Infinity,
    order && !preferences.error ? preferences.data?.until ?? Infinity : Infinity);
  useOriginalTaskReadExpiry(active ? until : Infinity, () => {
    if (!isCurrent() || operation.busy) return;
    if (companies.data && companies.data.until <= performance.now()) void companies.refetch();
    if (enterpriseId && orders.data && orders.data.until <= performance.now()) void orders.refetch();
    if (order && preferences.data && preferences.data.until <= performance.now()) void preferences.refetch();
  });
  const goal = readTask.goal.trim();
  const weights = sort === "weighted" ? RouteWeights.safeParse(selection.weights).data ?? null : null;
  const validWeights = validRouteWeights({ sort, weights });
  const preferenceCurrent = !preference || confirmed?.id === preference.id && confirmed.revision === preference.revision
    && confirmed.definition.sort === sort && confirmed.definition.maxLegs === maxLegs && confirmed.definition.bufferMinutes === bufferMinutes
    && weightFields.every(([key]) => confirmed.definition.weights?.[key] === weights?.[key]);
  const command = company && order?.window && order.cargo && goal && goal.length <= 2000 && until > performance.now()
    && bufferMinutes !== null && validWeights && preferenceCurrent ? {
    enterpriseId: company.value, query: { orderId: order.value, expectedOrderRevision: order.revision, sort,
      ...(preference && { preference }), weights, maxLegs, bufferMinutes, evidence: goal } } : undefined;
  if (!active) return <Registration {...registration} readTask={readTask} onAcknowledged={() => {
    setSelection(defaults);
    draft?.update(fields => fields?.freight ? { ...fields, freight: undefined } : fields);
  }} />;
  const disabled = operation.busy;
  return <ListSection title="核对运输合同与条件">
    <QueryState loading={companies.isPending} error={companies.error} onRetry={() => companies.refetch({ throwOnError: true })}>
      <Select aria-label="承运企业" placeholder="选择已授权企业" value={company?.value} options={companyPage?.options ?? []} disabled={disabled}
        onChange={value => chooseCompany(value)} />
      {companyPage && enterpriseId && !company && <Alert type="warning" title="原企业已不在当前可见页，请重新选择" />}
      <Button disabled={disabled || !enterpriseOffset} onClick={() => chooseCompany(undefined, enterpriseOffset - pageSize)}>上一页企业</Button>
      <Button disabled={disabled || enterpriseOffset + pageSize >= (companyPage?.total ?? 0)} onClick={() => chooseCompany(undefined, enterpriseOffset + pageSize)}>下一页企业</Button>
    </QueryState>
    {company && <QueryState loading={orders.isPending} error={orders.error} onRetry={() => orders.refetch({ throwOnError: true })}>
      <Select aria-label="原运输合同" placeholder="选择货主已确认的合同" value={order?.value} options={orderPage?.options ?? []} disabled={disabled}
        onChange={id => {
          const next = orderPage?.options.find(item => item.value === id);
          if (next) change({ order: { id: next.value, revision: next.revision } });
        }} />
      {orderPage && selection.order && !order && <Alert type="warning" title="原合同版本已变化或不在本页，请重新核对后选择" />}
      <Button disabled={disabled || !orderOffset} onClick={() => change({ order: undefined, orderOffset: orderOffset - pageSize })}>上一页合同</Button>
      <Button disabled={disabled || orderOffset + pageSize >= (orderPage?.total ?? 0)} onClick={() => change({ order: undefined, orderOffset: orderOffset + pageSize })}>下一页合同</Button>
    </QueryState>}
    {company && order && <><RecordFacts items={[{ key: "order", label: "原合同", value: order.label + " · 修订 " + order.revision },
      { key: "scope", label: "运输范围", value: order.scope },
      { key: "cargo", label: "本合同货物", value: order.cargo || "无有效承运量" },
      { key: "ready", label: "可交货", value: at(order.window?.readyFrom) },
      { key: "until", label: "要求到达", value: at(order.window?.until) }]} />
      {(!order.window || !order.cargo) && <Alert type="warning" title="请先核对合同的运输段、起讫节点和有效承运量" />}
      <Button disabled={disabled} onClick={() => {
        if (isCurrent() && performance.now() < until) openPage("orders-detail",
          { enterpriseId: company.value, kind: "order", recordId: order.value }, { enterpriseId, orderId: order.value, revision: order.revision });
      }}>核对原合同</Button>
      <QueryState loading={preferences.isFetching} error={preferences.error} onRetry={() => preferences.refetch({ throwOnError: true })}>
        {confirmed && <Button disabled={disabled || !!preference && preferenceCurrent} onClick={() => {
          if (performance.now() >= until) return;
          change({ ...confirmed.definition, weights: confirmed.definition.weights ?? undefined,
            preference: { id: confirmed.id, revision: confirmed.revision } });
        }}>采用企业排序设置 · 版本 {confirmed.revision}</Button>}
      </QueryState>
      {preference && <Alert type={preferenceCurrent ? "info" : "warning"}
        title={preferenceCurrent ? "使用企业设置 · 版本 " + preference.revision : "原企业设置待核，请重新选择或改为本次设置"}
        action={<Button disabled={disabled} onClick={() => change({ preference: undefined })}>改为本次设置</Button>} />}
      <RecordFacts items={[
        { key: "sort", label: "排序", value: <Select aria-label="排序" value={sort} onChange={value => change({ sort: value, preference: undefined })} disabled={disabled}
          options={Object.entries(routeSorts).map(([value, label]) => ({ value, label }))} /> },
        ...(sort === "weighted" ? weightFields.map(([key, label]) => ({ key, label: label + "权重（%）", value:
          <Input aria-label={label + "权重"} type="number" min={0} max={100} step={1} disabled={disabled}
            value={selection.weights?.[key] ?? ""} onChange={event => {
              const number = event.target.valueAsNumber;
              if (!event.target.value || Number.isInteger(number) && number >= 0 && number <= 100)
                change({ weights: { ...selection.weights, [key]: event.target.value ? number : undefined }, preference: undefined });
            }} /> })) : []),
        { key: "legs", label: "最多运输段", value: <Select aria-label="最多运输段" disabled={disabled} value={maxLegs} options={choices(Array.from({ length: 12 }, (_, index) => index + 1))} onChange={value => change({ maxLegs: value, preference: undefined })} /> },
        { key: "minutes", label: "每段缓冲（分钟）", value: <Input aria-label="每段缓冲分钟" type="number" disabled={disabled}
          min={0} max={525600} step={1} value={bufferMinutes ?? ""} onChange={event => {
            const next = PreviewRouteSearch.shape.bufferMinutes.safeParse(event.target.valueAsNumber);
            if (next.success || !event.target.value) change({ bufferMinutes: next.data ?? null, preference: undefined });
          }} /> },
      ]} />
      {!validWeights && <Alert type="info" title="请填写到达、成本和中转三项整数权重，合计 100%" />}
      {bufferMinutes === null && <Alert type="info" title="请输入每段缓冲分钟数，允许 0 至 525600 的整数" />}</>}
    {goal.length > 2000 && <Alert type="warning" title="运输目标请控制在 2,000 字以内" />}
    {operation.failed && <Alert type="error" title="未能登记，请核对原合同版本、企业发布和成员权限" />}
    <ConfirmAction label="登记运输目标" prompt="按已选合同、排序与缓冲时间登记目标？比较采用原业务规则，其他文字要求留作人工核对。"
      disabled={!command || disabled} onConfirm={async () => {
        if (!command || !isCurrent() || performance.now() >= until) throw Error("AI_SCOPE_CHANGED");
        const previous = draft?.read(), settle = draft?.captureSubmittedText?.(readTask.goal);
        await operation.run("submit", async (id, signal) => {
          const result = await read("freightPrepare", id, signal, { configuration, request: command });
          if (result.state === "prepared" || result.state === "created") settle?.(previous);
          return result;
        });
      }} />
  </ListSection>;
}
