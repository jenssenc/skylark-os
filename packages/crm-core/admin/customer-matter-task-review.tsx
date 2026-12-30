/** 原事项关联待办的逐笔现权读取。失败保留原引用，不把总说明或待办完成当作行业交付。 */
import { useQuery } from "@tanstack/react-query";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmMatterTaskEvidenceSchema, type CrmMatter, type CrmMatterScope } from "@rental-os/crm-core/contracts";
import { MatterTaskLink } from "./customer-matter-tasks";

export function MatterTaskReview({ row, scope, disabled }: { row: CrmMatter; scope: CrmMatterScope; disabled: boolean }) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), { user, tenant } = useAdminSession(), { locale } = useLocale();
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  const allowed = Boolean(tenant?.tenantId && user?.id && host.canAccess(CRM_CORE_ID,
    [{ resource: scope.objectType, action: "read" }, { resource: "task", action: "read" }]));
  const query = useQuery({ queryKey: [...queryKey, "matter-task-review", host.lifetimeKey, tenant?.tenantId, user?.id, scope, row.id, row.revision],
    enabled: allowed, retry: false, gcTime: 0, staleTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const result = CrmMatterTaskEvidenceSchema.parse(await request("/" + (scope.objectType === "customer" ? "customers" : "leads")
        + "/" + encodeURIComponent(scope.objectId) + "/matters/records/" + encodeURIComponent(row.id) + "/task-evidence",
      { method: "post", data: { revision: row.revision }, signal, retryAuthentication: false }));
      if (result.matterId !== row.id || result.revision !== row.revision || result.rows.length !== row.crmTasks?.length
        || result.rows.some((item, index) => JSON.stringify(item.task) !== JSON.stringify(row.crmTasks?.[index]))) throw Error("Linked tasks changed");
      return result;
    } });
  const page = allowed && query.isSuccess && !query.isFetching ? query.data : undefined;
  const states = { pending: t("仍待办理", "Pending"), completed: t("原待办已完成", "Task completed"),
    cancelled: t("原待办已取消", "Task cancelled"), transferred: t("已转交，须核接收去向", "Transferred, check destination") };
  return <section className="crm-uxd-stack" aria-label={t("逐笔核对关联待办", "Review each linked task")}>
    <p>{t("逐笔重读原待办。待办完成、承诺履行与行业交付分别核实，不改变原待办。", "Read each original task. Task completion, commitment fulfillment and business delivery are checked separately. Tasks remain unchanged.")}</p>
    {!allowed && <Alert type="warning" title={t("当前无权核对关联待办，请保留原追办", "Linked tasks cannot be read. Keep follow-up open.")} />}
    {allowed && query.isFetching && <p role="status">{t("正在核对各条原待办…", "Checking original tasks…")}</p>}
    {allowed && query.isError && <Alert type="warning" title={t("关联待办读取未完成，请保留原追办", "Task review could not be completed. Keep follow-up open.")}
      action={<Button disabled={disabled} onClick={() => void query.refetch()}>{t("重新核对", "Retry review")}</Button>} />}
    {page?.rows.map(({ task, observation }) => <div key={task.scope.objectType + task.scope.objectId + task.id} className="crm-followup-item">
      <p>{t("原引用", "Original link")} · {task.id} · v{task.revision}</p>
      {observation.status === "observed" ? <>
        <strong>{observation.title} · {states[observation.state]}</strong>
        <p>{t("当前原修订", "Current revision")} · v{observation.source.revision} · {t("责任人", "Assignee")} · {observation.assigneeId}</p>
        <p>{t("原待办截止", "Task deadline")} · {new Date(observation.dueAt).toLocaleString(locale)}</p>
        {observation.destination && <p>{t("原转交去向", "Original transfer destination")} · {observation.destination.objectType}
          {" · "}{observation.destination.objectId} · {observation.destination.taskId}</p>}
        <MatterTaskLink task={observation.source} current={observation.source.scope} />
      </> : <Alert type="warning" title={t("本条原待办或现权仍待核，不能凭说明结清", "This task or current access remains unverified. An explanation cannot settle it.")} />}
    </div>)}
    {page && <Button disabled={disabled} onClick={() => void query.refetch()}>{t("重新读取全部关联待办", "Read all linked tasks again")}</Button>}
  </section>;
}
