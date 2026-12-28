/** 期间读口已经完成币种、冲销、跨月和缺口核对。各视图独立显示原金额，禁止在客户端互相累加。 */
import { useState } from "react";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableText, ListSection, RecordDetailStack, RecordFacts, Select, Table, Tabs } from "@rental-os/platform-admin/ui";
import type { AssetCostReference, AssetPeriodAction, AssetPeriodAmounts, AssetPeriodEntry, AssetPeriodSnapshot, AssetPeriodView } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { rentalOrderLocation } from "../orders/pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { periodActions, type PeriodEdit } from "./AssetPeriodEditor";
import type { RentalCatalogPageContext } from "./page-context";
import { assetExitLocation, RENTAL_CATALOG_PAGES } from "./pages";
import { UtilizationPanel } from "./UtilizationPanel";
import { accountingGap, accountingMetrics as metrics } from "./asset-accounting-messages";
const coverage = { incomplete: "回本依据不足", not_applicable: "不适用", uncovered: "尚未回本", covered: "已回本", uncovered_again: "回本后再次出现缺口" };
export const periodOrigins = { order: "订单", work_order: "养护工单", receipt: "取得凭证", disposal: "实物处置", depreciation: "管理折旧" };
const costKey = (row: AssetCostReference) => [row.kind, row.id, row.revision, row.classification].join(":");

/** 组合和成员沿原件定位。先查受权的接收成本，取得凭证号和采购号分别使用。 */
export function usePeriodSource(context: RentalCatalogPageContext, check: () => void) {
  const host = useCorePageHost(), { t } = useLocale();
  const access = (to: CorePageLocation) => {
    const page = host.pages.get(corePageKey(to.coreId, to.pageId));
    return !!page && host.canAccess(to.coreId, page.definition.permissions);
  };
  return (source: AssetPeriodEntry["source"], id: string) => {
    let to: CorePageLocation | undefined;
    if (source === "order") to = rentalOrderLocation(id);
    if (source === "work_order") to = rentalWorkOrderLocation(id);
    if (source === "disposal") to = assetExitLocation(id);
    const canReadCost = () => host.canAccess("rental", RENTAL_CATALOG_PAGES.acquisitionDetail.permissions)
      && host.canAccess("rental", [{ resource: "asset.cost", action: "view" }]);
    if (source === "receipt" && canReadCost()) {
      return <ActionButton label={id} variant="secondary" onAction={async () => {
        check();
        if (!canReadCost()) throw new Error(t("经营读取受限"));
        const { record } = await context.api.receiptCost(id);
        check();
        if (!record || record.id !== id) throw new Error(t("原成本来源待核"));
        const target = { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.acquisitionDetail.id, params: { acquisitionId: record.source.acquisitionId } };
        if (canReadCost() && access(target)) host.navigate(resolveCorePageLocation(host.pages, target));
      }} />;
    }
    return to && access(to) ? <Button type="link" onClick={() => {
      check();
      if (to && access(to)) host.navigate(resolveCorePageLocation(host.pages, to));
    }}>{id}</Button> : id;
  };
}

