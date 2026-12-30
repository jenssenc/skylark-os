/** 客户与线索详情共用一个事项入口。身份变化即卸载，浏览器仅保留原操作号，读取失败不能推断未提交。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { corePageKey, isCoreVersionSupported, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CorePage, useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Input } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CRM_DATA_READABLE, CRM_MATTER_DATA_VERSION, CRM_MATTER_CONTINUATION_DATA_VERSION, CRM_MATTER_FULFILLMENT_DATA_VERSION, CRM_MATTER_WAITING_DATA_VERSION, CRM_MATTER_REPLY_CONFIRMATION_DATA_VERSION, CrmCustomerSchema, CrmLeadSchema, CrmIdSchema, CrmRevisionSchema, CrmMatterWaitingInputSchema,
  CrmMatterHistorySchema, CrmMatterLookupSchema, CrmMatterPageSchema, CrmMatterReceiptSchema, crmMatterReferences, crmMatterRequestPending,
  type CrmMatter, type CrmMatterDestination, type CrmMatterQuery, type CrmMatterReceipt, type CrmMatterScope, type CrmMatterVersion } from "@rental-os/crm-core/contracts";
import { useRecordOperation } from "./record-operation";
import { crmMatterLocation, crmPromiseInboxLocation } from "./matter-location";
import { MatterTaskLink } from "./customer-matter-tasks";
import { MatterActivityEvidence } from "./customer-matter-activity";
import { MatterReplyEvidence } from "./customer-matter-replies";
import { MatterReplyConfirmationRecord } from "./customer-matter-reply-confirmation";
import { MatterReopening } from "./customer-matter-reopening";
import { MatterRequests } from "./customer-matter-requests";
import { MatterBusinessLinks } from "./customer-matter-business";
import { MatterContinuations } from "./customer-matter-continuation";
import { MatterRequestDecision, MatterWaitingDecision } from "./customer-matter-waiting";
import { actions, commitmentKinds, dispositionNames, MatterEditor, matterTime, outcomeNames, waitingNames, type MatterCommand, type MatterEdit } from "./customer-matter-editor";

type Labels = (...pair: readonly [string, string]) => string;
const label = (t: Labels, pair: readonly [string, string]) => t(pair[0], pair[1]);
const versionNames = { ...actions, created: actions.create, transferred: ["随客户交接", "Transferred"], converted: ["线索转化", "Converted"],
  merged: ["客户合并", "Merged"], handoff_attention: ["交接待追办", "Handoff follow-up"] } as const;
function refusal(error: unknown) {
  const result = (error as { response?: { status?: number; data?: { code?: string } } })?.response;
  const code = result?.data?.code;
  if (result?.status === 403 && code === "denied" || result?.status === 404 && code === "not_found") return "access";
  if (result?.status === 409 && code === "revision_conflict") return "stale";
  if (result?.status === 409 && code === "state_conflict" || result?.status === 400 && code === "input_invalid") return "invalid";
}
function accessLost(error: unknown) {
  const status = (error as { response?: { status?: number } })?.response?.status;
  return status === 401 || status === 403 || refusal(error) === "access";
}
function businessRefusalMessage(error: unknown) {
  const result = (error as { response?: { status?: number; data?: { code?: string; message?: unknown } } })?.response;
  const message = result?.data?.message;
  return result?.status === 409 && ["revision_conflict", "state_conflict"].includes(result.data?.code ?? "")
    && typeof message === "string" && message.trim() && message.length <= 1000 ? message : undefined;
}
function Facts({ row, asOf, t, current }: { row: CrmMatter; asOf: string; t: Labels; current: CrmMatterScope }) {
  const commitment = row.commitment, settlement = commitment?.settlement;
  return <>
    <p>{t("期望结果", "Expected")} · {row.expected}</p>
    {row.source.activity && <MatterActivityEvidence reference={row.source.activity} current={current} />}
    {row.lastReply && <>
      <p><strong>{t("员工登记的实际答复", "Actual reply recorded by staff")}</strong> · {row.lastReply.summary}</p>
      <p>{t("答复对象", "Recipient")} · {row.lastReply.recipient} · {row.lastReply.channel} · {matterTime(row.lastReply.at, row.timeZone)}</p>
      <p>{t("登记人及依据", "Recorded by and evidence")} · {row.lastReply.recordedBy} · {row.lastReply.evidence}</p>
      {row.lastReply.activity && <MatterActivityEvidence reference={row.lastReply.activity} current={current} />}
      <MatterReplyEvidence scope={current} matterId={row.id} revision={row.revision} reply={row.lastReply} />
      {row.lastReply.confirmation && <>
        <p>{t("员工登记的客户确认", "Customer confirmation recorded by staff")} · {row.lastReply.confirmation.evidence}
          {" · "}{row.lastReply.confirmation.by} · {matterTime(row.lastReply.confirmation.at, row.timeZone)}</p>
        <MatterActivityEvidence reference={row.lastReply.confirmation.activity} current={current} />
      </>}
    </>}
    {row.replyConfirmations?.filter(record => record.replyId !== row.lastReply?.id).map(record => <div className="crm-followup-item" key={record.operationId}>
      <MatterReplyConfirmationRecord record={record} scope={current} />
      <MatterReplyEvidence scope={current} matterId={row.id} revision={row.revision} reply={{ id: record.replyId, revision: record.replyRevision }} />
    </div>)}
    {row.requestedBy && <p>{t("客户期望期限", "Requested by")} · {matterTime(row.requestedBy, row.timeZone)}</p>}
    {row.state === "open" && <p>{row.checkAt <= asOf ? t("已到检查时间", "Check due") : t("下次检查", "Next check")} · {matterTime(row.checkAt, row.timeZone)}</p>}
    {row.marketingPause && <>
      <p><strong>{row.marketingPause.released ? t("本项营销暂停已解除", "This hold was released") : t("本项已登记营销暂停", "Marketing hold recorded")}</strong>
        {" · "}{row.marketingPause.basis === "dispute" ? t("服务争议", "Service dispute") : t("影响范围待核", "Scope review")} · {row.marketingPause.reason}</p>
      <p>{row.marketingPause.by} · {matterTime(row.marketingPause.at, row.timeZone)}</p>
      {row.marketingPause.released && <p>{t("解除依据", "Release evidence")} · {row.marketingPause.released.evidence} · {row.marketingPause.released.by}
        {" · "}{matterTime(row.marketingPause.released.at, row.timeZone)}</p>}
    </>}
    {row.handoff && <>
      <p><strong>{row.handoff.state === "accepted" ? t("已按现权接手", "Accepted under current authority") : t("原交接仍待追办", "Handoff needs follow-up")}</strong>
        {" · "}{row.handoff.reason} · {row.handoff.by} · {matterTime(row.handoff.at, row.timeZone)}</p>
      {row.handoff.accepted && <p>{t("接手后的检查", "Check after acceptance")} · {matterTime(row.handoff.accepted.nextAt, row.timeZone)} · {row.handoff.accepted.basis}</p>}
      {row.handoff.state === "needs_attention" && <p>{t("追办期限", "Follow-up deadline")} · {matterTime(row.checkAt, row.timeZone)} · {t("追办人", "Follow-up owner")} {row.handoff.followupOwnerId}</p>}
    </>}
    {row.blocker && <p>{t("当前阻碍", "Blocker")} · {row.blocker}</p>}
    {row.waitingFor?.length && <p>{row.waitingFor.map(item => label(t, waitingNames[item])).join(" · ")}</p>}
    {row.waitingDispositions?.map(decision => <MatterWaitingDecision key={decision.target} decision={decision} scope={current} />)}
    <MatterRequests row={row} current={current} asOf={asOf} />
    <MatterContinuations row={row} scope={current} />
    <MatterBusinessLinks row={row} scope={current} />
    {crmMatterReferences(row).map(item => <p key={item.kind + item.reference}>{item.kind === "task" ? t("原任务", "Task") : t("原单据", "Document")}
      {" · "}{item.reference} v{item.revision} · {row.state === "open"
        ? t("未核到受理或交付结果，仍由本事项负责人跟进", "No verified acceptance or delivery. The request owner remains responsible.")
        : t("仅记录引用，原工作独立办理", "Reference only. The original work remains separate.")}</p>)}
    {commitment ? <>
      <p>{t("承诺类型", "Commitment type")} · {commitment.kind ? label(t, commitmentKinds[commitment.kind]) : t("历史类别未核", "Historical type unconfirmed")}</p>
      <p><strong>{settlement ? settlement.outcome === "fulfilled" && !settlement.fulfillment
        ? t("历史已履行登记，原依据待核", "Historical fulfillment record, evidence unconfirmed") : label(t, outcomeNames[settlement.outcome])
        : commitment.dueAt < asOf ? t("承诺已超期", "Commitment overdue") : t("我方承诺", "Our commitment")}</strong> · {commitment.reply}</p>
      <p>{t("约定履行期限", "Due")} · {matterTime(commitment.dueAt, commitment.timeZone)}</p>
      {(commitment.originalDueAt !== commitment.dueAt || commitment.timeZone !== commitment.originalTimeZone) && <p>{t("最初期限", "Original deadline")} · {matterTime(commitment.originalDueAt, commitment.originalTimeZone)}</p>}
      <p>{t("承诺人及依据", "Made by and evidence")} · {commitment.madeBy} · {commitment.evidence}</p>
      {settlement && <p>{settlement.by} · {matterTime(settlement.at, commitment.timeZone)}
        {settlement.fulfillment && settlement.at > commitment.dueAt && <strong> · {t("逾期履行", "Fulfilled late")}</strong>} · {settlement.evidence}</p>}
      {settlement?.fulfillment && <>
        <p>{t("本次核实的结果", "Verified outcome")} · {label(t, commitmentKinds[settlement.fulfillment.kind])} · {settlement.fulfillment.at}</p>
        {settlement.fulfillment.kind === "progress" ? <>
          <p>{t("原实际答复", "Original reply")} · {settlement.fulfillment.replyId} · v{settlement.fulfillment.revision}</p>
          {settlement.fulfillment.proof.kind === "activity" ? <MatterActivityEvidence reference={settlement.fulfillment.proof.activity} current={current} />
            : <p>{t("原消息及送达反馈", "Original message and delivery feedback")} · {settlement.fulfillment.proof.intentId} · {settlement.fulfillment.proof.feedbackId}</p>}
        </> : <p>{t("原业务交付结果", "Original delivery result")} · {settlement.fulfillment.expectedResult.objectId} · {settlement.fulfillment.expectedResult.revision}</p>}
        <p>{t("承诺履行、事项解决与客户确认分别核对。", "Commitment fulfillment, request resolution and customer confirmation are checked separately.")}</p>
      </>}
      {settlement?.activity && <MatterActivityEvidence reference={settlement.activity} current={current} />}
    </> : <p>{t("客户请求，尚未登记我方承诺", "Customer request, no commitment recorded")}</p>}
    {row.resolution && <p>{t("解决依据", "Resolution")} · {row.resolution.evidence} · {row.resolution.by} · {matterTime(row.resolution.at, row.timeZone)}</p>}
    {row.resolution?.references?.map(item => <p key={item.kind + item.reference}>{item.reference} · v{item.revision} · {label(t, dispositionNames[item.disposition])} · {item.reason}</p>)}
    {row.resolution?.taskFollowup && <p>{t("历史待办总说明（未逐条核实）", "Historical task summary, without per-task verification")} · {row.resolution.taskFollowup}</p>}
    {row.resolution && !row.resolution.taskReviews && Boolean(row.crmTasks?.length) && <p>{t("此历史结案没有逐条待办核实依据，不补造结果。", "This historical closure has no per-task evidence. No results are inferred.")}</p>}
    {row.resolution?.taskReviews?.map(review => <p key={[review.task.scope.objectType, review.task.scope.objectId, review.task.id].join(":")}>
      {t("当时逐条核实", "Recorded task review")} · {review.task.id} · v{review.task.revision} → v{review.observed.source.revision}
      {" · "}{review.observed.state} · {t("责任人", "Assignee")} · {review.observed.assigneeId}
      {" · "}{review.disposition === "independent" ? t("原责任人继续独立办理", "Continues separately with original assignee") : t("已核原待办处置", "Task disposition reviewed")}
      {review.observed.receiving && <> · {t("原接收待办", "Receiving task")} · {review.observed.receiving.source.id} · v{review.observed.receiving.source.revision}
        {" · "}{review.observed.receiving.state} · {review.observed.receiving.assigneeId}</>}{" · "}{review.reason}</p>)}
  </>;
}
function Revision({ version, t, current, onAccessLost }: { version: CrmMatterVersion; t: Labels; current: CrmMatterScope; onAccessLost(): void }) {
  const { matter, action, actorId, at, reason, agreement } = version;
  return <article className="crm-followup-item">
    <strong>v{matter.revision} · {label(t, versionNames[action])} · {actorId}</strong>
    <time dateTime={at}>{matterTime(at, matter.timeZone)}</time>
    <p>{matter.request} · {t("负责人", "Owner")} {matter.ownerId}</p>
    {matter.crmTasks?.map(task => <p key={task.scope.objectType + task.id}>{t("当时关联的待办", "Linked task")} · {task.id} · v{task.revision}</p>)}
    {version.previousDeadline && <p>{t("本次改约前", "Previous deadline")} · {matterTime(version.previousDeadline.dueAt, version.previousDeadline.timeZone)}</p>}
    {reason && <p>{reason}</p>}{agreement && <p>{t("客户同意依据", "Agreement")} · {agreement}</p>}
    <Facts row={matter} asOf={at} t={t} current={current} />
    {action === "reopen" && <MatterReopening row={matter} scope={current} expanded onAccessLost={onAccessLost}
      renderVersion={closure => <Revision version={closure} t={t} current={current} onAccessLost={onAccessLost} />} />}
  </article>;
}

type Focus = { matterId: string; revision: number };
export function CrmCustomerMatterPage() { return <OriginalMatter objectType="customer" />; }
export function CrmLeadMatterPage() { return <OriginalMatter objectType="lead" />; }
function OriginalMatter({ objectType }: Pick<CrmMatterScope, "objectType">) {
  const host = useCorePageHost(), { locale } = useLocale();
  const parent = CrmIdSchema.safeParse(objectType === "customer" ? host.params?.customerId : host.params?.leadId);
  const matter = CrmIdSchema.safeParse(host.params?.matterId);
  const revision = CrmRevisionSchema.safeParse(Number(host.params?.revision));
  if (!parent.success || !matter.success || !revision.success || String(revision.data) !== host.params?.revision)
    return <CorePage><Alert type="warning" title={locale === "en-US" ? "Invalid request link" : "事项链接已失效"} /></CorePage>;
  return <FocusedMatter objectType={objectType} objectId={parent.data} focus={{ matterId: matter.data, revision: revision.data }} />;
}

function FocusedMatter({ objectType, objectId, focus }: CrmMatterScope & { focus: Focus }) {
  const host = useCorePageHost();
  const { tenant, user } = useAdminSession(), { request, queryKey } = useCoreRequest(), { locale } = useLocale();
  const customer = objectType === "customer", t = (zh: string, en: string) => locale === "en-US" ? en : zh;
  // 旧转化结果中的客户可能已经并入。先走原资料定位，再按当前本人客户读取指定事项。
  const current = useQuery({ queryKey: [...queryKey, "matter-parent", host.lifetimeKey, tenant?.tenantId, user?.id, objectType, objectId],
    enabled: Boolean(user?.id && tenant?.tenantId), retry: false, gcTime: 0, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const response = await request(`/${customer ? "customers" : "leads"}/${encodeURIComponent(objectId)}`, { signal, retryAuthentication: false });
      const value = customer ? CrmCustomerSchema.parse(response) : CrmLeadSchema.parse(response);
      if (value.tenantId !== tenant?.tenantId || value.ownerId !== user?.id || ("mergedIntoId" in value && value.mergedIntoId)
        || !customer && value.id !== objectId) throw Error("Matter owner unavailable");
      return { id: value.id, readOnly: value.archived || "state" in value && !["new", "following"].includes(value.state) };
    } });
  return <CorePage actions={[{ id: "parent", kind: "navigate", label: customer ? t("返回客户资料", "Customer details") : t("返回线索详情", "Lead details"),
    to: { coreId: CRM_CORE_ID, pageId: customer ? "customer-detail" : "lead-detail",
      params: customer ? { customerId: current.isSuccess ? current.data.id : objectId } : { leadId: objectId } } },
    { id: "promise-list", kind: "navigate", label: t("返回本人待答复清单", "My commitments"), to: crmPromiseInboxLocation(objectType) }]}>
    {current.isError ? <Alert type="warning" title={t("当前资料不可读，请核对权限或归属", "Check ownership and access")}
      action={<Button onClick={() => void current.refetch()}>{locale === "en-US" ? "Retry" : "重新读取"}</Button>} />
      : current.isSuccess ? <CustomerMatters objectType={objectType} objectId={current.data.id} focus={focus} readOnly={current.data.readOnly} />
        : <p role="status">{t("正在核对当前归属…", "Checking ownership…")}</p>}
  </CorePage>;
}

type Redirect = { customerId: string; open(): void };
export function CustomerMatters({ objectType, objectId, readOnly = false, focus, redirect }: CrmMatterScope & {
  readOnly?: boolean; focus?: Focus; redirect?: Redirect;
}) {
  const { tenant, user } = useAdminSession(), host = useCorePageHost();
  const { locale } = useLocale();
  if (!tenant?.tenantId || !user?.id || !host.canAccess(CRM_CORE_ID, [{ resource: objectType, action: "read" }])) return null;
  if (!host.binding || !isCoreVersionSupported(host.binding.dataVersion, { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_DATA_VERSION }))
    return focus || redirect ? <Alert type="warning" title={locale === "en-US" ? "Requests unavailable for this data version" : "当前数据版本不能读取事项"}
      action={redirect && <Button onClick={redirect.open}>{locale === "en-US" ? "Open retained customer" : "进入主客户"}</Button>} /> : null;
  const journalKey = JSON.stringify(["core-operation", tenant.tenantId, user.id, CRM_CORE_ID, "matter", objectType, objectId]);
  const writable = !readOnly && host.canAccess(CRM_CORE_ID, [{ resource: objectType, action: "update" }]);
  return <MatterPanel key={JSON.stringify([host.lifetimeKey, journalKey, writable, focus])} focus={focus} scope={{ objectType, objectId }}
    userId={user.id} journalKey={journalKey} writable={writable && !redirect} redirect={redirect} />;
}

function MatterPanel({ scope, userId, journalKey, writable, focus, redirect }: {
  scope: CrmMatterScope; focus?: Focus; userId: string; journalKey: string; writable: boolean; redirect?: Redirect;
}) {
  const host = useCorePageHost();
  const { locale } = useLocale(), t: Labels = (...pair) => pair[locale === "en-US" ? 1 : 0];
  const { request, queryKey } = useCoreRequest(), client = useQueryClient(), { journal, reload, retain, clear } = useRecordOperation(journalKey);
  const [readGeneration, setReadGeneration] = useState(0);
  // 读取缓存随准入代次失效，原操作号仍按本人和主关联保留，待核操作重新获权后只查原收据。
  const key = [...queryKey, "matters", host.lifetimeKey, journalKey, readGeneration], base = `/${scope.objectType === "customer" ? "customers" : "leads"}/${encodeURIComponent(scope.objectId)}/matters`;
  const [state, setState] = useState<CrmMatter["state"]>("open"), [after, setAfter] = useState<CrmMatterQuery["after"]>();
  const [reviewed, setReviewed] = useState(focus?.revision);
  const [selected, setSelected] = useState<string>(), [before, setBefore] = useState<number>(), [pinned, setPinned] = useState<number>();
  // 原收据所指的修订可能早于当前历史首页。沿原历史游标只取该版，并核对返回版号。
  const select = (id?: string, revision?: number) => {
    setSelected(id); setPinned(revision);
    setBefore(revision && revision < Number.MAX_SAFE_INTEGER ? revision + 1 : undefined);
  };
  const [edit, setEdit] = useState<MatterEdit>(), [busy, setBusy] = useState(false), [issue, setIssue] = useState<string>();
  const [received, setReceived] = useState<CrmMatterReceipt & { destination?: CrmMatterDestination }>(), [originalId, setOriginalId] = useState("");
  const [denied, setDenied] = useState(false), [stale, setStale] = useState(false);
  const revoked = useRef(false), leaving = useRef(false);
  const live = useRef(false), inspecting = useRef<string | undefined>(undefined), running = useRef(false);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    if (redirect && !journal.pending && !journal.blocked && !received && !leaving.current && !busy && !denied) {
      leaving.current = true;
      redirect.open();
    }
  }, [redirect, journal.pending, journal.blocked, received, busy, denied]);
  const same = (target: CrmMatterScope) => scope.objectType === target.objectType && scope.objectId === target.objectId;
  const page = useQuery({ queryKey: [...key, state, after, focus?.matterId], enabled: !denied && !redirect, gcTime: 0, retry: false,
    refetchOnWindowFocus: true, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const value = CrmMatterPageSchema.parse(focus
        ? await request(`${base}/records/${encodeURIComponent(focus.matterId)}`, { signal })
        : await request(base + "/query", { method: "post", data: { state, after, limit: 5 }, signal }));
      if (focus && (value.rows.length !== 1 || value.rows[0].id !== focus.matterId || value.next)
        || value.rows.some(row => !same(row.scope) || !focus && row.state !== state || row.ownerId !== userId))
        throw Error("Matter scope changed");
      return value;
    } });
  const history = useQuery({ queryKey: [...key, "history", selected, before, pinned], enabled: Boolean(selected && page.isSuccess && !denied),
    retry: false, gcTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const result = CrmMatterHistorySchema.parse(await request(`${base}/records/${encodeURIComponent(selected!)}/history`,
        { method: "post", data: { before, limit: pinned ? 1 : 5 }, signal, retryAuthentication: false }));
      if (result.entries.some(row => row.matter.id !== selected)
        || pinned && (result.entries.length !== 1 || result.entries[0].matter.revision !== pinned)) throw Error("Matter history mismatch");
      return result;
    } });
  function forget() {
    revoked.current = true;
    setReadGeneration(value => value + 1);
    setDenied(true); setReceived(undefined); select(); setEdit(undefined); setIssue(undefined); setOriginalId("");
    client.removeQueries({ queryKey: key });
  }
  useLayoutEffect(() => {
    if (!denied && !redirect && (accessLost(page.error) || accessLost(history.error))) forget();
  }, [page.error, history.error]);
  const lock = async (work: () => Promise<void>) => {
    if (running.current) return;
    setIssue(undefined); setBusy(true); running.current = true;
    try {
      if (!navigator.locks) throw Error("Locks unavailable");
      await navigator.locks.request(journalKey, { ifAvailable: true }, async grant => {
        if (!grant || !live.current) throw Error("Operation unavailable");
        await work();
      });
    } catch {
      if (live.current) {
        const saved = reload();
        if (saved.pending) setEdit(undefined);
        setIssue(saved.pending ? t("结果仍待核对，请只查原操作。", "Still unconfirmed. Check the original operation only.")
          : t("无法锁定或保存操作号，请检查浏览器存储和其他窗口。", "Check local storage and other windows before proceeding."));
      }
    } finally { running.current = false; if (live.current) setBusy(false); }
  };
  function confirm(receipt: CrmMatterReceipt, id: string, pending: boolean, destination?: CrmMatterDestination) {
    const moved = new Set(destination?.matterIds);
    if (receipt.operationId !== id || receipt.scope.objectType !== scope.objectType
      || !same(receipt.scope) && !(scope.objectType === "customer" && destination?.customerId === scope.objectId)
      || destination && (moved.size !== destination.matterIds.length || destination.matterIds.some(item => !receipt.results.some(row => row.id === item))
        || scope.objectType === "customer" && moved.size !== receipt.results.length)
      || redirect && destination?.customerId !== redirect.customerId) throw Error("Original operation mismatch");
    if (!live.current || revoked.current) return;
    setReceived({ ...receipt, destination }); setEdit(undefined); setAfter(undefined);
    const result = receipt.results.find(row => !moved.has(row.id) || destination?.customerId === scope.objectId && scope.objectType === "customer");
    select(result?.id, result?.revision);
    if (pending) clear({ operationId: id });
    setStale(false);
    void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ queryKey: [...queryKey, "promise-inbox"] });
  }
  const reconcile = (id: string) => lock(async () => {
    const saved = reload(), operationId = CrmIdSchema.safeParse(id.trim());
    if (!operationId.success || saved.pending && saved.pending.operationId !== id) {
      setIssue(t("请使用原操作编号。", "Enter the original operation ID.")); return;
    }
    try {
      const result = CrmMatterLookupSchema.parse(await request(`${base}/operations/${encodeURIComponent(operationId.data)}`, { retryAuthentication: false }));
      if (!live.current || revoked.current) return;
      if (result.status === "recorded") confirm(result.receipt, operationId.data, Boolean(saved.pending), result.destination);
      else setIssue(t("尚未核到原收据，请保留编号交由负责人核对，勿重复提交。", "No receipt yet. Keep the ID for manual review. Do not resubmit."));
    } catch (error) {
      if (live.current) {
        if (accessLost(error)) forget();
        else setIssue(t("原收据读取未完成，请重试查询。", "Could not read the receipt. Retry the lookup."));
      }
    }
  });
  useEffect(() => {
    const id = journal.pending?.operationId;
    if (!id) { inspecting.current = undefined; return; }
    // 另一窗口留下的原操作不可静默覆盖本窗口正在编辑的内容。
    if (inspecting.current !== id && !busy && !denied && !edit) { inspecting.current = id; void reconcile(id); }
  }, [journal.pending?.operationId, busy, denied, edit]);
  const ready = !busy && !journal.blocked && !journal.pending && !denied && !page.isFetching && page.isSuccess;
  const currentRevision = page.data?.rows[0]?.revision;
  const changed = focus && currentRevision && currentRevision !== reviewed;
  const canEdit = writable && ready && !page.data?.archived && !stale && !changed;
  const commitmentsAvailable = Boolean(host.binding && isCoreVersionSupported(host.binding.dataVersion,
    { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_FULFILLMENT_DATA_VERSION }));
  const waitingDispositionsAvailable = Boolean(host.binding && isCoreVersionSupported(host.binding.dataVersion,
    { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_WAITING_DATA_VERSION }));
  const replyConfirmationsAvailable = Boolean(host.binding && isCoreVersionSupported(host.binding.dataVersion,
    { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_REPLY_CONFIRMATION_DATA_VERSION }));
  const save = async (command: MatterCommand) => {
    let confirmed = false;
    await lock(async () => {
      const saved = reload();
      if (!edit || !canEdit || saved.blocked || saved.pending || !live.current) return;
      const target = edit.action === "create" ? undefined : edit.row;
      if (edit.parent !== page.data?.parentRevision || target && !page.data.rows.some(row => row.id === target.id && row.revision === target.revision)) {
        setStale(true); setIssue(t("原资料已变化，请返回核对最新版本。", "Review the latest revision before continuing.")); return;
      }
      const { operationId } = command;
      retain({ operationId });
      const check = reload();
      if (check.blocked || check.pending?.operationId !== operationId) throw Error("No durable reference");
      setReceived(undefined);
      try {
        const path = target ? `${base}/records/${encodeURIComponent(target.id)}/change` : base;
        const receipt = CrmMatterReceiptSchema.parse(await request(path, { method: "post", data: command, retryAuthentication: false }));
        const transfer = "action" in command && command.action === "request_transfer" ? command : undefined;
        if (receipt.action !== ("action" in command ? command.action : "created") || (target ? receipt.results.length !== (transfer ? 2 : 1) || receipt.results[0].id !== target.id
          || receipt.results[0].revision !== target.revision + 1 : !("items" in command) || command.items.length !== receipt.results.length)
          || transfer && (receipt.results[1].id !== transfer.targetMatterId || receipt.results[1].revision !== transfer.expectedTargetRevision + 1
            || receipt.continuation?.source.requestId !== transfer.requestId || receipt.continuation?.target.expectedRevision !== transfer.expectedTargetRevision))
          throw Error("Result mismatch");
        if ("action" in command && command.action === "reply_confirmation" && command.replyRevision !== undefined) {
          const proof = receipt.replyConfirmation;
          if (!proof || proof.expectedRevision !== command.expectedRevision || proof.replyId !== command.replyId
            || proof.replyRevision !== command.replyRevision || proof.recipient !== command.replyRecipient || proof.by !== userId
            || proof.at !== command.at || proof.evidence !== command.evidence || JSON.stringify(proof.activity) !== JSON.stringify(command.activity))
            throw Error("Original reply confirmation result mismatch");
        }
        if ("action" in command && command.action === "settle") {
          const result = receipt.settlement, chosen = command.fulfillment, proof = result?.fulfillment;
          if (!result || result.expectedRevision !== command.expectedRevision || result.outcome !== command.outcome
            || chosen && (!proof || proof.kind !== chosen.kind
              || chosen.kind === "progress" && proof.kind === "progress" && (proof.replyId !== chosen.replyId || proof.revision !== chosen.revision)
              || chosen.kind === "delivery" && proof.kind === "delivery" && (proof.requestId !== chosen.requestId
                || proof.expectedSourceRevision !== chosen.expectedSourceRevision || JSON.stringify(proof.expectedResult) !== JSON.stringify(chosen.expectedResult))))
            throw Error("Commitment result mismatch");
        }
        if ("action" in command && command.action === "resolve" && (Boolean(command.taskReviews?.length) !== Boolean(receipt.closure)
          || receipt.closure && (receipt.closure.expectedRevision !== command.expectedRevision
            || JSON.stringify(receipt.closure.taskReviews) !== JSON.stringify(command.taskReviews)))) throw Error("Closure result mismatch");
        if ("action" in command && command.action === "waiting_release") {
          const proof = receipt.waitingDisposition;
          if (!proof || proof.expectedRevision !== command.expectedRevision || proof.by !== userId
            || JSON.stringify(CrmMatterWaitingInputSchema.parse({ target: proof.target, at: proof.at, reason: proof.reason, basis: proof.basis }))
              !== JSON.stringify(command.waiting)) throw Error("Wait disposition result mismatch");
        }
        if (waitingDispositionsAvailable && "action" in command && ["request_release", "request_result", "request_resume"].includes(command.action)
          && "requestId" in command) {
          const proof = receipt.requestFollowup;
          if (!proof || proof.expectedRevision !== command.expectedRevision || proof.requestId !== command.requestId
            || command.action === "request_resume" && proof.disposition !== null
            || command.action === "request_release" && (proof.disposition?.kind !== command.disposition
              || proof.disposition?.at !== command.at || proof.disposition?.activity?.id !== command.activity.id
              || proof.disposition?.activity?.revision !== command.activity.revision)
            || command.action === "request_result" && proof.disposition?.resultSource?.revision !== command.expectedSourceRevision)
            throw Error("Request follow-up result mismatch");
        }
        confirm(receipt, operationId, true);
        confirmed = live.current && !revoked.current;
      } catch (error) {
        if (!live.current) return;
        const reason = refusal(error);
        if (!reason) {
          if (accessLost(error)) { forget(); return; }
          throw error;
        }
        clear({ operationId });
        if (reason === "access") { forget(); return; }
        if (reason === "stale") {
          setStale(true); setIssue(businessRefusalMessage(error) ?? t("原版本已变化，请关闭后重新读取并核对。", "Version changed. Close and reload to review."));
        } else setIssue(businessRefusalMessage(error) ?? t("未保存，请核对实际发生时间、承诺状态和各项依据。", "Not saved. Check event times, commitment status and evidence."));
      }
    });
    // 公共动作按钮只在核到原收据后完成。锁失败、确定拒绝及结果待核都保留各自的页面提示。
    if (!confirmed) throw Error("Matter receipt not confirmed");
  };
  const data = page.isSuccess && !denied ? page.data : undefined;
  const refresh = async () => {
    revoked.current = false;
    setIssue(undefined); setDenied(false); setStale(false); select();
    if (!redirect) await page.refetch();
    else inspecting.current = undefined;
  };
  const summary = data?.summary;
  const originalPage = (target: CrmMatterScope, id: string, revision: number) => {
    const location = crmMatterLocation(target, id, revision), page = host.pages.get(corePageKey(CRM_CORE_ID, location.pageId));
    return page && host.canAccess(CRM_CORE_ID, page.definition.permissions) ? location : undefined;
  };
  const openOriginal = (target: CrmMatterScope, id: string, revision: number) => {
    const location = originalPage(target, id, revision);
    if (location) host.navigate(resolveCorePageLocation(host.pages, location));
  };
  return <section className="crm-uxd-card" aria-label={t("事项与承诺", "Requests and commitments")}>
    <div className="crm-uxd-row-actions"><h3 className="crm-uxd-card-title">{t("事项与承诺", "Requests and commitments")}</h3>
      <Button disabled={busy || page.isFetching} onClick={() => void refresh()}>{t("重新读取", "Reload")}</Button>
      {redirect && <Button disabled={busy} onClick={redirect.open}>{t("进入主客户", "Open retained customer")}</Button>}
      {!focus && canEdit && <Button type="primary" onClick={() => { setIssue(undefined); setEdit({ action: "create", parent: data!.parentRevision }); }}>{label(t, actions.create)}</Button>}
    </div>
    {denied ? <Alert type="warning" title={t("无权查看或主关联已变化，请核对当前身份。", "Access or ownership changed. Check your account.")} />
      : page.isError ? <Alert type="warning" title={t("事项读取未完成，请核对权限或数据版本后重试。", "Check access and data version, then retry.")} />
      : page.isFetching && <p role="status">{t("正在读取事项…", "Loading requests…")}</p>}
    {journal.blocked && <Alert type="error" title={t("无法读取本机操作号，已暂停写入。", "Local operation storage unavailable. Writes paused.")} />}
    {journal.pending && <Alert type="warning" title={t("原操作待核，请勿重提", "Unconfirmed operation. Do not resubmit.")} description={journal.pending.operationId}
      action={<Button disabled={busy || denied} onClick={() => void reconcile(journal.pending!.operationId)}>{t("核对原操作", "Check receipt")}</Button>} />}
    {received && !denied && <Alert type="success" title={t("已核到原收据", "Original receipt confirmed")} description={<>
      <p>{received.operationId} · {label(t, versionNames[received.action])} · {received.at}</p>
      {received.replyConfirmation && <MatterReplyConfirmationRecord record={received.replyConfirmation} scope={scope} />}
      {received.action === "reply_confirmation" && !received.replyConfirmation && <p>{t("历史收据缺少逐条答复确认依据，请按原事项修订核对，不推断其他答复已确认。", "This historical receipt has no individual reply confirmation evidence. Review its original matter revision. Other replies remain separate.")}</p>}
      {received.waitingDisposition && <MatterWaitingDecision decision={received.waitingDisposition} scope={scope} />}
      {received.requestFollowup && <MatterRequestDecision decision={received.requestFollowup} scope={scope} />}
      {received.outstanding && <>
        <p>{t("同次处置后仍在等待", "Outstanding waits recorded in this operation")} · {received.outstanding.waitingFor.length
          ? received.outstanding.waitingFor.map(value => label(t, waitingNames[value])).join(" · ") : t("未登记类别等待", "No category waits recorded")}
          {received.outstanding.blocker && " · " + t("原阻碍说明仍在", "Blocker note retained")}</p>
        {received.outstanding.pendingRequestIds.map(id => <p key={id}>{t("仍需追办的原请求", "Original request still requiring follow-up")} · {id}</p>)}
        <p>{t("这份收据保留当时分项结果，其他承诺与期限不变，当前状态须回原事项重读。", "This receipt retains the decisions recorded at that time. Other commitments and deadlines remain unchanged. Reopen the matter for its current state.")}</p>
      </>}
      {["request_release", "request_result", "request_resume"].includes(received.action) && !received.requestFollowup
        && <p>{t("历史收据未包含分项依据，按原事项修订回查，不推断其他等待已解除。", "This historical receipt has no itemized evidence. Read its original matter revision. Other waits are not inferred to be released.")}</p>}
      {received.action === "resolve" && <>
        {received.closure ? received.closure.taskReviews.map(review => <p key={[review.task.scope.objectType, review.task.scope.objectId, review.task.id].join(":")}>
          {t("同次结案核实", "Verified in this closure")} · {review.task.id} · v{review.observed.source.revision} · {review.observed.state}
          {" · "}{review.observed.assigneeId} · {review.disposition === "independent" ? t("保留原待办独立办理", "Task continues separately") : t("已核原处置", "Task disposition reviewed")}
          {review.observed.receiving && <> · {review.observed.receiving.source.id} · v{review.observed.receiving.source.revision} · {review.observed.receiving.state}</>}
          {" · "}{review.reason}</p>) : <p>{t("原收据未包含逐条待办依据，按原修订核对，不推断各条均已完成。", "This receipt has no per-task evidence. Check the recorded revision. Task completion is not inferred.")}</p>}
      </>}
      {received.action === "settle" && <p>{received.settlement
        ? received.settlement.fulfillment ? label(t, commitmentKinds[received.settlement.fulfillment.kind]) + " · " + received.settlement.fulfillment.at
          : label(t, outcomeNames[received.settlement.outcome])
        : t("历史收据未包含履约核对依据，不据此推断已交付。", "The historical receipt has no fulfillment evidence. Delivery remains unconfirmed.")}</p>}
      {received.results.map(result => {
        const target = received.destination;
        const mapped = Boolean(target?.matterIds.includes(result.id));
        const current = mapped && target ? { objectType: "customer" as const, objectId: target.customerId } : scope;
        return <div className="crm-uxd-row-actions" key={result.id}>
          <Button disabled={busy || !originalPage(current, result.id, result.revision)} onClick={() => openOriginal(current, result.id, result.revision)}>
            {t("打开原事项", "Open original request")} · {result.id} · v{result.revision}</Button>
          {current.objectType === scope.objectType && current.objectId === scope.objectId && <Button disabled={!data || busy}
            onClick={() => select(result.id, result.revision)}>{t("查看当时修订", "View recorded revision")}</Button>}
        </div>;
      })}
    </>} />}
    {issue && !edit && <Alert type="warning" title={issue} />}
    {data && summary && <>
      <p aria-live="polite">{t("未结", "Open")} {summary.openCount} · {t("到期检查", "Checks due")} {summary.checksDue} · {t("待答复", "Pending replies")} {summary.promiseCount} · {t("超期答复", "Overdue replies")} {summary.overduePromises}</p>
      {summary.nextPromise && <p>{t("最近承诺", "Next commitment")} · {summary.nextPromise.reply} · {matterTime(summary.nextPromise.dueAt, summary.nextPromise.timeZone)}</p>}
      {summary.marketingPauseCount !== undefined && summary.marketingPauseCount > 0 && <Alert type="warning"
        title={t("当前仍有营销暂停", "Marketing holds still active") + " · " + summary.marketingPauseCount}
        description={t("含已结事项。请逐项核对，解除其中一项不会恢复其他限制或重发消息。",
          "Includes resolved requests. Releasing one hold does not remove other restrictions or resend messages.")} />}
      {focus && changed && <Alert type="warning" title={t("原事项已变化，请先核对当前版本。", "The request changed. Review the latest version first.")}
        description={<div className="crm-uxd-row-actions"><span>v{reviewed} → v{currentRevision}</span>
          <Button disabled={!ready} onClick={() => select(focus.matterId, reviewed)}>{t("查看原修订", "Original revision")}</Button></div>}
        action={<Button disabled={!ready} onClick={() => setReviewed(currentRevision)}>{t("已核对当前版本", "Reviewed")}</Button>} />}
      {!focus && <div className="crm-uxd-row-actions">{(["open", "resolved"] as const).map(value => <Button key={value} disabled={busy} aria-pressed={state === value}
        type={state === value ? "primary" : "default"} onClick={() => { setState(value); setAfter(undefined); select(); }}>
        {value === "open" ? t("未结事项", "Open") : t("已解决", "Resolved")}</Button>)}</div>}
      {!data.rows.length && <p>{t("本页没有可见事项", "No visible requests on this page")}</p>}
      {data.rows.map(row => {
        const start = (action: Exclude<MatterEdit["action"], "create">) => <Button disabled={busy} onClick={() => {
          setIssue(undefined); setEdit({ action, row, parent: data.parentRevision }); }}>{label(t, actions[action])}</Button>;
        const pending = row.commitment && (!row.commitment.settlement
          || row.commitment.settlement.outcome === "fulfilled" && !row.commitment.settlement.fulfillment);
        return <article className="crm-followup-item" key={row.id}>
          <strong>{row.request} · v{row.revision} · {row.state === "open" ? t("未结", "Open") : t("已解决", "Resolved")}</strong>
          <span>{row.id} · {t("负责人", "Owner")} {row.ownerId === userId ? t("本人", "Me") : row.ownerId}</span>
          <Facts row={row} asOf={summary.asOf} t={t} current={scope} />
          <MatterReopening row={row} scope={scope} onAccessLost={forget}
            renderVersion={version => <Revision version={version} t={t} current={scope} onAccessLost={forget} />} />
          {row.crmTasks?.map(task => <MatterTaskLink key={task.scope.objectType + task.id} task={task} current={scope} />)}
          <div className="crm-uxd-row-actions"><Button onClick={() => select(selected === row.id ? undefined : row.id)}>{t("来源与历史", "Source and history")}</Button>
            {!focus && <Button disabled={busy || !originalPage(row.scope, row.id, row.revision)} onClick={() => openOriginal(row.scope, row.id, row.revision)}>
              {t("打开原事项", "Open original request")} · v{row.revision}</Button>}
            {canEdit && row.businessLinks?.some(link => !link.released) && start("business_unlink")}
            {canEdit && (row.marketingPause && !row.marketingPause.released ? start("release_marketing") : row.state === "open" && start("pause_marketing"))}
            {canEdit && (row.state === "resolved" ? start("reopen") : <>{start("progress")}{start("correct")}
              {(row.waitingFor?.length || row.blocker) && (waitingDispositionsAvailable ? start("waiting_release")
                : <span>{t("逐项解除等待的数据版本尚未准备，原等待仍保留。", "The data version for per-wait decisions is not ready. Original waits remain.")}</span>)}
              {start("business_link")}
              {start("reply")}{row.lastReply && (replyConfirmationsAvailable ? start("reply_confirmation")
                : <span>{t("逐条答复确认的数据版本尚未准备，原答复保持可核。", "The data version for individual reply confirmations is not ready. Original replies remain readable.")}</span>)}
              {start("request_link")}{row.requests?.some(item => !item.disposition) && <>{start("request_release")}{start("request_result")}</>}
              {row.requests?.some(item => !item.disposition) && host.binding && isCoreVersionSupported(host.binding.dataVersion,
                { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_CONTINUATION_DATA_VERSION }) && start("request_transfer")}
              {!row.requests?.some(item => !item.disposition) && row.requests?.some(item => item.disposition?.kind === "transferred" && !item.disposition.result) && start("request_result")}
              {row.requests?.some(item => item.disposition) && start("request_resume")}
              {pending ? <>{start("reschedule")}{commitmentsAvailable && start("settle")}</> : <>{commitmentsAvailable && start("promise")}
                {row.blocker || row.waitingFor?.length || row.requests?.some(crmMatterRequestPending) ? <span>{t("请先核对各项等待、必需原结果与阻碍，再登记解决依据。", "Review each outstanding request, required result and blocker before resolving.")}</span> : start("resolve")}</>}</>)}
          </div>
        </article>;
      })}
      <div className="crm-uxd-pager">{after && <Button onClick={() => { setAfter(undefined); select(); }}>{t("首页", "First")}</Button>}
        {data.next && <Button onClick={() => { setAfter(data.next); select(); }}>{t("下一页", "Next")}</Button>}</div>
      {selected && <section className="crm-uxd-stack">
        <div className="crm-uxd-row-actions"><strong>{t("事项历史", "History")} · {selected}</strong><Button onClick={() => select()}>{t("关闭", "Close")}</Button></div>
        {Boolean(before || pinned) && <Button onClick={() => select(selected)}>{t("最新修订", "Latest revision")}</Button>}
        {history.isError ? <Button onClick={() => void history.refetch()}>{t("未核到对应修订，重新读取", "Revision unavailable. Retry")}</Button>
          : !history.data || history.isFetching ? <p role="status">{t("读取中…", "Loading…")}</p> : <>
            {history.data.entries.slice(0, 1).map(({ matter: row }) => <p key={row.source.id}>{t("原沟通", "Source")} · {row.source.channel === "meeting" ? t("面谈", "Meeting")
              : row.source.channel === "call" ? t("电话", "Call") : row.source.channel === "communication" ? t("沟通", "Communication") : t("消息", "Message")}
              {" · "}{row.source.recordedBy} · {row.source.id} · {matterTime(row.source.occurredAt, row.timeZone)} · {row.source.words}</p>)}
            {history.data.entries.map(version => <Revision key={version.matter.revision} version={version} t={t} current={scope} onAccessLost={forget} />)}
            {history.data.next && <Button onClick={() => { setPinned(undefined); setBefore(history.data.next); }}>{t("更早的修订", "Earlier revisions")}</Button>}
          </>}
      </section>}
    </>}
    {!journal.pending && !denied && !redirect && <div className="crm-uxd-row-actions">
      <Input aria-label={t("本人原操作号", "My operation ID")} placeholder={t("本人原操作号", "My operation ID")} value={originalId} maxLength={36} disabled={busy} onChange={e => setOriginalId(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); if (!busy && originalId.trim()) void reconcile(originalId); } }} />
      <Button onClick={() => void reconcile(originalId)} disabled={busy || !originalId.trim()}>{t("按号查收据", "Find receipt")}</Button>
    </div>}
    {edit && !denied && <MatterEditor edit={edit} scope={scope} busy={busy} disabled={!canEdit} commitmentsAvailable={commitmentsAvailable}
      renderVersion={version => <Revision version={version} t={t} current={scope} onAccessLost={forget} />} onAccessLost={forget}
      issue={!busy && journal.pending ? t("另有操作待核。关闭编辑后按原编号核对。", "Another operation needs review. Close the editor to check it.") : issue}
      onClose={() => { setEdit(undefined); if (stale) void refresh(); }} onSubmit={save} />}
  </section>;
}
