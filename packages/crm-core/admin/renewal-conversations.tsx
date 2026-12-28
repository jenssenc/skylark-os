/** 会话目录只有本人原轮次的定位。目标和方案按需从原任务读取，续聊仍须重选资料、核价和批准。 */
import { useLayoutEffect, useRef, useState } from "react";
import type { AgentPreparationProps } from "@rental-os/platform-admin/application";
import { ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useLocale, useOriginalTaskReadExpiry } from "@rental-os/platform-admin/core";
import { useAdminRuntime } from "@rental-os/platform-admin/runtime";
import { ActionButton, Alert, Button, ConfirmAction, ListFilterBar, ListSection } from "@rental-os/platform-admin/ui";
import { CrmRenewalBasisSchema, CrmRenewalContinuationSchema, CrmRenewalConversationsSchema, CrmRenewalResultSchema,
  type CrmRenewalConversations } from "@rental-os/crm-core/contracts";

type Turn = CrmRenewalConversations["items"][number];
type Page = { conversationId?: string; beforeId?: string };
type Detail = { turn: Turn; goal: string; customerName: string; answer?: string;
  reference: { customerId: string; expectedRevision: number; selection: ReturnType<typeof CrmRenewalBasisSchema.parse>["selection"] } };
const path = "/cores/crm/agent/renewals";
export const selectedConversation = (draft: AgentPreparationProps["draft"]) =>
  CrmRenewalContinuationSchema.optional().parse(draft?.read()?.continuation);

