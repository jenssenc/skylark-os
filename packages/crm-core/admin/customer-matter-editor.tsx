/** 仅登记发生过的事实。草稿只在本次页面保留，原话复用一次，分项选择是否有明确承诺。 */
import { useState, type ReactNode } from "react";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { ActionButton, Alert, Button, Checkbox, Input, Modal, Select } from "@rental-os/platform-admin/ui";
import { UnsavedChangesGuard, useLocale } from "@rental-os/platform-admin/core";
import { CreateCrmMattersSchema, ChangeCrmMatterSchema, CrmTimeZoneSchema, type CrmMatter, type ChangeCrmMatter,
  crmMatterReferences, crmMatterRequestPending, type CrmMatterScope, type CrmMatterTask, type CrmMatterVersion } from "@rental-os/crm-core/contracts";
import { MatterTaskChoice } from "./customer-matter-tasks";
import { MatterTaskReview } from "./customer-matter-task-review";
import { MatterWaitingFields, waitingNames } from "./customer-matter-waiting";
export { waitingNames } from "./customer-matter-waiting";
import { MatterBusinessChoice } from "./customer-matter-business";
import { MatterContinuationChoice } from "./customer-matter-continuation";
import { MatterFulfillmentChoice } from "./customer-matter-fulfillment";
import { MatterReplyConfirmationFields, type MatterReplyConfirmationInput } from "./customer-matter-reply-confirmation";
import { MatterReopening } from "./customer-matter-reopening";
import { matterReopenReviewed, type MatterReopenReview } from "./matter-reopening-history";
import type { CrmMatterBusinessChoice } from "@rental-os/crm-core/contracts";
import { MatterActivityChoice, type ActivityChoice } from "./customer-matter-activity";
import { taskTimeFromZone, taskWallTime } from "./task-schedule-time";

export type MatterEdit = { parent: number } & ({ action: "create" } | { action: ChangeCrmMatter["action"]; row: CrmMatter });
export type MatterCommand = ReturnType<typeof CreateCrmMattersSchema.parse> | ChangeCrmMatter;
export const actions = {
  business_link: ["关联或更正项目原单", "Link or correct project orders"], business_unlink: ["解除一项项目关联", "Release one project association"],
  create: ["登记客户事项", "Record requests"], promise: ["登记我方承诺", "Record our commitment"], reschedule: ["双方改约", "Change by agreement"],
  reply: ["登记实际答复", "Record an actual reply"], reply_confirmation: ["登记客户确认", "Record customer confirmation"],
  request_link: ["关联岗位原请求", "Link an original request"], request_release: ["独立解除一项等待", "Release one wait"],
  request_result: ["核原结果并结束本项追办", "Verify original result"], request_resume: ["恢复一项追办", "Resume one follow-up"],
  request_transfer: ["另一事项接收一项追办", "Continue one follow-up in another request"],
  waiting_release: ["逐项核实原类别等待", "Review one original category wait"],
  settle: ["登记承诺结果", "Record outcome"], progress: ["更新进度", "Update progress"], correct: ["更正事项", "Correct request"],
  pause_marketing: ["暂停相关营销", "Pause marketing"], release_marketing: ["解除本项营销暂停", "Release this hold"],
  resolve: ["登记解决依据", "Record resolution"], reopen: ["重新处理", "Reopen"]
} as const;
export const outcomeNames = { fulfilled: ["核实承诺已履行", "Commitment fulfillment verified"], withdrawn: ["客户撤回", "Withdrawn by customer"], unfulfilled: ["未履行", "Not fulfilled"] } as const;
export const commitmentKinds = { progress: ["回复进度", "Reply with progress"], delivery: ["完成实际交付", "Complete business delivery"] } as const;
export const dispositionNames = { independent: ["本项可独立解决", "Independent resolution"],
  withdrawn: ["客户已撤回相关要求", "Customer withdrew this request"] } as const;
export function matterTime(at: string, zone: string) { return taskWallTime(at, zone).replace("T", " ").replace(/:00[.]000$/, "").replace(/[.]000$/, "") + " · " + zone; }
const blank = () => ({ request: "", expected: "", requestedBy: "", checkAt: "", promised: false, commitmentKind: "", reply: "", evidence: "", dueAt: "",
  kind: "", reference: "", revision: "", pause: "", pauseReason: "" });
