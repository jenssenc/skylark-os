/** 选装双角色任务的显式创建、原号读取与原围栏控制。目录只约束新建，
 * 历史读取沿当前独立读权；不自行派发岗位、调用快查补成果或重发未知操作。 */
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CORE_AI_MEMBER_COLLABORATIONS_HTTP as directory } from "@rental-os/core-contracts/ai/http";
import { coreAiCollaborationConfigurationKey as referenceKey, type CoreAiMemberCollaboration } from "@rental-os/core-contracts/ai/collaboration-configuration";
import { createTicketsReadCollaborationContract, TICKETS_READ_COLLABORATION_STATUS_HTTP, TICKETS_READ_COLLABORATION_ORIGINAL_HTTP,
  TicketsReadCollaborationManualHandoffSchema, type TicketsReadCollaborationDescriptor,
  type TicketsReadCollaborationStatus, type TicketsReadCollaborationObservation, type TicketsReadCollaborationResult,
  type TicketsReadCollaborationTaskResponses, type TicketsReadCollaborationDelivery, type TicketsCollaborationControlAction,
  type TicketsCollaborationControlState, type TicketsCollaborationControlResult } from "@rental-os/example-tickets-core/ai-http";
import { bindAiTaskMetadataWindow, isAiTaskMetadataPage } from "@rental-os/platform-contracts";
import { TICKETS_CORE_ID } from "@rental-os/example-tickets-core/contracts";
import type { AgentCollaborationContribution, AgentCollaborationProps } from "@rental-os/platform-admin/application";
import { AgentTaskDeliverySummary, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useLocale, useOriginalTaskReadExpiry } from "@rental-os/platform-admin/core";
import { useAdminRuntime, useAdminSession, type AdminRuntime } from "@rental-os/platform-admin/runtime";
import { ActionButton, Alert, ConfirmAction, Input } from "@rental-os/platform-admin/ui";
import styles from "./tickets-ai-debug.module.css";
import { TicketsReadCollaborationSelectionSchema, type TicketsReadCollaborationSelection } from "./tickets-collaboration-metadata";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** 只认原服务明确返回的处置依据，不从错误文字、普通不可用或客户端版本推断。 */
export function isTicketsReadCollaborationManualHandoff(error: unknown) {
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  return response?.status === 503 && TicketsReadCollaborationManualHandoffSchema.safeParse(response.data).success;
}

export function TicketsReadCollaborationManualHandoffNotice() {
  const { locale } = useLocale(), en = locale === "en-US";
  return <Alert type="warning" title={en ? "Reconcile this original collaboration manually" : "原协作需按原号人工核对"}
    description={en ? "Keep the original operation or task ID. An authorized operator must check the original version and records. This page will not recreate, redispatch or resume the task."
      : "请保留原交办号或任务号，由有权人员核对原版本与原记录。页面不会重新创建、派发或续接任务。"} />;
}

export function matchesTicketsReadCollaboration(descriptor: TicketsReadCollaborationSelection, member: CoreAiMemberCollaboration) {
  return referenceKey(descriptor.reference) === referenceKey(member.reference) && member.executionGranted === false
    && member.coordinator === "ticket" && member.nodes.length === 2 && ["ticket", "receipt"].every(id => {
      const node = member.nodes.find(node => node.id === id);
      return node?.required && referenceKey(node.role) === referenceKey(descriptor.roles[id as "ticket" | "receipt"]);
    });
}

export async function readTicketsReadCollaborationStatus(runtime: AdminRuntime, selection: TicketsReadCollaborationSelection,
  signal: AbortSignal, current: () => boolean) {
  const expected = TicketsReadCollaborationSelectionSchema.parse(selection), boundary = readBoundary(runtime, signal, current);
  const route = TICKETS_READ_COLLABORATION_STATUS_HTTP;
  const raw = await runtime.request(`/cores/${expected.reference.coreId}${route.path}`, { method: "post", data: route.body.parse({}),
    signal: boundary.active, retryAuthentication: false });
  boundary.check(); const value = route.response.parse(raw);
  if (referenceKey(value.descriptor.reference) !== referenceKey(expected.reference)
    || ["ticket", "receipt"].some(id => referenceKey(value.descriptor.roles[id as "ticket" | "receipt"]) !== referenceKey(expected.roles[id as "ticket" | "receipt"])))
    throw Error("AI_REVISION_CONFLICT");
  return { value, until: boundary.until };
}

/** 同源状态只作本次有限展示。失权、改版或迟到不继续使用上次 descriptor。
 * 仅缺旧宿主的状态路由时回到其原合同，原读取仍独立经过服务端核权。 */
