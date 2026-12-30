/** 从原事项历史选择实际答复，或核必需原请求的交付依据。读取失败与失权清空本次可提交选择。 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmMatterHistorySchema, CrmMatterReplyEvidenceSchema, CrmMatterRequestEvidenceSchema,
  type CrmMatter, type CrmMatterScope, type CrmMatterFulfillmentInput } from "@rental-os/crm-core/contracts";

export type MatterFulfillmentChoice = { input: CrmMatterFulfillmentInput; at: string };
export function MatterFulfillmentChoice({ row, scope, kind, disabled, onChange }: {
  row: CrmMatter; scope: CrmMatterScope; kind: "progress" | "delivery"; disabled: boolean;
  onChange(value: MatterFulfillmentChoice | undefined): void;
}) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), { tenant, user } = useAdminSession(), { locale } = useLocale();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const [before, setBefore] = useState<number>(), [selected, setSelected] = useState<{ id: string; revision: number }>();
  const allowed = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID, [{ resource: scope.objectType, action: "read" }]));
  const key = [...queryKey, "matter-fulfillment", host.lifetimeKey, tenant?.tenantId, user?.id, scope, row.id, row.revision, kind];
  const base = "/" + (scope.objectType === "customer" ? "customers" : "leads") + "/" + encodeURIComponent(scope.objectId)
    + "/matters/records/" + encodeURIComponent(row.id);
  const history = useQuery({ queryKey: [...key, "history", before], enabled: allowed && kind === "progress", retry: false,
    gcTime: 0, staleTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const value = CrmMatterHistorySchema.parse(await request(base + "/history", { method: "post", signal,
        data: { before, limit: 8 }, retryAuthentication: false }));
      if (value.entries.some(entry => entry.matter.id !== row.id || entry.matter.revision > row.revision)) throw Error("Reply history changed");
      return value;
    } });
  const checked = useQuery({ queryKey: [...key, "selected", selected], enabled: allowed && Boolean(selected), retry: false,
    gcTime: 0, staleTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }): Promise<MatterFulfillmentChoice | null> => {
      if (!selected) throw Error("Select original evidence");
      if (kind === "progress") {
        const value = CrmMatterReplyEvidenceSchema.parse(await request(base + "/reply-evidence", { method: "post", signal,
          data: { replyId: selected.id, revision: selected.revision }, retryAuthentication: false }));
        if (value.replyId !== selected.id || value.revision !== selected.revision) throw Error("Reply revision changed");
        return value.fulfillment ? { input: { kind, replyId: selected.id, revision: selected.revision }, at: value.fulfillment.at } : null;
      }
      const value = CrmMatterRequestEvidenceSchema.parse(await request(base + "/request-evidence", { method: "post", signal,
        data: { requestId: selected.id, revision: row.revision }, retryAuthentication: false }));
      if (value.requestId !== selected.id || value.revision !== row.revision) throw Error("Request revision changed");
      const source = value.observation;
      return source.status === "observed" && source.state === "answered" && source.delivery
        ? { input: { kind, requestId: selected.id, expectedSourceRevision: source.source.revision, expectedResult: source.delivery.source }, at: source.delivery.at } : null;
    } });
  const value = allowed && checked.isSuccess && !checked.isFetching ? checked.data : undefined;
  useEffect(() => { onChange(value ?? undefined); }, [value, onChange]);
  const choose = (id: string, revision: number) => { onChange(undefined); setSelected({ id, revision }); };
  const page = allowed && history.isSuccess && !history.isFetching ? history.data : undefined;
  const replies = [...new Map((page?.entries ?? []).flatMap(entry => entry.action === "reply" && entry.matter.lastReply
    ? [[entry.matter.lastReply.id, entry.matter.lastReply] as const] : [])).values()];
  if (!allowed) return <p>{t("当前无权核对原履约依据", "Original evidence unavailable")}</p>;
  return <section className="crm-uxd-stack" aria-label={t("选择履约原依据", "Select original fulfillment evidence")}>
    {kind === "progress" && <>
      <p>{t("选择已经登记的实际答复。原沟通或原消息送达会按现权和原修订重核。", "Select a recorded reply. Original communication or delivery is checked again under current access.")}</p>
      {history.isFetching && <p role="status">{t("正在读取原答复…", "Loading recorded replies…")}</p>}
      {history.isError && <Alert type="warning" title={t("原答复读取未完成", "Replies could not be read")}
        action={<Button disabled={disabled} onClick={() => void history.refetch()}>{t("重试", "Retry")}</Button>} />}
      {page && !replies.length && <p>{t("本页没有已登记答复，可翻页核对或先返回登记实际答复。", "No recorded replies on this page. Check another page or record the actual reply first.")}</p>}
      {replies.map(reply => <div className="crm-followup-item" key={reply.id}>
        <strong>{reply.recipient} · v{reply.revision}</strong><p>{reply.at} · {reply.summary}</p>
        <Button disabled={disabled || checked.isFetching} onClick={() => choose(reply.id, reply.revision)}>{t("核对这条实际答复", "Verify this reply")}</Button>
      </div>)}
      <div className="crm-uxd-pager">
        {before && <Button disabled={disabled} onClick={() => setBefore(undefined)}>{t("首页", "First")}</Button>}
        {page?.next && <Button disabled={disabled} onClick={() => setBefore(page.next)}>{t("下一页", "Next")}</Button>}
      </div>
    </>}
    {kind === "delivery" && <>
      <p>{t("选择本事项必须取得结果的原请求。只有原参加者明确提供的业务交付依据可用于履约。", "Select a required original request. Fulfillment requires explicit delivery evidence from its authorized participant.")}</p>
      {(row.requests ?? []).filter(item => item.requiredResult && item.disposition?.kind !== "withdrawn").map(item =>
        <div className="crm-followup-item" key={item.id}><p>{item.question} · {item.source.objectId}</p>
          <Button disabled={disabled || checked.isFetching} onClick={() => choose(item.id, row.revision)}>{t("核对原交付结果", "Verify original delivery")}</Button></div>)}
      {!row.requests?.some(item => item.requiredResult && item.disposition?.kind !== "withdrawn") && <p>{t("尚未关联必需原结果，保留承诺待核。", "No required original result is linked. Keep the commitment unconfirmed.")}</p>}
    </>}
    {checked.isFetching && <p role="status">{t("正在按现权核对原依据…", "Verifying original evidence…")}</p>}
    {(checked.isError || value === null) && <Alert type="warning" title={t("尚未核到相应履约依据，保留原承诺和追办", "Evidence remains unconfirmed. The commitment and follow-up remain open.")}
      action={<Button disabled={disabled} onClick={() => void checked.refetch()}>{t("重新核对原记录", "Check original record again")}</Button>} />}
    {value && <p role="status">{t("已选原依据，提交时仍会重核", "Original evidence selected and checked again on submit")} · {selected?.id} · {value.at}</p>}
  </section>;
}
