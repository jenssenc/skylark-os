/** 事项只保存本人待办的定位与修订。按需读取候选，排期和处置均交原待办页重新核权。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmCustomerTaskPageSchema, CrmLeadTaskPageSchema,
  type CrmMatterScope, type CrmMatterTask } from "@rental-os/crm-core/contracts";

export function MatterTaskChoice({ scope, value, disabled, onChange }: {
  scope: CrmMatterScope; value?: CrmMatterTask; disabled: boolean; onChange(value?: CrmMatterTask): void;
}) {
  const host = useCorePageHost(), { locale } = useLocale(), { user, tenant } = useAdminSession();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const [open, setOpen] = useState(false), [after, setAfter] = useState<{ dueAt: string; id: string }>();
  const { request, queryKey } = useCoreRequest(), customer = scope.objectType === "customer";
  const permitted = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID,
    [{ resource: scope.objectType, action: "read" }, { resource: "task", action: "read" }]));
  const query = useQuery({ queryKey: [...queryKey, "matter-task-choice", host.lifetimeKey, tenant?.tenantId, user?.id, scope, after],
    enabled: open && permitted, retry: false, gcTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const result = await request(`/${customer ? "customers" : "leads"}/${encodeURIComponent(scope.objectId)}/tasks/query`,
        { method: "post", data: { state: "pending", after, limit: 5 }, signal, retryAuthentication: false });
      const page = customer ? CrmCustomerTaskPageSchema.parse(result) : CrmLeadTaskPageSchema.parse(result);
      if (page.rows.some(row => row.state !== "pending" || row.assigneeId !== user?.id
        || ("customerId" in row ? !customer || row.customerId !== scope.objectId : customer || row.leadId !== scope.objectId)))
        throw Error("Task scope mismatch");
      return page;
    } });
  const choose = (next?: CrmMatterTask) => { setOpen(false); setAfter(undefined); onChange(next); };
  const page = query.isSuccess && !query.isFetching ? query.data : undefined;
  if (!permitted && !value) return null;
  return <div className="crm-uxd-stack">
    <div className="crm-uxd-row-actions">
      {permitted && <Button disabled={disabled} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? t("收起待办", "Close tasks") : t("选择本人待办", "Choose my task")}</Button>}
      {value && <>{permitted && <span>{value.id} · v{value.revision}</span>}
        <Button disabled={disabled} onClick={() => choose()}>{t("取消本次引用", "Clear selection")}</Button></>}
    </div>
    {permitted && open && <>
      <p>{t("这里只关联原待办。调整提醒请到待办办理，承诺改约须另核客户同意依据。",
        "Only link an existing task. Change reminders on the task and record agreed deadlines separately.")}</p>
      {query.isFetching && <p role="status">{t("正在读取本人待办…", "Loading my tasks…")}</p>}
      {query.isError && <Alert type="warning" title={t("未能核对本人待办", "Could not verify tasks")}
        action={<Button disabled={disabled} onClick={() => void query.refetch()}>{t("重试", "Retry")}</Button>} />}
      {page && <>
        {page.rows.length === 0 && <p>{t("本页没有待处理的本人待办", "No pending tasks on this page")}</p>}
        {page.rows.map(row => <div key={row.id} className="crm-followup-item">
          <strong>{row.title}</strong>
          <span>{t("截止", "Due")} · {new Date(row.dueAt).toLocaleString(locale)} · {t("提醒", "Reminder")} · {new Date(row.remindAt ?? row.dueAt).toLocaleString(locale)}</span>
          <div><Button disabled={disabled} onClick={() => choose({ scope, id: row.id, revision: row.revision })}>
            {t("引用", "Link")} · {row.id} · v{row.revision}</Button></div>
        </div>)}
        <div className="crm-uxd-pager">
          {after && <Button disabled={disabled} onClick={() => setAfter(undefined)}>{t("首页", "First")}</Button>}
          {page.next && <Button disabled={disabled} onClick={() => setAfter(page.next)}>{t("下一页", "Next")}</Button>}
        </div>
      </>}
    </>}
  </div>;
}

export function MatterTaskLink({ task, current }: { task: CrmMatterTask; current: CrmMatterScope }) {
  const host = useCorePageHost(), { locale } = useLocale(), t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const customer = task.scope.objectType === "customer", pageId = customer ? "customer-task-record" : "lead-task-record";
  const target = host.pages.get(corePageKey(CRM_CORE_ID, pageId));
  const allowed = () => target && host.canAccess(CRM_CORE_ID, target.definition.permissions);
  // 合并保留客户待办号。线索转化可保留或转交，必须从原线索读回处置，不能把同号当作客户待办。
  const params: Record<string, string> | undefined = customer && current.objectType === "customer" ? { customerId: current.objectId, taskId: task.id }
    : !customer ? { leadId: task.scope.objectId, taskId: task.id } : undefined;
  if (!params || !allowed()) return <p>{t("当前无法查看关联待办", "Linked task unavailable")}</p>;
  return <div className="crm-uxd-row-actions">
    <Button onClick={() => { if (allowed()) host.navigate(resolveCorePageLocation(host.pages, { coreId: CRM_CORE_ID, pageId, params })); }}>
      {customer ? t("核对客户待办", "Check customer task") : t("核对线索待办", "Check lead task")}</Button>
    <span>{t("引用时", "Linked at")} · {task.id} · v{task.revision}</span>
  </div>;
}
