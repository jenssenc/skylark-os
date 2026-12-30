/** 分页只提供原记录锚点。跨页结论由同一原时间线在现权下重新读取，不缓存拼接其他页的业务事实。 */
import { useLayoutEffect, useMemo, useState } from "react";
import { useCoreSession } from "@rental-os/platform-admin/core";
import { Button } from "@rental-os/platform-admin/ui";
import type { CrmCustomer } from "@rental-os/crm-core/contracts";
import { CrmTimelinePageSchema, type CrmActivity, type CrmFollowUpTask, type CrmTimelineLocation, type CrmTimelinePage } from "@rental-os/crm-core/timeline-contracts";
import { Reading, useLabels, visible } from "./record-reading";
import { TimelineReceipt } from "./timeline-receipt";
import { FollowUpServiceBasis } from "./followup-service-basis";

const rental = (row: CrmActivity) => !row.revoked && row.source.reference.coreId === "rental" && row.source.reference.objectType === "order";
function ownPage(page: CrmTimelinePage, customer: CrmCustomer) {
  return [...page.activities, ...page.tasks].every(row => row.tenantId === customer.tenantId && row.customerId === customer.id)
    && page.activities.every(row => row.source.reference.tenantId === customer.tenantId)
    && page.tasks.every(row => !row.serviceBasis || row.serviceBasis.activityId === row.activityId
      && row.serviceBasis.collaborationId === row.collaborationId && row.serviceBasis.source.reference.tenantId === customer.tenantId)
    && new Set(page.activities.map(row => row.id)).size === page.activities.length
    && new Set(page.tasks.map(row => row.id)).size === page.tasks.length;
}
function useObservation(value: unknown) {
  const cores = useCoreSession(), observation = useMemo(() => ({ active: false, turning: false }), [value]);
  useLayoutEffect(() => { observation.active = true; return () => { observation.active = false; }; }, [observation]);
  return (work: () => void, turn = false) => {
    if (!observation.active || !visible() || !cores.isCurrent("crm") || turn && observation.turning) return;
    if (turn) observation.turning = true;
    work();
  };
}
function ServiceRecord({ row, scope }: { row: CrmActivity; scope: string }) {
  const { text, time } = useLabels();
  return <>
    <strong>{text("服务登记当前记录", "Current service registration")} · {row.id} · v{row.revision}</strong>
    <p>{text("原单", "Original order")} · {row.source.reference.objectId} · {text("容器", "Container")} · {row.source.reference.container?.id ?? text("待核", "Unverified")}
      <br />{text("当前服务来源修订", "Source revision of the current service")} · {row.source.reference.revision ?? text("待核", "Unverified")}
      <br />{text("协作号", "Collaboration")} · {row.collaborationId}</p>
    <p>{text("原服务完成", "Service completed")} · {time(row.occurredAt, "UTC")} · UTC<br />
      {text("登记时间", "Registered")} · {time(row.recordedAt, "UTC")} · UTC</p>
    <p>{text("来源完成收据", "Source completion receipt")} · {row.source.receipt.type} · {row.source.receipt.id}</p>
    <TimelineReceipt scope={scope} reference={{ customerId: row.customerId, operationId: row.operationId, action: "activity.recordService", objectId: row.id }} />
  </>;
}
function TaskRecord({ row, scope, current }: { row: CrmFollowUpTask; scope: string; current?: CrmActivity }) {
  const { text, time } = useLabels();
  const state = row.state === "pending" ? text("待回访", "Pending") : row.state === "completed" ? text("回访待办已完成", "Follow-up task completed") : text("回访待办已取消", "Follow-up task cancelled");
  return <>
    <strong>{text("回访待办当前记录", "Current follow-up task")} · {row.id} · v{row.revision}</strong>
    <p>{row.title} · {state}<br />{text("办理成员", "Assignee")} · {row.assigneeId}<br />{text("原服务号", "Original service")} · {row.activityId}<br />{text("协作号", "Collaboration")} · {row.collaborationId}</p>
    <p>{text("创建时间", "Created")} · {time(row.createdAt, "UTC")} · UTC<br />{text("当前版本更新时间", "Current revision updated")} · {time(row.updatedAt, "UTC")} · UTC
      <br />{text("期限", "Due")} · {time(row.dueAt, "UTC")} · UTC</p>
    <FollowUpServiceBasis basis={row.serviceBasis} current={current} />
    <TimelineReceipt scope={scope} reference={{ customerId: row.customerId, operationId: row.operationId, action: "task.createFollowUp", objectId: row.id }} />
  </>;
}
export function RentalServiceResults({ customer, scope }: { customer: CrmCustomer; scope: string }) {
  const { text } = useLabels(), [offset, setOffset] = useState(0), [location, setLocation] = useState<CrmTimelineLocation>(), [relatedOffset, setRelatedOffset] = useState(0);
  const window = JSON.stringify([scope, offset]), selected = JSON.stringify([scope, location, relatedOffset]);
  const choose = (value: CrmTimelineLocation) => { setRelatedOffset(0); setLocation(value); };
  return <>
    <Reading key={window} title={text("已登记的租赁服务与回访", "Registered rental services and follow-ups")} scope={window}
      path="/timeline/query" body={{ customerId: customer.id, offset, limit: 5 }} schema={CrmTimelinePageSchema}
      matches={page => ownPage(page, customer) && (page.nextOffset === null || page.nextOffset > offset)}
      unavailable={<p role="status">{text("本页原记录或来源读权暂不可核实。已选原号仍分别重读，其他获权业务及答复期限保持独立，不据此补建。",
        "This page or its source access cannot be verified. Selected original records are reread independently. Other authorized business and reply commitments remain separate. No records are recreated.")}</p>}>
      {page => <ServiceWindow page={page} customer={customer} scope={window} offset={offset} choose={choose} move={setOffset} />}
    </Reading>
    {location && <>
      <TimelineReceipt key={JSON.stringify([scope, location])} scope={JSON.stringify([scope, location])}
        reference={{ customerId: customer.id, operationId: location.operationId, action: location.kind === "activity" ? "activity.recordService" : "task.createFollowUp",
          objectId: location.kind === "activity" ? location.activityId : location.taskId }} />
      <Reading key={selected} title={text("按原号核对服务与回访", "Verify the original service and follow-up")} scope={selected}
      path="/timeline/query" body={{ customerId: customer.id, location, offset: relatedOffset, limit: 5 }} schema={CrmTimelinePageSchema}
      matches={page => {
        const activity = page.activities[0];
        if (!ownPage(page, customer) || page.activities.length !== 1 || !activity || !rental(activity) || activity.id !== location.activityId
          || activity.collaborationId !== location.collaborationId || page.tasks.some(task => task.activityId !== activity.id || task.collaborationId !== activity.collaborationId)) return false;
        return location.kind === "activity" ? activity.revision === location.activityRevision && activity.operationId === location.operationId
          && JSON.stringify(activity.source) === JSON.stringify(location.source) && (page.nextOffset === null || page.nextOffset > relatedOffset)
          : page.tasks.length === 1 && page.tasks[0].id === location.taskId && page.tasks[0].revision === location.taskRevision
            && page.tasks[0].operationId === location.operationId && page.nextOffset === null;
      }}
      unavailable={<p role="status">{text("原定位、版本、来源或读权暂不可核实。此处关联结论已撤下，保留原号与独立收据入口，请重读原记录后再选。不重新登记、创建或联系。",
        "The original locator, revision, source or access cannot be verified. The linked conclusion is withdrawn. Original keys and independent receipt entries remain. Reread and select the record again. No registration, creation or contact is repeated.")}</p>}>
      {page => <LocatedService page={page} location={location} offset={relatedOffset} scope={selected} move={setRelatedOffset} />}
      </Reading>
    </>}
  </>;
}
function ServiceWindow({ page, customer, scope, offset, choose, move }: { page: CrmTimelinePage; customer: CrmCustomer; scope: string; offset: number; choose(value: CrmTimelineLocation): void; move(value: number): void }) {
  const { text } = useLabels(), act = useObservation(page), activities = page.activities.filter(rental);
  const chooseTask = (task: CrmFollowUpTask) => act(() => choose({ kind: "task", customerRevision: customer.revision, activityId: task.activityId, taskId: task.id,
    taskRevision: task.revision, collaborationId: task.collaborationId, operationId: task.operationId }));
  const tasks = (rows: CrmFollowUpTask[]) => rows.map(task => <div className="crm-followup-item" key={task.id + ":" + task.revision}>
    <TaskRecord row={task} scope={scope} current={page.activities.find(activity => activity.id === task.activityId && activity.collaborationId === task.collaborationId)} />
    <Button onClick={() => chooseTask(task)}>{text("按原回访定位服务", "Locate original service")}</Button>
  </div>);
  return <>
    <p className="crm-uxd-note">{text("每页分别读取最多五项服务与回访。选择原记录后重新核对同一服务，跨页资料按原号读取。登记收据、待办创建收据与当前办理状态分开核实，回访不计为续租或复租。",
      "Each page reads at most five services and five follow-ups. Selecting a record rereads the same service by its original locator across pages. Verify registration, task creation and current handling separately. Follow-up is recorded separately from renewal or repeat rental.")}</p>
    {!activities.length && <p>{text("本页未读到可核对的租赁服务，可继续后页或从原回访定位。", "No rental service is available on this page. Continue to later pages or locate it from the original follow-up.")}</p>}
    {activities.map(activity => <article className="crm-followup-item" key={activity.id + ":" + activity.revision}>
      <ServiceRecord row={activity} scope={scope} />
      <Button onClick={() => act(() => choose({ kind: "activity", customerRevision: customer.revision, activityId: activity.id, activityRevision: activity.revision,
        collaborationId: activity.collaborationId, operationId: activity.operationId, source: activity.source }))}>{text("核对该服务的回访", "Review this service follow-up")}</Button>
      {tasks(page.tasks.filter(task => task.activityId === activity.id && task.collaborationId === activity.collaborationId))}
    </article>)}
    {tasks(page.tasks.filter(task => !activities.some(activity => activity.id === task.activityId && activity.collaborationId === task.collaborationId)))}
    <div className="crm-uxd-pager">
      <Button disabled={offset === 0} onClick={() => act(() => move(0), true)}>{text("返回首批", "First page")}</Button>
      <Button disabled={page.nextOffset === null || page.nextOffset > 1000000} onClick={() => { if (page.nextOffset !== null) act(() => move(page.nextOffset!), true); }}>{text("下一批原记录", "Next records")}</Button>
    </div>
  </>;
}
function LocatedService({ page, location, offset, scope, move }: { page: CrmTimelinePage; location: CrmTimelineLocation; offset: number; scope: string; move(value: number): void }) {
  const { text } = useLabels(), act = useObservation(page);
  return <>
    <ServiceRecord row={page.activities[0]} scope={scope} />
    <p>{page.tasks.length ? text("当前回访原记录引用此服务号与协作号，两个创建原结果仍分别读原操作收据。规则与巡检指向同一服务时沿这些原键核对，不补建第二份工作。",
      "The current follow-up references this service and collaboration. Read their creation receipts separately. When a rule and watch reference the same service, reconcile these original keys without creating more work.")
      : text("已按原号读到服务登记。回访创建结果继续单独核实，不形成两步均完成的结论。",
        "The service registration was read by its original ID. Follow-up creation remains a separate check. Completion of both steps is unverified.")}</p>
    {(!page.activities[0].source.reference.revision || !page.activities[0].source.reference.container) && <p role="status">{text("原服务来源缺少订单修订或容器，完整原单关联待核。当前服务号、回访号与各自原收据仍分别保留。",
      "The service source lacks an order revision or container. The complete original-order link remains unverified. Current service and task IDs and their original receipts remain separate.")}</p>}
    {!page.tasks.length && <p role="status">{text("本次未核到该服务的回访记录，创建结果仍待原操作核实。保留已读服务登记结果，不会补建。",
      "No follow-up record was verified for this service in this read. Verify creation through the original operation. The service registration remains available. No task is recreated.")}</p>}
    {page.tasks.map(task => <article className="crm-followup-item" key={task.id + ":" + task.revision}><TaskRecord row={task} scope={scope} current={page.activities[0]} /></article>)}
    {location.kind === "activity" && <div className="crm-uxd-pager">
      <Button disabled={offset === 0} onClick={() => act(() => move(0), true)}>{text("首批对应回访", "First follow-ups")}</Button>
      <Button disabled={page.nextOffset === null || page.nextOffset > 1000000} onClick={() => { if (page.nextOffset !== null) act(() => move(page.nextOffset!), true); }}>{text("后续对应回访", "More follow-ups")}</Button>
    </div>}
  </>;
}
