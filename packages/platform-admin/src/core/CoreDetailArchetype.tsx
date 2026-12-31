/** 只投影原查询的当前记录。页头及返回原任务仍归宿主；此处只解析已登记的列表目标。 */
import type { ReactNode } from "react";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { useLocale } from "../app/locale";
import { QueryState } from "../components/QueryState";
import { ListSection, RecordDetailLayout, RecordDetailStack, RecordFacts, type RecordFact } from "../components/ui";
import { CorePage, useCorePageHost, type CoreAdminPageAction } from "./CorePage";

export interface CoreDetailArchetypeProps<Record> {
  list: CorePageLocation;
  query: { data?: Record; error?: unknown; isPending: boolean; isFetching: boolean; isPlaceholderData?: boolean; refetch(): Promise<unknown> };
  present(record: Record): {
    title: string;
    status?: ReactNode;
    facts: RecordFact[];
    groups?: readonly { key: string; title: string; facts: RecordFact[] }[];
    /** 业务域给出发生时刻和原时区文案；相同时刻保留原顺序。 */
    timeline?: { title: string; events: readonly (RecordFact & { occurredAt: number })[] };
    actions?: readonly Exclude<CoreAdminPageAction<never>, { kind: "save" }>[];
    children?: ReactNode;
  };
}

export function CoreDetailArchetype<Record>({ list, query, present }: CoreDetailArchetypeProps<Record>) {
  const host = useCorePageHost(), { t } = useLocale();
  const target = host.pages.get(corePageKey(list.coreId, list.pageId));
  const canReturn = () => !!target && list.coreId === host.page.coreId && host.pages.get(target.key) === target
    && host.canAccess(target.coreId, target.definition.permissions);
  const onBack = () => {
    if (host.isActive?.() !== false && canReturn()) host.navigate(resolveCorePageLocation(host.pages, list));
  };
  const loading = query.isPlaceholderData || query.isPending || query.isFetching;
  const record = !query.error && !loading && query.data != null ? present(query.data) : undefined;
  const actions = (record?.actions ?? []).filter(action => host.page.definition.purpose !== "original_read" || action.kind === "navigate");
  if (canReturn()) actions.push({ id: "back", kind: "open", label: t("返回列表"), slot: "navigation", open: onBack });
  return <CorePage<never> title={record?.title} actions={actions}>
    <QueryState loading={loading} hasData={!!record} error={query.error ?? (!loading && !record ? new Error("未取得当前记录") : undefined)}
      onRetry={() => query.refetch()}>
      {record && <RecordDetailLayout title={record.title} header={null} onBack={onBack} status={record.status} facts={record.facts}>
        <RecordDetailStack>
          {record.groups?.map(group => <ListSection key={group.key} title={group.title}><RecordFacts items={group.facts} /></ListSection>)}
          {record.children}
          {record.timeline && <ListSection title={record.timeline.title}><RecordFacts layout="rows"
            items={[...record.timeline.events].sort((a, b) => a.occurredAt - b.occurredAt)} /></ListSection>}
        </RecordDetailStack>
      </RecordDetailLayout>}
    </QueryState>
  </CorePage>;
}
