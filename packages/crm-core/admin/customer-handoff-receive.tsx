/** 候选接手只提供最小责任。明确接手才改变管理归属，拒接及未知结果沿原号留责。 */
import { useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { resolveCorePageLocation, type CoreAdminContribution } from "@rental-os/core-contracts";
import { CorePage, UnsavedChangesGuard, useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Input } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmIdSchema, CrmHandoffPendingSchema, CrmHandoffReceiveSchema, CrmCustomerHandoffReceiptSchema,
  CrmCustomerHandoffReceiptLookupSchema, type CrmCustomerHandoffReceipt } from "@rental-os/crm-core/contracts";
import { HandoffGroups } from "./customer-handoff-groups";
import { useRecordOperation, type RecordOperation } from "./record-operation";
export function CrmHandoffReceivePage() {
  const host = useCorePageHost(), { tenant, user } = useAdminSession();
  const customer = CrmIdSchema.safeParse(host.params?.customerId), original = CrmIdSchema.safeParse(host.params?.requestId);
  if (!customer.success || !original.success || !tenant?.tenantId || !user?.id) return <CorePage><p>接手入口不可用。</p></CorePage>;
  return <Receive key={JSON.stringify([host.lifetimeKey, tenant.tenantId, user.id, customer.data, original.data])}
    customerId={customer.data} requestId={original.data} tenantId={tenant.tenantId} userId={user.id} />;
}
function Receive({ customerId, requestId, tenantId, userId }: { customerId: string; requestId: string; tenantId: string; userId: string }) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), client = useQueryClient(), { locale } = useLocale();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const base = "/customers/" + encodeURIComponent(customerId) + "/handoff";
  const journalKey = JSON.stringify(["core-operation", tenantId, userId, CRM_CORE_ID, "handoff-receive", customerId, requestId]);
  const { journal, reload, retain, clear } = useRecordOperation(journalKey);
  const [checkAt, setCheckAt] = useState(""), [reason, setReason] = useState(""), [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false), [confirmed, setConfirmed] = useState<CrmCustomerHandoffReceipt>();
  const active = useRef(false); useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const row = useQuery({ queryKey: [...queryKey, "handoff-receive", host.lifetimeKey, customerId, requestId], retry: false, gcTime: 0,
    enabled: !journal.pending && !journal.blocked && !confirmed, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const value = CrmHandoffPendingSchema.parse(await request(base + "/requests/" + encodeURIComponent(requestId), { signal, retryAuthentication: false }));
      if (value.id !== requestId || value.customerId !== customerId || value.initiatorId !== userId && value.recipientId !== userId) throw Error("Handoff mismatch");
      return value;
    } });
  const data = row.isSuccess && !row.isFetching ? row.data : undefined;
  const locked = busy || Boolean(journal.pending) || journal.blocked || Boolean(confirmed);
  const actionable = !locked && data?.state === "pending" && data.recipientId === userId
    && host.canAccess(CRM_CORE_ID, [{ resource: "customer", action: "update" }]);
  function navigate(pageId: string, params: Record<string, string> = {}) {
    const path = resolveCorePageLocation(host.pages, { coreId: CRM_CORE_ID, pageId, params });
    if (path) host.navigate(path);
  }
  async function finish(reference: RecordOperation, receipt: CrmCustomerHandoffReceipt) {
    if (receipt.customerId !== customerId || receipt.operationId !== reference.operationId || receipt.handoffRequestId !== requestId
      || !["handed_over", "declined"].includes(receipt.action)) throw Error("Handoff receipt mismatch");
    if (!active.current) return;
    clear(reference); setConfirmed(receipt); setReason(""); setCheckAt(""); await client.invalidateQueries({ queryKey });
  }
  async function run(work: () => Promise<void>) {
    if (busy || !active.current) return;
    setBusy(true); setFailure(false);
    try {
      if (!navigator.locks) throw Error("Operation lock unavailable");
      await navigator.locks.request(journalKey, { ifAvailable: true }, async lock => { if (!lock || !active.current) throw Error("Operation busy"); await work(); });
    } catch { if (active.current) setFailure(true); }
    finally { if (active.current) setBusy(false); }
  }
  async function decide(decision: "accept" | "decline") {
    await run(async () => {
      const old = reload(); if (!data || !actionable || old.pending || old.blocked) throw Error("Original unresolved");
      const reference = { operationId: crypto.randomUUID() };
      const command = CrmHandoffReceiveSchema.parse({ ...reference, requestId, expectedRevision: data.revision, decision,
        checkAt: new Date(checkAt).toISOString(), reason });
      retain(reference); if (reload().pending?.operationId !== reference.operationId || reload().blocked) throw Error("Original storage unavailable");
      try { await finish(reference, CrmCustomerHandoffReceiptSchema.parse(await request(base + "/receive", { method: "post", data: command, retryAuthentication: false }))); }
      catch (error) {
        const response = (error as { response?: { status?: number; data?: { code?: string } } })?.response;
        if ([400, 403, 404, 409].includes(response?.status ?? 0) && ["input_invalid", "denied", "not_found", "revision_conflict", "state_conflict"].includes(response?.data?.code ?? "")) {
          clear(reference); await row.refetch();
        }
        throw error;
      }
    });
  }
  async function reconcile() { await run(async () => {
    const reference = reload().pending; if (!reference) throw Error("Original missing");
    const value = CrmCustomerHandoffReceiptLookupSchema.parse(await request(base + "/requests/" + encodeURIComponent(requestId)
      + "/operations/" + encodeURIComponent(reference.operationId), { retryAuthentication: false }));
    if (value.status !== "recorded") throw Error("Original still unknown");
    await finish(reference, value.receipt);
  }); }
  return <CorePage summary={t("提议未改变原归属。先核期限和未结责任，明确接手后再按现权办理；拒接不清除原责任。", "A proposal does not change ownership. Review deadlines and responsibilities before accepting. Refusal retains the original responsibility.")}
    actions={[{ id: "inventory", kind: "navigate", label: t("返回待接手与盘点", "Handoff inventory"), to: { coreId: CRM_CORE_ID, pageId: "customer-handoff-inventory" } }]}>
    <UnsavedChangesGuard dirty={Boolean(reason || checkAt || journal.pending)} busy={busy} />
    {journal.blocked && <Alert type="error" title={t("本机原号存储不可用，办理暂停", "Original reference storage unavailable")} />}
    {journal.pending && <Alert type="warning" title={t("本次接手结果待核，只查原号", "Reconcile this original decision")} description={<>
      <p>{journal.pending.operationId}</p><Button disabled={busy} onClick={() => void reconcile()}>{t("核对原接手结果", "Check original result")}</Button></>} />}
    {failure && <Alert type="warning" title={t("本次未能核实，期限和责任保留；原号仍待核时不重发", "Could not verify. Deadlines and responsibilities remain. Unknown work is not resent")}
      action={!journal.pending && <Button onClick={() => void row.refetch()}>{t("重读原记录", "Reload original")}</Button>} />}
    {confirmed && <Alert type="success" title={confirmed.action === "declined" ? t("拒接已留据，原责任继续追办", "Refusal recorded. Original responsibility remains") : t("本次客户接手已记录，行业原结果继续核对", "Customer handoff recorded. Industry results remain separate")}
      description={<><p>{confirmed.operationId}</p>{confirmed.action === "handed_over" && <Button onClick={() => navigate("customer-detail", { customerId })}>{t("进入当前客户", "Open current customer")}</Button>}</>} />}
    {row.isFetching && <p role="status">{t("正在核对原责任…", "Checking responsibilities…")}</p>}
    {!journal.pending && !confirmed && row.isError && <Alert type="warning" title={t("当前接手记录不可读", "Handoff record unavailable")}
      action={<Button onClick={() => void row.refetch()}>{t("重新读取", "Retry")}</Button>} />}
    {data && !confirmed && <div className="crm-uxd-stack">
      <h2>{data.customerName}</h2><p>{data.id} · v{data.revision} · {data.state === "pending" ? t("待本人接手", "Awaiting acceptance") : data.state === "accepted" ? t("已接手", "Accepted") : data.state === "declined" ? t("已拒接，原责任保留", "Declined, original responsibility retained") : t("已被新提议替代", "Superseded by a newer proposal")}</p><p>{t("原发起人", "Initiator")} {data.initiatorId} · {data.reason}</p>
      {data.needsReview && <Alert type="warning" title={t("原资格或责任已变化，接受前须由现权发起人重新预览", "Authority or responsibilities changed. A fresh proposal is required before acceptance")} />}
      <HandoffGroups matters={data.matters} outreach={data.outreach} serviceHandoffRequired={data.serviceHandoffRequired} />
      {data.decision && <p>{data.decision.by} · {data.decision.at} · {data.decision.reason} · {t("登记的下次核对", "Recorded next check")} {data.decision.nextAt}</p>}
      {actionable && <>
        <p>{t("下次检查按当前设备时区提交，不改变原答复期限。", "Next check uses this device's time zone. Original reply deadlines remain.")}</p>
        <Input type="datetime-local" aria-label={t("下一次检查时间", "Next check time")} value={checkAt} onChange={event => setCheckAt(event.target.value)} />
        <Input aria-label={t("接手下一步或拒接依据", "Next step or refusal reason")} value={reason} maxLength={240} onChange={event => setReason(event.target.value)} />
        <div className="crm-uxd-toolbar"><Button disabled={data.needsReview || !checkAt || !reason.trim()} onClick={() => void decide("accept")}>{t("确认接手并保留原期限", "Accept and retain deadlines")}</Button>
          <Button disabled={!checkAt || !reason.trim()} onClick={() => void decide("decline")}>{t("拒接并保留原责任", "Decline and retain responsibility")}</Button></div>
      </>}
    </div>}
  </CorePage>;
}
export function crmHandoffReceivePages(): CoreAdminContribution<ComponentType>["pages"] {
  return [{ id: "customer-handoff-receive", path: "/customers/:customerId/handoff/requests/:requestId", title: { default: "核对原客户接手", translations: { "en-US": "Review customer handoff" } },
    permissions: [{ resource: "customer", action: "read" }], component: CrmHandoffReceivePage }];
}