export function TicketsReadCollaborationHost({ selection, children, legacy }: { selection: TicketsReadCollaborationSelection;
  children(status: TicketsReadCollaborationStatus, current: () => boolean): ReactNode; legacy?: ReactNode }) {
  const runtime = useAdminRuntime(), session = useAdminSession(), { locale } = useLocale();
  const identity = JSON.stringify([runtime.currentSessionEpoch(), session.tenant?.tenantId, session.user]);
  const owner = JSON.stringify([identity, selection, session.sessionVerified]), latest = useRef(owner), mounted = useRef(false); latest.current = owner;
  const flight = useRef<AbortController | undefined>(undefined);
  const [value, setValue] = useState<{ value: TicketsReadCollaborationStatus; until: number }>(), [failed, setFailed] = useState(false), [old, setOld] = useState(false);
  const current = () => {
    const now = runtime.getSession();
    return mounted.current && latest.current === owner && !document.hidden && now.sessionVerified
      && JSON.stringify([runtime.currentSessionEpoch(), now.tenant?.tenantId, now.user]) === identity;
  };
  const retire = () => { flight.current?.abort(); flight.current = undefined; setValue(undefined); setOld(false); };
  const refresh = async () => {
    if (!current() || flight.current) throw Error("AI_SCOPE_CHANGED");
    const controller = new AbortController(); flight.current = controller; setValue(undefined); setOld(false); setFailed(false);
    try {
      const next = await readTicketsReadCollaborationStatus(runtime, selection, controller.signal, current);
      if (current() && !controller.signal.aborted) setValue(next);
    } catch (error) {
      if (current() && !controller.signal.aborted) {
        setFailed(true); setOld((error as { response?: { status?: number } })?.response?.status === 404);
      }
      throw error;
    } finally { if (flight.current === controller) flight.current = undefined; }
  };
  useLayoutEffect(() => {
    mounted.current = true; retire(); setFailed(false);
    const withdraw = () => { if (!current()) { retire(); setFailed(true); } };
    const stop = runtime.subscribe(withdraw); document.addEventListener("visibilitychange", withdraw);
    if (current()) void refresh().catch(() => undefined);
    return () => { mounted.current = false; flight.current?.abort(); stop(); document.removeEventListener("visibilitychange", withdraw); };
  }, [runtime, owner]);
  // descriptor 是包引用的公开描述，不能把它当授权租约，也不因展示到时清掉用户输入。
  // 新请求仍重核当前状态和原权威；正文另受原 Task 读取期限约束。
  if (value && current()) return <>
    <p>{locale === "en-US" ? "Last read conditions; every operation still checks current access." : "以上次读取的条件展示，每次操作仍核当前权限。"}</p>
    <ActionButton intent="review" label={locale === "en-US" ? "Read conditions again" : "重新核对当前条件"} onAction={refresh} />
    {children(value.value, current)}
  </>;
  if (old && current() && legacy) return <>{legacy}</>;
  return <section className={styles.stack} aria-live="polite">
    {failed ? <Alert type="warning" title={locale === "en-US" ? "Collaboration readiness is unavailable. Existing ticket pages remain independent." : "协作就绪条件暂不可核对，原工单页面仍可独立使用。"} />
      : <p role="status">{locale === "en-US" ? "Reading current collaboration conditions…" : "正在核对当前协作条件…"}</p>}
    {failed && <ActionButton intent="review" label={locale === "en-US" ? "Read conditions again" : "重新核对当前条件"} onAction={refresh} />}
  </section>;
}

/** 同一请求的 UI 围栏；不缓存授权。返回前仍由原服务端核对象和 Task 读权。 */
function readBoundary(runtime: AdminRuntime, signal: AbortSignal, current: () => boolean) {
  const initial = runtime.getSession(), epoch = runtime.currentSessionEpoch(), user = JSON.stringify(initial.user);
  const active = AbortSignal.any([signal, runtime.currentSessionSignal()]), until = performance.now() + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
  const check = () => {
    const now = runtime.getSession();
    if (active.aborted || !current() || !now.sessionVerified || !initial.tenant?.tenantId || !initial.user?.id
      || epoch !== runtime.currentSessionEpoch() || now.tenant?.tenantId !== initial.tenant.tenantId || JSON.stringify(now.user) !== user
      || now.user?.isSaasAdmin || now.user?.mustChangePassword || performance.now() >= until) throw Error("AI_SCOPE_CHANGED");
  };
  check();
  return { active, check, until, initial };
}

export async function readTicketsReadCollaborationResult(runtime: AdminRuntime, descriptor: TicketsReadCollaborationDescriptor,
  taskId: string, signal: AbortSignal, current: () => boolean,
  basis?: { task: TicketsReadCollaborationTaskResponses["taskList"]["items"][number]; until: number }
): Promise<{ value: TicketsReadCollaborationResult; until: number }> {
  const contract = createTicketsReadCollaborationContract(descriptor), boundary = readBoundary(runtime, signal, current);
  const consume = async (action: "taskList" | "result", input: unknown) => {
    boundary.check(); const route = contract.task.http[action];
    const raw = await runtime.request(`/cores/${descriptor.reference.coreId}${route.path}`, { method: "post",
      data: route.body.parse(input), signal: boundary.active, retryAuthentication: false }).catch(error => { boundary.check(); throw error; });
    boundary.check(); return route.response.parse(raw);
  };
  const query = { taskIds: [taskId], limit: 1, sceneCode: descriptor.sceneCode }, started = performance.now();
  const before = contract.task.responses.taskList.parse(basis ? { items: [basis.task], nextCursor: null } : await consume("taskList", query));
  if (before.nextCursor !== null || before.items.length !== 1 || before.items[0].taskId !== taskId
    || !isAiTaskMetadataPage(before, query)) throw Error("AI_ACCESS_DENIED");
  const beforeUntil = basis?.until ?? bindAiTaskMetadataWindow(before, started, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS).records[0]?.until ?? 0;
  if (!(beforeUntil > performance.now())) throw Error("AI_SCOPE_CHANGED");
  const value = contract.task.responses.result.parse(await consume("result", { taskId }));
  if (!("kind" in value) || value.kind !== "read_collaboration" || !same(value.task, before.items[0])) throw Error("AI_REVISION_CONFLICT");
  const rechecked = performance.now(), after = contract.task.responses.taskList.parse(await consume("taskList", query));
  boundary.check();
  if (after.nextCursor !== null || after.items.length !== 1 || !isAiTaskMetadataPage(after, query)
    || !same(after.items[0], before.items[0])) throw Error("AI_REVISION_CONFLICT");
  // 原摘要策略可能比页面窗口短；只收紧，结果读取本身不能续期。
  const afterUntil = bindAiTaskMetadataWindow(after, rechecked, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS).records[0]?.until ?? 0;
  const until = Math.min(boundary.until, beforeUntil, afterUntil);
  if (!(until > performance.now())) throw Error("AI_SCOPE_CHANGED");
  return { value, until };
}