export function RenewalConversations({ assignment, draft, isCurrent }: AgentPreparationProps & {
  assignment: NonNullable<AgentPreparationProps["assignment"]>;
}) {
  const runtime = useAdminRuntime(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const selected = selectedConversation(draft);
  const [view, setView] = useState<{ page: CrmRenewalConversations; trail: Page[]; expires: number }>();
  const [detail, setDetail] = useState<Detail>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const flight = useRef<AbortController | undefined>(undefined);
  function clear() {
    flight.current?.abort(); flight.current = undefined;
    setView(undefined); setDetail(undefined); setBusy(false); setFailed(false);
  }
  useLayoutEffect(() => {
    const hide = () => { if (document.hidden) clear(); };
    document.addEventListener("visibilitychange", hide);
    return () => { flight.current?.abort(); document.removeEventListener("visibilitychange", hide); };
  }, []);
  useOriginalTaskReadExpiry(view?.expires ?? Infinity, clear);
  const current = () => !document.hidden && isCurrent() && !runtime.currentSessionSignal().aborted;
  const visible = () => current() && !!view && performance.now() < view.expires;
  async function read(trail: Page[], turn?: Turn, answer = false) {
    if (!current() || flight.current || turn && !visible()) throw Error("AI_SCOPE_CHANGED");
    const controller = new AbortController(), start = performance.now();
    flight.current = controller;
    const signal = AbortSignal.any([controller.signal, runtime.currentSessionSignal()]);
    setBusy(true); setFailed(false); setDetail(undefined);
    const check = (checked: string, until: string) => {
      const expires = start + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(until) - Date.parse(checked));
      if (signal.aborted || !current() || performance.now() >= expires) throw Error("AI_SCOPE_CHANGED");
      return expires;
    };
    try {
      if (turn && view) {
        const response = await runtime.request(path + "/" + encodeURIComponent(turn.taskId) + (answer ? "/result" : "/basis"), { signal });
        const material = answer ? CrmRenewalResultSchema.parse(response) : CrmRenewalBasisSchema.parse(response);
        const expires = check("limits" in material ? material.limits.checkedAt : material.checkedAt, material.visibleUntil);
        if (material.taskId !== turn.taskId || !visible()) throw Error("AI_SCOPE_CHANGED");
        const customer = "orders" in material ? material.orders : material.sources;
        setDetail({ turn, goal: material.goal, customerName: material.customerName,
          reference: { customerId: customer.customerId, expectedRevision: customer.revision, selection: material.selection },
          answer: "recommendation" in material ? material.recommendation : undefined });
        setView({ ...view, expires: Math.min(view.expires, expires) });
      } else {
        setView(undefined);
        const query = trail[trail.length - 1];
        const page = CrmRenewalConversationsSchema.parse(await runtime.request(path + "/conversations/query", {
          method: "post", data: query, signal }));
        const expires = check(page.checkedAt, page.visibleUntil);
        if (query.conversationId && page.items.some(item => item.conversationId !== query.conversationId)
          || page.nextId && trail.some(item => item.beforeId === page.nextId)) throw Error("AI_REVISION_CONFLICT");
        setView({ page, trail, expires });
      }
    } catch (error) {
      if (!signal.aborted) { setFailed(true); setView(undefined); }
      throw error;
    } finally {
      if (flight.current === controller) { flight.current = undefined; setBusy(false); }
    }
  }
  const query = view?.trail[view.trail.length - 1];
  const startTurn = async (source?: Detail) => {
    if (!current() || busy || source && (!visible() || source !== detail)) throw Error("AI_SCOPE_CHANGED");
    const turn = source?.turn;
    const fields = source && turn ? { renewal: source.reference, continuation: { conversationId: turn.conversationId,
      revision: turn.revision, previousTaskId: turn.taskId } } : undefined;
    if (!assignment.startTurn?.(source?.goal ?? "", fields)) throw Error("AI_SCOPE_CHANGED");
    clear();
  };
  return <>
    <ListFilterBar>
      <ActionButton variant="secondary" disabled={busy} label={text("我的跟进对话", "My follow-up chats")} onAction={() => read([{}])} />
      {selected && <ActionButton variant="secondary" disabled={busy} label={text("当前对话 · 第 ", "Current chat · Turn ") + selected.revision + text(" 轮", "")}
        onAction={() => read([{ conversationId: selected.conversationId }])} />}
      {assignment.startTurn && Boolean(selected || assignment.goal || draft?.read()?.renewal) && <ConfirmAction disabled={busy}
        label={text("新建对话", "New chat")} prompt={text("清空本次未发送的目标和选择，开始新对话？", "Clear this unsent goal and selections and start a new chat?")}
        onConfirm={() => startTurn()} />}
    </ListFilterBar>
    {failed && <Alert type="warning" title={text("对话或原资料暂时无法读取，请重新核对。", "Recheck access to the chat and original records.")} />}
    {view && <ListSection title={query?.conversationId ? text("对话记录", "Chat history") : text("最近一轮", "Latest turn")}>
      {!view.page.items.length && <p>{text("本页暂无可读对话。", "No readable chats on this page.")}</p>}
      {view.page.items.map(turn => <div key={turn.turnId} className="crm-uxd-stack">
        <ListFilterBar>
          <span>{new Date(turn.createdAt).toLocaleString(locale)} · {text("第 ", "Turn ")}{turn.number}{text(" 轮", "")}</span>
          {!query?.conversationId && <Button disabled={busy} onClick={() => read([...view.trail, { conversationId: turn.conversationId }])}>{text("全部轮次", "All turns")}</Button>}
          <ActionButton variant="secondary" disabled={busy} label={text("查看目标", "Goal")} onAction={() => read(view.trail, turn)} />
          <ActionButton variant="secondary" disabled={busy} label={text("读取原方案", "Original answer")} onAction={() => read(view.trail, turn, true)} />
          <ActionButton disabled={busy} label={text("打开原任务", "Open task")} onAction={async () => {
            if (!visible()) throw Error("AI_SCOPE_CHANGED");
            await assignment.openOriginal(turn.taskId);
          }} />
        </ListFilterBar>
        {detail?.turn === turn && <>
          <strong>{detail.customerName}</strong><p>{detail.goal}</p>
          {detail.answer && <p>{detail.answer}</p>}
          {assignment.startTurn && turn.number === turn.revision - 1 && ["succeeded", "partially_succeeded", "failed", "cancelled"].includes(turn.status)
            && <ConfirmAction disabled={busy} label={text("继续这段对话", "Continue chat")}
              prompt={text("用上一轮目标替换未发送的输入？可继续补充要求，再核对同一客户的订单和预算。",
                "Replace the unsent draft with the previous goal? Add your instructions, then recheck this customer's orders and budget.")}
              onConfirm={() => startTurn(detail)} />}
        </>}
      </div>)}
      <ListFilterBar>
        {view.trail.length > 1 && <Button disabled={busy} onClick={() => read(view.trail.slice(0, -1))}>{text("返回上页", "Back")}</Button>}
        {view.page.nextId && <Button disabled={busy} onClick={() => read([...view.trail, { conversationId: query?.conversationId,
          beforeId: view.page.nextId! }])}>{text("更早记录", "Earlier entries")}</Button>}
        <Button onClick={clear}>{text("收起", "Close")}</Button>
      </ListFilterBar>
    </ListSection>}
  </>;
}
