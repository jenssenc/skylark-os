/** 工作台选用后的单节点只读消费。本人目录、原查询及返回前复核分别走原读口；
 * 不创建 Task、操作键或模型调用，不把历史收据投影成当前工单状态。 */
import { useId, useLayoutEffect, useRef, useState } from "react";
import { CORE_AI_MEMBER_COLLABORATIONS_HTTP as directory } from "@rental-os/core-contracts/ai/http";
import { coreAiCollaborationConfigurationKey as referenceKey, type CoreAiMemberCollaboration } from "@rental-os/core-contracts/ai/collaboration-configuration";
import { TICKETS_AI_READ_HTTP as routes } from "@rental-os/example-tickets-core/ai-http";
import type { AgentCollaborationContribution, AgentCollaborationProps } from "@rental-os/platform-admin/application";
import { ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useOriginalTaskReadExpiry, useLocale } from "@rental-os/platform-admin/core";
import { useAdminRuntime, useAdminSession, type AdminRuntime } from "@rental-os/platform-admin/runtime";
import { ActionButton, Alert, Button, Input } from "@rental-os/platform-admin/ui";
import { TicketsCollaborationEntriesSchema, type TicketsCollaborationEntry, type TicketsReadCollaborationSelection } from "./tickets-collaboration-metadata";
import { createTicketsReadCollaborationContribution } from "./tickets-read-collaboration";
import styles from "./tickets-ai-debug.module.css";

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
function matches(entry: TicketsCollaborationEntry, value: CoreAiMemberCollaboration) {
  const [node] = value.nodes;
  return referenceKey(entry.reference) === referenceKey(value.reference) && value.executionGranted === false
    && value.nodes.length === 1 && value.coordinator === entry.nodeId && node.id === entry.nodeId && node.required
    && referenceKey(node.role) === referenceKey(entry.role) && same(node.preset, entry.preset);
}
type Observation = { checkedAt: string; until: number } & (
  { action: "readTicket"; output: ReturnType<typeof routes.readTicket.response.parse> }
  | { action: "readReceipt"; output: ReturnType<typeof routes.readReceipt.response.parse> }
);

/** 仅发送合同内的原工单号或原操作号。目录不授予业务权，原查询自行逐次核权。 */
export async function readTicketsCollaboration(runtime: AdminRuntime, entry: TicketsCollaborationEntry,
  member: CoreAiMemberCollaboration, value: string, signal: AbortSignal, isCurrent: () => boolean): Promise<Observation> {
  const initial = runtime.getSession(), epoch = runtime.currentSessionEpoch(), user = JSON.stringify(initial.user);
  const active = AbortSignal.any([signal, runtime.currentSessionSignal()]);
  const until = performance.now() + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS;
  const check = () => {
    const now = runtime.getSession();
    if (active.aborted || !isCurrent() || runtime.currentSessionEpoch() !== epoch || !now.sessionVerified
      || !initial.tenant?.tenantId || !initial.user?.id || now.tenant?.tenantId !== initial.tenant.tenantId
      || JSON.stringify(now.user) !== user || now.user?.isSaasAdmin || now.user?.mustChangePassword
      || !matches(entry, member) || !(new Date(member.expiresAt).getTime() > Date.now())
      || performance.now() >= until) throw new DOMException("原协作读取范围已变化", "AbortError");
  };
  const revalidate = async () => {
    check();
    const observed = directory.response.parse(await runtime.request("/" + directory.path, { method: "post",
      data: directory.request.parse({ coreId: entry.reference.coreId }), signal: active, retryAuthentication: false }));
    check();
    const keys = observed.collaborations.map(item => referenceKey(item.reference));
    const selected = observed.collaborations.find(item => referenceKey(item.reference) === referenceKey(entry.reference));
    if (!observed.supported || observed.tenantId !== initial.tenant!.tenantId || observed.subjectId !== initial.user!.id
      || observed.coreId !== entry.reference.coreId || new Set(keys).size !== keys.length || !selected || !same(selected, member))
      throw new DOMException("原模板分配或配置已变化", "AbortError");
  };
  check();
  const route = routes[entry.action];
  const data = route.body.parse(entry.action === "readTicket" ? { ticketId: value } : { operationId: value });
  await revalidate();
  const raw = await runtime.request("/cores/" + entry.reference.coreId + route.path, {
    method: "post", data, signal: active, retryAuthentication: false });
  check();
  let result: Observation;
  if (entry.action === "readTicket") {
    const output = routes.readTicket.response.parse(raw);
    if (output.id !== routes.readTicket.body.parse(data).ticketId) throw Error("原工单不匹配");
    result = { action: entry.action, output, checkedAt: new Date().toISOString(), until };
  } else {
    const output = routes.readReceipt.response.parse(raw);
    if (output.status === "recorded" && output.operationId !== routes.readReceipt.body.parse(data).operationId) throw Error("原操作不匹配");
    result = { action: entry.action, output, checkedAt: new Date().toISOString(), until };
  }
  await revalidate();
  check();
  return result;
}

