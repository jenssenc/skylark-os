/** 客户与线索详情共用一个事项入口。身份变化即卸载，浏览器仅保留原操作号，读取失败不能推断未提交。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CorePage, useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Input } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmIdSchema, CrmRevisionSchema, CrmMatterHistorySchema, CrmMatterLookupSchema, CrmMatterPageSchema, CrmMatterReceiptSchema,
  type CrmMatter, type CrmMatterQuery, type CrmMatterReceipt, type CrmMatterScope, type CrmMatterVersion } from "@rental-os/crm-core/contracts";
import { useRecordOperation } from "./record-operation";
import { actions, MatterEditor, matterTime, outcomeNames, type MatterCommand, type MatterEdit } from "./customer-matter-editor";

type Labels = (...pair: readonly [string, string]) => string;
const label = (t: Labels, pair: readonly [string, string]) => t(pair[0], pair[1]);
const versionNames = { ...actions, created: actions.create, transferred: ["随客户交接", "Transferred"], converted: ["线索转化", "Converted"],
  merged: ["客户合并", "Merged"] } as const;
function refusal(error: unknown) {
  const result = (error as { response?: { status?: number; data?: { code?: string } } })?.response;
  const code = result?.data?.code;
  if (result?.status === 403 && code === "denied" || result?.status === 404 && code === "not_found") return "access";
  if (result?.status === 409 && code === "revision_conflict") return "stale";
  if (result?.status === 409 && code === "state_conflict" || result?.status === 400 && code === "input_invalid") return "invalid";
}
function Facts({ row, asOf, t }: { row: CrmMatter; asOf: string; t: Labels }) {
  const commitment = row.commitment, settlement = commitment?.settlement;
  return <>
    <p>{t("期望结果", "Expected")} · {row.expected}</p>
    {row.requestedBy && <p>{t("客户期望期限", "Requested by")} · {matterTime(row.requestedBy, row.timeZone)}</p>}
    {row.state === "open" && <p>{row.checkAt <= asOf ? t("已到检查时间", "Check due") : t("下次检查", "Next check")} · {matterTime(row.checkAt, row.timeZone)}</p>}
    {row.marketingPause && <>
      <p><strong>{row.marketingPause.released ? t("本项营销暂停已解除", "This hold was released") : t("本项已登记营销暂停", "Marketing hold recorded")}</strong>
        {" · "}{row.marketingPause.basis === "dispute" ? t("服务争议", "Service dispute") : t("影响范围待核", "Scope review")} · {row.marketingPause.reason}</p>
      <p>{row.marketingPause.by} · {matterTime(row.marketingPause.at, row.timeZone)}</p>
      {row.marketingPause.released && <p>{t("解除依据", "Release evidence")} · {row.marketingPause.released.evidence} · {row.marketingPause.released.by}
        {" · "}{matterTime(row.marketingPause.released.at, row.timeZone)}</p>}
    </>}
    {row.blocker && <p>{t("当前阻碍", "Blocker")} · {row.blocker}</p>}
    {row.reference && <p>{row.reference.kind === "task" ? t("原任务", "Task") : t("原单据", "Document")} · {row.reference.reference} v{row.reference.revision} · {t("仅记录引用", "Reference only")}</p>}
    {commitment ? <>
      <p><strong>{settlement ? label(t, outcomeNames[settlement.outcome]) : commitment.dueAt < asOf ? t("答复已超期", "Reply overdue") : t("我方承诺", "Our commitment")}</strong> · {commitment.reply}</p>
      <p>{t("约定答复", "Due")} · {matterTime(commitment.dueAt, commitment.timeZone)}</p>
      {(commitment.originalDueAt !== commitment.dueAt || commitment.timeZone !== commitment.originalTimeZone) && <p>{t("最初期限", "Original deadline")} · {matterTime(commitment.originalDueAt, commitment.originalTimeZone)}</p>}
      <p>{t("承诺人及依据", "Made by and evidence")} · {commitment.madeBy} · {commitment.evidence}</p>
      {settlement && <p>{matterTime(settlement.at, row.timeZone)} · {settlement.evidence}</p>}
    </> : <p>{t("客户请求，尚未登记我方承诺", "Customer request, no commitment recorded")}</p>}
    {row.resolution && <p>{t("解决依据", "Resolution")} · {row.resolution.evidence} · {matterTime(row.resolution.at, row.timeZone)}</p>}
  </>;
}
function Revision({ version, t }: { version: CrmMatterVersion; t: Labels }) {
  const { matter, action, actorId, at, reason, agreement } = version;
  return <article className="crm-followup-item">
    <strong>v{matter.revision} · {label(t, versionNames[action])} · {actorId}</strong>
    <time dateTime={at}>{matterTime(at, matter.timeZone)}</time>
    <p>{matter.request} · {t("负责人", "Owner")} {matter.ownerId}</p>
    {reason && <p>{reason}</p>}{agreement && <p>{t("客户同意依据", "Agreement")} · {agreement}</p>}
    <Facts row={matter} asOf={at} t={t} />
  </article>;
}

type Focus = { matterId: string; revision: number };
export function CrmCustomerMatterPage() {
  const host = useCorePageHost(), { locale } = useLocale();
  const customer = CrmIdSchema.safeParse(host.params?.customerId), matter = CrmIdSchema.safeParse(host.params?.matterId);
  const revision = CrmRevisionSchema.safeParse(Number(host.params?.revision));
  if (!customer.success || !matter.success || !revision.success || String(revision.data) !== host.params?.revision)
    return <CorePage><Alert type="warning" title={locale === "en-US" ? "Invalid request link" : "事项链接已失效"} /></CorePage>;
  return <CorePage actions={[{ id: "customer", kind: "navigate", label: locale === "en-US" ? "Customer details" : "返回客户资料",
    to: { coreId: CRM_CORE_ID, pageId: "customer-detail", params: { customerId: customer.data } } }]}>
    <CustomerMatters objectType="customer" objectId={customer.data} focus={{ matterId: matter.data, revision: revision.data }} />
  </CorePage>;
}

export function CustomerMatters({ objectType, objectId, readOnly = false, focus }: CrmMatterScope & { readOnly?: boolean; focus?: Focus }) {
  const { tenant, user } = useAdminSession(), host = useCorePageHost();
  if (!tenant?.tenantId || !user?.id || !host.canAccess(CRM_CORE_ID, [{ resource: objectType, action: "read" }])) return null;
  const journalKey = JSON.stringify(["core-operation", tenant.tenantId, user.id, CRM_CORE_ID, "matter", objectType, objectId]);
  const writable = !readOnly && host.canAccess(CRM_CORE_ID, [{ resource: objectType, action: "update" }]);
  return <MatterPanel key={JSON.stringify([host.lifetimeKey, journalKey, writable, focus])} focus={focus} scope={{ objectType, objectId }}
    userId={user.id} journalKey={journalKey} writable={writable} />;
}

function MatterPanel({ scope, userId, journalKey, writable, focus }: { scope: CrmMatterScope; focus?: Focus; userId: string; journalKey: string; writable: boolean }) {
  const { locale } = useLocale(), t: Labels = (...pair) => pair[locale === "en-US" ? 1 : 0];
  const { request, queryKey } = useCoreRequest(), client = useQueryClient(), { journal, reload, retain, clear } = useRecordOperation(journalKey);
  const key = [...queryKey, "matters", journalKey], base = `/${scope.objectType === "customer" ? "customers" : "leads"}/${encodeURIComponent(scope.objectId)}/matters`;
  const [state, setState] = useState<CrmMatter["state"]>("open"), [after, setAfter] = useState<CrmMatterQuery["after"]>();
  const [reviewed, setReviewed] = useState(focus?.revision);
  const [selected, setSelected] = useState<string>(), [before, setBefore] = useState<number>();
  const [edit, setEdit] = useState<MatterEdit>(), [busy, setBusy] = useState(false), [issue, setIssue] = useState<string>();
  const [received, setReceived] = useState<CrmMatterReceipt>(), [originalId, setOriginalId] = useState("");
  const [denied, setDenied] = useState(false), [stale, setStale] = useState(false);
  const live = useRef(false), inspecting = useRef<string | undefined>(undefined), running = useRef(false);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const same = (target: CrmMatterScope) => scope.objectType === target.objectType && scope.objectId === target.objectId;
  const page = useQuery({ queryKey: [...key, state, after, focus?.matterId], enabled: !denied, gcTime: 0, retry: false,
    refetchOnWindowFocus: true, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const value = CrmMatterPageSchema.parse(focus
        ? await request(`${base}/records/${encodeURIComponent(focus.matterId)}`, { signal })
        : await request(base + "/query", { method: "post", data: { state, after, limit: 5 }, signal }));
      if (focus && (value.rows.length !== 1 || value.rows[0].id !== focus.matterId || value.next)
        || value.rows.some(row => !same(row.scope) || !focus && row.state !== state || row.state === "open" && row.ownerId !== userId))
        throw Error("Matter scope changed");
      return value;
    } });
  const history = useQuery({ queryKey: [...key, "history", selected, before], enabled: Boolean(selected && page.isSuccess && !denied),
    retry: false, gcTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const result = CrmMatterHistorySchema.parse(await request(`${base}/records/${encodeURIComponent(selected!)}/history`,
        { method: "post", data: { before, limit: 5 }, signal }));
      if (result.entries.some(row => row.matter.id !== selected)) throw Error("Matter history mismatch");
      return result;
    } });
  function forget() {
    setDenied(true); setReceived(undefined); setSelected(undefined); setEdit(undefined); setIssue(undefined);
    client.removeQueries({ queryKey: key });
  }
  useLayoutEffect(() => {
    if (!denied && (refusal(page.error) === "access" || refusal(history.error) === "access")) forget();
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
  function confirm(receipt: CrmMatterReceipt, id: string, pending: boolean) {
    if (receipt.operationId !== id || !same(receipt.scope)) throw Error("Original operation mismatch");
    if (!live.current) return;
    setReceived(receipt); setEdit(undefined); setAfter(undefined); setBefore(undefined); setSelected(receipt.results[0].id);
    if (pending) clear({ operationId: id });
    setStale(false);
    void client.invalidateQueries({ queryKey: key });
  }
  const reconcile = (id: string) => lock(async () => {
    const saved = reload(), operationId = CrmIdSchema.safeParse(id.trim());
    if (!operationId.success || saved.pending && saved.pending.operationId !== id) {
      setIssue(t("请使用原操作编号。", "Enter the original operation ID.")); return;
    }
    try {
      const result = CrmMatterLookupSchema.parse(await request(`${base}/operations/${encodeURIComponent(operationId.data)}`, { retryAuthentication: false }));
      if (!live.current) return;
      if (result.status === "recorded") confirm(result.receipt, operationId.data, Boolean(saved.pending));
      else setIssue(t("尚未核到原收据，请保留编号交由负责人核对，勿重复提交。", "No receipt yet. Keep the ID for manual review. Do not resubmit."));
    } catch (error) {
      if (live.current) {
        if (refusal(error) === "access") forget();
        else setIssue(t("原收据读取未完成，请重试查询。", "Could not read the receipt. Retry the lookup."));
      }
    }
  });
  useEffect(() => {
    const id = journal.pending?.operationId;
    if (!id) { inspecting.current = undefined; return; }
    if (inspecting.current !== id && !busy && !denied) { inspecting.current = id; void reconcile(id); }
  }, [journal.pending?.operationId, busy, denied]);
  const ready = !busy && !journal.blocked && !journal.pending && !denied && !page.isFetching && page.isSuccess;
  const currentRevision = page.data?.rows[0]?.revision;
  const changed = focus && currentRevision && currentRevision !== reviewed;
  const canEdit = writable && ready && !page.data?.archived && !stale && !changed;
  const save = (command: MatterCommand) => lock(async () => {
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
      if (receipt.action !== ("action" in command ? command.action : "created") || (target ? receipt.results.length !== 1 || receipt.results[0].id !== target.id
        || receipt.results[0].revision !== target.revision + 1 : !("items" in command) || command.items.length !== receipt.results.length)) throw Error("Result mismatch");
      confirm(receipt, operationId, true);
    } catch (error) {
      if (!live.current) return;
      const reason = refusal(error);
      if (!reason) throw error;
      clear({ operationId });
      if (reason === "access") { forget(); return; }
      if (reason === "stale") {
        setStale(true); setIssue(t("原版本已变化，请关闭后重新读取并核对。", "Version changed. Close and reload to review."));
      } else setIssue(t("未保存，请核对实际发生时间、承诺状态和各项依据。", "Not saved. Check event times, commitment status and evidence."));
    }
  });
  const select = (id?: string) => { setSelected(id); setBefore(undefined); };
  const data = page.isSuccess && !denied ? page.data : undefined;
  const refresh = async () => {
    setIssue(undefined); setDenied(false); setStale(false); select();
    await page.refetch();
  };
  const summary = data?.summary;
  return <section className="crm-uxd-card" aria-label={t("事项与承诺", "Requests and commitments")}>
    <div className="crm-uxd-row-actions"><h3 className="crm-uxd-card-title">{t("事项与承诺", "Requests and commitments")}</h3>
      <Button disabled={busy || page.isFetching} onClick={() => void refresh()}>{t("重新读取", "Reload")}</Button>
      {!focus && canEdit && <Button type="primary" onClick={() => { setIssue(undefined); setEdit({ action: "create", parent: data!.parentRevision }); }}>{label(t, actions.create)}</Button>}
    </div>
    {denied ? <Alert type="warning" title={t("无权查看或主关联已变化，请核对当前身份。", "Access or ownership changed. Check your account.")} />
      : page.isError ? <Alert type="warning" title={t("事项读取未完成，请核对权限或数据版本后重试。", "Check access and data version, then retry.")} />
      : page.isFetching && <p role="status">{t("正在读取事项…", "Loading requests…")}</p>}
    {journal.blocked && <Alert type="error" title={t("无法读取本机操作号，已暂停写入。", "Local operation storage unavailable. Writes paused.")} />}
    {journal.pending && <Alert type="warning" title={t("原操作待核，请勿重提", "Unconfirmed operation. Do not resubmit.")} description={journal.pending.operationId}
      action={<Button disabled={busy} onClick={() => void reconcile(journal.pending!.operationId)}>{t("核对原操作", "Check receipt")}</Button>} />}
    {received && !denied && <Alert type="success" title={t("已核到原收据", "Original receipt confirmed")} description={<>
      <p>{received.operationId} · {label(t, versionNames[received.action])} · {received.at}</p>
      {received.results.map(result => <Button key={result.id} disabled={!data} onClick={() => select(result.id)}>{result.id} · v{result.revision}</Button>)}
    </>} />}
    {issue && !edit && <Alert type="warning" title={issue} />}
    {data && summary && <>
      <p aria-live="polite">{t("未结", "Open")} {summary.openCount} · {t("到期检查", "Checks due")} {summary.checksDue} · {t("待答复", "Pending replies")} {summary.promiseCount} · {t("超期答复", "Overdue replies")} {summary.overduePromises}</p>
      {summary.nextPromise && <p>{t("最近承诺", "Next commitment")} · {summary.nextPromise.reply} · {matterTime(summary.nextPromise.dueAt, summary.nextPromise.timeZone)}</p>}
      {focus && changed && <Alert type="warning" title={t("原事项已变化，请先核对当前版本。", "The request changed. Review the latest version first.")}
        description={`v${reviewed} → v${currentRevision}`} action={<Button disabled={!ready} onClick={() => setReviewed(currentRevision)}>{t("已核对当前版本", "Reviewed")}</Button>} />}
      {!focus && <div className="crm-uxd-row-actions">{(["open", "resolved"] as const).map(value => <Button key={value} disabled={busy} aria-pressed={state === value}
        type={state === value ? "primary" : "default"} onClick={() => { setState(value); setAfter(undefined); select(); }}>
        {value === "open" ? t("未结事项", "Open") : t("已解决", "Resolved")}</Button>)}</div>}
      {!data.rows.length && <p>{t("本页没有可见事项", "No visible requests on this page")}</p>}
      {data.rows.map(row => {
        const start = (action: Exclude<MatterEdit["action"], "create">) => <Button disabled={busy} onClick={() => {
          setIssue(undefined); setEdit({ action, row, parent: data.parentRevision }); }}>{label(t, actions[action])}</Button>;
        const pending = row.commitment && !row.commitment.settlement;
        return <article className="crm-followup-item" key={row.id}>
          <strong>{row.request} · v{row.revision} · {row.state === "open" ? t("未结", "Open") : t("已解决", "Resolved")}</strong>
          <span>{row.id} · {t("负责人", "Owner")} {row.ownerId === userId ? t("本人", "Me") : row.ownerId}</span>
          <Facts row={row} asOf={summary.asOf} t={t} />
          <div className="crm-uxd-row-actions"><Button onClick={() => select(selected === row.id ? undefined : row.id)}>{t("来源与历史", "Source and history")}</Button>
            {canEdit && (row.marketingPause && !row.marketingPause.released ? start("release_marketing") : row.state === "open" && start("pause_marketing"))}
            {canEdit && (row.state === "resolved" ? start("reopen") : <>{start("progress")}{start("correct")}
              {pending ? <>{start("reschedule")}{start("settle")}</> : <>{start("promise")}{start("resolve")}</>}</>)}
          </div>
        </article>;
      })}
      <div className="crm-uxd-pager">{after && <Button onClick={() => { setAfter(undefined); select(); }}>{t("首页", "First")}</Button>}
        {data.next && <Button onClick={() => { setAfter(data.next); select(); }}>{t("下一页", "Next")}</Button>}</div>
      {selected && <section className="crm-uxd-stack">
        <div className="crm-uxd-row-actions"><strong>{t("事项历史", "History")} · {selected}</strong><Button onClick={() => select()}>{t("关闭", "Close")}</Button></div>
        {history.isError ? <Button onClick={() => void history.refetch()}>{t("重读原事项历史", "Retry history")}</Button>
          : !history.data ? <p role="status">{t("读取中…", "Loading…")}</p> : <>
            {history.data.entries.slice(0, 1).map(({ matter: row }) => <p key={row.source.id}>{t("原沟通", "Source")} · {row.source.channel === "meeting" ? t("面谈", "Meeting") : row.source.channel === "call" ? t("电话", "Call") : t("消息", "Message")} · {row.source.recordedBy} · {row.source.id} · {matterTime(row.source.occurredAt, row.timeZone)} · {row.source.words}</p>)}
            {history.data.entries.map(version => <Revision key={version.matter.revision} version={version} t={t} />)}
            {before && <Button onClick={() => setBefore(undefined)}>{t("最新修订", "Latest revision")}</Button>}
            {history.data.next && <Button onClick={() => setBefore(history.data?.next)}>{t("更早的修订", "Earlier revisions")}</Button>}
          </>}
      </section>}
    </>}
    {!journal.pending && <div className="crm-uxd-row-actions">
      <Input aria-label={t("本人原操作号", "My operation ID")} placeholder={t("本人原操作号", "My operation ID")} value={originalId} maxLength={36} disabled={busy} onChange={e => setOriginalId(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); if (!busy && originalId.trim()) void reconcile(originalId); } }} />
      <Button onClick={() => void reconcile(originalId)} disabled={busy || !originalId.trim()}>{t("按号查收据", "Find receipt")}</Button>
    </div>}
    {edit && !denied && <MatterEditor edit={edit} busy={busy} issue={issue} disabled={!canEdit} onClose={() => { setEdit(undefined); if (stale) void refresh(); }} onSubmit={save} />}
  </section>;
}
