/** 固定组合只取登记和重组产生的成员版本。组合汇总取服务端分组，待归属原笔只供追溯。 */
import { useLayoutEffect, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DatePicker, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordFacts, Select, Table } from "@rental-os/platform-admin/ui";
import { ASSET_REPORT_BASES, periodMonth, type AssetPeriodAmounts, type CompositionAccountingEntry,
  type CompositionAccountingGap, type CompositionAccountingView, type FixedCompositionView } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { accountingGap, accountingMetrics, reportBases, reportTaxes } from "./asset-accounting-messages";
import { periodOrigins, usePeriodSource } from "./AssetPeriodLedger";
import { assetPeriodLocation, RENTAL_CATALOG_PAGES } from "./pages";
import type { RentalCatalogPageContext } from "./page-context";

const gaps: Partial<Record<CompositionAccountingGap, string>> = {
  outside_interval: "所选月份在成员有效期外", partial_quantity: "仅部分数量入组，整笔金额待归属",
  source_changed: "成员来源已变化", source_conflict: "成员原件存在重复",
  currency_missing: "原成员经营币种待核",
  membership_unverified: "截至该版本尚未登记成员", service_interval_unverified: "原服务期间待核",
  crosses_revision: "原服务期间跨越成员版本", no_entries: "本月暂无可归属流水"
};
const gapLabel = (code: string) => Object.hasOwn(gaps, code) ? gaps[code as CompositionAccountingGap]! : accountingGap(code);
type Member = CompositionAccountingView["members"][number];
const keyOf = (row: Member) => row.source.kind + ":" + row.source.id;