type CollaborationResultRead = { value: TicketsReadCollaborationResult; until: number };
type CollaborationDeliveryRead = { value: TicketsReadCollaborationDelivery; until: number };

/** 显式核整次交付，沿原结果路径和当前独立读权。原岗位收据只作版本依据，
 * 不据其 completeMeasurement 推定原编排资源或 Gateway 账已结清。 */
export async function readTicketsReadCollaborationDelivery(runtime: AdminRuntime, descriptor: TicketsReadCollaborationDescriptor,
  basis: CollaborationResultRead, signal: AbortSignal, current: () => boolean): Promise<CollaborationDeliveryRead> {
  const contract = createTicketsReadCollaborationContract(descriptor), boundary = readBoundary(runtime, signal, current);
  const original = contract.task.responses.result.parse(basis.value);
  if (!(basis.until > performance.now()) || !("kind" in original) || original.kind !== "read_collaboration") throw Error("AI_SCOPE_CHANGED");
  const taskId = original.task.taskId, query = { taskIds: [taskId], limit: 1, sceneCode: descriptor.sceneCode };
  const readTask = async () => {
    boundary.check();
    if (!(basis.until > performance.now())) throw Error("AI_SCOPE_CHANGED");
    const route = contract.task.http.taskList, started = performance.now();
    const raw = await runtime.request(`/cores/${descriptor.reference.coreId}${route.path}`, { method: "post", data: route.body.parse(query),
      signal: boundary.active, retryAuthentication: false });
    boundary.check(); const page = route.response.parse(raw);
    if (page.nextCursor !== null || page.items.length !== 1 || !isAiTaskMetadataPage(page, query)
      || !same(page.items[0], original.task)) throw Error("AI_REVISION_CONFLICT");
    const until = bindAiTaskMetadataWindow(page, started, ORIGINAL_TASK_DETAIL_READ_WINDOW_MS).records[0]?.until ?? 0;
    if (!(until > performance.now())) throw Error("AI_SCOPE_CHANGED");
    return until;
  };
  const beforeUntil = await readTask(), route = contract.http.delivery;
  boundary.check();
  if (!(basis.until > performance.now())) throw Error("AI_SCOPE_CHANGED");
  const raw = await runtime.request(`/cores/${descriptor.reference.coreId}${route.path}`, { method: "post",
    data: route.body.parse({ taskId, view: "delivery" }), signal: boundary.active, retryAuthentication: false }).catch(error => { boundary.check(); throw error; });
  boundary.check(); const value = route.response.parse(raw), task = value.delivery.verification.plans.task;
  if (value.taskId !== taskId || value.collaborationRevision !== original.collaborationRevision || value.planRevision !== original.planRevision
    || referenceKey(value.template) !== referenceKey(original.template) || task.taskId !== taskId || task.revision !== original.task.revision
    || task.status !== original.task.status || task.sceneCode !== original.task.sceneCode || task.sceneVersion !== original.task.sceneVersion)
    throw Error("AI_REVISION_CONFLICT");
  const afterUntil = await readTask(), until = Math.min(boundary.until, basis.until, beforeUntil, afterUntil);
  boundary.check(); if (!(until > performance.now())) throw Error("AI_SCOPE_CHANGED");
  return { value, until };
}

/** 交付结论独立过期和撤下；失败不清除仍获权的原岗位收据，也不自动续接。 */
export function TicketsReadCollaborationDeliveryView({ descriptor, basis, isCurrent }: { descriptor: TicketsReadCollaborationDescriptor;
  basis: CollaborationResultRead; isCurrent(): boolean }) {
  const runtime = useAdminRuntime(), session = useAdminSession(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const identity = JSON.stringify([runtime.currentSessionEpoch(), session.tenant?.tenantId, session.user]);
  const owner = JSON.stringify([identity, session.sessionVerified, descriptor, basis]);
  const latest = useRef({ owner, isCurrent }), mounted = useRef(false), flight = useRef<AbortController | undefined>(undefined);
  latest.current = { owner, isCurrent };
  const [readyOwner, setReadyOwner] = useState<string>();
  const [report, setReport] = useState<CollaborationDeliveryRead & { owner: string }>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false), [expired, setExpired] = useState(false);
  const [manualHandoff, setManualHandoff] = useState(false);
  const current = () => {
    const now = runtime.getSession();
    return mounted.current && latest.current.owner === owner && latest.current.isCurrent() && basis.until > performance.now()
      && now.sessionVerified && !document.hidden && identity === JSON.stringify([runtime.currentSessionEpoch(), now.tenant?.tenantId, now.user]);
  };
  const retire = () => { flight.current?.abort(); flight.current = undefined; setReport(undefined); setBusy(false); setManualHandoff(false); };
  useLayoutEffect(() => {
    mounted.current = true; retire(); setReadyOwner(owner); setFailed(false); setExpired(false);
    const withdraw = () => { if (!current()) retire(); };
    const stop = runtime.subscribe(withdraw); document.addEventListener("visibilitychange", withdraw);
    return () => { mounted.current = false; flight.current?.abort(); stop(); document.removeEventListener("visibilitychange", withdraw); };
  }, [runtime, owner]);
  useOriginalTaskReadExpiry(Math.min(basis.until, report?.until ?? Infinity), () => { retire(); setExpired(true); });
  const read = async () => {
    if (!current() || flight.current) throw Error("AI_SCOPE_CHANGED");
    const controller = new AbortController(); flight.current = controller; setReport(undefined); setBusy(true); setFailed(false); setExpired(false); setManualHandoff(false);
    try {
      const next = await readTicketsReadCollaborationDelivery(runtime, descriptor, basis, controller.signal, current);
      if (!current() || controller.signal.aborted || flight.current !== controller) throw Error("AI_SCOPE_CHANGED");
      setReport({ ...next, owner });
    } catch (error) { if (current() && flight.current === controller) { setReport(undefined); setFailed(true); setManualHandoff(isTicketsReadCollaborationManualHandoff(error)); } throw error; }
    finally { if (flight.current === controller) { flight.current = undefined; if (current()) setBusy(false); } }
  };
  const visible = report?.owner === owner && current() && report.until > performance.now() ? report : undefined;
  return <section className={styles.stack} aria-label={text("整次交付核对", "Verify this delivery")} aria-busy={busy}>
    <ActionButton intent="review" label={text("核对本次交付与用量", "Verify delivery and usage")} disabled={busy || readyOwner !== owner || !current()} onAction={read} />
    {busy && <p role="status">{text("正在按原任务核对交付与用量…", "Verifying delivery and usage for the original task…")}</p>}
    {failed && (manualHandoff && current() ? <TicketsReadCollaborationManualHandoffNotice />
      : <Alert type="warning" title={text("本次交付与用量尚不可核实，请重新读取同一原任务。", "Delivery and usage remain unverified. Read the same original task again.")} />)}
    {expired && <p role="status">{text("上次交付核对已到期，请重新读取原任务。", "The last delivery check has expired. Read the original task again.")}</p>}
    {visible && <AgentTaskDeliverySummary report={visible.value.delivery} />}
  </section>;
}

