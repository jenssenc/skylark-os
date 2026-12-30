/** 本人通知沿公共列表/会话处理；只显示当前仍获权的送达正文，页签失活与切换身份后重新读取。 */
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAdminRuntime, useAdminSession } from "../../runtime";
import { useLocale } from "../../app/locale";
import { PageHeading, QueryState, resolveAdminBrandName } from "../../shell";
import { Button, ListSection, Result, Table } from "../../components/ui";
import { useCoreViewLifetime } from "../../core/useCoreViewLifetime";
import { canReadPersonalInbox, readPersonalInbox } from "./personal-inbox";
import { formatNoticeTime } from "./HeaderNotifications";
import "../workbench/workbench.css";
import "./personal-inbox.css";

export function PersonalInboxPage() {
  const session = useAdminSession(), runtime = useAdminRuntime(), { locale } = useLocale();
  if (!session.sessionVerified || !canReadPersonalInbox(session.user))
    return <Result status="403" title={locale === "en-US" ? "A verified tenant member session is required" : "请使用已验证的租户成员账号"} />;
  return <PersonalInboxContent key={JSON.stringify([runtime.currentSessionEpoch(), session.user?.tenantId, session.user?.id])} />;
}

function PersonalInboxContent() {
  const runtime = useAdminRuntime(), session = useAdminSession(), { locale } = useLocale(), epoch = runtime.currentSessionEpoch();
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]), cursor = cursors.at(-1);
  const lifetime = useCoreViewLifetime(JSON.stringify([epoch, cursor]));
  const current = () => lifetime.isCurrent() && runtime.currentSessionEpoch() === epoch && runtime.getSession() === session
    && session.sessionVerified && canReadPersonalInbox(session.user);
  const client = useQueryClient(), key = ["personal-inbox", epoch, session.user?.tenantId, session.user?.id, lifetime.active, lifetime.visibilityEpoch, cursor];
  const result = useQuery({ queryKey: key, enabled: current(), retry: false, staleTime: 0, gcTime: 0, meta: { liveRefresh: false },
    queryFn: ({ signal }) => readPersonalInbox(runtime, cursor, AbortSignal.any([signal, runtime.currentSessionSignal()]), current) });
  const busy = result.isPending || result.fetchStatus !== "idle", ready = !busy && result.isSuccess && current();
  const visible = () => {
    const latest = client.getQueryState(key);
    return ready && current() && latest?.status === "success" && latest.fetchStatus === "idle" && latest.data === result.data;
  };
  const rows = ready ? result.data.rows : [];
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  return <div className="platform-workbench">
    <PageHeading brandName={resolveAdminBrandName(session.tenant, session.user)} title={text("我的通知", "My notifications")} />
    <ListSection title={text("已送达通知", "Delivered notifications")}>
      <QueryState loading={busy} hasData={ready} error={result.error} onRetry={result.refetch}
        transitionKey={JSON.stringify([key, Boolean(result.error)])}>
        <Table rowKey="id" dataSource={rows} pagination={false} sorting={false} loading={result.isPending} refreshing={result.isFetching}
          onRefresh={() => result.refetch({ throwOnError: true })}
          locale={{ emptyText: result.data?.nextCursor ? text("本页没有当前可见通知，请继续查看下一页", "No visible notifications on this page. Continue to the next page.")
            : text("当前没有可见的已送达通知", "No delivered notifications are currently visible") }}
          columns={[
            { title: text("标题", "Title"), dataIndex: "title" },
            { title: text("内容", "Message"), render: (_, row) => <p className="personal-inbox-message">{row.text}</p> },
            { title: text("送达时间", "Delivered"), render: (_, row) => formatNoticeTime(row.sentAt, locale) }]} />
        <div className="workbench-pager" aria-label={text("通知分页", "Notification pages")}>
          <Button disabled={busy || Boolean(result.error) || cursors.length === 1} onClick={() => {
            if (visible()) setCursors(value => value === cursors && value.length > 1 ? value.slice(0, -1) : value);
          }}>{text("上一页", "Previous")}</Button>
          <span>{text(`第 ${cursors.length} 页`, `Page ${cursors.length}`)}</span>
          <Button disabled={busy || Boolean(result.error) || cursors.length === 1} onClick={() => { if (visible()) setCursors([undefined]); }}>{text("回到首页", "First")}</Button>
          <Button disabled={busy || Boolean(result.error) || !result.data?.nextCursor} onClick={() => {
            const next = result.data?.nextCursor;
            if (visible() && next) setCursors(value => value === cursors ? [...value, next] : value);
          }}>{text("下一页", "Next")}</Button>
        </div>
      </QueryState>
    </ListSection>
  </div>;
}
