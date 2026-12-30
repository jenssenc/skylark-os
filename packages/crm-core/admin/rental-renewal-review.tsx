/** 客户关联业务的逐单只读核对。订单依据、原提案、CRM创建收据和当前待办各沿原读口，
 * 不创建或恢复任务，不读取模型建议代替当前业务事实，正式续租结果仍由Rental原单证明。 */
import { useCallback, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { z } from "zod";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { bindAiTaskMetadataWindow, isAiTaskMetadataPage, type AiTaskMetadataPageDraft } from "@rental-os/platform-contracts";
import { useCorePageHost, useCoreSession } from "@rental-os/platform-admin/core";
import { Button } from "@rental-os/platform-admin/ui";
import { CRM_CORE_ID, CRM_RENEWAL_SCENE, CrmRenewalReviewSchema, CrmRenewalBasisSchema, CrmRenewalTaskRecordSchema,
  CrmCustomerTaskReceiptLookupSchema, CrmCustomerTaskCurrentSchema, renewalCurrentFollowup,
  type CrmCustomer, type CrmCustomerTaskReceipt, type CrmRenewalReview, type CrmRenewalTaskRecord } from "@rental-os/crm-core/contracts";
import { LinkedBusiness } from "./business-availability";
import { Reading, useLabels, visible } from "./record-reading";
import { matchesRenewalOrderBasis, renewalReadDeadline, sameRenewalOrder,
  type RenewalOrder, type RetainedRenewalSelection, type RenewalCreationLocator } from "./rental-renewal-evidence";

type Source = { customer: CrmCustomer; scope: string };
type Order = CrmRenewalReview["orders"][number];
type Created = Extract<CrmRenewalTaskRecord["business"], { state: "recorded" }>["receipt"];
function useReadAction(value: unknown) {
  const cores = useCoreSession(), observation = useMemo(() => ({ active: false }), [value]);
  useLayoutEffect(() => { observation.active = true; return () => { observation.active = false; }; }, [observation]);
  return (work: () => void) => { if (observation.active && visible() && cores.isCurrent(CRM_CORE_ID)) work(); };
}
function OriginalPage({ pageId, params, taskId, label }: { pageId: string; params?: Record<string, string>; taskId?: string; label: string }) {
  const host = useCorePageHost(), cores = useCoreSession(), act = useReadAction(taskId ?? params);
  const page = host.pages.get(corePageKey(CRM_CORE_ID, pageId));
  const allowed = () => page && host.pages.get(page.key) === page && (page.definition.purpose === "original_read" ? cores.canReadPage(page)
    : host.canAccess(CRM_CORE_ID, page.definition.permissions) && cores.canAccess(CRM_CORE_ID, page.definition.permissions));
  if (!allowed()) return null;
  return <Button type="link" onClick={() => act(() => {
    if (allowed()) host.navigate(resolveCorePageLocation(host.pages, { coreId: CRM_CORE_ID, pageId, ...(params && { params }) })
      + (taskId ? "?" + new URLSearchParams({ taskId }) : ""));
  })}>{label}</Button>;
}

export function RentalRenewalResults({ customer, scope, retained }: Source & { retained: RetainedRenewalSelection }) {
  const { text } = useLabels(), cores = useCoreSession(), [choice, setChoice] = useState(retained.value);
  const [listOpen, setListOpen] = useState(false), [cursor, setCursor] = useState<string>();
  const canRead = cores.isCurrent(CRM_CORE_ID) && cores.canAccess(CRM_CORE_ID, [{ resource: "agent", action: "read" }]);
  const filter = { sceneCode: CRM_RENEWAL_SCENE.code, limit: 5, ...(cursor ? { cursor } : {}) };
  const pageSchema = z.custom<AiTaskMetadataPageDraft>(value => isAiTaskMetadataPage(value, filter) && !!value.readValidity
    && value.items.every(task => task.sceneCode === CRM_RENEWAL_SCENE.code && task.sceneVersion === CRM_RENEWAL_SCENE.version)
    && (!cursor || value.nextCursor !== cursor));
  const choose = setChoice;
  useLayoutEffect(() => { retained.value = choice; }, [retained, choice]);
  const rememberCreation = useCallback((creation: RenewalCreationLocator) => {
    setChoice(previous => {
      if (previous.taskId !== creation.sourceTaskId || JSON.stringify(previous.creation) === JSON.stringify(creation)) return previous;
      return { ...previous, creation };
    });
  }, []);
  const rentalScope = JSON.stringify([scope, cores.data?.cores.find(entry => entry.core.id === "rental")]);
  return <section className="crm-uxd-stack" aria-label={text("逐单核对在租与续租", "Review rental and renewal by order")}>
    <p className="crm-uxd-note">{text("从获权原单选择订单，再从本人任务目录选择要核对的原交办。目录未按本客户或订单筛选，选择本身不建立关联。只按原选择、订单修订及映射逐项核对，不按标题、日期或待办完成猜测续租。",
      "Choose an authorized order, then an original assignment from your task directory. The directory is not filtered to this customer or order. Selection does not establish a link. Verify original selections, order revisions and mappings. Titles, dates and task completion do not establish renewal.")}</p>
    <LinkedBusiness customer={customer} scope={rentalScope} use="rental_returns">
      {availability => <Reading title={text("选择续租核对的原订单", "Choose an original order for renewal review")} scope={availability}
        path={"/customers/" + customer.id + "/renewal-review"} body={{ expectedRevision: customer.revision }} schema={CrmRenewalReviewSchema}
        matches={data => data.customerId === customer.id && data.revision === customer.revision
          && new Set(data.orders.map(order => JSON.stringify([order.workspaceId, order.orderId]))).size === data.orders.length}
        unavailable={<p role="status">{text("当前原单集合不可核，不能据此判断没有订单。所选原任务、创建收据及其他获权来源分别重读。",
          "The original order set cannot be verified. This does not establish an absence of orders. The selected original task, creation receipt and other authorized sources are reread separately.")}</p>}>
        {data => <OrderChoices data={data} selected={choice.order} choose={order => choose({ ...choice, order })} />}
      </Reading>}
    </LinkedBusiness>
    {choice.order && <LinkedBusiness customer={customer} scope={rentalScope} use="rental_returns">
      {availability => <Reading key={JSON.stringify(choice.order)} title={text("所选订单的当前应还依据", "Current return basis of the selected order")}
        scope={JSON.stringify([availability, choice.order])} path={"/customers/" + customer.id + "/renewal-review"}
        body={{ expectedRevision: customer.revision, locatedOrder: choice.order }} schema={CrmRenewalReviewSchema}
        matches={data => data.customerId === customer.id && data.revision === customer.revision && data.orders.length === 1 && sameRenewalOrder(data.orders[0], choice.order!)}
        unavailable={<p role="status">{text("所选原单、映射或读权暂不可核，依赖它的订单关联与旧建议已撤下。原任务收据、其他来源和答复期限保持独立，请重读原单，不补建或重发。",
          "The selected order, mapping or access cannot be verified. Dependent order links and prior suggestions are withdrawn. Original task receipts, other sources and reply commitments remain independent. Reread the order without recreating or resending work.")}</p>}>
        {data => <>
          <CurrentOrder row={data.orders[0]} observedAt={data.observedAt} />
          {canRead && choice.taskId && <Reading key={choice.taskId} title={text("原交办与所选订单的依据核对", "Match the assignment basis to the selected order")} method="get"
            scope={JSON.stringify([scope, data, choice.taskId])} path={"/agent/renewals/" + encodeURIComponent(choice.taskId) + "/basis"} schema={CrmRenewalBasisSchema}
            validUntil={(basis, started) => renewalReadDeadline(basis.limits.checkedAt, basis.visibleUntil, started)}
            matches={basis => matchesRenewalOrderBasis(basis, data, choice.order!, customer, choice.taskId!)}
            unavailable={<p role="status">{text("未核到该原交办与所选订单的同版依据。换单、签收起算、应还时间、映射、知识或读权变化后不能沿旧建议继续。任务与创建收据仍从下方原键独立核对，不能从本项失败推断未创建。",
              "A matching assignment and order basis was not verified. Order changes, receipt-based start times, due dates, mappings, knowledge or access can invalidate prior suggestions. Verify the task and creation receipt independently below. This failure does not establish that creation never occurred.")}</p>}>
            {basis => <><p>{text("原选择中的同一订单、订单修订、映射及保存的时间字段已逐项相符。本次原交办的目标",
              "The same selected order, order revision, mapping and saved time fields match. Original assignment goal")} · {basis.goal}
              <br />{text("原任务", "Original task")} · {basis.taskId}<br />{text("原业务操作", "Original business operation")} · {basis.operationId}
              <br />{text("这只证明本次读取的原关联，不证明可续租、已联系或已续租。", "This verifies the original link in this read. Renewal eligibility, contact and formal renewal remain separate checks.")}</p>
              <p className="crm-uxd-note">{text("本页不重现旧建议正文。原交办未留存当次 Rental 应还判断时，历史应还依据仍待核，不能拿当前应还投影补成历史，或从字段相符推定旧建议仍适用。原提案请回原任务核对。",
                "Prior suggestion bodies are not reproduced here. If the assignment did not retain Rental's return decision at that time, the historical return basis remains unverified. Current return projections cannot fill that gap, and matching saved fields do not establish that prior suggestions remain applicable. Review the original proposal in its original task.")}</p>
            </>}
          </Reading>}
        </>}
      </Reading>}
    </LinkedBusiness>}
    {canRead && <>
      <Button aria-expanded={listOpen} onClick={() => { if (visible() && cores.isCurrent(CRM_CORE_ID)) setListOpen(value => !value); }}>{text("选择本人续租原任务", "Choose my original renewal task")}</Button>
      {listOpen && <Reading key={cursor ?? "first"} title={text("本人续租原任务目录", "My original renewal task directory")} scope={JSON.stringify([scope, cursor])}
        path="/agent/renewals/query" body={{ filter }} schema={pageSchema}
        validUntil={(page, started) => { const window = bindAiTaskMetadataWindow(page, started); return Math.min(...window.records.map(row => row.until), window.next?.until ?? Infinity); }}
        unavailable={<p role="status">{text("此页目录或可见期不可核实，不能解释为空。所选原任务仍独立重读，不扫描其他页猜关联。",
          "This directory page or its visibility window cannot be verified. This is not an empty result. The selected task is reread independently. Other pages are not scanned to infer links.")}</p>}>
        {page => <TaskChoices page={page} choose={taskId => choose({ ...choice, taskId, creation: taskId === choice.taskId ? choice.creation : undefined })} move={setCursor} cursor={cursor} />}
      </Reading>}
      {choice.taskId && <OriginalTaskReading key={choice.taskId} taskId={choice.taskId} scope={scope} title={text("所选本人原任务及分项原结果", "Selected original task and separate results")}>
        {task => <TaskResults task={task} customer={customer} remember={rememberCreation} />}
      </OriginalTaskReading>}
    </>}
    {choice.creation && choice.creation.sourceTaskId === choice.taskId && choice.creation.receipt.customerId === customer.id
      && cores.canAccess(CRM_CORE_ID, [{ resource: "customer", action: "read" }, { resource: "task", action: "read" }])
      && <FollowupReceipt key={JSON.stringify(choice.creation)} receipt={choice.creation.receipt} scope={scope} />}
  </section>;
}

function OrderChoices({ data, selected, choose }: { data: CrmRenewalReview; selected?: RenewalOrder; choose(order: RenewalOrder): void }) {
  const { text } = useLabels(), act = useReadAction(data);
  return <>
    <p>{data.mappingCoverage === "partial" ? text("仅部分显式关联可核，本页不能覆盖全部订单。", "Only some explicit links are verified. This page does not cover all orders.")
      : text("仅列出本次已核的显式关联。", "Only explicit links verified in this read are listed.")}</p>
    {!data.orders.length && <p>{text("本次未读到原单，不推断客户没有其他订单或预订。", "No original order was read. Other orders and bookings remain unknown.")}</p>}
    {data.orders.map(order => <div className="crm-uxd-row-actions" key={JSON.stringify([order.workspaceId, order.orderId])}>
      <span>{order.workspaceId} · {order.orderId}</span>
      <Button aria-pressed={!!selected && sameRenewalOrder(order, selected)} onClick={() => act(() => choose({ workspaceId: order.workspaceId, orderId: order.orderId }))}>{text("核对此单续租跟进", "Review this order's renewal follow-up")}</Button>
    </div>)}
  </>;
}
function CurrentOrder({ row, observedAt }: { row: Order; observedAt: string }) {
  const { text, time } = useLabels();
  return <>
    <strong>{row.workspaceId} · {row.orderId} · {row.status}</strong>
    <p>{text("观察时间", "Observed")} · {time(observedAt, "UTC")} · UTC<br />{text("原订单修订", "Original order revision")} · {row.revision}
      <br />{text("原映射修订", "Original mapping revision")} · v{row.mappingRevision}</p>
    <p>{row.returnDue?.state === "pending" ? text("Rental 当前应还", "Current Rental due") + " · " + time(row.returnDue.at, "UTC") + " · UTC"
      : row.returnDue?.state === "not_pending" ? text("Rental 当前判断不在待还范围。", "Rental currently reports no pending return.") : text("当前应还依据待核，不由 CRM 推算。", "The current return basis is unverified. CRM does not calculate it.")}</p>
    <p>{text("实际起租", "Actual rental start")} · {row.actualRentalStartAt ? time(row.actualRentalStartAt, "UTC") + " · UTC" : text("未提供", "Not provided")}
      <br />{text("约定结束", "Scheduled end")} · {row.endAt ?? text("未提供", "Not provided")}
      <br />{text("有效结束", "Effective end")} · {row.effectiveEndAt ?? text("未提供", "Not provided")}
      <br />{text("承运租赁到期", "Carrier rental due")} · {row.carrierRentalDueAt ?? text("未提供", "Not provided")}</p>
    <p role="status">{text("正式续租结果待 Rental 原单核实。当前应还时间或结束时间变化不能单独证明续租，CRM 待办完成也不能证明续租。此处不办理或重发。",
      "Verify formal renewal in the original Rental order. Changes in due or end times alone do not establish renewal. CRM task completion does not establish renewal. This view performs no renewal or resend.")}</p>
    <p className="crm-uxd-note">{text("原单属于上示空间。当前公共页面接口无法核实 Rental 目标空间，未生成原单跳转，请在 Rental 对应原空间按原号核对。CRM 不更换空间或授予访问权。当前读口也没有正式续租操作号、修订及原收据。",
      "The order belongs to the workspace shown above. The current public page interface cannot verify the Rental destination workspace, so no order link is generated. Verify the original order ID in its source Rental workspace. CRM does not switch workspaces or grant access. This reader also provides no formal renewal operation ID, revision or receipt.")}</p>
  </>;
}
function TaskChoices({ page, cursor, choose, move }: { page: AiTaskMetadataPageDraft; cursor?: string; choose(taskId: string): void; move(cursor?: string): void }) {
  const { text, time } = useLabels(), act = useReadAction(page);
  return <>
    {!page.items.length && <p>{text("本页没有已读原任务，不代表所选订单没有历史工作。", "No original task was read on this page. This does not establish an absence of historical work for the selected order.")}</p>}
    {page.items.map(task => <div className="crm-followup-item" key={task.taskId}>
      <p>{task.taskId} · v{task.revision} · {task.status}<br />{text("原登记时间", "Registered")} · {time(task.createdAt, "UTC")} · UTC</p>
      <Button onClick={() => act(() => choose(task.taskId))}>{text("核对此原任务", "Review this original task")}</Button>
    </div>)}
    <div className="crm-uxd-row-actions"><Button disabled={!cursor} onClick={() => act(() => move())}>{text("返回首批", "First page")}</Button>
      <Button disabled={!page.nextCursor} onClick={() => act(() => { if (page.nextCursor) move(page.nextCursor); })}>{text("后续原任务", "More original tasks")}</Button></div>
  </>;
}
function OriginalTaskReading({ title, taskId, scope, children }: { title: string; taskId: string; scope: string; children(task: CrmRenewalTaskRecord): ReactNode }) {
  const { text } = useLabels();
  return <Reading title={title} method="get" scope={JSON.stringify([scope, taskId])} path={"/agent/renewals/" + encodeURIComponent(taskId)} schema={CrmRenewalTaskRecordSchema}
    validUntil={(task, started) => renewalReadDeadline(task.checkedAt, task.visibleUntil, started)}
    matches={task => task.taskId === taskId && task.role === "coordinator" && (task.business.state !== "recorded" || task.business.receipt.revision === 1)}
    unavailable={<p role="status">{text("该原任务当前不可核实，保留原号，不重新创建或补发。订单、其他获权来源和答复期限仍分别核对。",
      "The original task cannot currently be verified. Keep its original ID without recreating or resending it. Orders, other authorized sources and reply commitments remain separate checks.")}</p>}>{children}</Reading>;
}
function TaskResults({ task, customer, remember }: { task: CrmRenewalTaskRecord; customer: CrmCustomer; remember(creation: RenewalCreationLocator): void }) {
  const { text } = useLabels(), receipt = task.business.state === "recorded" ? task.business.receipt : undefined;
  const key = JSON.stringify(receipt);
  useLayoutEffect(() => {
    if (receipt?.customerId === customer.id && receipt.action === "created" && receipt.revision === 1)
      remember({ sourceTaskId: task.taskId, receipt });
  }, [task.taskId, customer.id, key, remember]);
  return <>
    <p>{text("原任务", "Original task")} · {task.taskId} · v{task.revision} · {task.status}</p>
    <OriginalPage pageId="renewal-record" taskId={task.taskId} label={text("查看原销售助手记录", "View original sales assistant record")} />
    {task.approval && <p>{text("原提案决定", "Original proposal decision")} · {task.approval.proposalId} · v{task.approval.revision} · {task.approval.state}</p>}
    {receipt && receipt.customerId === customer.id ? <p>{text("已从原任务读到创建操作编号，下方按原键独立核对收据及当前待办。", "The creation operation ID was read from the original task. Its receipt and current follow-up are verified independently below.")}</p>
      : <p role="status">{receipt ? text("本原任务的创建收据属于另一客户，不归入当前客户或所选订单，请到原记录核对。",
        "This task's creation receipt belongs to another customer. It is not attached to the current customer or selected order. Verify it in the original record.")
        : text("本次未核到已记录的本人 CRM 创建收据，不能据此判断从未创建。只核原任务与原操作，不创建第二份工作。",
          "A recorded CRM creation receipt was not verified. This does not establish that creation never occurred. Check the original task and operation without creating more work.")}</p>}
    <p className="crm-uxd-note">{text("原任务状态、提案决定、创建收据和当前待办分别核实，均不替代 Rental 正式续租结果。",
      "Verify task status, proposal decision, creation receipt and current follow-up separately. None replaces the formal Rental renewal result.")}</p>
  </>;
}
function FollowupReceipt({ receipt, scope }: { receipt: Created; scope: string }) {
  const { text, time } = useLabels();
  const path = "/customers/" + encodeURIComponent(receipt.customerId) + "/tasks/operations/" + encodeURIComponent(receipt.operationId);
  const same = (value: CrmCustomerTaskReceipt) => value.operationId === receipt.operationId && value.customerId === receipt.customerId
    && value.taskId === receipt.taskId && value.revision === receipt.revision && value.action === receipt.action && value.revision === 1;
  return <Reading title={text("本人待办创建原收据", "Original receipt for my follow-up creation")} method="get" scope={JSON.stringify([scope, receipt])}
    path={path} schema={CrmCustomerTaskReceiptLookupSchema} matches={result => result.status === "recorded" && same(result.receipt)}
    unavailable={<p role="status">{text("原创建操作或收据读权不可核实，不能当作未创建或可重发。保留原键，请回原记录核对。",
      "The creation operation or receipt access cannot be verified. This does not establish that creation never occurred or can be retried. Keep the original keys and verify the original record.")}</p>}>
    {result => result.status === "recorded" && <>
      <p>{text("已核本人待办创建原收据", "Original follow-up creation receipt verified")} · {result.receipt.operationId}
        <br />{text("原待办", "Original follow-up")} · {result.receipt.taskId} · v{result.receipt.revision}</p>
      <Reading title={text("原待办当前办理状态", "Current handling of the original follow-up")} method="get" scope={JSON.stringify([scope, receipt])}
        path={path + "/current"} schema={CrmCustomerTaskCurrentSchema} matches={value => { try { renewalCurrentFollowup(value, receipt); return true; } catch { return false; } }}
        unavailable={<p role="status">{text("当前待办状态或归属暂不可核，以上创建原收据保持独立。请核原号，不补建、不用已完成推断续租。",
          "Current task handling or ownership cannot be verified. The creation receipt above remains independent. Check the original IDs without recreating work or treating completion as renewal.")}</p>}>
        {({ current }) => <>
          <p>{current.id} · v{current.revision} · {current.state === "pending" ? text("待跟进", "Pending") : current.state === "completed" ? text("待办已完成", "Follow-up completed") : text("待办已取消", "Follow-up cancelled")}
            <br />{current.title}<br />{text("本版截止时间", "Due in this revision")} · {time(current.dueAt, "UTC")} · UTC</p>
          {current.customerId !== receipt.customerId && <p>{text("待办当前客户与创建时不同，原创建归属保持不变。", "The task's current customer differs from its customer at creation. The original receipt keeps its original customer.")}</p>}
          <OriginalPage pageId="customer-task-record" params={{ customerId: current.customerId, taskId: current.id }} label={text("回原待办核对", "Review the original follow-up")} />
        </>}
      </Reading>
    </>}
  </Reading>;
}