export function TicketsReadCollaborationResultView({ value, delivery }: { value: TicketsReadCollaborationResult;
  delivery?: { descriptor: TicketsReadCollaborationDescriptor; until: number; isCurrent(): boolean } }) {
  const { locale } = useLocale(), en = locale === "en-US", text = (zh: string, english: string) => en ? english : zh;
  const [ticket, receipt] = value.nodes;
  return <section className={styles.stack} aria-label={text("双角色原任务结果", "Original two-role task result")}>
    <h3>{text("工单与本人原操作核对", "Ticket and my original operation")}</h3>
    <p>{text("原任务", "Original task")} <code>{value.task.taskId}</code> · {value.task.status} · v{value.task.revision}</p>
    <p>{text("模板", "Template")} {value.template.id} · {value.template.version} · {text("计划修订", "Plan revision")} {value.planRevision}</p>
    <p>{text("原工单", "Original ticket")} <code>{value.source.ticketId}</code> · {text("核对修订", "Checked revision")} {value.source.expectedRevision}</p>
    <p>{text("本人工单原操作", "My original ticket operation")} <code>{value.source.originalOperationId}</code></p>
    {[ticket, receipt].map(node => <div key={node.id} className={styles.stack}>
      <h4>{node.id === "ticket" ? text("当前工单核对 · 负责人", "Current ticket check · coordinator") : text("本人原操作核对", "My original operation check")}</h4>
      <p>{node.role.id} · {node.role.version} · {node.task ? `${node.task.status} · v${node.task.revision}` : text("尚未观察到岗位任务", "Role task not observed")}</p>
      {node.result && <p>{text("原成果", "Original result")} <code>{node.result.resultId}</code> · {node.result.status}
        {' · '}{node.result.completeMeasurement ? text("该步骤计量完整", "This step's measurement is complete") : text("该步骤计量待核", "This step's measurement is unresolved")}</p>}
      {!node.result?.output && <p>{text("原岗位结果待核，未取得证据不能推断办成或重新办理。", "The original role result is unresolved. Missing evidence permits neither success nor re-execution.")}</p>}
    </div>)}
    {ticket.result?.output && <p>{text("核对时的工单状态", "Ticket state at verification")}：{ticket.result.output.state} · v{ticket.result.output.revision}</p>}
    {receipt.result?.output?.status === "recorded" ? <p>{text("本人原收据历史快照", "My historical receipt snapshot")}：
      {receipt.result.output.ticket.state} · v{receipt.result.output.ticket.revision}</p> : <Alert type="warning" title={text("本人原收据仍待核实", "My original receipt remains unresolved")} />}
    <p>{text("以上来自同一原协作的岗位成果。步骤计量完整不代表整次交付或两账结清；历史收据与核对时的现状分别保留。", "These are role results from the original collaboration. Complete step measurement does not establish delivery or ledger settlement; historical receipt and verified state remain separate.")}</p>
    {delivery && <TicketsReadCollaborationDeliveryView descriptor={delivery.descriptor} basis={{ value, until: delivery.until }} isCurrent={delivery.isCurrent} />}
  </section>;
}

type ControlRead = { value: TicketsCollaborationControlState; until: number };
export async function readTicketsReadCollaborationControlState(runtime: AdminRuntime, descriptor: TicketsReadCollaborationDescriptor,
  taskId: string, signal: AbortSignal, current: () => boolean): Promise<ControlRead> {
  const contract = createTicketsReadCollaborationContract(descriptor), boundary = readBoundary(runtime, signal, current);
  const route = contract.http.controlState, data = route.body.parse({ taskId });
  const raw = await runtime.request(`/cores/${descriptor.reference.coreId}${route.path}`, { method: "post", data,
    signal: boundary.active, retryAuthentication: false });
  boundary.check(); const value = route.response.parse(raw);
  if (value.taskId !== data.taskId) throw Error("AI_REVISION_CONFLICT");
  return { value, until: boundary.until };
}

function canControl(value: TicketsCollaborationControlState, action: TicketsCollaborationControlAction) {
  // 这里只消费原权威的首次续接判定，不能用 queued、租约过期或无正文推导可办。
  return value.recovery.state === "available" && value.recovery.reason === "never_started"
    && !!value.receiptTaskId && value.controlState !== "cancelled"
    && (action === "resume" || value.controlState === "active" || value.controlState === "paused");
}