type Item = ReturnType<typeof blank> & { crmTask?: CrmMatterTask };
export function MatterEditor({ edit, scope, busy, issue, disabled, commitmentsAvailable, renderVersion, onAccessLost, onClose, onSubmit }: {
  edit: MatterEdit; scope: CrmMatterScope; busy: boolean; issue?: string; disabled: boolean; commitmentsAvailable: boolean; onClose(): void; onSubmit(command: MatterCommand): Promise<void>;
  renderVersion(version: CrmMatterVersion): ReactNode; onAccessLost(): void;
}) {
  const { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const row = edit.action === "create" ? undefined : edit.row, action = edit.action;
  const { tenant } = useAdminSession();
  const [zone, setZone] = useState(() => (action === "reschedule" || action === "settle" ? row?.commitment?.timeZone : undefined) ?? row?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [activity, setActivity] = useState<ActivityChoice>();
  const [items, setItems] = useState<Item[]>(() => [{ ...blank(), request: row?.request ?? "", expected: row?.expected ?? "",
    requestedBy: row?.requestedBy ? taskWallTime(row.requestedBy, row.timeZone) : "",
    checkAt: row ? taskWallTime(row.checkAt, row.timeZone) : "" }]);
  const [at, setAt] = useState(""), [channel, setChannel] = useState(""), [words, setWords] = useState("");
  const [reason, setReason] = useState(""), [basis, setBasis] = useState(""), [outcome, setOutcome] = useState("");
  const [blocker, setBlocker] = useState(row?.blocker ?? ""), [invalid, setInvalid] = useState(false), [discard, setDiscard] = useState(false);
  const [waiting, setWaiting] = useState(row?.waitingFor ?? []);
  const [waitingInput, setWaitingInput] = useState<import("@rental-os/crm-core/contracts").CrmMatterWaitingInput>();
  const [taskReviews, setTaskReviews] = useState<import("@rental-os/crm-core/contracts").CrmMatterTaskReview[]>();
  const [replyConfirmation, setReplyConfirmation] = useState<MatterReplyConfirmationInput>();
  const [reopenReview, setReopenReview] = useState<MatterReopenReview>();
  const [recipient, setRecipient] = useState(""), [replySummary, setReplySummary] = useState("");
  const [intentId, setIntentId] = useState(""), [contactId, setContactId] = useState("");
  const [fulfillmentKind, setFulfillmentKind] = useState(row?.commitment?.kind ?? "");
  const [fulfillment, setFulfillment] = useState<import("./customer-matter-fulfillment").MatterFulfillmentChoice>();
  const [requestId, setRequestId] = useState(""), [coreId, setCoreId] = useState(""), [objectType, setObjectType] = useState("");
  const [sourceId, setSourceId] = useState(""), [sourceRevision, setSourceRevision] = useState("");
  const [containerType, setContainerType] = useState(""), [containerId, setContainerId] = useState("");
  const [question, setQuestion] = useState(""), [recipientRole, setRecipientRole] = useState(""), [waitKind, setWaitKind] = useState("");
  const [requestDisposition, setRequestDisposition] = useState(""), [requiredResult, setRequiredResult] = useState(false);
  const [businessSource, setBusinessSource] = useState<CrmMatterBusinessChoice>();
  const [continuation, setContinuation] = useState<import("./customer-matter-continuation").MatterContinuationChoice>();
  const [businessLinkId, setBusinessLinkId] = useState("");
  const [reviews, setReviews] = useState(() => (action === "resolve" && row ? crmMatterReferences(row) : [])
    .map(item => ({ ...item, disposition: "", reason: "" })));
  const changeReview = (index: number, input: { disposition?: string; reason?: string }) =>
    setReviews(list => list.map((item, i) => index === i ? { ...item, ...input } : item));
  const awaitingResult = reviews.some(item => item.disposition === "waiting");
  const reopeningReady = Boolean(row && matterReopenReviewed(reopenReview, row, reason));
  const locked = busy || disabled;
  const update = (index: number, patch: Partial<Item>) => setItems(list => list.map((v, i) => i === index ? { ...v, ...patch } : v));
  function command(): MatterCommand {
    const timeZone = CrmTimeZoneSchema.parse(zone.trim());
    const time = (value: string, prior?: string) => taskTimeFromZone(value, timeZone, prior);
    const link = activity && { scope, id: activity.id, revision: activity.revision };
    const commitment = (item: Item) => ({ kind: item.commitmentKind, reply: item.reply, evidence: item.evidence, dueAt: time(item.dueAt), timeZone });
    const reference = (item: Item) => item.kind ? { kind: item.kind, reference: item.reference, revision: Number(item.revision) } : undefined;
    const original = { operationId: crypto.randomUUID(), expectedParentRevision: edit.parent, expectedRevision: row?.revision };
    if (action === "create") return CreateCrmMattersSchema.parse({ operationId: original.operationId, expectedParentRevision: edit.parent,
      source: { channel: activity?.kind ?? channel, occurredAt: activity?.occurredAt ?? time(at), words, activity: link },
      items: items.map(item => ({ request: item.request, expected: item.expected,
        requestedBy: item.requestedBy ? time(item.requestedBy) : undefined, timeZone, checkAt: time(item.checkAt), reference: reference(item), crmTask: item.crmTask,
        marketingPause: item.pause ? { basis: item.pause, reason: item.pauseReason } : undefined,
        commitment: item.promised ? commitment(item) : undefined })) });
    const item = items[0];
    if (action === "reply_confirmation" && !replyConfirmation) throw Error("Original reply and confirmation activity required");
    if (action === "reopen" && !reopeningReady) throw Error("Review original closure and objection before reopening");
    if (action === "request_release" && !activity) throw Error("Original activity required");
    const fields = action === "promise" ? { commitment: commitment(item) }
      : action === "business_link" ? { ...businessSource, reason, replaces: businessLinkId || undefined }
      : action === "business_unlink" ? { linkId: businessLinkId, reason }
      : action === "request_link" ? { request: { source: { coreId: coreId.trim(), tenantId: tenant?.tenantId,
        objectType: objectType.trim(), objectId: sourceId.trim(), revision: sourceRevision.trim(),
        container: containerType.trim() || containerId.trim() ? { type: containerType.trim(), id: containerId.trim() } : undefined },
        question, recipient: recipientRole, waitingFor: waitKind, dueAt: time(item.dueAt), timeZone, basis, requiredResult } }
      : action === "request_release" ? { requestId, disposition: requestDisposition, at: activity!.occurredAt, reason, activity: link }
      : action === "request_result" ? { requestId, expectedSourceRevision: sourceRevision.trim(), reason }
      : action === "request_resume" ? { requestId, reason }
      : action === "request_transfer" ? { requestId, ...continuation, basis, reason }
      : action === "reply" ? { reply: { recipient, summary: replySummary, channel: activity?.kind ?? channel,
        at: activity?.occurredAt ?? time(at), evidence: basis, activity: link,
        outreach: !activity && channel === "message" && intentId.trim()
          ? { intentId: intentId.trim(), contactId: contactId.trim() || undefined } : undefined } }
      : action === "reply_confirmation" ? replyConfirmation
      : action === "reschedule" ? { reason, agreement: basis, dueAt: time(item.dueAt), timeZone }
      : action === "settle" ? { outcome, evidence: basis, at: outcome === "fulfilled" ? fulfillment?.at : activity?.occurredAt ?? time(at),
        activity: outcome === "fulfilled" ? undefined : link, fulfillment: outcome === "fulfilled" ? fulfillment?.input : undefined }
      : action === "pause_marketing" ? { marketingPause: { basis: item.pause, reason: item.pauseReason } }
      : action === "release_marketing" ? { evidence: basis }
      : action === "resolve" ? { evidence: basis, at: time(at), references: reviews.length ? reviews : undefined,
        taskReviews: row?.crmTasks?.length ? taskReviews : undefined }
      : action === "waiting_release" ? { waiting: waitingInput }
      : action === "correct" ? { request: item.request, expected: item.expected,
        requestedBy: item.requestedBy ? time(item.requestedBy, row?.requestedBy) : null, reason }
      : action === "progress" ? { reason, checkAt: time(item.checkAt, row?.checkAt),
        blocker: (row?.blocker || waiting.length || blocker.trim()) ? blocker : undefined,
        waitingFor: (waiting.length || row?.waitingFor) ? waiting : undefined, reference: reference(item), crmTask: item.crmTask }
      : { reason, checkAt: time(item.checkAt, row?.checkAt) };
    return ChangeCrmMatterSchema.parse({ ...original, action, ...fields });
  }
  async function submit() {
    if (locked || awaitingResult || action === "resolve" && row?.crmTasks?.length && !taskReviews || action === "waiting_release" && !waitingInput
      || action === "reply_confirmation" && !replyConfirmation || action === "reopen" && !reopeningReady) throw Error("Matter action unavailable");
    let input: MatterCommand;
    try { input = command(); } catch { setInvalid(true); throw Error("Matter input invalid"); }
    setInvalid(false);
    await onSubmit(input);
  }
  const field = (label: string, value: string, set: (v: string) => void, type: "time" | "note" | "text" = "note", max = 500) =>
    <label className="crm-uxd-field"><span>{label}</span>{type === "note" ? <Input.TextArea rows={2} maxLength={max} disabled={locked} value={value}
      onChange={event => set(event.target.value)} /> : <Input type={type === "time" ? "datetime-local" : "text"} step={type === "time" ? "0.001" : undefined}
      maxLength={max} disabled={locked} value={value} onChange={event => set(event.target.value)} />}</label>;
  const choose = (label: string, value: string, set: (v: string) => void, options: string[][]) => <label className="crm-uxd-field"><span>{label}</span>
    <Select aria-label={label} disabled={locked} value={value || undefined} onChange={set} options={options.map(([key, name]) => ({ value: key, label: name }))} /></label>;
  const title = actions[action][locale === "en-US" ? 1 : 0];
  return <Modal open destroyOnHidden title={title} footer={null} maskClosable={false} closable={!busy} onCancel={() => { if (!busy) setDiscard(true); }}>
    <UnsavedChangesGuard dirty busy={busy} />
    <div className="crm-uxd-stack" onKeyDown={event => { if (event.key === "Enter") event.stopPropagation(); }}>
      {(action === "business_link" || action === "business_unlink") && row && <>
        {action === "business_link" && <MatterBusinessChoice scope={scope} row={row} parentRevision={edit.parent}
          value={businessSource} onChange={setBusinessSource} disabled={locked} />}
        {choose(action === "business_link" ? t("新增或更正哪项原关联", "Add or replace an association") : t("解除哪项原关联", "Association to release"),
          businessLinkId, setBusinessLinkId, [...(action === "business_link" ? [["", t("新增一项", "Add a new association")]] : []),
            ...(row.businessLinks ?? []).filter(link => !link.released).map(link => [link.id, link.id + " · " + link.reason])])}
        {field(t("本次关联或更正依据", "Evidence for this association or correction"), reason, setReason)}
        <p>{t("只更正本项关联及依赖它的依据。答复期限、其他项目与等待保持，旧批准不能用于新关联。",
          "Only this association and its dependent evidence change. Reply deadlines, other projects and waits remain. Old approvals do not authorize the new association.")}</p>
      </>}
      {row && <p>{row.request} · v{row.revision}</p>}
      {row && action === "waiting_release" && <MatterWaitingFields row={row} scope={scope} disabled={locked} onChange={setWaitingInput} />}
      {row?.commitment && !row.commitment.settlement && <p>{row.commitment.reply} · {matterTime(row.commitment.dueAt, row.commitment.timeZone)}</p>}
      {!["correct", "pause_marketing", "release_marketing"].includes(action) && (row && action !== "reschedule" ? <p>{t("办理时区", "Time zone")} · {zone}</p>
        : field(t("当地时区（IANA）", "Local time zone (IANA)"), zone, setZone, "text", 80))}
      {(["create", "reply", "request_release"].includes(action) || action === "settle" && outcome !== "fulfilled")
        && <MatterActivityChoice scope={scope} value={activity} disabled={locked} onChange={setActivity} />}
      {action === "request_link" && <>
        <p>{t("仅关联已经存在的原请求，不向岗位派单、不共享客户资料。接收状态以获权原读口为准。", "Link an existing request only. This sends no work or customer data. Reception is read from its authorized source.")}</p>
        {field(t("问题及需要核实的内容", "Question"), question, setQuestion)}
        {field(t("拟接收岗位或队列（待原记录核实）", "Intended team or queue, subject to source verification"), recipientRole, setRecipientRole)}
        {choose(t("等待类型", "Waiting for"), waitKind, setWaitKind, Object.entries(waitingNames).map(([key, [cn, en]]) => [key, t(cn, en)]))}
        {field(t("原 Core", "Original Core"), coreId, setCoreId, "text", 100)}
        {field(t("原请求类型", "Original object type"), objectType, setObjectType, "text", 200)}
        {field(t("原请求号", "Original request ID"), sourceId, setSourceId, "text", 200)}
        {field(t("引用时修订", "Referenced revision"), sourceRevision, setSourceRevision, "text", 200)}
        {field(t("原容器类型（如有）", "Original container type, if any"), containerType, setContainerType, "text", 200)}
        {field(t("原容器号（如有）", "Original container ID, if any"), containerId, setContainerId, "text", 200)}
        {field(t("本项跟进期限", "Follow-up deadline"), items[0].dueAt, dueAt => update(0, { dueAt }), "time")}
        {field(t("关联依据", "Link evidence"), basis, setBasis)}
        <Checkbox disabled={locked} checked={requiredResult} onChange={event => setRequiredResult(event.target.checked)}>
          {t("必须核到原业务结果才能解决本项", "This requires the original business result")}</Checkbox>
      </>}
      {["request_release", "request_result", "request_resume", "request_transfer"].includes(action) && <>
        {choose(t("原请求跟进", "Original request follow-up"), requestId, id => { setRequestId(id); setContinuation(undefined); },
          (row?.requests ?? []).filter(item => action === "request_resume" ? Boolean(item.disposition) : !item.disposition
            || action === "request_result" && item.disposition?.kind === "transferred" && !item.disposition.result)
            .map(item => [item.id, item.question + " · " + item.source.objectId]))}
        {action === "request_release" && <>
          {choose(t("仅解除本项的依据", "Reason to release this wait"), requestDisposition, setRequestDisposition,
            [["withdrawn", t("客户撤回本项要求", "Customer withdrew this request")], ["independent", t("本项可独立解决", "Independent resolution")]])}
          <p>{t("请选择支持本次处置的原活动。必需原结果不能以独立解决跳过，其他等待和对客期限继续。", "Select the supporting original activity. Required results cannot be bypassed. Other waits and commitments remain.")}</p>
        </>}
        {action === "request_result" && <>
          {field(t("刚核到的原请求修订", "Reviewed source revision"), sourceRevision, setSourceRevision, "text", 200)}
          <p>{t("提交时重新核原岗位结果。缺正式读口、尚未受理、无结果或旧版本会拒绝本次处置。", "The original result is verified again on submit. Missing access, unaccepted work or changed versions prevent completion.")}</p>
        </>}
        {action !== "request_transfer" && field(t("本项处置或恢复的依据", "Evidence for this decision"), reason, setReason)}
      </>}
      {action === "request_transfer" && row && requestId && <>
        <MatterContinuationChoice key={requestId} row={row} scope={scope} parentRevision={edit.parent}
          disabled={locked} value={continuation} onChange={setContinuation} />
        {field(t("逐项接收依据", "Evidence for accepting this item"), basis, setBasis)}
        {field(t("来源事项的去向说明", "Source follow-up decision"), reason, setReason)}
        <p>{t("只移交选中的一项。其他等待、对客期限和营销暂停保持。必需原结果仍须核实，取消或拒绝本次接收均保留原追办。",
          "Only the selected item continues in the receiving request. Other waits, commitments and marketing holds remain. Required original results still need verification. Canceling or declining leaves the original follow-up unchanged.")}</p>
      </>}
      {action === "reply" && <>
        {field(t("答复对象", "Reply recipient"), recipient, setRecipient)}
        {!activity && choose(t("实际答复方式", "Reply channel"), channel, setChannel,
          [["call", t("电话", "Call")], ["meeting", t("面谈", "Meeting")], ["message", t("消息", "Message")]])}
        {field(t("实际答复要点", "Reply summary"), replySummary, setReplySummary)}
        {field(t("员工登记依据", "Evidence recorded by staff"), basis, setBasis)}
        {!activity && channel === "message" && <>
          {field(t("原 CRM 邮件意图号（可选，仅核原结果）", "Original CRM email intent ID (optional)"), intentId, setIntentId, "text", 36)}
          {scope.objectType === "customer" && intentId.trim() && field(t("原企业联系人号（如有）", "Original contact ID (if any)"), contactId, setContactId, "text", 36)}
        </>}
        <p>{t("此处只记录员工答复事实。原消息的受理、送达和客户确认分别核对，不发送消息，也不自动履行承诺或结案。",
          "Record the staff reply here. Acceptance, delivery and confirmation are checked separately. No message is sent and no commitment or request is closed.")}</p>
      </>}
      {action === "reply_confirmation" && row && <MatterReplyConfirmationFields row={row} scope={scope} disabled={locked} onChange={setReplyConfirmation} />}
      {action === "create" && <>
        {!activity && choose(t("沟通来源", "Source"), channel, setChannel, [["call", t("电话", "Call")], ["meeting", t("面谈", "Meeting")], ["message", t("消息", "Message")]])}
        {field(t("客户原话", "Customer's words"), words, setWords, "note", 1000)}
      </>}
      {!activity && ["create", "settle", "resolve", "reply"].includes(action) && !(action === "settle" && outcome === "fulfilled")
        && field(t("实际发生时间", "Occurred at"), at, setAt, "time")}
      {items.map((item, index) => <div key={index} className="crm-uxd-stack">
        {action === "create" && <div className="crm-uxd-row-actions"><strong>{t("事项", "Request")} {index + 1}</strong>
          {items.length > 1 && <Button disabled={locked} onClick={() => setItems(items.filter((_, i) => i !== index))}>{t("移除此项", "Remove")}</Button>}</div>}
        {(action === "create" || action === "correct") && <>
          {field(t("客户要求", "Request"), item.request, request => update(index, { request }), "text", 240)}
          {field(t("期望结果", "Expected result"), item.expected, expected => update(index, { expected }))}
        </>}
        {(action === "create" || action === "correct") && field(t("客户期望期限（可选）", "Requested by (optional)"), item.requestedBy, requestedBy => update(index, { requestedBy }), "time")}
        {["create", "progress", "reopen"].includes(action) && field(t("下次检查", "Next check"), item.checkAt, checkAt => update(index, { checkAt }), "time")}
        {(action === "create" || action === "progress") && <>
          <MatterTaskChoice scope={scope} value={item.crmTask} disabled={locked} onChange={crmTask => update(index, { crmTask })} />
          {choose(t("另记原任务或单据编号（待核实）", "Record an unverified reference"), item.kind || "none", kind => update(index, { kind: kind === "none" ? "" : kind }),
            [["none", t("不添加", "None")], ["task", t("原任务", "Task")], ["document", t("原单据", "Document")]])}
          {item.kind && <>{field(t("原编号", "Original ID"), item.reference, reference => update(index, { reference }), "text", 128)}
            {field(t("原修订", "Original revision"), item.revision, revision => update(index, { revision }), "text", 16)}</>}
        </>}
        {(action === "create" || action === "pause_marketing") && <>
          {choose(t("相关营销", "Marketing"), item.pause || (action === "create" ? "none" : ""), value => update(index, { pause: value === "none" ? "" : value }), [
            ...(action === "create" ? [["none", t("本项不新增暂停", "No new hold")]] : []),
            ["dispute", t("服务争议未清，暂停营销", "Pause for a service dispute")],
            ["uncertain", t("影响范围待核，暂停营销", "Pause pending scope review")]])}
          {item.pause && field(t("暂停依据", "Reason for hold"), item.pauseReason, pauseReason => update(index, { pauseReason }))}
        </>}
        {action === "create" && commitmentsAvailable && choose(t("我方明确承诺", "Our explicit commitment"), item.promised ? "yes" : "no", value => update(index, { promised: value === "yes" }),
          [["no", t("仅记录客户请求", "Request only")], ["yes", t("本人已明确作出承诺", "I made an explicit commitment")]])}
        {action === "create" && !commitmentsAvailable && <p>{t("当前数据版本未准备承诺分类，仍可登记请求和实际答复。", "This data version supports requests and replies. Commitment evidence requires an upgrade.")}</p>}
        {(item.promised || action === "promise") && <>
          {choose(t("本次明确承诺的结果", "Promised outcome"), item.commitmentKind, commitmentKind => update(index, { commitmentKind }),
            Object.entries(commitmentKinds).map(([key, [cn, en]]) => [key, t(cn, en)]))}
          {field(t("本人明确答应交付什么", "What I committed to provide"), item.reply, reply => update(index, { reply }))}
          {field(t("明确承诺的依据", "Evidence of commitment"), item.evidence, evidence => update(index, { evidence }))}
        </>}
        {(item.promised || action === "promise" || action === "reschedule") && field(t("约定履行期限", "Agreed deadline"), item.dueAt, dueAt => update(index, { dueAt }), "time")}
      </div>)}
      {action === "correct" && row?.commitment && !row.commitment.settlement &&
        <p>{t("客户期望变化后，原答复承诺继续生效。双方同意改期时请另行登记改约依据。",
          "The response commitment remains in effect. Record an agreed deadline change separately.")}</p>}
      {action === "create" && items.length < 10 && <Button disabled={locked} onClick={() => setItems([...items, blank()])}>{t("从这次沟通再拆一项", "Add another request from this conversation")}</Button>}
      {action === "progress" && <>
          <label className="crm-uxd-field"><span>{t("已有等待保留，可补记其他等待", "Existing waits are kept. Add other waits as needed.")}</span>
            <Select<typeof waiting> mode="multiple" disabled={locked} value={waiting}
              onChange={value => setWaiting([...new Set([...(row?.waitingFor ?? []), ...value])])}
              options={Object.entries(waitingNames).map(([value, [cn, en]]) => ({ value, label: t(cn, en), disabled: row?.waitingFor?.includes(value as typeof waiting[number]) }))} /></label>
          {field(t("当前阻碍及待核内容", "Blockers and outstanding checks"), blocker, setBlocker)}
          {waiting.length > 0 && <p>{t("等待期间仍按原承诺计时。", "Waiting does not extend the agreed deadline.")}</p>}
          {(row?.waitingFor?.length || row?.requests?.some(crmMatterRequestPending)) && <p>{t("只改检查时间或清空本次选择均保留原等待。岗位原请求沿分项核原结果、撤回或独立解决，不能整组解除。",
            "Changing the check time or clearing this selection keeps existing waits. Review each original team request separately for its result, withdrawal or independent resolution.")}</p>}
      </>}
      {["progress", "correct", "reopen", "reschedule"].includes(action) && field(action === "progress" ? t("最新进展", "Update")
        : action === "reopen" ? t("本次异议原因", "Reason for this objection") : t("原因", "Reason"), reason, setReason)}
      {action === "reopen" && row && <MatterReopening row={row} scope={scope} renderVersion={renderVersion} onAccessLost={onAccessLost}
        review={{ reason, disabled: locked, onChange: setReopenReview }} />}
      {action === "settle" && choose(t("承诺结果", "Outcome"), outcome, value => { setOutcome(value); setFulfillment(undefined); }, Object.entries(outcomeNames).map(([k, labels]) => [k, labels[locale === "en-US" ? 1 : 0]]))}
      {action === "settle" && outcome === "fulfilled" && row && <>
        {!row.commitment?.kind && <>
          <p>{t("原承诺没有交付类别，请明确本次核对的承诺类型，不从历史说明推断。", "The original commitment has no outcome type. Explicitly choose what is being verified.")}</p>
          {choose(t("本次明确核对的承诺", "Commitment being verified"), fulfillmentKind,
            value => { setFulfillmentKind(value); setFulfillment(undefined); }, Object.entries(commitmentKinds).map(([key, [cn, en]]) => [key, t(cn, en)]))}
        </>}
        {(fulfillmentKind === "progress" || fulfillmentKind === "delivery") && <MatterFulfillmentChoice key={fulfillmentKind}
          row={row} scope={scope} kind={fulfillmentKind} disabled={locked} onChange={setFulfillment} />}
        <p>{t("本次只核该承诺。索赔追办、其他等待、营销暂停和客户确认各自保留。", "This verifies the selected commitment. Claims, other waits, marketing holds and customer confirmation remain separate.")}</p>
      </>}
      {action === "settle" && outcome === "withdrawn" && <p>{t("客户撤回须引用相应原活动及修订，不登记为已履约或客户确认。", "Withdrawal requires its original activity and revision. It records neither fulfillment nor customer confirmation.")}</p>}
      {action === "reschedule" && field(t("客户同意改约的依据", "Evidence of consent"), basis, setBasis)}
      {action === "settle" && field(t("实际答复或处置依据", "Reply or evidence"), basis, setBasis)}
      {action === "release_marketing" && <>
        <p>{row?.marketingPause?.reason}</p>
        <p>{t("仅解除本事项的限制。其他事项、退订及联系许可仍需核对，不会自动补发。", "Only this hold is released. Other holds, opt-outs and permissions still apply. No messages are resent.")}</p>
        {field(t("争议已清或不再影响营销的核实依据", "Evidence that the dispute is cleared or no longer affects marketing"), basis, setBasis)}
      </>}
      {action === "resolve" && row?.marketingPause && !row.marketingPause.released &&
        <p>{t("结案后仍保留本项营销暂停，核实后可单独解除。", "This hold stays in effect after resolution until explicitly released.")}</p>}
      {action === "resolve" && <>
        {reviews.map((item, index) => <div className="crm-uxd-stack" key={item.kind + item.reference}>
          <strong>{item.kind === "task" ? t("原任务", "Task") : t("原单据", "Document")} · {item.reference} · v{item.revision}</strong>
          {choose(t("本项与原结果的关系", "Resolution dependency"), item.disposition, disposition => changeReview(index, { disposition }),
            [["waiting", t("仍需核实原结果", "Original result required")],
              ...Object.entries(dispositionNames).map(([key, [cn, en]]) => [key, t(cn, en)])])}
          {item.disposition && item.disposition !== "waiting" && field(t("核对依据", "Review evidence"), item.reason,
            value => changeReview(index, { reason: value }))}
        </div>)}
        {awaitingResult && <Alert type="warning" title={t("当前只能引用原编号。请回原业务核实结果，先保留本事项跟进。",
          "The original result cannot be verified here. Keep this request open and check the source.")} />}
        {Boolean(row?.crmTasks?.length) && <>
          {row && <MatterTaskReview row={row} scope={scope} disabled={locked} onChange={setTaskReviews} />}
        </>}
        {field(t("客户问题解决依据", "Resolution evidence"), basis, setBasis)}
      </>}
      <p>{t("只登记所列事实，不发送消息、不改变原单。答复进度后仍需单独核实问题是否解决。", "This only records facts. It sends no messages and changes no orders. Verify resolution separately.")}</p>
      {(invalid || issue) && <Alert type="warning" title={issue || t("请核对必填内容、时区、日期或原引用", "Check required fields, time zone, dates and references")} />}
      {discard ? <div className="crm-uxd-row-actions"><Button onClick={onClose}>{t("放弃填写", "Discard")}</Button><Button onClick={() => setDiscard(false)}>{t("继续编辑", "Keep editing")}</Button></div>
        : <div className="crm-uxd-row-actions"><ActionButton label={title} intent="save" pending={busy} disabled={locked || awaitingResult || action === "business_link" && !businessSource || action === "resolve" && Boolean(row?.crmTasks?.length) && !taskReviews || action === "waiting_release" && !waitingInput || action === "reply_confirmation" && !replyConfirmation || action === "reopen" && !reopeningReady} onAction={submit} />
          <Button disabled={busy} onClick={() => setDiscard(true)}>{t("取消", "Cancel")}</Button></div>}
    </div>
  </Modal>;
}
