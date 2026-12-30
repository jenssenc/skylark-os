/** CRM 原服务与跟进只读页，列表及原键结果均短时核权。隐藏或断线撤下正文，恢复保留原页号。 */
import { useLayoutEffect, useState, type ComponentType } from "react";
import type { CoreAdminContribution } from "@rental-os/core-contracts";
import { CorePage, useCorePageHost } from "@rental-os/platform-admin/core";
import { Button, DataTableStatus, ListSection, Table } from "@rental-os/platform-admin/ui";
import { CrmTimelinePageSchema, type CrmActivity, type CrmFollowUpTask } from "@rental-os/crm-core/timeline-contracts";
import { Reading, subscribe, useLabels, visible } from "./record-reading";
import { TimelineReceipt } from "./timeline-receipt";
import "./crm-admin.css";

function Timeline() {
  const host = useCorePageHost(), { text } = useLabels();
  const [offset, setOffset] = useState(0), [visit, setVisit] = useState(0);
  useLayoutEffect(() => subscribe(() => setVisit(value => value + 1)), []);
  const customerId = host.params?.customerId, scope = JSON.stringify([host.lifetimeKey, customerId, offset, visit]);
  if (!visible()) return null;
  return <CorePage summary={text("已发生的服务记录与本人跟进", "Recorded services and follow-ups assigned to you")}>
    <Reading key={scope} scope={scope} title={text("原服务记录与跟进", "Original services and follow-ups")}
      path="/timeline/query" body={{ customerId, offset, limit: 30 }} schema={CrmTimelinePageSchema}
      matches={data => [...data.activities, ...data.tasks].every(row => row.customerId === customerId)}>
      {data => <div className="crm-uxd-stack">
        <ListSection title={text("服务记录", "Service records")}><Table<CrmActivity> rowKey="id" size="small" scroll={{ x: "max-content" }} dataSource={data.activities} pagination={false} columns={[
          { title: text("记录", "Record"), dataIndex: "summary" }, { title: text("完成时间", "Completed"), dataIndex: "occurredAt" },
          { title: text("来源订单", "Source order"), render: (_, row) => row.source.reference.objectId },
          { title: text("协作编号", "Collaboration"), dataIndex: "collaborationId" },
          { title: text("原结果", "Original result"), render: (_, row) => <TimelineReceipt scope={scope}
            reference={{ customerId: row.customerId, operationId: row.operationId, action: "activity.recordService", objectId: row.id }} /> }
        ]} /></ListSection>
        <ListSection title={text("后续跟进", "Follow-up tasks")}><Table<CrmFollowUpTask> rowKey="id" size="small" scroll={{ x: "max-content" }} dataSource={data.tasks} pagination={false} columns={[
          { title: text("跟进", "Follow-up"), dataIndex: "title" }, { title: text("截止时间", "Due"), dataIndex: "dueAt" },
          { title: text("状态", "State"), render: (_, row) => <DataTableStatus variant="soft" tone={row.state === "completed" ? "success" : row.state === "pending" ? "info" : "neutral"}>
            {row.state === "pending" ? text("待跟进", "Pending") : row.state === "completed" ? text("已完成", "Completed") : text("已取消", "Cancelled")}</DataTableStatus> },
          { title: text("原服务记录", "Original service record"), dataIndex: "activityId" },
          { title: text("原结果", "Original result"), render: (_, row) => <TimelineReceipt scope={scope}
            reference={{ customerId: row.customerId, operationId: row.operationId, action: "task.createFollowUp", objectId: row.id }} /> }
        ]} /></ListSection>
        <div className="crm-uxd-pager">
          <Button disabled={offset === 0} onClick={() => setOffset(0)}>{text("返回首页", "First page")}</Button>
          <Button disabled={data.nextOffset == null} onClick={() => setOffset(data.nextOffset!)}>{text("下一页", "Next page")}</Button>
        </div>
      </div>}
    </Reading>
  </CorePage>;
}
export function CrmTimelinePage() {
  const host = useCorePageHost(); return <Timeline key={JSON.stringify([host.lifetimeKey, host.params?.customerId])} />;
}
export function crmTimelinePages(): CoreAdminContribution<ComponentType>["pages"] {
  return [{ id: "customer-timeline", path: "/customers/:customerId/timeline", title: { default: "服务记录与跟进", translations: { "en-US": "Services and follow-ups" } },
    permissions: [{ resource: "customer", action: "read" }, { resource: "activity", action: "read" }, { resource: "task", action: "read" }], component: CrmTimelinePage }];
}