export async function controlTicketsReadCollaboration(runtime: AdminRuntime, descriptor: TicketsReadCollaborationDescriptor,
  basis: ControlRead, action: TicketsCollaborationControlAction, signal: AbortSignal, current: () => boolean) {
  const contract = createTicketsReadCollaborationContract(descriptor), boundary = readBoundary(runtime, signal, current);
  const original = contract.responses.controlState.parse(basis.value);
  if (!(basis.until > performance.now()) || !canControl(original, action)) throw Error("AI_REVISION_CONFLICT");
  const route = contract.http.control, data = route.body.parse({ taskId: original.taskId, action,
    expectedRevision: original.collaborationRevision, planRevision: original.planRevision, expectedControlRevision: original.controlRevision });
  const raw = await runtime.request(`/cores/${descriptor.reference.coreId}${route.path}`, { method: "post", data,
    signal: boundary.active, retryAuthentication: false });
  boundary.check(); const value = route.response.parse(raw);
  if (!(basis.until > performance.now()) || value.taskId !== data.taskId || value.action !== data.action
    || value.planRevision !== original.planRevision || value.collaborationRevision < original.collaborationRevision
    || value.controlRevision < original.controlRevision || value.receiptTaskId !== original.receiptTaskId
    || value.wakeup === "forwarded" && (action !== "resume" || value.controlState !== "active"
      || value.collaborationRevision <= original.collaborationRevision || value.controlRevision <= original.controlRevision)) throw Error("AI_REVISION_CONFLICT");
  return { value, until: Math.min(basis.until, boundary.until) };
}

/** 原 Task 的有限控制快照。挂载/核状态不续接；一次明确操作即撤下旧依据，
 * 失应答只能重读同一 Task，不能认证重发、重放旧控制或由唤醒推断执行成功。 */
export function TicketsReadCollaborationControl({ descriptor, taskId, until, isCurrent, onInvalidate }: {
  descriptor: TicketsReadCollaborationDescriptor; taskId: string; until: number; isCurrent(): boolean; onInvalidate(): void;
}) {
  const runtime = useAdminRuntime(), session = useAdminSession(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const identity = JSON.stringify([runtime.currentSessionEpoch(), session.tenant?.tenantId, session.user]);
  const owner = JSON.stringify([identity, session.sessionVerified, descriptor, taskId, until]);
  const latest = useRef({ owner, isCurrent, onInvalidate }), mounted = useRef(false); latest.current = { owner, isCurrent, onInvalidate };
  const flight = useRef<AbortController | undefined>(undefined), retained = useRef<ControlRead | undefined>(undefined);
  const [proof, setProof] = useState<ControlRead>(), [outcome, setOutcome] = useState<TicketsCollaborationControlResult>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false), [expired, setExpired] = useState(false);
  const current = () => {
    const now = runtime.getSession();
    return mounted.current && latest.current.owner === owner && latest.current.isCurrent() && until > performance.now()
      && now.sessionVerified && !document.hidden && identity === JSON.stringify([runtime.currentSessionEpoch(), now.tenant?.tenantId, now.user]);
  };
  const retire = () => {
    flight.current?.abort(); flight.current = undefined; retained.current = undefined; setProof(undefined); setOutcome(undefined);
  };
  useLayoutEffect(() => {
    mounted.current = true; retire(); setBusy(false); setFailed(false); setExpired(false);
    const withdraw = () => { if (!current()) { retire(); setBusy(false); } };
    const stop = runtime.subscribe(withdraw); document.addEventListener("visibilitychange", withdraw);
    return () => { mounted.current = false; flight.current?.abort(); stop(); document.removeEventListener("visibilitychange", withdraw); };
  }, [runtime, owner]);
  useOriginalTaskReadExpiry(proof?.until ?? Infinity, deadline => {
    if (proof?.until === deadline) { retire(); setBusy(false); setExpired(true); }
  });
  const perform = async (action?: TicketsCollaborationControlAction) => {
    if (!current() || flight.current) throw Error("AI_SCOPE_CHANGED");
    const basis = retained.current;
    if (action && (!basis || basis !== proof || basis.until <= performance.now() || !canControl(basis.value, action))) throw Error("AI_REVISION_CONFLICT");
    const controller = new AbortController(); flight.current = controller;
    // 清掉原成果和控制依据后才发出显式请求；返回的新快照也不自动成为下一次控制依据。
    retained.current = undefined; setProof(undefined); setOutcome(undefined); setBusy(true); setFailed(false); setExpired(false);
    try {
      latest.current.onInvalidate();
      const next = action ? await controlTicketsReadCollaboration(runtime, descriptor, basis!, action, controller.signal, current)
        : await readTicketsReadCollaborationControlState(runtime, descriptor, taskId, controller.signal, current);
      if (!current() || controller.signal.aborted || flight.current !== controller) throw Error("AI_SCOPE_CHANGED");
      const saved = { value: next.value, until: Math.min(until, next.until) };
      if (!(saved.until > performance.now())) throw Error("AI_SCOPE_CHANGED");
      setProof(saved);
      if (action) setOutcome(next.value as TicketsCollaborationControlResult);
      else retained.current = saved;
    } catch (error) {
      if (current() && flight.current === controller) { setFailed(true); retained.current = undefined; setProof(undefined); setOutcome(undefined); }
      throw error;
    } finally { if (flight.current === controller) { flight.current = undefined; if (current()) setBusy(false); } }
  };
  const visible = current() && proof && proof.until > performance.now() ? proof : undefined;
  const value = visible?.value, actionable = !!visible && retained.current === visible && !busy;
  const reasons: Record<TicketsCollaborationControlState["recovery"]["reason"], string> = {
    never_started: text("原权威已核实首次工作尚未开始", "The original authority verified that work has not started"),
    not_registered: text("尚未核实原派发", "Original dispatch is unverified"), lease_active: text("原领取租约仍有效", "Original claim lease is active"),
    already_started: text("原工作已开始，仅核对原状态", "Original work has started; reconcile its state only"),
    unsettled: text("原执行或计量未决", "Original execution or measurement is unresolved"), window_closed: text("原办理窗口已关闭", "Original action window is closed"),
    authority_unavailable: text("当前办理依据不可用", "Current action authority is unavailable"),
    evidence_unavailable: text("原恢复证据不完整", "Original recovery evidence is incomplete"),
  };
  const names: Record<TicketsCollaborationControlState["controlState"], string> = { active: text("活动", "Active"), paused: text("已暂停", "Paused"),
    taken_over_by_human: text("人工接管", "Human takeover"), cancelled: text("已取消", "Cancelled") };
  return <section className={styles.stack} aria-label={text("原协作接管与续接", "Original collaboration takeover and resume")} aria-busy={busy}>
    <h3>{text("原协作接管与续接", "Original collaboration takeover and resume")}</h3>
    <p>{text("仅针对当前原任务；先核对控制状态，再明确操作。核对与刷新不会启动岗位。", "Check this original task's control state before an explicit action. Checking or refreshing does not start a role.")}</p>
    <ActionButton intent="review" label={text("核对原协作控制状态", "Check original collaboration control state")} disabled={busy || !current()} onAction={() => perform()} />
    {busy && <p role="status">{text("正在核对原控制记录…", "Checking original control records…")}</p>}
    {failed && <Alert type="warning" title={text("未取得完整控制结果，请重新核对同一原任务。", "The control result is incomplete. Check the same original task again.")}
      description={text("不会重发上次操作；缺少记录不证明可以续接。", "The previous command will not be resent. Missing records do not permit resuming.")} />}
    {expired && <p role="status">{text("上次控制核对已到期，请重新读取。", "The last control check has expired. Read it again.")}</p>}
    {value && <>
      <p>{text("原任务", "Original task")} <code>{value.taskId}</code> · {text("协作修订", "Collaboration revision")} {value.collaborationRevision}
        {' · '}{text("计划修订", "Plan revision")} {value.planRevision}</p>
      <p>{text("控制状态", "Control state")}：{names[value.controlState]} · v{value.controlRevision}</p>
      <p>{reasons[value.recovery.reason]}</p>
      {value.receiptTaskId && <p>{text("本人原操作核对岗的原派发任务", "Original dispatch task for my operation check")} <code>{value.receiptTaskId}</code></p>}
      <div className={styles.actions}>
        <ConfirmAction label={text("明确人工接管", "Take over explicitly")} disabled={!actionable || !canControl(value, "human_takeover")}
          doneLabel={text("已核回状态", "State received")} retryLabel={text("请重新核对", "Check state again")}
          prompt={text("按以上原任务及修订转为人工接管？不会代办工单。", "Take over this original task at the shown revisions? This does not perform a ticket action.")} onConfirm={() => perform("human_takeover")} />
        <ConfirmAction label={text("明确续接原任务", "Resume original task explicitly")} disabled={!actionable || !canControl(value, "resume")}
          doneLabel={text("已核回状态", "State received")} retryLabel={text("请重新核对", "Check state again")}
          prompt={text("按以上原修订请求原后台续接？唤醒不代表已执行，仍须核原成果。", "Ask the original background worker to resume at these revisions? A wakeup is not execution; verify original results separately.")} onConfirm={() => perform("resume")} />
      </div>
      {outcome && <p role="status">{outcome.wakeup === "forwarded"
        ? text("唤醒已转交原后台；尚不能据此确认已领取、执行或产生成果。", "Wakeup forwarded to the original worker. This does not confirm claiming, execution or results.")
        : text("已核回原控制状态，本次未转交唤醒。", "Original control state returned. No wakeup was forwarded by this request.")}</p>}
    </>}
  </section>;
}

