/** 订单和各版月账共用原损失明细。费用、整笔收退、损失分款、合作责任分别列示，不在页面重算收入。 */
import type { ReactNode } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, DataTableText, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { AssetCompensation, AssetCompensationFund, AssetPeriodTarget } from "@rental-os/rental-core";
import { claimLiability, claimResponses, claimReview } from "../orders/claim-messages";
import { insuranceClaimFundReasons, insuranceFundDirections, insuranceFundInstruments, useInsuranceClaimCaseText } from "../orders/insurance-claim-case-messages";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { gapLabels } from "./asset-accounting-messages";

interface Props {
  rows: AssetCompensation[] | undefined;
  timeZone: string;
  periodBasis?: "service" | "recorded";
  order?(id: string): ReactNode;
  subject?(target: AssetPeriodTarget): ReactNode;
  funding?(id: string): ReactNode;
  agreement?(id: string): ReactNode;
}
const lossKey = (row: AssetCompensation) => JSON.stringify([row.orderId, row.source.inspectionId, row.source.exceptionIndex]);
const gapText: Record<string, string> = {
  fund_source_overlap: "原款与损失分配重叠", fund_link_history_unverified: "分款历史版本待核",
  partner_history_unverified: "合作扣项历史版本待核",
  responsibility_superseded: "原责任已被后续修订替代"
};

