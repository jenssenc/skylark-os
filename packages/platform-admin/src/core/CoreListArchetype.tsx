/** 同一份服务端分页结果供列表、卡片和状态看板使用。业务列、筛选、逐行资格和原操作由 Core 提供。 */
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocale } from "../app/locale";
import { QueryState } from "../components/QueryState";
import { ContentTransition } from "../components/workspace/ContentTransition";
import { EmptyScene, KanbanBoard, ListFilterBar, ListSection, Pagination, Select, Tabs,
  type KanbanBoardProps, type KanbanBusinessBridge, type KanbanCard, type ListBatchAction } from "../components/ui";
import { CorePage, CorePageActions, useCorePageHost, type CoreAdminPageAction } from "./CorePage";
import { CoreListBody, useCoreListPage, type CoreListProps } from "./CoreList";

type ListAction = Exclude<CoreAdminPageAction<never>, { kind: "save" }>;
export interface CoreListArchetypeProps<Row extends object> extends CoreListProps<Row> {
  summary?: ReactNode;
  /** 同页多个列表使用不同的稳定标识。只保存有明确 key 的业务列。 */
  columnWidthKey?: string;
  onScrollSettled?(position: { left: number; top: number }): void;
  actions?: readonly ListAction[];
  preset?: { label: string; value: string; options: { value: string; label: string }[]; onChange(value: string): void };
  /** 仅在已知版本的当前行挂载；行键和版本共同确定原操作对象。 */
  rowActions?: (row: Row) => { revision: string | number; actions: readonly ListAction[] };
  batchActions?: readonly (ListBatchAction<Row> & { permissions: NonNullable<ListAction["permissions"]> })[];
  board?: Required<Pick<KanbanBoardProps, "columns" | "people" | "currentUser" | "title">> & Pick<KanbanBoardProps, "onCardsChange"> & {
    card(row: Row): KanbanCard;
    bridge: Omit<KanbanBusinessBridge, "t"> & Required<Pick<KanbanBusinessBridge, "onOpen">>;
  };
}

export function CoreListArchetype<Row extends object>(props: CoreListArchetypeProps<Row>) {
  const { queryKey, query, pagination, rowActions, rowKey, board, preset, batchActions } = props;
  const { locale, t } = useLocale(), host = useCorePageHost();
  const [view, setView] = useState("list");
  const showBoard = Boolean(board && view === "board");
  const state = useCoreListPage(props);
  const rows = state.busy ? undefined : state.page?.rows;
  const scope = JSON.stringify([host.lifetimeKey, queryKey, pagination.offset, pagination.limit, showBoard]);
  // 浮栏中的确认可能晚于筛选、刷新和切页。原回调不能认领另一次读取的行，即便其 ID 相同。
  const visit = useMemo(() => ({}), [scope, rows]);
  const live = useRef({ visit, batchActions, host, board });
  live.current = { visit, batchActions, host, board };
  const mounted = useRef(true);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const current = () => mounted.current && !!rows && live.current.visit === visit
    && host.isActive?.() !== false && live.current.host.canAccess(host.page.coreId, host.page.definition.permissions);
  const controls = preset ? <><Select<string> aria-label={preset.label} options={preset.options} value={preset.value}
    onChange={value => { preset.onChange(value); if (pagination.offset) pagination.onChange(0, pagination.limit); }} />{props.controls}</> : props.controls;
  const viewTabs = board && <Tabs activeKey={view} onChange={setView} items={[
    { key: "list", label: locale === "en-US" ? "List" : "列表" }, { key: "board", label: locale === "en-US" ? "Board" : "看板" }
  ]} />;
  const writable = host.page.definition.purpose !== "original_read";
  const actions = (props.actions ?? []).filter(action => writable || action.kind === "navigate");
  let columns = props.columns;
  if (!showBoard && rows && rowActions) {
    const slots = new Map<Row, `content:${string}`>();
    rows.forEach((row, index) => {
      const key = typeof rowKey === "function" ? rowKey(row, index) : row[rowKey as keyof Row];
      const declared = rowActions(row);
      const slot = `content:${JSON.stringify([key, declared.revision])}` as const;
      slots.set(row, slot);
      for (const action of declared.actions) if (writable || action.kind === "navigate") actions.push({ ...action, slot,
        id: JSON.stringify([slot, action.id]), emphasis: "secondary" });
    });
    columns = [...(columns ?? []), { key: "actions", title: t("操作"), render: (_, row) => <CorePageActions slot={slots.get(row)!} /> }];
  }
  const members = useMemo(() => new Set(rows), [rows]);
  const batch = writable ? batchActions?.map(action => {
    const selected = () => live.current.batchActions?.find(item => item.key === action.key);
    const allowed = () => {
      const item = selected();
      return !!item && current() && live.current.host.canAccess(host.page.coreId, item.permissions) && item.allowed();
    };
    const eligible = (row: Row) => Boolean(members.has(row) && allowed() && selected()?.eligible(row));
    return { ...action, allowed, eligible, run: async (row: Row, reason: string) => {
      const item = selected();
      if (!item || !eligible(row)) throw new Error(t("当前操作不可用"));
      return item.run(row, reason);
    } };
  }) : undefined;
  return <CorePage<never> summary={rows ? props.summary : undefined} actions={actions} view={viewTabs}>
    <ContentTransition value={showBoard ? "board" : "list"}>
    {board && showBoard ? <ListSection title={props.title} extra={props.extra}>
      {controls && <ListFilterBar>{controls}</ListFilterBar>}
      <QueryState loading={state.busy && !query.error} error={query.error} hasData={Boolean(rows)} onRetry={() => query.refetch()}
        transitionKey={scope}>
        {rows && (rows.length ? <KanbanBoard title={board.title} cards={rows.map(row => board.card(row))} defaultCards={[]}
          columns={board.columns} people={board.people} currentUser={board.currentUser}
          onCardsChange={next => { if (writable && current() && !live.current.board?.bridge.disabled) live.current.board?.onCardsChange?.(next); }}
          bridge={{ ...board.bridge, t,
            canCreate: column => writable && current() && !live.current.board?.bridge.disabled && !!live.current.board?.bridge.canCreate(column),
            onCreate: (column, assignee) => {
              const bridge = live.current.board?.bridge;
              if (writable && current() && bridge && !bridge.disabled && bridge.canCreate(column)) bridge.onCreate(column, assignee);
            },
            onOpen: id => { if (current() && !live.current.board?.bridge.disabled) live.current.board?.bridge.onOpen(id); }
          }} /> : <EmptyScene scene={props.emptyScene} title={props.emptyText ?? t("暂无数据")} />)}
        {!!rows?.length && <Pagination {...state.pager} />}
      </QueryState>
    </ListSection> : <CoreListBody {...props} state={state} columns={columns} controls={controls} batchActions={batch}
      columnWidthKey={props.columnWidthKey && host.binding ? JSON.stringify([host.page.key, host.binding.bindingId, props.columnWidthKey]) : undefined}
      scrollObserver={props.onScrollSettled && { scope, onSettled: position => { if (current()) props.onScrollSettled?.(position); } }} />}
    </ContentTransition>
  </CorePage>;
}