export function CompositionAccountingPanel({ context, data, check, refresh }: {
  context: RentalCatalogPageContext; data: FixedCompositionView; check(): void; refresh(): Promise<void>;
}) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const [params, setParams] = useSearchParams();
  const { record, history, timeZone } = data;
  const versions = history.filter(event => event.action !== "close").map(event => event.after);
  const version = params.has("revision") ? versions.find(row => String(row.revision) === params.get("revision")) : versions.at(-1);
  const month = params.get("month") ?? businessDateKey(new Date().toISOString(), timeZone).slice(0, 7);
  const basis = ASSET_REPORT_BASES.find(value => value === (params.get("basis") ?? "current"));
  const valid = !!version && !!basis && periodMonth.safeParse(month).success;
  const requested = valid && params.get("accounting") === "1";
  const update = (patch: Record<string, string>, read = false) => {
    check();
    const next = new URLSearchParams(params);
    next.delete("member");
    next.set("accounting", read ? "1" : "0");
    for (const [key, value] of Object.entries(patch)) next.set(key, value);
    setParams(next, { replace: true });
  };
  const canRead = () => context.scopeKey === context.currentScopeKey()
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.accounting.permissions)
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.fixedCompositionDetail.permissions);
  const query = useQuery({
    queryKey: ["rental-core", "composition-accounting", context.scopeKey, record.id, record.revision, version?.revision, month, basis],
    enabled: requested && canRead(), retry: false, gcTime: 0, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      check();
      if (!valid || !canRead()) throw new Error(t("经营读取受限"));
      const view = await context.api.compositionAccounting(record.id, { revision: version.revision, month, basis }, { signal });
      check();
      if (signal.aborted || !canRead() || view.id !== record.id || view.headRevision !== record.revision
        || view.revision !== version.revision || view.month !== month || view.basis !== basis || view.timeZone !== timeZone
        || view.members.length !== version.members.length || view.members.some((member, index) => {
          const expected = version.members[index];
          return member.source.id !== expected.source.id || member.source.kind !== expected.source.kind
            || member.source.revision !== expected.source.revision || member.quantity !== expected.quantity;
        })) throw new Error(t("固定组合成员已变化，请重新核对"));
      return view;
    }
  });
  const view = requested && canRead() && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const member = params.has("member") ? view?.members.find(row => keyOf(row) === params.get("member")) : view?.members[0];
  const snapshot = useRef(member);
  useLayoutEffect(() => {
    snapshot.current = member;
    return () => { snapshot.current = undefined; };
  }, [member]);
  const checkMember = () => {
    check();
    if (!member || !canRead() || snapshot.current !== member) throw new Error(t("固定组合页面已失效"));
  };
  const source = usePeriodSource(context, checkMember, member?.source);
  const clock = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (iso: string) => clock.format(new Date(iso));
  const period = RENTAL_CATALOG_PAGES.period;
  const canOpenPeriod = () => host.pages.has(corePageKey("rental", period.id)) && host.canAccess("rental", period.permissions);
  const openPeriod = () => {
    checkMember();
    if (!view || !member || !canOpenPeriod()) return;
    const to = assetPeriodLocation(member.source.kind, member.source.id);
    const search = new URLSearchParams({ month: view.month, tab: view.basis === "current" ? "preview" : view.basis });
    host.navigate(resolveCorePageLocation(host.pages, to) + "?" + search);
  };
  const entries = (rows: Array<{ entry: CompositionAccountingEntry; reason?: CompositionAccountingGap }>) =>
    <Table dataSource={rows.map((row, position) => ({ ...row, position }))} rowKey="position"
      pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
      { title: t("核算项"), render: (_, row) => t(accountingMetrics[row.entry.metric]) },
      { title: t("原始来源"), render: (_, { entry }) => <>{t(periodOrigins[entry.source])} · {source(entry.source, entry.sourceId, entry)}</> },
      { title: t("原始记录"), render: (_, { entry }) => entry.key + " · " + t("修订") + " " + entry.revision },
      { title: t("金额"), render: (_, { entry }) => member?.currency ? <OrderMoney value={entry.amount} currency={member.currency} /> : t("待核实") },
      { title: t("税口径"), render: (_, { entry }) => t(reportTaxes[entry.taxBasis]) },
      { title: t("归属月份"), render: (_, { entry }) => entry.month + " · " + at(entry.occurredAt) },
      { title: t("登记月份"), render: (_, { entry }) => entry.recordedMonth + " · " + at(entry.recordedAt) },
      { title: t("待核原因"), render: (_, row) => row.reason ? t(gapLabel(row.reason)) : "—" }
    ]} />;
  if (!canRead()) return null;
  return <ListSection title={t("组合经营核对")}><RecordDetailStack>
    <ListFilterBar>
      <ListFilterItem label={t("成员版本")}><Select aria-label={t("成员版本")} value={version?.revision}
        options={versions.map(row => ({ value: row.revision, label: row.revision + " · " + at(row.effectiveFrom) }))}
        onChange={revision => update({ revision: String(revision) })} /></ListFilterItem>
      <ListFilterItem label={t("经营月份")} width="date"><DatePicker picker="month" allowClear={false}
        value={periodMonth.safeParse(month).success ? dayjs(month) : null} onChange={date => { if (date) update({ month: date.format("YYYY-MM") }); }} /></ListFilterItem>
      <ListFilterItem label={t("核对口径")}><Select aria-label={t("核对口径")} value={basis}
        options={ASSET_REPORT_BASES.map(value => ({ value, label: t(reportBases[value]) }))} onChange={basis => update({ basis })} /></ListFilterItem>
      <ListFilterItem kind="action"><ActionButton label={t(requested ? "刷新" : "查询")} disabled={!valid} pending={query.isFetching}
        onAction={async () => {
          if (requested) await query.refetch({ throwOnError: true });
          else if (valid) update({ revision: String(version.revision), month, basis }, true);
        }} /></ListFilterItem>
    </ListFilterBar>
    {!valid && <Alert type="warning" title={t("请指定固定组合成员版本、经营月份和查询口径")} />}
    {requested && <QueryState loading={query.isFetching} error={query.error} onRetry={refresh}>
      {view && <RecordDetailStack>
        <RecordFacts items={[
          { key: "version", label: t("成员版本"), value: view.label + " · " + view.revision },
          { key: "interval", label: t("含起不含止"), value: at(view.effectiveFrom) + " — " + (view.effectiveTo ? at(view.effectiveTo) : t("未结束")) },
          { key: "registered", label: t("实际登记时间"), value: at(view.recordedAt) },
          { key: "observed", label: t("截至时点"), value: at(view.observedAt) + " · " + view.timeZone }
        ]} />
        {!!view.gaps.length && <Alert type="warning" title={t("待核原因")} description={view.gaps.map(code => t(gapLabel(code))).join("、")} />}
        <p className="muted">{t("组合仅汇总已归属金额。成员原账和待归属原笔另供追溯。")}</p>
        {!view.groups.length && <p>{t("本月暂无可归属流水")}</p>}
        {view.groups.map(group => <ListSection key={group.currency + "/" + group.taxBasis} title={group.currency + " · " + t(reportTaxes[group.taxBasis])}>
          <RecordFacts items={Object.entries(accountingMetrics).map(([key, label]) => {
            const amount = group.amounts[key as keyof AssetPeriodAmounts];
            return { key, label: t(label), value: amount == null ? "—" : <OrderMoney value={amount} currency={group.currency} /> };
          })} />
        </ListSection>)}
        <ListSection title={t("成员原账")} controls={<Select aria-label={t("成员原账")} showSearch={{ optionFilterProp: "label" }}
          value={member && keyOf(member)} options={view.members.map(row => ({ value: keyOf(row), label: row.source.label + " · " + row.source.id }))}
          onChange={member => update({ member }, true)} />} extra={member && canOpenPeriod() && <Button onClick={openPeriod}>{t("经营核对")}</Button>}>
          {member && <RecordFacts items={[
            { key: "source", label: t("经营对象"), value: [t(member.source.kind === "lot" ? "经营批次" : "单件资产"), member.source.label, member.source.id].join(" · ") },
            { key: "quantity", label: t("入组数量 / 原来源数量"), value: member.quantity + " / " + member.source.quantity + " " + member.source.unit },
            { key: "period", label: t("本月成员区间"), value: member.interval ? at(member.interval.startAt) + " — " + at(member.interval.endAt) : "—" },
            { key: "version", label: t("关期版本"), value: member.periodVersion ?? (member.gaps.includes("not_closed") ? t("未关期") : "—") },
            { key: "cutoff", label: t("截至时点"), value: member.observedAt ? at(member.observedAt) : "—" },
            { key: "gaps", label: t("待核原因"), value: member.gaps.map(code => t(gapLabel(code))).join("、") || "—" }
          ]} />}
        </ListSection>
        {member && <ListSection title={t("归属明细")}>{entries(member.entries.map(entry => ({ entry })))}</ListSection>}
        {!!member?.unassigned.length && <ListSection title={t("待归属原笔")}>{entries(member.unassigned)}</ListSection>}
      </RecordDetailStack>}
    </QueryState>}
  </RecordDetailStack></ListSection>;
}
