/** 原事项关联待办的逐笔现权读取。失败保留原引用，不把总说明或待办完成当作行业交付。 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useCorePageHost, useCoreRequest, useLocale } from "@rental-os/platform-admin/core";
import { useAdminSession } from "@rental-os/platform-admin/runtime";
import { Alert, Button, Input, Select } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CrmMatterTaskEvidenceSchema, CrmMatterTaskReviewSchema, crmMatterTaskKey, crmMatterTaskSnapshot,
  type CrmMatter, type CrmMatterScope, type CrmMatterTaskReview } from "@rental-os/crm-core/contracts";
import { MatterTaskLink } from "./customer-matter-tasks";

export function MatterTaskReview({ row, scope, disabled, onChange }: {
  row: CrmMatter; scope: CrmMatterScope; disabled: boolean; onChange(value?: CrmMatterTaskReview[]): void;
}) {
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
  const epoch = JSON.stringify([host.lifetimeKey, tenant?.tenantId, user?.id, scope, row.id, row.revision, query.dataUpdatedAt]);
  const [choices, setChoices] = useState<Record<string, { epoch: string; disposition: string; reason: string }>>({});
  useEffect(() => { if (query.isFetching) setChoices({}); }, [query.isFetching]);
  const reviews = useMemo(() => {
    if (!page?.available) return;
    const result: CrmMatterTaskReview[] = [];
    for (const item of page.rows) {
      if (item.observation.status !== "observed" || item.observation.state === "transferred" && !item.observation.receiving) return;
      const choice = choices[crmMatterTaskKey(item.task)];
      if (!choice || choice.epoch !== epoch) return;
      const parsed = CrmMatterTaskReviewSchema.safeParse({ task: item.task, observed: crmMatterTaskSnapshot(item.observation),
        disposition: choice.disposition, reason: choice.reason });
      if (!parsed.success) return;
      result.push(parsed.data);
    }
    return result;
  }, [page, choices, epoch]);
  // 重读、失权或切换主体后不沿用旧勾选。提交仍由服务端按同一事务重新核各条原修订。
  useEffect(() => { onChange(reviews); }, [onChange, reviews]);
  const states = { pending: t("仍待办理", "Pending"), completed: t("原待办已完成", "Task completed"),
    cancelled: t("原待办已取消", "Task cancelled"), transferred: t("已转交，须核接收去向", "Transferred, check destination") };
  return <section className="crm-uxd-stack" aria-label={t("逐笔核对关联待办", "Review each linked task")}>
    <p>{t("逐笔重读原待办。待办完成、承诺履行与行业交付分别核实，不改变原待办。", "Read each original task. Task completion, commitment fulfillment and business delivery are checked separately. Tasks remain unchanged.")}</p>
    {!allowed && <Alert type="warning" title={t("当前无权核对关联待办，请保留原追办", "Linked tasks cannot be read. Keep follow-up open.")} />}
    {allowed && query.isFetching && <p role="status">{t("正在核对各条原待办…", "Checking original tasks…")}</p>}
    {allowed && query.isError && <Alert type="warning" title={t("关联待办读取未完成，请保留原追办", "Task review could not be completed. Keep follow-up open.")}
      action={<Button disabled={disabled} onClick={() => void query.refetch()}>{t("重新核对", "Retry review")}</Button>} />}
    {page && !page.available && <Alert type="warning" title={t("逐笔核实的数据版本尚未准备，请保留原追办", "The data version for per-task reviews is not ready. Keep follow-up open.")} />}
    {page?.rows.map(({ task, observation }) => <div key={task.scope.objectType + task.scope.objectId + task.id} className="crm-followup-item">
      <p>{t("原引用", "Original link")} · {task.id} · v{task.revision}</p>
      {observation.status === "observed" ? <>
        <strong>{observation.title} · {states[observation.state]}</strong>
        <p>{t("当前原修订", "Current revision")} · v{observation.source.revision} · {t("责任人", "Assignee")} · {observation.assigneeId}</p>
        <p>{t("原待办截止", "Task deadline")} · {new Date(observation.dueAt).toLocaleString(locale)}</p>
        {observation.destination && <p>{t("原转交去向", "Original transfer destination")} · {observation.destination.objectType}
          {" · "}{observation.destination.objectId} · {observation.destination.taskId}</p>}
        {observation.state === "transferred" && !observation.receiving && <Alert type="warning" title={t("原接收待办或接手责任未核实，请继续追办", "The receiving task or responsibility is unverified. Continue follow-up.")} />}
        {observation.receiving && <p>{t("原接收待办", "Receiving task")} · {observation.receiving.source.id} · v{observation.receiving.source.revision}
          {" · "}{states[observation.receiving.state]} · {t("责任人", "Assignee")} · {observation.receiving.assigneeId}</p>}
        <MatterTaskLink task={observation.source} current={observation.source.scope} />
        {(observation.state !== "transferred" || observation.receiving) && (() => {
          const key = crmMatterTaskKey(task), choice = choices[key]?.epoch === epoch ? choices[key] : undefined;
          const pending = (observation.receiving ?? observation).state === "pending";
          const edit = (patch: { disposition?: string; reason?: string }) => setChoices(rows => ({ ...rows,
            [key]: { epoch, disposition: choice?.disposition ?? "", reason: choice?.reason ?? "", ...patch } }));
          const locked = disabled || !page.available;
          return <>
            <label className="crm-uxd-field"><span>{t("本条待办去向", "Disposition for this task")}</span>
              <Select disabled={locked} value={choice?.disposition || undefined} onChange={disposition => edit({ disposition })}
                options={pending ? [{ value: "independent", label: t("本事项可独立解决，原责任人继续办此待办", "Resolve this matter independently, task remains with its assignee") }]
                  : [{ value: "settled", label: t("已核对本条原待办处置结果", "Original task disposition reviewed") }]} /></label>
            <label className="crm-uxd-field"><span>{pending ? t("独立解决与原责任人继续办理的依据", "Evidence for independent resolution and continued responsibility")
              : t("本条原结果核对依据", "Evidence for this task review")}</span>
              <Input.TextArea rows={2} maxLength={500} disabled={locked} value={choice?.reason ?? ""} onChange={event => edit({ reason: event.target.value })} /></label>
          </>;
        })()}
      </> : <Alert type="warning" title={t("本条原待办或现权仍待核，不能凭说明结清", "This task or current access remains unverified. An explanation cannot settle it.")} />}
    </div>)}
    {page && <Button disabled={disabled} onClick={() => void query.refetch()}>{t("重新读取全部关联待办", "Read all linked tasks again")}</Button>}
  </section>;
}