/** 必须由已就绪宿主显式传入同版 descriptor 才能登记。选择/挂载不发送创建，
 * 失应答保留原号；恢复不要求当前模板仍可新办。 */
export function createTicketsReadCollaborationContribution(selection: TicketsReadCollaborationSelection): AgentCollaborationContribution {
  const selected = TicketsReadCollaborationSelectionSchema.parse(selection);
  return { reference: selected.reference, pageId: "tickets", Panel: props => <TicketsReadCollaborationHost selection={selected}>{(status, current) =>
    <TicketsReadCollaborationPanel {...props} status={status} isCurrent={() => current() && props.isCurrent()} />}</TicketsReadCollaborationHost> };
}

/** 原读页独立恢复交办；不以当前成员仍可新建该模板为前置。 */
export function TicketsReadCollaborationRecovery({ descriptor, isCurrent, onTask }: { descriptor?: TicketsReadCollaborationDescriptor;
  isCurrent(): boolean; onTask(taskId: string): void }) {
  const runtime = useAdminRuntime(), session = useAdminSession(), { locale } = useLocale(), id = useId();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const identity = JSON.stringify([runtime.currentSessionEpoch(), session.tenant?.tenantId, session.user, descriptor]);
  const [operationId, setOperationId] = useState(""), [busy, setBusy] = useState(false), [unresolved, setUnresolved] = useState(false);
  const [manualHandoff, setManualHandoff] = useState(false);
  const flight = useRef<AbortController | undefined>(undefined), latest = useRef({ identity, isCurrent });
  latest.current = { identity, isCurrent };
  useLayoutEffect(() => {
    flight.current?.abort(); flight.current = undefined; setOperationId(""); setBusy(false); setUnresolved(false); setManualHandoff(false);
    return () => flight.current?.abort();
  }, [identity]);
  const read = async () => {
    if (flight.current || !latest.current.isCurrent()) throw Error("AI_SCOPE_CHANGED");
    const controller = new AbortController(); flight.current = controller; setBusy(true); setUnresolved(false); setManualHandoff(false);
    try {
      const boundary = readBoundary(runtime, controller.signal, () => latest.current.identity === identity && latest.current.isCurrent());
      const route = TICKETS_READ_COLLABORATION_ORIGINAL_HTTP, data = route.body.parse({ operationId });
      const raw = await runtime.request(`/cores/${TICKETS_CORE_ID}${route.path}`, { method: "post", data,
        signal: boundary.active, retryAuthentication: false }).catch(error => { boundary.check(); throw error; });
      boundary.check();
      // 无本版 descriptor 只消费原服务的无正文指引，不以成功回包推算场景或展示旧内容。
      if (!descriptor) { setUnresolved(true); return; }
      const contract = createTicketsReadCollaborationContract(descriptor);
      const result = contract.responses.original.parse(raw);
      if (result.operationId !== data.operationId) throw Error("AI_REVISION_CONFLICT");
      if (result.state === "observed") onTask(result.task.taskId);
      else setUnresolved(true);
    } catch (error) {
      if (!controller.signal.aborted && latest.current.identity === identity && latest.current.isCurrent()) {
        setUnresolved(true); setManualHandoff(isTicketsReadCollaborationManualHandoff(error));
      }
      throw error;
    }
    finally { if (flight.current === controller) { flight.current = undefined; if (!controller.signal.aborted && latest.current.identity === identity) setBusy(false); } }
  };
  return <section className={styles.stack} aria-label={text("核回原协作交办", "Recover original collaboration")}>
    <label htmlFor={id}>{text("原协作交办号", "Original collaboration operation ID")}</label>
    <Input id={id} value={operationId} disabled={busy} onChange={e => { setUnresolved(false); setManualHandoff(false); setOperationId(e.target.value); }} />
    <ActionButton intent="review" label={descriptor ? text("按原号打开获权任务", "Open authorized task by original operation")
      : text("按原号核对原协作", "Reconcile collaboration by original operation")} disabled={busy || !operationId} onAction={read} />
    {unresolved && (manualHandoff && latest.current.identity === identity && isCurrent() ? <TicketsReadCollaborationManualHandoffNotice />
      : <Alert type="warning" title={text("原交办仍待核实，请保留原号；不会重新创建或派发。", "The original collaboration remains unresolved. Keep its ID; it will not be created or dispatched again.")} />)}
  </section>;
}

