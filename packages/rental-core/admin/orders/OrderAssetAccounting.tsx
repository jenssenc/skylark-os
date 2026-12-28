/** 金额及自然月均来自原单经营读口，同一笔租金的服务、登记和现金视图分别核对。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, RecordFacts, Table, Tabs } from "@rental-os/platform-admin/ui";
import { rentCashTargetKey, type AssetAccounting, type AssetAccountingIssue, type AssetAccountingLine } from "@rental-os/rental-core";
import { OrderMoney } from "./OrderDetailSummary";
import { AssetPeriodLink } from "../catalog/AssetPeriodLink";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { pendingAttribution, RentAssetLink } from "./RentAssetShares";
import { detailChargeLabels } from "./orderDetailPresentation";
import styles from "./OrderDetail.module.css";

const issues: Record<AssetAccountingIssue, string> = {
  original_missing: "原报价依据缺失", original_conflict: "原报价与费用不一致", line_unconfirmed: "租金行尚未确认",
  period_unverified: "原计租区间待核", cash_unverified: "原资金凭证待核对", cash_unassigned: "存在待归属资金",
  cash_conflict: "现金归属与原流水不一致", allocation_reversed: "原核销已冲销", fee_unlinked: "费用尚未关联原单行"
};
const movementLabels = { receipt: "订单实收", refund: "客户实退", allocation: "企业本单核销", reversal: "企业核销冲销" };
const reasons: Record<string, string> = { ...issues, ...pendingAttribution };

export function OrderAssetAccounting({ snapshot }: { snapshot: AssetAccounting }) {
  const { t, locale } = useLocale();
  const { getSession, session, runtime } = useRentalOrderContext();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const check = () => {
    if (scope !== rentalOrderSessionIdentity(getSession(), runtime.currentSessionEpoch()))
      throw new DOMException(t("经营范围已变化"), "AbortError");
  };
  const { currency, cash, timeZone } = snapshot;
  const time = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (value: string) => time.format(new Date(value));
  const money = (amount: number | null | undefined) => amount == null ? t("待核实") : <OrderMoney value={amount} currency={currency} />;
  const source = (line: AssetAccountingLine) => line.target
    ? t(line.target.kind === "exchange" ? "换货租金" : "续租租金") + " · " + line.target.id : t("原报价租金");
  const lines = <Table<AssetAccountingLine> rowKey={rentCashTargetKey} dataSource={snapshot.lines} pagination={{ pageSize: 10 }}
    scroll={{ x: "max-content" }} columns={[
      { title: t("租金来源"), render: (_, row) => source(row) },
      { title: t("报价行"), dataIndex: "quoteLine" },
      { title: t("原关联订单行"), dataIndex: "orderLineId" },
      { title: t("原计租区间"), render: (_, row) => <>{at(row.feeStartAt)}<br />{at(row.feeEndAt)}</> },
      { title: t("登记月份"), render: (_, row) => <>{row.recordedMonth}<br />{at(row.recordedAt)}</> },
      { title: t("确认租金金额"), render: (_, row) => money(row.amount) }
    ]} expandable={{ rowExpandable: row => row.assets.length > 0, expandedRowRender: line =>
      <Table rowKey="assetId" dataSource={line.assets} pagination={false} scroll={{ x: "max-content" }} columns={[
        { title: t("资产编号"), render: (_, asset) => <RentAssetLink asset={asset} /> },
        { title: t("已确认归属"), render: (_, asset) => money(asset.amount) },
        { title: t("实收归属"), render: (_, asset) => money(asset.cash?.collected) },
        { title: t("实退归属"), render: (_, asset) => money(asset.cash?.refunded) },
        { title: t("核销冲销归属"), render: (_, asset) => money(asset.cash?.voided) },
        { title: t("净实收归属"), render: (_, asset) => money(asset.cash?.net) }
      ]} expandable={{ rowExpandable: asset => asset.months.length > 0, expandedRowRender: asset =>
        <Table rowKey="month" dataSource={asset.months} pagination={false} scroll={{ x: "max-content" }} columns={[
          { title: t("服务月份"), dataIndex: "month" },
          { title: t("计租内实际持有小时"), render: (_, part) => (part.weightMillis / 3600000).toLocaleString(locale, { maximumFractionDigits: 6 }) },
          { title: t("舍入尾差"), render: (_, part) => money(part.roundingCent / 100) },
          { title: t("已确认归属"), render: (_, part) => money(part.amount) },
          { title: t("操作"), render: (_, part) => <AssetPeriodLink assetId={asset.assetId} month={part.month} check={check} /> }
        ]} /> }} /> }} />;
  const months = (name: string, rows: AssetAccounting["serviceMonths"]) => <Table rowKey="month" dataSource={rows}
    pagination={{ pageSize: 12 }} columns={[
      { title: t(name), dataIndex: "month" }, { title: t("确认租金金额"), render: (_, row) => money(row.amount) }
    ]} />;
  const movements = cash && <>
    <Table rowKey="key" pagination={false} scroll={{ x: "max-content" }} dataSource={[
      { key: "source", label: t("本单原流水"), ...cash.source }, { key: "assigned", label: t("已确认归属"), ...cash.attributed },
      { key: "remaining", label: t("待归属"), ...cash.unassigned }
    ]} columns={[
      { title: t("资金口径"), dataIndex: "label" }, { title: t("实收含本单核销"), render: (_, row) => money(row.collected) },
      { title: t("客户实退"), render: (_, row) => money(row.refunded) }, { title: t("企业核销冲销"), render: (_, row) => money(row.voided) },
      { title: t("净实收"), render: (_, row) => money(row.net) }
    ]} />
    <Table rowKey={row => row.kind + ":" + row.eventId} dataSource={cash.movements} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
      { title: t("资金发生月"), dataIndex: "month" }, { title: t("时间"), render: (_, row) => at(row.at) },
      { title: t("资金来源"), render: (_, row) => t(movementLabels[row.kind]) }, { title: t("原资金流水号"), dataIndex: "eventId" },
      { title: t("金额"), render: (_, row) => money(row.amount) }
    ]} />
  </>;
  return <div className={styles.stack}>
    <p className={styles.note}>{t("截至")} {at(snapshot.observedAt)} · {timeZone} · {currency}</p>
    {snapshot.issues.length > 0 && <Alert type="warning" title={snapshot.issues.map(key => t(issues[key])).join(" · ")} />}
    <RecordFacts items={[
      { key: "original", label: t("原始净租金"), value: money(snapshot.originalNet) },
      { key: "assigned", label: t("原租金已归属"), value: money(snapshot.confirmedOriginal) },
      { key: "pending", label: t("原租金待归属"), value: money(snapshot.pendingOriginal) },
      { key: "changes", label: t("已确认换货及续租调整"), value: money(snapshot.confirmedAdjustments) },
      { key: "confirmed", label: t("确认租金金额"), value: money(snapshot.confirmedRent) }
    ]} />
    {snapshot.pendingLines.length > 0 && <Table rowKey="quoteLine" dataSource={snapshot.pendingLines} pagination={{ pageSize: 10 }} columns={[
      { title: t("报价行"), dataIndex: "quoteLine" }, { title: t("待核原因"), render: (_, row) => t(reasons[row.reason] ?? row.reason) },
      { title: t("待归属"), render: (_, row) => money(row.amount) }
    ]} />}
    <Tabs aria-label={t("订单经营核对")} items={[
      { key: "lines", label: t("逐件归属"), children: lines },
      { key: "fees", label: t("其他费用"), children: <Table rowKey="code" dataSource={snapshot.fees} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
        { title: t("原费用行编码"), dataIndex: "code" }, { title: t("费用项"), render: (_, row) => t(detailChargeLabels[row.type] ?? row.type) },
        { title: t("金额"), render: (_, row) => money(row.amount) },
        { title: t("租金关联"), render: (_, row) => t(row.linked ? "已关联确认租金" : "待核实") }
      ]} /> },
      { key: "service", label: t("服务月份"), children: months("服务月份", snapshot.serviceMonths) },
      { key: "recorded", label: t("登记月份"), children: months("登记月份", snapshot.recordedMonths) },
      { key: "cash", label: t("资金发生月"), children: movements ?? <Alert type="warning" title={t("原资金凭证待核对")} /> }
    ]} />
  </div>;
}
