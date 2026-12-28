/** 在册数量时间与库存快照独立。展示原始整数和重叠区间，不把未覆盖时间推作闲置。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DatePicker, ListSection, RecordDetailStack, RecordFacts, Segmented, Table } from "@rental-os/platform-admin/ui";
import { ASSET_TIME_KINDS, type AssetTimeFact, type AssetTimeGapReason, type AssetUtilizationQuery } from "@rental-os/rental-core";
import { businessDateKey, businessInstantAt } from "@rental-os/rental-core/business-day";
import { businessDateBinding, businessInstantValid } from "../business-date";
import type { RentalCatalogPageContext } from "./page-context";
import { RENTAL_CATALOG_PAGES } from "./pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";

const labels = { registered: "在册", rented: "实际出租", reserved: "预占", buffer: "周转缓冲", maintenance: "养护", control: "管控", transit: "在途", disabled: "停用", idle: "可证闲置" };
const states = { complete: "完整", missing: "缺失", partial: "部分覆盖", conflict: "有冲突", not_applicable: "不适用" };
const issues: Record<AssetTimeGapReason, string> = {
  activation_missing: "启用时间缺失", status_missing: "状态历史缺失", location_missing: "地点缺失", ledger_missing: "库存流水缺失",
  pickup_missing: "取货依据缺失", return_missing: "归还依据缺失", lot_untraced: "无法追溯批次", reservation_missing: "预约依据缺失",
  history_missing: "历史记录缺失", scope_limited: "范围受限", ledger_conflict: "库存流水冲突", source_conflict: "来源冲突",
  over_capacity: "超出在册数量", overlapping_rent: "出租区间重叠"
};
type Subject = { timeZone: string; locationId: string } & (
  { kind: "asset"; id: string } | { kind: "lot"; id: string; itemGroupId: string }
);
type Range = { startAt: string; endAt: string };

// 原档案与批次可单独查经营时间。这里不读取财务期间，避免要求额外的成本、收支和退出权限。
export function UtilizationSection({ context, subject, effectiveTo }: {
  context: RentalCatalogPageContext; subject: Subject; effectiveTo?: string | null;
}) {
  const { t } = useLocale(), host = useCorePageHost();
  const [range, setRange] = useState<Range>();
  if (!host.canAccess("rental", [{ resource: "asset.profit", action: "view" }, { resource: "order", action: "view" }])) return null;
  const toggle = () => {
    if (range) return setRange(undefined);
    const end = effectiveTo ? Math.min(Date.now(), Date.parse(effectiveTo)) : Date.now();
    const month = businessDateKey(new Date(end - 1).toISOString(), subject.timeZone).slice(0, 7);
    const start = businessInstantAt(month + "-01", 0, subject.timeZone);
    setRange({ startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() });
  };
  return <ListSection title={t("历史利用率")} extra={<Button aria-expanded={!!range} onClick={toggle}>{t(range ? "收起" : "查看详情")}</Button>}>
    {range && <UtilizationPanel context={context} subject={subject} initial={range} />}
  </ListSection>;
}

export function UtilizationPanel({ context, subject, initial }: {
  context: RentalCatalogPageContext; subject: Subject; initial: Range;
}) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const [mode, setMode] = useState("object");
  const [range, setRange] = useState(initial);
  const { timeZone, locationId } = subject;
  const params: AssetUtilizationQuery = subject.kind === "asset"
    ? { kind: "asset", assetId: subject.id, ...(mode === "location" && { locationId }), ...range }
    : mode === "stock" ? { kind: "stock", itemGroupId: subject.itemGroupId, locationId, ...range }
    : { kind: "lot", lotId: subject.id, ...range };
  const start = businessDateBinding(timeZone, range.startAt), end = businessDateBinding(timeZone, range.endAt);
  const canRead = () => !!context.scopeKey && context.currentScopeKey() === context.scopeKey
    && host.canAccess("rental", [{ resource: "asset.profit", action: "view" }, { resource: "order", action: "view" }]);
  const valid = businessInstantValid(range.startAt) && businessInstantValid(range.endAt)
    && Date.parse(range.startAt) < Date.parse(range.endAt) && Date.parse(range.endAt) <= Date.now();
  const query = useQuery({ queryKey: ["rental-core", "utilization", context.scopeKey, params, timeZone], enabled: valid && canRead(),
    retry: false, gcTime: 0, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const result = await context.api.assetUtilization(params, { signal });
      const target = result.target;
      const matches = target.kind === "stock" ? params.kind === "stock" && target.itemGroupId === params.itemGroupId && target.locationId === params.locationId
        : target.kind === "lot" ? params.kind === "lot" && target.lotId === params.lotId
        : params.kind === "asset" && target.assetId === params.assetId && target.locationId === params.locationId;
      if (!matches || signal.aborted || result.timeZone !== timeZone || !canRead()
        || Date.parse(result.window.startAt) !== Date.parse(range.startAt) || Date.parse(result.window.endAt) !== Date.parse(range.endAt))
        throw new Error(t("经营范围已变化"));
      return result;
    } });
  if (!canRead()) return <Alert type="warning" title={t("经营读取受限")} />;
  const data = valid && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  // 只有单件的工单和管控明确提供原对象号。在途还可能是交接事件，不能当成调拨单号。
  const sourceLink = (row: AssetTimeFact) => {
    if (subject.kind !== "asset" || (row.kind !== "maintenance" && row.kind !== "control")) return row.sourceId;
    const page = row.kind === "maintenance" ? rentalWorkOrderLocation(row.sourceId)
      : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.controls.id };
    const definition = host.pages.get(corePageKey(page.coreId, page.pageId))?.definition;
    if (!definition || !host.canAccess(page.coreId, definition.permissions)) return row.sourceId;
    return <Button type="link" onClick={() => {
      if (!canRead() || !host.canAccess(page.coreId, definition.permissions) || !data?.sources.includes(row)) return;
      const filter = row.kind === "control" ? "?" + new URLSearchParams({ assetId: subject.id, controlId: row.sourceId }) : "";
      host.navigate(resolveCorePageLocation(host.pages, page) + filter);
    }}>{row.sourceId}</Button>;
  };
  const formatter = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (time: string) => formatter.format(new Date(time));
  const span = (row: { startAt: string; endAt: string }) => <>{at(row.startAt)}<br />{at(row.endAt)}</>;
  return <RecordDetailStack>
    <Segmented value={mode} onChange={value => setMode(String(value))} options={[
      { value: "object", label: t(subject.kind === "asset" ? "单件资产" : "经营批次") },
      ...(subject.kind === "asset" ? [{ value: "location", label: t("仅本地点") }] : [{ value: "stock", label: t("同地点商品库存池") }])
    ]} />
    <DatePicker.RangePicker showTime needConfirm showNow={false} allowClear={false} style={{ maxWidth: "100%" }}
      value={[start.getValueProps(range.startAt).value, end.getValueProps(range.endAt).value]}
      onChange={dates => {
        const startAt = start.getValueFromEvent(dates?.[0]), endAt = end.getValueFromEvent(dates?.[1]);
        if (startAt && endAt) setRange({ startAt, endAt });
      }} />
    <p>{t("选择区间时区")} · {timeZone} · {t("含起不含止")}{mode !== "object" && " · " + locationId}</p>
    {!valid ? <Alert type="warning" title={t("请选择已发生的时段")} /> : <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {data && <RecordDetailStack>
        <RecordFacts items={[
          { key: "status", label: t("历史覆盖"), value: t(states[data.status]) },
          { key: "covered", label: t("覆盖时长（毫秒）"), value: data.coveredMillis.toLocaleString(locale) },
          { key: "zone", label: t("时区"), value: data.timeZone }, { key: "asOf", label: t("截至时点"), value: at(data.window.asOf) },
          { key: "utilization", label: t("在册利用率"), value: data.utilizationPercent == null ? t(data.status === "not_applicable" ? "不适用" : "待核实") : data.utilizationPercent + "%" },
          { key: "raw", label: t("原始比值"), value: data.rawPercent == null ? "—" : data.rawPercent + "%" }
        ]} />
        {data.target.kind === "lot" && data.gaps.some(gap => gap.reason === "lot_untraced") &&
          <Alert type="warning" title={t("本批次有待核份额")} description={t("实际出租只列已归集且核实交接的数量时间。其余份额的占用与闲置情况待核，可切换到同地点商品库存池查看整体情况。")} />}
        {data.gaps.length > 0 && <ListSection title={t("待核缺口")}><Table dataSource={data.gaps} rowKey={row => JSON.stringify(row)} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} columns={[
          { title: t("期间"), render: (_, row) => span(row) }, { title: t("原因"), render: (_, row) => t(issues[row.reason]) },
          { title: t("来源"), render: (_, row) => row.sourceId ?? "—" }
        ]} /></ListSection>}
        <ListSection title={t("数量时间") + " · " + data.unit + " × " + t("毫秒")}><RecordFacts items={[...ASSET_TIME_KINDS, "idle" as const].map(key =>
          ({ key, label: t(labels[key]), value: data.quantityMillis[key] ?? t("待核实") }))} /></ListSection>
        <ListSection title={t("经营区间")}><Table dataSource={data.slices} rowKey="startAt" pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
          { title: t("期间"), render: (_, row) => span(row) }, { title: t("区间重叠"), render: (_, row) => t(row.overlap ? "是" : "否") },
          ...ASSET_TIME_KINDS.map(kind => ({ title: t(labels[kind]), dataIndex: ["quantities", kind] })),
          { title: t("可证闲置"), render: (_, row) => row.idle ?? t("待核实") }, { title: t("原因"), render: (_, row) => row.issues.map(key => t(issues[key])).join("、") || "—" }
        ]} /></ListSection>
        <ListSection title={t("原始来源")}><Table dataSource={data.sources} rowKey={row => JSON.stringify(row)} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
          { title: t("期间"), render: (_, row) => span(row) }, { title: t("类型"), render: (_, row) => t(labels[row.kind]) },
          { title: t("数量"), dataIndex: "quantity" }, { title: t("地点"), render: (_, row) => row.locationId ?? "—" }, { title: t("来源"), render: (_, row) => sourceLink(row) }
        ]} /></ListSection>
      </RecordDetailStack>}
    </QueryState>}
  </RecordDetailStack>;
}
