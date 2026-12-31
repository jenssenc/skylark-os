/** Core分页列表复用原Table/工具栏/分页及QueryState；列和受权数据来自Core，不以一页数量充当总数。 */
import { useEffect, type ReactNode } from "react";
import { ListFilterBar, ListSection, Table } from "../components/ui";
import type { BusinessTableProps } from "../components/ui/Table";
import { QueryState } from "../components/QueryState";

export interface CoreListQuery<Row> {
  data?: { rows: Row[]; total: number };
  isPending: boolean;
  isFetching: boolean;
  /** React Query 的上一页占位没有当前页的总数、选择或办理资格。 */
  isPlaceholderData?: boolean;
  error?: unknown;
  refetch(): Promise<unknown>;
}

export interface CoreListProps<Row extends object> extends Pick<BusinessTableProps<Row>,
  "columns" | "rowSelection" | "compactRow" | "toolbarAction" | "cardView" | "caption" | "emptyScene" | "initiallyHidden"> {
  query: CoreListQuery<Row>;
  queryKey: readonly unknown[];
  pagination: { offset: number; limit: number; onChange: (offset: number, limit: number) => void };
  rowKey: NonNullable<BusinessTableProps<Row>["rowKey"]>;
  title?: ReactNode;
  extra?: ReactNode;
  controls?: ReactNode;
  emptyText?: string;
  /** 排序须进入原服务端查询键。Table 改序时已将页码复位，不在本页二次排序。 */
  sort?: { value: NonNullable<BusinessTableProps<Row>["remoteSort"]>; onChange: NonNullable<BusinessTableProps<Row>["onChange"]> };
}

export function useCoreListPage<Row extends object>({ query, pagination }: CoreListProps<Row>) {
  const { offset, limit, onChange } = pagination;
  const page = query.isPlaceholderData || query.isPending ? undefined : query.data;
  const last = page?.total ? Math.floor((page.total - 1) / limit) * limit : 0;
  const outside = Boolean(page && offset > last);
  useEffect(() => {
    if (outside && !query.isFetching && !query.error) onChange(last, limit);
  }, [outside, query.isFetching, query.error, last, limit, onChange]);
  const busy = !page || query.isFetching || Boolean(query.error) || outside;
  const pager = { current: Math.floor(offset / limit) + 1, pageSize: limit, total: page?.total,
    showSizeChanger: true, disabled: busy, onChange: (next: number, size: number) => {
      if (!busy) onChange(size === limit ? (next - 1) * size : 0, size);
    } };
  return { page: outside ? undefined : page, busy, pager };
}

export function CoreList<Row extends object>(props: CoreListProps<Row>) {
  const state = useCoreListPage(props);
  return <CoreListBody {...props} state={state} />;
}

/** 占位页和越界页不暴露之前的行。刷新时保留表格的原占位和工具栏，卡片、紧凑行不挂旧操作。 */
export function CoreListBody<Row extends object>({ query, queryKey, columns, rowKey, controls, rowSelection, compactRow, sort, columnWidthKey, scrollObserver,
  toolbarAction, title, extra, caption, cardView, emptyScene, emptyText, initiallyHidden, batchActions, state }: CoreListProps<Row> & {
  state: ReturnType<typeof useCoreListPage<Row>>;
  batchActions?: BusinessTableProps<Row>["batchActions"];
  columnWidthKey?: string;
  scrollObserver?: BusinessTableProps<Row>["scrollObserver"];
}) {
  const { page, busy, pager } = state;
  const rows = busy && (compactRow || cardView) ? undefined : page?.rows;
  return <ListSection title={title} extra={extra} controls={query.error ? undefined : controls}>
    {query.error && controls ? <ListFilterBar>{controls}</ListFilterBar> : null}
    {/* 首次列表加载由Table数据区骨架承担，保留列头/筛选；QueryState只负责读取失败与重试。 */}
    <QueryState loading={false} error={query.error} onRetry={() => query.refetch()}
      hasData={Boolean(page)} transitionKey={JSON.stringify(queryKey)}>
      <Table<Row> columns={columns} rowKey={rowKey} dataSource={rows} sorting={!!sort} remoteSort={sort?.value}
        columnWidthKey={columnWidthKey} scrollObserver={busy ? undefined : scrollObserver}
        onChange={sort && !busy ? (...args) => { if (args[3].action === "sort") sort.onChange(...args); } : undefined}
        caption={caption} cardView={cardView} emptyScene={emptyScene} initiallyHidden={initiallyHidden} batchActions={batchActions}
        locale={emptyText ? { emptyText } : undefined}
        compactRow={compactRow} fixedColumns={Boolean(compactRow && !rowSelection)} toolbarAction={toolbarAction}
        rowSelection={rowSelection ? { ...rowSelection, getCheckboxProps: row => {
          const props = rowSelection.getCheckboxProps?.(row);
          return busy ? { ...props, disabled: true } : props ?? {};
        } } : undefined}
        loading={busy} refreshing={query.isFetching} onRefresh={() => query.refetch()}
        pagination={pager} />
    </QueryState>
  </ListSection>;
}