export function AssetPeriodLedger({ context, view, can, check, open, disabled, tabKey, selectTab }: {
  tabKey: string | null; selectTab(tab: string, month?: string): void;
  context: RentalCatalogPageContext; view: AssetPeriodView; can(action: AssetPeriodAction): boolean;
  check(): void; open(edit: PeriodEdit): void; disabled: boolean;
}) {
  const { t, locale } = useLocale();
  const link = usePeriodSource(context, check);
  const { current, closed, adjusted, payback, depreciation, policy } = view;
  // 汇总中的含调整版沿最后一次调整或原关期版本钻取。未结月份只能进入月结核对。
  const tab = tabKey === "adjusted" && adjusted ? "adjusted"
    : tabKey === "adjusted" || tabKey === "closed" ? closed ? "closed" : "close"
    : tabKey && ["recorded", "payments", "investment", "utilization", "close"].includes(tabKey) ? tabKey : "preview";
  const [filter, setFilter] = useState<string>();
  const time = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (date: string) => time.format(new Date(date));
  const openMonth = (month: string, next: string, label = month) => <Button type="link" onClick={() => {
    check();
    setFilter(undefined);
    selectTab(next, month);
  }}>{label}</Button>;
  const money = (amount: number | null) => amount == null ? t("待核实") : <OrderMoney currency={view.currency} value={amount} />;
  const itemKey = (entry: AssetPeriodEntry) => JSON.stringify([entry.sourceId, entry.key, entry.source, entry.revision, entry.metric, entry.month, entry.recordedAt]);
  const entries = (rows: AssetPeriodEntry[]) => <Table rowKey={itemKey} dataSource={rows} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
    { title: t("原始来源"), render: (_, row) => <>{t(periodOrigins[row.source])} · {link(row.source, row.sourceId)}</> },
    { title: t("修订"), dataIndex: "revision" }, { title: t("核算项"), render: (_, row) => t(metrics[row.metric]) },
    { title: t("金额"), render: (_, row) => money(row.amount) },
    { title: t("归属月份"), render: (_, row) => <DataTableText primary={row.month} secondary={at(row.occurredAt)} /> },
    { title: t("登记月份"), render: (_, row) => <DataTableText primary={row.recordedMonth} secondary={at(row.recordedAt)} /> },
    { title: t("原始记录"), dataIndex: "key" }
  ]} />;
  const summary = (snapshot: AssetPeriodSnapshot) => <RecordDetailStack>
    <RecordFacts items={[
      { key: "version", label: t("版本"), value: snapshot.version }, { key: "at", label: t("截至时点"), value: at(snapshot.observedAt) },
      { key: "gaps", label: t("待核缺口"), value: snapshot.gaps.length },
      ...Object.entries(metrics).map(([key, label]) => ({ key, label: t(label), value: money(snapshot.amounts[key as keyof AssetPeriodAmounts]) }))
    ]} />
    {snapshot.gaps.length > 0 && <ListSection title={t("待核缺口")} controls={
      <Select allowClear showSearch={{ optionFilterProp: "label" }} aria-label={t("待核原因")} placeholder={t("待核原因")} value={filter && snapshot.gaps.includes(filter) ? filter : undefined}
        options={[...new Set(snapshot.gaps)].map(value => ({ value, label: t(accountingGap(value)) }))} onChange={setFilter} />}>
      <Alert type="warning" title={t("存在待核来源，请按原记录核实")}
        description={(filter && snapshot.gaps.includes(filter) ? [filter] : snapshot.gaps).map(x => t(accountingGap(x))).join("、")} />
    </ListSection>}
    <ListSection title={t("归属明细")}>{entries(snapshot.entries)}</ListSection>
  </RecordDetailStack>;
  const act = (edit: PeriodEdit) => can(edit.action) && <Button disabled={disabled} onClick={() => open(edit)}>{t(periodActions[edit.action])}</Button>;
  const costs = <RecordDetailStack>
    <ListSection title={t("已确认成本")}>
      <Table rowKey={costKey} dataSource={view.costs} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} columns={[
        { title: t("成本来源"), render: (_, row) => <>{t(periodOrigins[row.kind])} · {link(row.kind, row.id)}</> },
        { title: t("修订"), dataIndex: "revision" }, { title: t("分类"), render: (_, row) => t(row.classification === "capital" ? "资本化成本" : "日常费用") },
        { title: t("成本服务期间"), render: (_, row) => <>{at(row.serviceFrom)}<br />{at(row.serviceTo)}</> },
        { title: t("登记时间"), render: (_, row) => at(row.recordedAt) },
        { title: t("含税口径"), render: (_, row) => t(row.taxBasis === "tax_included" ? "含税" : "未指定") },
        { title: t("确认金额"), render: (_, row) => money(row.amount) }, { title: t("已核实付"), render: (_, row) => money(row.paid) },
        { title: t("尚待核验"), render: (_, row) => money(row.outstanding) },
        { title: t("操作"), render: (_, row) => row.outstanding > 0 && act({ action: "spend", view, cost: row }) }
      ]} />
    </ListSection>
    <ListSection title={t("支出核验履历")}>
      <Table rowKey="id" dataSource={view.payments} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} columns={[
        { title: t("资金凭证编号"), render: (_, row) => <DataTableText primary={row.reference} secondary={row.id} /> },
        { title: t("动作"), render: (_, row) => t(periodActions[row.action]) },
        { title: t("原付款"), render: (_, row) => {
          const original = view.payments.find(payment => payment.id === row.originalId && payment.action === "spend");
          return original ? <DataTableText primary={original.reference} secondary={original.id} /> : row.originalId ?? "—";
        } },
        { title: t("成本来源"), render: (_, row) => <>{link(row.source.kind, row.source.id)} · {row.source.revision} · {t(row.source.classification === "capital" ? "资本化成本" : "日常费用")}</> },
        { title: t("金额"), render: (_, row) => money(row.amount) },
        { title: t("资金发生月"), render: (_, row) => <>{openMonth(businessDateKey(row.occurredAt, view.timeZone).slice(0, 7), "investment")}<br />{at(row.occurredAt)}</> },
        { title: t("登记月份"), render: (_, row) => <>{openMonth(businessDateKey(row.recordedAt, view.timeZone).slice(0, 7), "recorded")}<br />{at(row.recordedAt)}</> },
        { title: t("操作"), render: (_, row) => row.action === "spend" && <>{act({ action: "refund", payment: row, view })}{act({ action: "reverse", payment: row, view })}</> }
      ]} expandable={{ expandedRowRender: row => <p>{t("核对依据")} · {row.evidence}</p> }} />
    </ListSection>
  </RecordDetailStack>;
  const cashEvents = current.entries.filter(row => ["capitalPaid", "expensePaid", "received", "refunded", "voided", "disposal"].includes(row.metric))
    .sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
  const investment = <RecordDetailStack>
    <ListSection title={t("现金回本")}><RecordFacts items={[
      { key: "state", label: t("状态"), value: t(coverage[payback.status]) },
      { key: "investment", label: t("实付投入"), value: money(payback.investment) },
      { key: "returned", label: t("净回款"), value: money(payback.netReturned) },
      { key: "remaining", label: t("投入减净回款"), value: money(payback.remaining) },
      { key: "first", label: t("首次覆盖"), value: payback.firstCoveredAt
        ? openMonth(payback.firstCoveredAt.slice(0, 7), "investment", payback.firstCoveredAt) : "—" }
    ]} /></ListSection>
    <ListSection title={t("本月回本相关流水")}>{entries(cashEvents)}</ListSection>
    <ListSection title={t("管理折旧")} extra={act({ action: "depreciation", view })}>
      {!depreciation ? <p>{t("暂无可读取的折旧依据")}</p> : <RecordDetailStack>
        <RecordFacts items={[
          { key: "expense", label: t("本期折旧"), value: money(depreciation.expense) }, { key: "impairment", label: t("减值"), value: money(depreciation.impairment) },
          { key: "accumulated", label: t("累计折旧"), value: money(depreciation.accumulated) }, { key: "book", label: t("账面价值"), value: money(depreciation.bookValue) }
        ]} />
        <Table rowKey="revision" dataSource={depreciation.policies} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
          { title: t("修订"), dataIndex: "revision" }, { title: t("折旧起始日"), render: (_, row) => row.startDate + " · " + row.timeZone },
          { title: t("折旧月数"), dataIndex: "months" }, { title: t("减值前价值"), render: (_, row) => money(row.before) },
          { title: t("计提基础"), render: (_, row) => money(row.basis) },
          { title: t("预计残值"), render: (_, row) => money(row.residual) }, { title: t("减值"), render: (_, row) => money(row.impairment) },
          { title: t("登记时间"), render: (_, row) => at(row.recordedAt) }
        ]} expandable={{ expandedRowRender: row => <p>{t("核对依据")} · {row.evidence}</p> }} />
        <Table rowKey={row => row.month + ":" + row.revision} dataSource={depreciation.schedule} pagination={{ pageSize: 12 }} scroll={{ x: "max-content" }} columns={[
          { title: t("经营月份"), render: (_, row) => openMonth(row.month, "investment") }, { title: t("修订"), dataIndex: "revision" },
          { title: t("计提天数 / 日历天数"), render: (_, row) => row.days + " / " + row.calendarDays },
          { title: t("管理折旧"), render: (_, row) => money(row.expense) }, { title: t("减值"), render: (_, row) => money(row.impairment) },
          { title: t("账面价值"), render: (_, row) => money(row.bookValue) }
        ]} />
      </RecordDetailStack>}
    </ListSection>
  </RecordDetailStack>;
  const closing = <RecordDetailStack>
    {!closed && (tabKey === "closed" || tabKey === "adjusted") && <Alert type="warning" title={t("本月尚未关期，暂无已结数据")} />}
    <ListSection title={t("关期规则")} extra={!closed && act({ action: "policy", view })}>
      {policy ? <RecordFacts items={[
        { key: "revision", label: t("修订"), value: policy.revision }, { key: "tz", label: t("时区"), value: policy.timeZone },
        { key: "close", label: t("允许办理月结"), value: t(policy.closeEnabled ? "是" : "否") },
        { key: "partial", label: t("允许明确接受缺口后关期"), value: t(policy.allowPartial ? "是" : "否") }
      ]} /> : <p>{t("尚未配置关期规则")}</p>}
      {!closed && policy?.closeEnabled && (!current.gaps.length || policy.allowPartial) && act({ action: "close", view })}
    </ListSection>
    <ListSection title={t("待调差额")} extra={view.pendingAdjustment.length > 0 && act({ action: "adjust", view })}>{entries(view.pendingAdjustment)}</ListSection>
    <ListSection title={t("调整履历")}><Table dataSource={view.adjustments} rowKey="revision" scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} columns={[
      { title: t("归属月份"), render: (_, row) => openMonth(row.month, "adjusted") },
      { title: t("调整月份"), render: (_, row) => openMonth(row.adjustmentMonth, "close") }, { title: t("修订"), dataIndex: "revision" },
      { title: t("登记时间"), render: (_, row) => at(row.recordedAt) }
    ]} expandable={{ expandedRowRender: row => entries(row.entries) }} /></ListSection>
  </RecordDetailStack>;
  return <Tabs activeKey={tab} onChange={key => { setFilter(undefined); selectTab(key); }} items={[
    { key: "preview", label: t("实时预览"), children: summary(current) },
    ...(closed ? [{ key: "closed", label: t("关期原版"), children: summary(closed) }] : []),
    ...(adjusted ? [{ key: "adjusted", label: t("含调整版"), children: summary(adjusted) }] : []),
    { key: "recorded", label: t("本月登记"), children: entries(view.recorded) },
    { key: "payments", label: t("成本与支出"), children: costs },
    { key: "investment", label: t("折旧与回本"), children: investment },
    { key: "utilization", label: t("历史利用率"), children: tab === "utilization" && <UtilizationPanel context={context}
      subject={{ ...view.target, locationId: view.locationId, itemGroupId: view.itemGroupId, timeZone: view.timeZone }}
      initial={{ startAt: view.startAt, endAt: view.endAt > view.observedAt ? view.observedAt : view.endAt }} /> },
    { key: "close", label: t("月结与调整"), children: closing }
  ]} />;
}
