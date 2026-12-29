/** 选择已发生的销售活动或按需核对原件。事项仅保存引用，正文始终从活动端按当前权限读取。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmManualActivityPageSchema, CrmManualActivityHistorySchema,
  type CrmManualActivity, type CrmManualActivityQuery, type CrmMatterActivity, type CrmMatterScope } from "@rental-os/crm-core/contracts";

export type ActivityChoice = Pick<CrmManualActivity, "id" | "revision" | "occurredAt" | "kind">;

function useActivity(scope: CrmMatterScope) {
  const { request, queryKey } = useCoreRequest(), { tenant, user } = useAdminSession(), host = useCorePageHost(), { locale } = useLocale();
  return { request, locale, t: (cn: string, en: string) => locale === "en-US" ? en : cn,
    allowed: Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID,
      [{ resource: scope.objectType, action: "read" }, { resource: "activity", action: "read" }])),
    key: [...queryKey, "matter-activity", host.lifetimeKey, tenant?.tenantId, user?.id, scope],
    base: `/activities/manual/${scope.objectType}/${encodeURIComponent(scope.objectId)}`,
    matches: (row: CrmManualActivity) => row.scope.objectType === scope.objectType && row.scope.objectId === scope.objectId };
}

export function MatterActivityChoice({ scope, value, disabled, onChange }: {
  scope: CrmMatterScope; value?: ActivityChoice; disabled: boolean; onChange(value?: ActivityChoice): void;
}) {
  const { request, locale, t, allowed, key, base, matches } = useActivity(scope);
  const [open, setOpen] = useState(false), [before, setBefore] = useState<CrmManualActivityQuery["before"]>();
  const result = useQuery({ queryKey: [...key, "choices", before], enabled: open && allowed, retry: false, gcTime: 0,
    meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const page = CrmManualActivityPageSchema.parse(await request(base + "/query", { method: "post", signal,
        data: { before, limit: 5, includeArchived: false, includeRevoked: false }, retryAuthentication: false }));
      if (page.rows.some(row => !matches(row) || row.revoked)) throw Error("Activity unavailable");
      return page;
    } });
  const pick = (next?: ActivityChoice) => { setOpen(false); setBefore(undefined); onChange(next); };
  const page = allowed && open && result.isSuccess && !result.isFetching ? result.data : undefined;
  const describe = (row: ActivityChoice) => [row.kind === "meeting" ? t("面谈", "Meeting") : row.kind === "call" ? t("电话", "Call") : t("沟通", "Communication"),
    new Date(row.occurredAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "long" }), "v" + row.revision].join(" · ");
  if (!allowed && !value) return null;
  return <div className="crm-uxd-stack">
    <div className="crm-uxd-row-actions">
      {allowed && <Button disabled={disabled} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? t("收起活动", "Hide activities") : t("引用已有销售活动", "Link existing activity")}</Button>}
      {value && <><span>{allowed ? describe(value) : t("活动读取权限已变化", "Activity access changed")}</span>
        <Button disabled={disabled} onClick={() => pick()}>{t("取消活动引用", "Unlink activity")}</Button></>}
    </div>
    {open && allowed && <>
      <p>{t("引用将采用该次沟通的实际时间。请另填客户原话或答复依据。", "Use the event time and enter the customer's words or reply evidence separately.")}</p>
      {result.isFetching && <p role="status">{t("正在读取活动…", "Loading activities…")}</p>}
      {result.isError && <Alert type="warning" title={t("当前无法读取销售活动", "Activities unavailable")}
        action={<Button disabled={disabled} onClick={() => void result.refetch()}>{t("重试", "Retry")}</Button>} />}
      {page && <>
        {!page.rows.length && <p>{t("本页没有可引用的活动", "No activities on this page")}</p>}
        {page.rows.map(row => <div key={row.id} className="crm-followup-item">
          <strong>{describe(row)}</strong><p>{row.summary}</p>
          <div><Button disabled={disabled} onClick={() => pick({ id: row.id, revision: row.revision, kind: row.kind, occurredAt: row.occurredAt })}>
            {t("引用该次活动", "Link activity")}</Button></div>
        </div>)}
        <div className="crm-uxd-pager">
          {before && <Button disabled={disabled} onClick={() => setBefore(undefined)}>{t("首页", "First")}</Button>}
          {page.next && <Button disabled={disabled} onClick={() => setBefore(page.next)}>{t("下一页", "Next")}</Button>}
        </div>
      </>}
    </>}
  </div>;
}

export function MatterActivityEvidence({ reference, current }: { reference: CrmMatterActivity; current: CrmMatterScope }) {
  // 客户合并保留活动编号。线索的历史活动仍须沿线索权限读取。
  const scope = reference.scope.objectType === "lead" ? reference.scope : current;
  const { request, t, allowed, key, base, matches } = useActivity(scope);
  const [open, setOpen] = useState(false);
  const [inspectOriginal, setInspectOriginal] = useState(false);
  const result = useQuery({ queryKey: [...key, "evidence", reference], enabled: open && allowed, gcTime: 0, retry: false,
    staleTime: 0,
    meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const data = await request(`${base}/records/${encodeURIComponent(reference.id)}/history`,
        { method: "post", data: { limit: 1 }, signal, retryAuthentication: false });
      const { entries } = CrmManualActivityHistorySchema.parse(data), row = entries[0]?.activity;
      if (entries.length !== 1 || !row || !matches(row) || row.id !== reference.id || row.revision < reference.revision)
        throw Error("Activity evidence mismatch");
      return { revision: row.revision, revoked: row.revoked, summary: !row.revoked ? row.summary : undefined };
    } });
  const row = open && allowed && result.isSuccess && !result.isFetching ? result.data : undefined;
  const original = useQuery({ queryKey: [...key, "referenced-evidence", reference],
    enabled: Boolean(row && inspectOriginal && row.revision > reference.revision), gcTime: 0, retry: false, staleTime: 0,
    meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      // 历史读口先核当前活动权限，再返回指定原版。客户合并只改变当前定位，引用时的主关联保持原样。
      if (reference.revision >= Number.MAX_SAFE_INTEGER) throw Error("Activity revision unavailable");
      const { entries } = CrmManualActivityHistorySchema.parse(await request(`${base}/records/${encodeURIComponent(reference.id)}/history`,
        { method: "post", data: { before: reference.revision + 1, limit: 1 }, signal, retryAuthentication: false }));
      const activity = entries[0]?.activity;
      if (entries.length !== 1 || !activity || activity.id !== reference.id || activity.revision !== reference.revision || activity.revoked
        || activity.scope.objectType !== reference.scope.objectType || activity.scope.objectId !== reference.scope.objectId)
        throw Error("Referenced activity mismatch");
      return activity.summary;
    } });
  if (!allowed) return <p>{t("当前无权核对原活动", "Activity unavailable")}</p>;
  return <div className="crm-uxd-stack">
    <div><Button aria-expanded={open} onClick={() => { setOpen(!open); setInspectOriginal(false); }}>
      {open ? t("收起原活动", "Hide activity") : t("核对原活动", "Check original activity")} · v{reference.revision}</Button></div>
    {open && result.isFetching && <p role="status">{t("正在核对…", "Checking…")}</p>}
    {open && (result.isError || inspectOriginal && original.isError) && <Alert type="warning" title={t("原活动暂不可核实", "Cannot verify this activity")}
      action={<Button onClick={() => void (result.isError ? result.refetch() : original.refetch())}>{t("重新核对", "Retry")}</Button>} />}
    {row && !(inspectOriginal && original.isError) && <>
      {(row.revoked || row.revision !== reference.revision) && <Alert type="warning" title={(row.revoked
        ? t("原活动已撤销，请重新核实依据", "Activity revoked. Verify the evidence again.")
        : t("活动已有新修订，请核对最新记录", "Activity changed. Review the current record.")) + " · v" + row.revision} />}
      {row.summary && <p>{t("核到的活动内容", "Activity as read")} · v{row.revision} · {row.summary}</p>}
      {row.revision > reference.revision && <>
        <div><Button aria-expanded={inspectOriginal} disabled={original.isFetching} onClick={() => setInspectOriginal(!inspectOriginal)}>
          {inspectOriginal ? t("收起引用时版本", "Hide referenced version") : t("查看引用时版本", "Read referenced version")} · v{reference.revision}</Button></div>
        {inspectOriginal && (original.isFetching ? <p role="status">{t("正在核对引用时版本…", "Checking referenced version…")}</p>
          : original.isSuccess && <><p>{t("引用时的活动内容", "Referenced activity")} · v{reference.revision} · {original.data}</p>
            <p>{t("该内容是历史依据，请同时核对上方活动变更。", "This is historical evidence. Review the activity changes above.")}</p></>)}
      </>}
    </>}
  </div>;
}
