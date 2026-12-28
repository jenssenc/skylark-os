/** 在册数量时间与库存快照独立。展示原始整数和重叠区间，不把未覆盖时间推作闲置。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, DatePicker, ListSection, RecordDetailStack, RecordFacts, Segmented, Table } from "@rental-os/platform-admin/ui";
import { ASSET_TIME_KINDS, type AssetPeriodView, type AssetTimeGapReason, type AssetUtilizationQuery } from "@rental-os/rental-core";
import type { RentalCatalogPageContext } from "./page-context";

const labels = { registered: "在册", rented: "实际出租", reserved: "预占", buffer: "周转缓冲", maintenance: "养护", control: "管控", transit: "在途", disabled: "停用", idle: "可证闲置" };
const states = { complete: "完整", missing: "缺失", partial: "部分覆盖", conflict: "有冲突", not_applicable: "不适用" };
const issues: Record<AssetTimeGapReason, string> = {
  activation_missing: "启用时间缺失", status_missing: "状态历史缺失", location_missing: "地点缺失", ledger_missing: "库存流水缺失",
  pickup_missing: "取货依据缺失", return_missing: "归还依据缺失", lot_untraced: "无法追溯批次", reservation_missing: "预约依据缺失",
  history_missing: "历史记录缺失", scope_limited: "范围受限", ledger_conflict: "库存流水冲突", source_conflict: "来源冲突",
  over_capacity: "超出在册数量", overlapping_rent: "出租区间重叠"
};
export function UtilizationPanel({ context, view }: { context: RentalCatalogPageContext; view: AssetPeriodView }) {
  const { t, locale } = useLocale();
  const [mode, setMode] = useState("object");
  const [range, setRange] = useState(() => ({ startAt: view.startAt, endAt: Date.parse(view.endAt) > Date.parse(view.observedAt) ? view.observedAt : view.endAt }));
  const params: AssetUtilizationQuery = mode === "stock" ? { kind: "stock", itemGroupId: view.itemGroupId, locationId: view.locationId, ...range }
    : view.target.kind === "lot" ? { kind: "lot", lotId: view.target.id, ...range }
    : { kind: "asset", assetId: view.target.id, ...(mode === "location" && { locationId: view.locationId }), ...range };
  const valid = Date.parse(range.startAt) < Date.parse(range.endAt) && Date.parse(range.endAt) <= Date.now();
  const query = useQuery({ queryKey: ["rental-core", "utilization", context.scopeKey, params], enabled: valid, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = await context.api.assetUtilization(params, { signal });
      const target = result.target;
      const matches = target.kind === "stock" ? params.kind === "stock" && target.itemGroupId === params.itemGroupId && target.locationId === params.locationId
        : target.kind === "lot" ? params.kind === "lot" && target.lotId === params.lotId
        : params.kind === "asset" && target.assetId === params.assetId && target.locationId === params.locationId;
      if (!matches || Date.parse(result.window.startAt) !== Date.parse(range.startAt) || Date.parse(result.window.endAt) !== Date.parse(range.endAt))
        throw new Error(t("经营范围已变化"));
      return result;
    } });
  const data = valid && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const at = (time: string) => new Intl.DateTimeFormat(locale, { timeZone: data?.timeZone ?? view.timeZone, dateStyle: "medium", timeStyle: "medium" }).format(new Date(time));
  const span = (row: { startAt: string; endAt: string }) => <>{at(row.startAt)}<br />{at(row.endAt)}</>;
  return <RecordDetailStack>
    <Segmented value={mode} onChange={value => setMode(String(value))} options={[
      { value: "object", label: t(view.target.kind === "asset" ? "单件资产" : "经营批次") },
      ...(view.target.kind === "asset" ? [{ value: "location", label: t("仅本地点") }] : [{ value: "stock", label: t("同地点商品库存池") }])
    ]} />
    <DatePicker.RangePicker showTime allowClear={false} value={valid ? [dayjs(range.startAt), dayjs(range.endAt)] : null}
      onChange={dates => { if (dates?.[0] && dates[1]) setRange({ startAt: dates[0].toISOString(), endAt: dates[1].toISOString() }); }} />
    <p>{t("选择区间时区")} · {Intl.DateTimeFormat().resolvedOptions().timeZone} · {t("含起不含止")}</p>
    {!valid ? <Alert type="warning" title={t("请选择已发生的时段")} /> : <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {data && <RecordDetailStack>
        <RecordFacts items={[
          { key: "status", label: t("历史覆盖"), value: t(states[data.status]) },
          { key: "covered", label: t("覆盖时长（毫秒）"), value: data.coveredMillis.toLocaleString(locale) },
          { key: "zone", label: t("时区"), value: data.timeZone }, { key: "asOf", label: t("截至时点"), value: at(data.window.asOf) },
          { key: "utilization", label: t("在册利用率"), value: data.utilizationPercent == null ? t(data.status === "not_applicable" ? "不适用" : "待核实") : data.utilizationPercent + "%" },
          { key: "raw", label: t("原始比值"), value: data.rawPercent == null ? "—" : data.rawPercent + "%" }
        ]} />
        {data.gaps.length > 0 && <ListSection title={t("待核缺口")}><Table dataSource={data.gaps} rowKey={row => JSON.stringify(row)} pagination={{ pageSize: 10 }} columns={[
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
          { title: t("数量"), dataIndex: "quantity" }, { title: t("地点"), render: (_, row) => row.locationId ?? "—" }, { title: t("来源"), dataIndex: "sourceId" }
        ]} /></ListSection>
      </RecordDetailStack>}
    </QueryState>}
  </RecordDetailStack>;
}
