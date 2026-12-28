/** 退出单从原资产或批次进入，目录保留筛选和游标。原操作可独立于当前列表恢复。 */
import { useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { CorePage, QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableText, Input, ListFilterBar, ListFilterItem, ListSection, RecordDetailStack, Select, Table } from "@rental-os/platform-admin/ui";
import { ASSET_EXIT_ACTIONS, ASSET_EXIT_STATUSES, ASSET_EXIT_TYPES, AssetExitListQuerySchema, type AssetExitAction,
  type AssetExitCommand, type AssetExitListQuery, type AssetExitReceipt } from "@rental-os/rental-core";
import { AssetExitDetails, ExitSource, ExitStatus, exitStates } from "./AssetExitDetails";
import { AssetExitEditor, exitActions, exitTypes, type ExitEdit } from "./AssetExitEditor";
import type { RentalCatalogPageContext } from "./page-context";
import { assetExitLocation, RENTAL_CATALOG_PAGES } from "./pages";
import { useAssetOperation } from "./useAssetOperation";

type ExitRef = { id: string; operationId: string; action: AssetExitAction; expectedRevision: number };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function parseExit(value: unknown) {
  const ref = value as ExitRef | undefined;
  return ref && Object.keys(ref).length === 4 && typeof ref.id === "string" && uuid.test(ref.id) && ASSET_EXIT_ACTIONS.includes(ref.action)
    && typeof ref.operationId === "string" && uuid.test(ref.operationId) && Number.isSafeInteger(ref.expectedRevision)
    && (ref.action === "propose" ? ref.expectedRevision === 0 : ref.expectedRevision > 0) ? ref : null;
}

export function AssetExitsPage(context: RentalCatalogPageContext) {
  const { exitId } = useParams(), [params, setParams] = useSearchParams(), { t } = useLocale();
  const filters = AssetExitListQuerySchema.safeParse(Object.fromEntries(params));
  if (!filters.success || exitId && !uuid.test(exitId)) return <CorePage title={t("资产退出")}><Alert type="warning" title={t("资产退出筛选无效")}
    action={!exitId && <Button onClick={() => setParams({})}>{t("清空筛选")}</Button>} /></CorePage>;
  return <Exits key={JSON.stringify([context.scopeKey, exitId, filters.data])} context={context} exitId={exitId} filters={filters.data} />;
}

function Exits({ context, exitId, filters }: { context: RentalCatalogPageContext; exitId?: string; filters: AssetExitListQuery }) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const [params, setParams] = useSearchParams(), [targetId, setTargetId] = useState(filters.targetId ?? "");
  const { api, scopeKey, actorId } = context;
  const [editing, setEditing] = useState<ExitEdit>(), [receipt, setReceipt] = useState<Exclude<AssetExitReceipt, { status: "unknown" }>>();
  const [denied, setDenied] = useState(false);
  const mayRead = () => !!scopeKey && scopeKey === context.currentScopeKey() && host.canAccess("rental", RENTAL_CATALOG_PAGES.exits.permissions);
  const has = (resource: string, action: string) => host.canAccess("rental", [{ resource, action }]);
  const allowed = (edit: ExitEdit) => {
    if (!mayRead() || denied || !actorId) return false;
    const exit = (action: string) => has("asset.exit", action);
    if (edit.action === "propose") return exit("manage") && !!edit.source.remainingQuantity && edit.source.remainingQuantity > 0;
    const { record, conflicts } = edit.view, { status, approval, funds } = record;
    const inReview = status === "proposed" || status === "blocked" || status === "checked";
    switch (edit.action) {
      case "check": return inReview && exit("manage");
      case "cancel": return (inReview || status === "approved") && exit("manage");
      case "approve": return status === "checked" && !conflicts.length && record.createdBy !== actorId && exit("approve");
      case "reject": return inReview && record.createdBy !== actorId && exit("approve");
      case "dispose": return status === "approved" && !!approval && Date.parse(approval.validUntil) > Date.now()
        && approval.revision === record.revision && !conflicts.length && has("asset", "manage") && exit("dispose");
      default: return status === "disposed" && !!funds && !!edit.view.cash && exit("cash") && (has("finance", "view") || has("finance", "reconcile"))
        && ("original" in edit ? edit.original.action === "receive" && edit.view.cash.includes(edit.original) : funds.outstanding > 0);
    }
  };
  const original = useAssetOperation<ExitRef, AssetExitReceipt>(context, {
    name: "asset-exit", parse: parseExit, current: mayRead,
    onDenied: () => { setDenied(true); setReceipt(undefined); setEditing(undefined); },
    original: ref => api.exitReceipt(ref.id, ref.action, ref.operationId),
    matches: (ref, value) => ref.id === value.id && ref.action === value.action && (value.status === "committed"
      ? value.revision === ref.expectedRevision + 1 && ASSET_EXIT_STATUSES.includes(value.exitStatus)
      : value.status === "rejected" && value.expectedRevision === ref.expectedRevision && !!value.message)
  });
  const { pending, busy } = original;
  const blocked = !!pending || busy || original.blocked;
  const base = { retry: false, refetchOnWindowFocus: !editing, refetchOnReconnect: !editing, refetchOnMount: "always" as const, gcTime: 0, meta: { liveRefresh: false } };
  const list = useQuery({ ...base, queryKey: ["rental-core", "exits", scopeKey, filters], enabled: mayRead() && !exitId,
    queryFn: async ({ signal }) => {
      const value = await api.exits(filters, { signal });
      if (value.after !== (filters.after ?? null) || value.rows.some(row => filters.kind && row.fields.target.kind !== filters.kind
        || filters.targetId && row.fields.target.id !== filters.targetId || filters.type && row.fields.type !== filters.type
        || filters.status && row.status !== filters.status || filters.locationId && row.fields.target.locationId !== filters.locationId))
        throw new Error(t("经营范围已变化"));
      return value;
    } });
  const read = useQuery({ ...base, queryKey: ["rental-core", "asset-exit", scopeKey, exitId], enabled: mayRead() && !!exitId,
    queryFn: async ({ signal }) => {
      const value = await api.exit(exitId!, { signal });
      if (value.record.id !== exitId) throw new Error(t("经营范围已变化"));
      return value;
    } });
  const mayPropose = !exitId && !!filters.kind && !!filters.targetId && mayRead() && has("asset.exit", "manage");
  const subject = useQuery({ ...base, queryKey: ["rental-core", "exit-source", scopeKey, filters.kind, filters.targetId], enabled: mayPropose,
    queryFn: async ({ signal }) => {
      const value = await api.exitSource(filters.kind!, filters.targetId!, { signal });
      if (value.target.kind !== filters.kind || value.target.id !== filters.targetId) throw new Error(t("经营范围已变化"));
      return value;
    } });
  const places = useQuery({ ...base, queryKey: ["rental-core", "exit-places", scopeKey], enabled: !exitId && mayRead() && has("station", "view"),
    queryFn: ({ signal }) => api.locations({ signal }) });
  const locations = places.isSuccess && !places.isPlaceholderData && has("station", "view") ? places.data.map(item => ({ label: item.name, value: item.id })) : [];
  const source = mayPropose && subject.isSuccess && !subject.isPlaceholderData && subject.fetchStatus === "idle" ? subject.data : undefined;
  const view = read.isSuccess && !read.isPlaceholderData && read.fetchStatus === "idle" ? read.data : undefined;
  const data = list.isSuccess && !list.isPlaceholderData && list.fetchStatus === "idle" ? list.data : undefined;
  const checkEdit = (edit: ExitEdit) => allowed(edit) && (edit.action === "propose" ? source === edit.source : view === edit.view);
  const live = useRef({ checkEdit, editing }); live.current = { checkEdit, editing };
  const navigate = (id?: string) => {
    original.check();
    host.navigate(resolveCorePageLocation(host.pages, assetExitLocation(id)) + (params.size ? "?" + params.toString() : ""));
  };
  const change = (patch: AssetExitListQuery) => {
    const next = new URLSearchParams(params);
    next.delete("after");
    for (const [key, value] of Object.entries(patch)) value ? next.set(key, value) : next.delete(key);
    setParams(next, { replace: true });
  };
  const refresh = async () => {
    original.check();
    if (exitId) await read.refetch({ throwOnError: true });
    else {
      await list.refetch({ throwOnError: true });
      if (mayPropose) await subject.refetch();
    }
    original.check(); setDenied(false);
  };
  const finish = (result: Exclude<AssetExitReceipt, { status: "unknown" }>) => {
    original.check(); setReceipt(result);
    if (result.status === "rejected") throw new Error(t(result.message));
    setEditing(undefined);
    if (!exitId || exitId === result.id) void refresh().catch(() => { /* 读取失败由原查询呈现，已核收据继续可见。 */ });
  };
  const recover = async () => finish(await original.run());
  const submit = async (command: AssetExitCommand) => {
    if (!editing) throw new Error(t("退出单已变化，请重新核对"));
    const id = editing.action === "propose" ? crypto.randomUUID() : editing.view.record.id;
    const ref = { id, operationId: command.operationId, action: editing.action, expectedRevision: command.expectedRevision };
    setReceipt(undefined);
    const response = await original.run({ ref, assertWrite: () => {
      if (live.current.editing !== editing || !live.current.checkEdit(editing)) throw new Error(t("退出单已变化，请重新核对"));
    }, send: () => api.exitCommand(id, editing.action, command) });
    finish(response);
  };
  const control = (edit: ExitEdit) => checkEdit(edit) && <Button disabled={blocked} onClick={() => {
    original.check(); if (live.current.checkEdit(edit)) setEditing(edit);
  }}>{t(exitActions[edit.action])}</Button>;
  if (!mayRead() || denied) return <CorePage title={t("资产退出")}><Alert type="warning" title={t("经营读取受限")}
    action={mayRead() && <ActionButton label={t("刷新")} onAction={refresh} />} /></CorePage>;
  return <CorePage title={t(exitId ? "退出单详情" : "资产退出")} actions={[
    ...(exitId ? [{ id: "list", kind: "open" as const, label: { default: t("返回退出清单") }, slot: "navigation" as const, open: () => navigate() }] : []),
    { id: "refresh", kind: "command", slot: "tools", label: { default: t("刷新") }, execute: refresh, pending: read.isFetching || list.isFetching, disabled: !!editing }
  ]}>
    <RecordDetailStack>
      {original.blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
      {pending && <Alert type="warning" title={t("办理结果待核，请查询原操作")} description={[pending.id, t(exitActions[pending.action]), pending.operationId].join(" · ")}
        action={<ActionButton label={t("核对原操作")} disabled={original.blocked} pending={busy} onAction={recover} />} />}
      {receipt && <Alert type={receipt.status === "committed" ? "success" : "error"} title={receipt.status === "committed" ? t("已核实原操作") : t(receipt.message)}
        description={[receipt.id, t(exitActions[receipt.action]), receipt.operationId, ...(receipt.status === "committed" ? [t(exitStates[receipt.exitStatus])] : [])].join(" · ")}
        action={receipt.status === "committed" && exitId !== receipt.id && <Button onClick={() => navigate(receipt.id)}>{t("查看详情")}</Button>} />}
      {exitId ? <QueryState loading={read.isFetching || read.isPending} error={read.error} onRetry={refresh}>
        {view && <AssetExitDetails context={context} view={view} control={control} check={original.check} />}
      </QueryState> : <>
        <ListFilterBar>
          <ListFilterItem><Select allowClear aria-label={t("经营对象")} placeholder={t("经营对象")} value={filters.kind}
            options={[{ value: "asset", label: t("单件资产") }, { value: "lot", label: t("经营批次") }]} onChange={kind => change({ kind })} /></ListFilterItem>
          <ListFilterItem width="search"><Input allowClear aria-label={t("对象编号")} placeholder={t("对象编号")} value={targetId} maxLength={191}
            onChange={event => setTargetId(event.target.value)} onPressEnter={() => change({ targetId: targetId.trim() })} /></ListFilterItem>
          <ListFilterItem kind="action"><Button onClick={() => change({ targetId: targetId.trim() })}>{t("查询")}</Button></ListFilterItem>
          <ListFilterItem><Select allowClear aria-label={t("退出方式")} placeholder={t("退出方式")} value={filters.type}
            options={ASSET_EXIT_TYPES.map(value => ({ value, label: t(exitTypes[value]) }))} onChange={type => change({ type })} /></ListFilterItem>
          <ListFilterItem><Select allowClear aria-label={t("状态")} placeholder={t("全部状态")} value={filters.status}
            options={ASSET_EXIT_STATUSES.map(value => ({ value, label: t(exitStates[value]) }))} onChange={status => change({ status })} /></ListFilterItem>
          {locations.length > 0 && <ListFilterItem><Select allowClear aria-label={t("地点")} placeholder={t("全部地点")} value={filters.locationId}
            options={locations} onChange={locationId => change({ locationId })} /></ListFilterItem>}
          <ListFilterItem kind="action"><Button onClick={() => setParams({})}>{t("清空筛选")}</Button></ListFilterItem>
        </ListFilterBar>
        {mayPropose && <QueryState loading={subject.isPending || subject.isFetching} error={subject.error} onRetry={() => subject.refetch({ throwOnError: true })}>
          {source && <ListSection title={t("当前经营档案")} extra={control({ action: "propose", source })}><ExitSource source={source} /></ListSection>}
        </QueryState>}
        <QueryState loading={list.isPending || list.isFetching} error={list.error} onRetry={refresh}>
          <Table rowKey="id" dataSource={data?.rows} pagination={false} scroll={{ x: "max-content" }} onRefresh={refresh} columns={[
            { title: t("经营对象"), render: (_, row) => <DataTableText primary={row.source.label} secondary={row.fields.target.id} /> },
            { title: t("退出方式"), render: (_, row) => t(exitTypes[row.fields.type]) }, { title: t("退出数量"), render: (_, row) => row.fields.quantity + " " + row.source.unit },
            { title: t("地点"), render: (_, row) => locations.find(item => item.value === row.fields.target.locationId)?.label ?? row.fields.target.locationId },
            { title: t("状态"), render: (_, row) => <ExitStatus value={row.status} /> }, { title: t("退出单号"), dataIndex: "id" },
            { title: t("登记时间"), render: (_, row) => new Intl.DateTimeFormat(locale, { timeZone: data?.timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(row.updatedAt)) },
            { title: t("操作"), render: (_, row) => <Button onClick={() => navigate(row.id)}>{t("查看详情")}</Button> }
          ]} />
          <Button disabled={!filters.after} onClick={() => change({ after: undefined })}>{t("首页")}</Button>
          <Button disabled={!data?.nextAfter} onClick={() => change({ after: data?.nextAfter ?? undefined })}>{t("下一页")}</Button>
        </QueryState>
      </>}
      {editing && (checkEdit(editing) ? <AssetExitEditor edit={editing} places={locations} disabled={blocked} submit={submit}
        recover={pending && !busy && !original.blocked ? recover : undefined} onClose={() => setEditing(undefined)} />
        : <Alert type="warning" title={t("退出单已变化，请重新核对")} action={<Button onClick={() => setEditing(undefined)}>{t("放弃本次编辑")}</Button>} />)}
    </RecordDetailStack>
  </CorePage>;
}