export function TicketsCollaborationPanel({ entry, collaboration, isCurrent }: AgentCollaborationProps & { entry: TicketsCollaborationEntry }) {
  const runtime = useAdminRuntime(), session = useAdminSession(), { locale } = useLocale(), inputId = useId();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const identity = JSON.stringify([runtime.currentSessionEpoch(), session.tenant?.tenantId, session.user]);
  const owner = JSON.stringify([identity, collaboration]);
  const [input, setInput] = useState(""), [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const [observed, setObserved] = useState<{ owner: string; result: Observation }>();
  const mounted = useRef(false), round = useRef<AbortController | undefined>(undefined), generation = useRef(0);
  const latest = useRef({ owner, isCurrent }); latest.current = { owner, isCurrent };
  const current = () => {
    const now = runtime.getSession();
    return mounted.current && latest.current.owner === owner && latest.current.isCurrent() && !document.hidden && now.sessionVerified
      && JSON.stringify([runtime.currentSessionEpoch(), now.tenant?.tenantId, now.user]) === identity;
  };
  const withdraw = () => { generation.current++; round.current?.abort(); round.current = undefined; setObserved(undefined); setBusy(false); };
  useLayoutEffect(() => {
    mounted.current = true; round.current = undefined;
    setInput(""); setObserved(undefined); setBusy(false); setFailed(false);
    const invalidate = () => { if (!current()) withdraw(); };
    const stop = runtime.subscribe(invalidate);
    document.addEventListener("visibilitychange", invalidate);
    return () => { mounted.current = false; generation.current++; round.current?.abort(); stop(); document.removeEventListener("visibilitychange", invalidate); };
  }, [runtime, owner]);
  useOriginalTaskReadExpiry(observed?.result.until ?? Infinity, () => setObserved(undefined));
  const eligible = matches(entry, collaboration) && isCurrent();
  const read = async () => {
    if (!current() || !eligible || round.current) throw Error(text("请重新选择当前获权模板", "Select the currently authorized template again"));
    const controller = new AbortController(), version = ++generation.current;
    round.current = controller; setBusy(true); setObserved(undefined); setFailed(false);
    try {
      const result = await readTicketsCollaboration(runtime, entry, collaboration, input, controller.signal,
        () => current() && generation.current === version);
      if (current() && generation.current === version) setObserved({ owner, result });
    } catch {
      if (mounted.current && latest.current.owner === owner && generation.current === version) setFailed(true);
      throw Error(text("本次未取得可核实结果，请按原编号重新读取。", "No verifiable result was obtained. Read the original reference again."));
    } finally {
      if (generation.current === version) { round.current = undefined; if (mounted.current) setBusy(false); }
    }
  };
  const result = observed?.owner === owner && eligible && current() && observed.result.until > performance.now() ? observed.result : undefined;
  const state = (value: "open" | "in_progress" | "closed") => value === "open" ? text("待处理", "Open")
    : value === "in_progress" ? text("处理中", "In progress") : text("已关闭", "Closed");
  return <section className={styles.stack} aria-label={text("单节点只读核对", "Single-node read-only check")}>
    <p>{text("此模板只有一个核对节点。明确查询后读取获权状态，不创建多人任务、批准或办理工单。", "This template has one verification node. An explicit query reads authorized state without creating a multi-agent task, approving or changing a ticket.")}</p>
    {!eligible && <Alert type="warning" title={text("模板、分配或范围已变化，请重新读取目录并选择。", "The template, assignment or access changed. Reload the directory and select again.")} />}
    <label htmlFor={inputId}>{entry.action === "readTicket" ? text("工单编号", "Ticket ID") : text("本人原操作号", "My original operation ID")}</label>
    <Input id={inputId} value={input} maxLength={routes.readTicket.body.shape.ticketId.maxLength ?? undefined} disabled={busy || !eligible} autoComplete="off"
      onChange={event => { withdraw(); setFailed(false); setInput(event.target.value); }} />
    <div className={styles.actions}>
      <ActionButton intent="review" disabled={busy || !eligible || !input.trim()} onAction={read}
        label={entry.action === "readTicket" ? text("核对当前工单", "Check current ticket") : text("只查本人原操作", "Read my original receipt")} />
      <Button disabled={busy} onClick={() => { withdraw(); setFailed(false); setInput(""); }}>{text("清空", "Clear")}</Button>
    </div>
    {busy && <p role="status">{text("正在按当前权限核对…", "Checking with current access…")}</p>}
    {failed && <Alert type="warning" title={text("未取得本次获权结果", "No currently authorized result was obtained")}
      description={text("请核对原编号、当前分配、版本和读权后重读。未取得收据不证明原操作未执行，也不会重新办理。", "Check the original reference, assignment, version and read access before reading again. An unavailable receipt does not prove non-execution and never resubmits the operation.")} />}
    {result && <div className={styles.stack} aria-live="polite">
      <p>{text("本次核对时间：", "Checked at: ")}{new Date(result.checkedAt).toLocaleString(locale)}</p>
      {result.action === "readTicket" ? <>
        <p>{text("当前工单", "Current ticket")} <code>{result.output.id}</code></p>
        <p>{state(result.output.state)} · {text("当前修订 ", "Current revision ")}{result.output.revision}</p>
      </> : result.output.status === "recorded" ? <>
        <p>{text("本人原操作", "My original operation")} <code>{result.output.operationId}</code></p>
        <p>{text("历史收据快照：", "Historical receipt snapshot: ")}<code>{result.output.ticket.id}</code> · {state(result.output.ticket.state)} · {text("修订 ", "Revision ")}{result.output.ticket.revision}</p>
        <p>{text("这不是工单当前状态；当前状态须使用对应核对模板另行读取。", "This is not the ticket's current state. Read current state separately with its registered template.")}</p>
      </> : <Alert type="warning" title={text("原收据暂不可读，原结果保持待核。", "The original receipt is unavailable. Its result remains unverified.")} />}
    </div>}
  </section>;
}

export function createTicketsCollaborationContributions(value: unknown, selection?: TicketsReadCollaborationSelection): AgentCollaborationContribution[] {
  const original = TicketsCollaborationEntriesSchema.parse(value).map(entry => ({ reference: entry.reference, pageId: "tickets",
    Panel: (props: AgentCollaborationProps) => <TicketsCollaborationPanel {...props} entry={entry} /> }));
  return selection ? [...original, createTicketsReadCollaborationContribution(selection)] : original;
}
