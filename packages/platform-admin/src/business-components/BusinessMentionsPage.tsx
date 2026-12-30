/** 本人提及沿原评论/对象权威分页读取；只导航登记详情，不存已读副本或派发通知。 */
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CoreScopeReferenceSchema } from "@rental-os/core-contracts";
import type { BusinessMentionCursor, BusinessMentionPage } from "@rental-os/core-contracts/business-components-http";
import { usePlatformApplication } from "../application-context";
import { useAdminRuntime } from "../runtime";
import { useLocale } from "../app/locale";
import { CorePage, useCorePageHost } from "../core/CorePage";
import { useCoreViewLifetime } from "../core/useCoreViewLifetime";
import { coreWorkLocation } from "../core/work-sources";
import { QueryState } from "../components/QueryState";
import { Button, DataTableText, ListFilterBar, ListSection, Table } from "../components/ui";
import { useBusinessRequest } from "./client";

export function BusinessMentionsPage({ objectType, listPage, detailPage, objectParam = "itemId" }: {
  objectType: string; listPage: string; detailPage: string; objectParam?: string;
}) {
  const host = useCorePageHost(), runtime = useAdminRuntime(), { getCoreContainer } = usePlatformApplication(), { locale } = useLocale();
  const { call, queryKey } = useBusinessRequest(objectType), epoch = runtime.currentSessionEpoch();
  const client = useQueryClient();
  const [position, setPosition] = useState<{ index: number; cursors: Array<BusinessMentionCursor | undefined> }>({ index: 0, cursors: [undefined] });
  const cursor = position.cursors[position.index], cursorKey = JSON.stringify(cursor ?? null);
  const view = useCoreViewLifetime(JSON.stringify([queryKey, cursorKey]));
  const current = () => view.isCurrent() && runtime.currentSessionEpoch() === epoch && !!host.binding
    && host.binding.coreId === host.page.coreId && host.canAccess(host.page.coreId, host.page.definition.permissions);
  // 保留页签失活也要解除对原请求的订阅。重开后等本次复权完成再显示正文。
  const key = [...queryKey, "mention-page", view.active, view.visibilityEpoch, cursor];
  const query = useQuery({ queryKey: key, enabled: current(),
    queryFn: async ({ signal }) => {
      const active = AbortSignal.any([signal, runtime.currentSessionSignal()]);
      if (!current() || active.aborted) throw new DOMException("原提及页面已失效", "AbortError");
      const page = await call<BusinessMentionPage>("mention-page", cursor ? { cursor } : {}, active);
      if (!current() || active.aborted) throw new DOMException("原提及页面已失效", "AbortError");
      const next = page.nextCursor;
      if (next && cursor && (next.createdAt > cursor.createdAt || next.createdAt === cursor.createdAt && next.id >= cursor.id))
        throw new Error("提及分页位置未向前推进，请刷新后重试");
      return page;
    }, retry: false, staleTime: 0, gcTime: 0, meta: { liveRefresh: false } });
  const busy = query.isPending || query.fetchStatus !== "idle";
  const ready = !busy && query.isSuccess && current();
  const items = ready ? query.data.items : [];
  const stillShown = () => {
    const latest = client.getQueryState(key);
    return ready && current() && latest?.status === "success" && latest.fetchStatus === "idle" && latest.data === query.data;
  };
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const target = (objectId: string) => current() ? coreWorkLocation(host.page,
    { coreId: host.page.coreId, pageId: detailPage, params: { [objectParam]: objectId } }, host.pages, page => {
      try {
        const scope = CoreScopeReferenceSchema.shape.container.parse(getCoreContainer?.(page.coreId, detailPage));
        return page.coreId === host.page.coreId && page.definition.id === detailPage && host.canAccess(page.coreId, page.definition.permissions)
          && scope?.type === host.binding?.container?.type && scope?.id === host.binding?.container?.id;
      } catch { return false; }
    }) : null;
  const move = (direction: -1 | 1) => {
    if (!stillShown() || direction === -1 && position.index === 0 || direction === 1 && !query.data?.nextCursor) return;
    const next = query.data?.nextCursor;
    setPosition(value => {
      if (value !== position) return value;
      return direction === -1 ? { ...value, index: value.index - 1 }
        : { index: value.index + 1, cursors: [...value.cursors.slice(0, value.index + 1), next!] };
    });
  };
  return <CorePage actions={[{ id: "records", kind: "navigate", label: text("返回记录", "Back to records"),
    to: { coreId: host.page.coreId, pageId: listPage } }]}>
    <ListSection title={text("提及我的评论", "Comments mentioning me")}>
      <QueryState loading={busy} error={query.error} hasData={ready} onRetry={query.refetch}
        transitionKey={JSON.stringify([host.lifetimeKey, cursorKey, Boolean(query.error)])}>
        <Table<BusinessMentionPage["items"][number]> rowKey="id" dataSource={items} pagination={false} sorting={false}
          refreshing={query.isFetching} onRefresh={query.refetch}
          locale={{ emptyText: query.data?.nextCursor ? text("本页暂无可查看的提及，可以继续下一页", "No available mentions on this page. Continue to the next page.")
            : text("当前没有可查看的提及", "No available mentions") }}
          columns={[{ title: text("当前评论", "Current comment"), key: "text", render: (_, row) => <DataTableText primary={row.text}
            secondary={new Date(row.updatedAt).toLocaleString(locale)} /> },
          { title: text("操作", "Action"), key: "actions", render: (_, row) => <Button disabled={busy || !target(row.objectId)}
            onClick={() => { const href = target(row.objectId); if (href && stillShown()) host.navigate(href); }}>{text("打开记录", "Open record")}</Button> }]} />
        <nav aria-label={text("提及分页", "Mention pages")}><ListFilterBar>
          <Button disabled={busy || !!query.error || position.index === 0} onClick={() => move(-1)}>{text("上一页", "Previous")}</Button>
          <span>{text(`第 ${position.index + 1} 页`, `Page ${position.index + 1}`)}</span>
          <Button disabled={busy || !!query.error || !query.data?.nextCursor} onClick={() => move(1)}>{text("下一页", "Next")}</Button>
          {position.index > 0 && <Button disabled={busy} onClick={() => {
            if (stillShown()) setPosition({ index: 0, cursors: [undefined] });
          }}>{text("返回最新提及", "Latest mentions")}</Button>}
        </ListFilterBar></nav>
      </QueryState>
    </ListSection>
  </CorePage>;
}