export function TicketsReadCollaborationPanel({ status, collaboration, isCurrent }: AgentCollaborationProps & { status: TicketsReadCollaborationStatus }) {
  const descriptor = status.descriptor;
  const runtime = useAdminRuntime(), session = useAdminSession(), { locale } = useLocale(), id = useId();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const contract = createTicketsReadCollaborationContract(descriptor);
  const identity = JSON.stringify([runtime.currentSessionEpoch(), session.tenant?.tenantId, session.user]), owner = JSON.stringify([identity, collaboration, status]);
  const [ticketId, setTicketId] = useState(""), [originalOperationId, setOriginalOperationId] = useState(""), [revision, setRevision] = useState("");
  const [operationId, setOperationId] = useState(""), [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const [manualHandoff, setManualHandoff] = useState(false);
  const [observed, setObserved] = useState<TicketsReadCollaborationObservation>(), [result, setResult] = useState<{ value: TicketsReadCollaborationResult; until: number }>();
  const mounted = useRef(false), flight = useRef<AbortController | undefined>(undefined), latest = useRef({ owner, isCurrent });
  latest.current = { owner, isCurrent };
  const current = () => {
    const now = runtime.getSession();
    return mounted.current && latest.current.owner === owner && !document.hidden && latest.current.isCurrent()
      && now.sessionVerified && JSON.stringify([runtime.currentSessionEpoch(), now.tenant?.tenantId, now.user]) === identity;
  };
  const retire = () => { flight.current?.abort(); flight.current = undefined; setObserved(undefined); setResult(undefined); setBusy(false); setManualHandoff(false); };
  useLayoutEffect(() => {
    mounted.current = true; retire(); setTicketId(""); setOriginalOperationId(""); setRevision(""); setOperationId("");
    const withdraw = () => { if (!current()) retire(); };
    const stop = runtime.subscribe(withdraw); document.addEventListener("visibilitychange", withdraw);
    return () => { mounted.current = false; flight.current?.abort(); stop(); document.removeEventListener("visibilitychange", withdraw); };
  }, [runtime, owner]);
  useOriginalTaskReadExpiry(result?.until ?? Infinity, () => setResult(undefined));
  const perform = async (create: boolean) => {
    if (!current() || flight.current) throw Error("AI_SCOPE_CHANGED");
    const controller = new AbortController(); flight.current = controller; setBusy(true); setFailed(false); setObserved(undefined); setResult(undefined); setManualHandoff(false);
    let originalRead = false;
    try {
      const boundary = readBoundary(runtime, controller.signal, current);
      const fresh = await readTicketsReadCollaborationStatus(runtime, { reference: descriptor.reference, roles: descriptor.roles }, boundary.active, current);
      boundary.check(); if (!same(fresh.value.descriptor, descriptor)) throw Error("AI_REVISION_CONFLICT");
      let value: unknown, route: typeof contract.http.original | typeof contract.http.create = contract.http.original;
      if (create) {
        if (fresh.value.create.state !== "available" || !matchesTicketsReadCollaboration(descriptor, collaboration) || operationId) throw Error("AI_REVISION_CONFLICT");
        const member = directory.response.parse(await runtime.request("/" + directory.path, { method: "post",
          data: directory.request.parse({ coreId: descriptor.reference.coreId }), signal: boundary.active, retryAuthentication: false }));
        boundary.check();
        const selected = member.collaborations.find(item => referenceKey(item.reference) === referenceKey(descriptor.reference));
        const keys = member.collaborations.map(item => referenceKey(item.reference));
        if (member.tenantId !== boundary.initial.tenant?.tenantId || member.subjectId !== boundary.initial.user?.id || member.coreId !== descriptor.reference.coreId
          || new Set(keys).size !== keys.length || !member.supported
          || !selected || !same(selected, collaboration) || !(Date.parse(selected.expiresAt) > Date.now())) throw Error("AI_ACCESS_DENIED");
        const source = contract.inputs.create.shape.source.parse({ ticketId, originalOperationId, expectedRevision: Number(revision) });
        const key = JSON.stringify(["tickets-read-collaboration-original-1", member.tenantId, member.subjectId, source.ticketId, source.originalOperationId]);
        const existing = window.sessionStorage.getItem(key);
        if (existing) { const original = contract.inputs.original.parse(JSON.parse(existing)); setOperationId(original.operationId); throw Error("AI_REVISION_CONFLICT"); }
        const original = { operationId: crypto.randomUUID() };
        value = contract.inputs.create.parse({ ...original, template: descriptor.reference, configurationRevision: selected.configurationRevision, source });
        // 写入失败不发请求。这里只保留原交办号，刷新、失联或换输入都不能自动重发。
        window.sessionStorage.setItem(key, JSON.stringify(original)); setOperationId(original.operationId);
        route = contract.http.create;
      } else {
        if (fresh.value.original.state !== "available") throw Error("AI_ACCESS_DENIED");
        value = contract.inputs.original.parse({ operationId });
      }
      boundary.check();
      originalRead = !create;
      const raw = await runtime.request(`/cores/${descriptor.reference.coreId}${route.path}`, { method: "post", data: value, signal: boundary.active, retryAuthentication: false })
        .catch(error => { boundary.check(); throw error; });
      boundary.check();
      const next = contract.responses.original.parse(raw), requested = contract.inputs.original.parse(create ? { operationId: (value as { operationId: string }).operationId } : value);
      if (next.operationId !== requested.operationId) throw Error("AI_REVISION_CONFLICT");
      setObserved(next);
      if (next.state === "observed" && fresh.value.result.state === "available") {
        originalRead = true;
        const read = await readTicketsReadCollaborationResult(runtime, descriptor, next.task.taskId, boundary.active, current);
        boundary.check(); if (!same(read.value.source, next.source)) throw Error("AI_REVISION_CONFLICT"); setResult(read);
      }
    } catch (error) {
      if (current() && flight.current === controller) {
        setFailed(true); setObserved(undefined); setResult(undefined); setManualHandoff(originalRead && isTicketsReadCollaborationManualHandoff(error));
      }
      throw error;
    }
    finally { if (flight.current === controller) { flight.current = undefined; if (current()) setBusy(false); } }
  };
  const eligible = status.create.state === "available" && matchesTicketsReadCollaboration(descriptor, collaboration) && isCurrent();
  return <section className={styles.stack} aria-label={text("双角色工单核对", "Two-role ticket verification")}>
    <p>{text("明确提供工单、当前修订和本人工单原操作；只创建只读协作，业务关联和权限由原服务端核定。", "Provide the ticket, current revision and your original ticket operation. This creates a read-only collaboration; the original server verifies association and access.")}</p>
    {status.create.state !== "available" && <Alert type="warning" title={text("当前新建条件不满足，原号与结果按各自读权核对。", "New creation is unavailable. Original operation and result reads retain their own access checks.")} />}
    <label htmlFor={id + "-ticket"}>{text("工单编号", "Ticket ID")}</label>
    <Input id={id + "-ticket"} value={ticketId} disabled={busy || !!operationId} onChange={e => { retire(); setTicketId(e.target.value); }} />
    <label htmlFor={id + "-revision"}>{text("当前工单修订", "Current ticket revision")}</label>
    <Input id={id + "-revision"} value={revision} inputMode="numeric" disabled={busy || !!operationId} onChange={e => { retire(); setRevision(e.target.value); }} />
    <label htmlFor={id + "-original"}>{text("本人工单原操作号", "My original ticket operation ID")}</label>
    <Input id={id + "-original"} value={originalOperationId} disabled={busy || !!operationId} onChange={e => { retire(); setOriginalOperationId(e.target.value); }} />
    <ActionButton intent="create" label={text("创建只读协作任务", "Create read-only collaboration task")} disabled={!eligible || busy || !!operationId || !ticketId || !originalOperationId || !revision} onAction={() => perform(true)} />
    <label htmlFor={id + "-operation"}>{text("原协作交办号", "Original collaboration operation ID")}</label>
    <Input id={id + "-operation"} value={operationId} disabled={busy} onChange={e => { retire(); setOperationId(e.target.value); }} />
    <ActionButton intent="review" label={text("只核回原交办", "Read original collaboration only")} disabled={status.original.state !== "available" || busy || !operationId} onAction={() => perform(false)} />
    {busy && <p role="status">{text("正在核对原任务…", "Checking the original task…")}</p>}
    {failed && (manualHandoff && current() ? <TicketsReadCollaborationManualHandoffNotice /> : <Alert type="warning" title={operationId
      ? text("原结果未完整取得，请保留原交办号核对，不要重新创建。", "The original result is incomplete. Keep the operation ID and reconcile without creating another task.")
      : text("尚未取得可办理依据，请重新核对当前条件。", "The required basis is unavailable. Read the current conditions again.")} />)}
    {observed?.state === "observed" && <p>{text("原任务已观察到，创建不代表岗位已完成。", "The original task was observed; creation does not establish role completion.")} <code>{observed.task.taskId}</code></p>}
    {observed && observed.state !== "observed" && <p>{text("原交办保持待核，缺记录不表示可以重发。", "The original collaboration remains unresolved. Missing records do not permit resubmission.")}</p>}
    {result && current() && <TicketsReadCollaborationResultView value={result.value} delivery={{ descriptor, until: result.until, isCurrent: current }} />}
  </section>;
}