export function AssetCompensationDetails({ rows, timeZone, periodBasis, order, subject, funding, agreement }: Props) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const { t: fundText } = useInsuranceClaimCaseText();
  if (!rows) return <Alert type="info" title={t("该版本缺少可读的逐项损失依据。")} />;
  if (!rows.length) return <span>{t("未查到当前范围内的损失记录")}</span>;
  const pending = t("待核实");
  const time = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? time.format(new Date(value)) : pending;
  const money = (row: { currency: string }, value: number | null) => value == null || !Number.isFinite(value)
    ? pending : <OrderMoney value={value} currency={row.currency} />;
  // 后续月份可能只有押金或分款登记。按服务端所选月份列各次变动，不把整项责任再记一次。
  const changeLabel = t(periodBasis === "recorded" ? "本月登记的应收变动" : "本月发生的应收变动");
  const changes = (row: AssetCompensation) => row.changes.length
    ? row.changes.map(change => <div key={change.key}>{money(row, change.amount)}</div>)
    : row.gaps.includes("compensation_history_unverified") || row.chargeNet == null
      || periodBasis === "service" && !row.incidentAt ? pending : t("本月未见费用变动");
  const reasons = (gaps: string[]) => gaps.length > 0 && <Alert type="warning" title={Array.from(new Set(gaps.map(code => {
    if (Object.hasOwn(gapText, code)) return t(gapText[code]);
    if (Object.hasOwn(gapLabels, code)) return t(gapLabels[code]);
    return insuranceClaimFundReasons(fundText, [code]);
  }))).join(" · ")} />;
  const origin = (row: AssetCompensation) => row.source.inspectionId + " / " + row.source.exceptionIndex;
  const target = ({ target }: AssetCompensation) => target ? subject?.(target) ?? target.id : pending;
  const decision = (row: AssetCompensation) => row.review ? t(claimReview[row.review]) : pending;
  const liable = (row: AssetCompensation) => row.liability ? t(claimLiability[row.liability]) : pending;
  const receipt = (id: string) => funding?.(id) ?? id;
  const fundKind = (fund: AssetCompensationFund) => [fundText(insuranceFundInstruments[fund.instrument]),
    fundText(insuranceFundDirections[fund.action])].join(" · ");
  const transaction = (fund: AssetCompensationFund) => <RecordDetailStack>
    {fund.accounting !== "original_recorded_funds" && <Alert type="warning" title={t("模拟或待核资金，未计实收")} />}
    {reasons(fund.gaps)}
    <RecordFacts items={[
      { key: "id", label: t("原资金流水号"), value: receipt(fund.eventId), wide: true },
      ...(fund.originalEventId ? [{ key: "original", label: t("原款对应流水"), value: receipt(fund.originalEventId), wide: true }] : []),
      { key: "proof", label: t("原赔偿资金凭据"), value: fund.receipt?.id ?? pending },
      { key: "actual", label: t("发生时间"), value: at(fund.occurredAt) },
      { key: "posted", label: t("登记时间"), value: at(fund.recordedAt) },
      ...(fund.linkRecordedAt ? [{ key: "link", label: t("分款登记时间"), value: at(fund.linkRecordedAt) }] : [])
    ]} />
    {fund.allocations.map(part => <RecordFacts key={JSON.stringify([part.revision, part.recordedAt, part.purpose])} items={[
      { key: "revision", label: t("修订"), value: part.revision },
      { key: "purpose", label: t("用途"), value: t(part.purpose === "same_loss" ? "同项损失" : "独立成本") },
      { key: "contract", label: t("分款合同依据"), value: part.contractReference, wide: true },
      { key: "at", label: t("分款登记时间"), value: at(part.recordedAt) },
      { key: "amount", label: t("分款登记份额"), value: money(fund, part.amount) }
    ]} />)}
  </RecordDetailStack>;
  const details = (row: AssetCompensation) => <RecordDetailStack>
    {reasons(row.gaps)}
    <RecordFacts items={[
      { key: "inspection", label: t("原检查修订"), value: row.inspectionRevision },
      { key: "case", label: t("原案件修订"), value: row.caseId ? row.caseId + " · " + (row.caseRevision ?? pending) : pending, wide: true },
      { key: "location", label: t("地点"), value: row.locationId },
      { key: "allocation", label: t("原分配编号"), value: row.allocationId ?? pending },
      { key: "quantity", label: t("数量"), value: row.quantity ?? pending },
      { key: "time", label: t("发生时间"), value: at(row.incidentAt) },
      { key: "record", label: t("事故登记时间"), value: at(row.incidentRecordedAt) },
      { key: "discovered", label: t("首次发现"), value: at(row.discoveredAt) },
      { key: "review", label: t("审核时间"), value: at(row.reviewedAt) },
      { key: "updated", label: t("损失记录更新于"), value: at(row.recordedAt) },
      { key: "response", label: t("客户响应"), value: row.response ? t(claimResponses[row.response]) : pending },
      ...(row.waiver ? [{ key: "waiver", label: t("原免赔依据"), value: [row.gaps.includes("waiver_unverified")
        ? pending : t(row.waiver.decision === "covered" ? "适用免赔" : "不适用免赔"), row.waiver.occurrenceId ?? pending,
        row.waiver.termsVersion ?? pending].join(" · "), wide: true },
        { key: "ceiling", label: t("客户承担上限"), value: money(row, row.waiver.customerCeiling) }] : []),
      { key: "assessed", label: t("原始核损"), value: money(row, row.assessed) },
      { key: "approved", label: t("最终费用"), value: money(row, row.approved) }
    ]} />
    {(row.charges.length > 0 || row.changes.length > 0) && <RecordDisclosure title={t("原费用与变更")}>
      {row.charges.map(charge => <RecordFacts key={charge.code} items={[
        { key: "code", label: t("原费用行编码"), value: charge.code, wide: true },
        { key: "amount", label: t("本项原费用"), value: money(row, charge.amount) }
      ]} />)}
      {row.changes.map(change => <RecordFacts key={change.key} items={[
        { key: "change", label: t("费用变动"), value: money(row, change.amount) },
        { key: "happened", label: t("发生时间"), value: at(change.occurredAt) },
        { key: "at", label: t("变更登记时间"), value: at(change.recordedAt) }
      ]} />)}
    </RecordDisclosure>}
    {row.funds.length ? <RecordDisclosure title={t("资金与分款原件")}>
      <Alert type="info" title={t("原款金额属于整笔订单流水。同一笔可关联多项损失，只按核实的分款查看各项份额。")} />
      <Table dataSource={row.funds} rowKey="eventId" pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? fund => <RecordFacts items={[
          { key: "kind", label: t("资金来源"), value: fundKind(fund) },
          { key: "at", label: t("发生时间"), value: at(fund.occurredAt) },
          { key: "order", label: t("订单整笔金额"), value: money(fund, fund.orderAmount) },
          { key: "share", label: t("本项分款"), value: money(fund, fund.allocatedAmount) }
        ]} /> : undefined} columns={[
          { title: t("资金来源"), render: (_, fund) => <DataTableText primary={fundKind(fund)} secondary={at(fund.occurredAt)} /> },
          { title: t("订单整笔金额"), render: (_, fund) => money(fund, fund.orderAmount) },
          { title: t("本项分款"), render: (_, fund) => money(fund, fund.allocatedAmount) }
        ]} expandable={{ expandedRowRender: transaction }} />
    </RecordDisclosure> : <span>{t("未查到逐项收付依据")}</span>}
    {row.partner == null ? <span>{t("当前版本无可读的合作责任依据")}</span> : row.partner.length ?
      <RecordDisclosure title={t("合作扣项与责任")}>{row.partner.map(part => <RecordDetailStack
        key={JSON.stringify([part.agreementId, part.settlementId, part.lineId, part.revision, part.deduction.key])}>
        <RecordFacts items={[
          { key: "agreement", label: t("合作协议"), value: agreement?.(part.agreementId) ?? part.agreementId },
          { key: "line", label: t("合作结算"), value: [part.settlementId, part.lineId, part.revision].join(" · "), wide: true },
          { key: "item", label: t("原扣项及修订"), value: [part.deduction.sourceId, part.deduction.key, part.deduction.revision].join(" · "), wide: true },
          { key: "recorded", label: t("登记时间"), value: at(part.recordedAt) },
          { key: "amount", label: t("本项关联责任"), value: money(row, part.amount) },
          { key: "state", label: t("状态"), value: part.confirmed ? t("已核责任，实付另核") : pending }
        ]} />{reasons(part.gaps)}
      </RecordDetailStack>)}</RecordDisclosure> : <span>{t("本项没有已关联的合作扣项")}</span>}
  </RecordDetailStack>;
  return <RecordDetailStack>
    <Alert type="info" title={t("原损失分款、合作扣项仅供核对，不再加计租金或现金。")}
      description={periodBasis && t("同一损失可能因后续收退或分款跨月列示。请按本月变动核对，整项应收净额不跨月累加。")} />
    <Table dataSource={rows} rowKey={lossKey} toolbarAction={toggle} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        ...(order ? [{ key: "order", label: t("订单"), value: order(row.orderId) }] : []),
        { key: "origin", label: t("检查与原异常序号"), value: origin(row), wide: true },
        { key: "target", label: t("资产或批次"), value: target(row) },
        { key: "decision", label: t("审核"), value: decision(row) },
        { key: "liability", label: t("赔偿责任认定"), value: liable(row) },
        ...(periodBasis ? [{ key: "changes", label: changeLabel, value: changes(row) }] : []),
        { key: "charge", label: t("整项应收净额"), value: money(row, row.chargeNet) }
      ]} /> : undefined} columns={[
        { title: t(order ? "原单及损失" : "检查与原异常序号"), render: (_, row) => order
          ? <DataTableText primary={order(row.orderId)} secondary={origin(row)} /> : origin(row) },
        { title: t("资产或批次"), render: (_, row) => target(row) },
        { title: t("费用与责任"), render: (_, row) => <DataTableText primary={decision(row)} secondary={liable(row)} /> },
        ...(periodBasis ? [{ title: changeLabel, render: (_: unknown, row: AssetCompensation) => changes(row) }] : []),
        { title: t("整项应收净额"), render: (_, row) => money(row, row.chargeNet) }
      ]} expandable={{ expandedRowRender: details }} />
  </RecordDetailStack>;
}
