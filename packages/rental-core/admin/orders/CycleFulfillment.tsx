/** 周期经营沿订单实物、原变更和原服务逐项核对。只展示本次可见事实，阶段和核减均不替代交接与退款。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import type { RentalCycleAgreement, RentalCycleProgress } from "@rental-os/rental-core";
import { SERVICE_EXECUTION_STATUS_LABELS } from "./orderDetailPresentation";
import { OrderMoney } from "./OrderDetailSummary";
import { cycleTime } from "./CyclePlan";

const changeLabels = { partial_line_cancel: "部分取消租赁行", service_cancel: "服务核减", post_pickup_exchange: "领取后换货" };
const phaseLabels = { future: "尚未进入", current: "当前区间", elapsed: "区间已过" };
const issueLabels = { issued: "已出账", scheduled: "尚未到出账时间", due: "待出账", review: "出账待核" };
const usageLabels = { incomplete: "读数或所属账期待核", recorded: "已有读数", not_applicable: "不适用" };
const reviewLabels = { pending: "待复核", approved: "已通过", rejected: "已拒绝" };

type Props = { view: RentalCycleAgreement; progress: RentalCycleProgress; financial: boolean };
export function CycleFulfillment({ view, progress, financial }: Props) {
  const { t, locale } = useLocale();
  const { handovers, changes, periods, usage, originalServices } = progress;
  const final = financial ? view.settlement?.closeout : undefined;
  const checks = final?.checks;
  const missing = t("待核实");
  const pending = (value?: boolean | null) => value == null ? missing : t(value ? "有" : "无");
  const at = (value: string) => cycleTime(value, view.plan.timeZone, locale) ?? missing;
  const money = (value?: number) => typeof value === "number" && Number.isFinite(value)
    ? <OrderMoney value={value} currency={view.currency} /> : missing;
  const period = (n: number) => t("期次") + " " + n;
  const range = (start: string, end: string) => at(start) + " — " + at(end);
  const qty = (model: string | undefined, quantity: number) => (model || missing) + " × " + quantity;
  const unbilled = checks?.unbilledPeriods;
  return <ListSection title={t("履约与交回核对")}>
    <RecordDetailStack>
      <RecordFacts items={[
        { key: "end", label: t("当前约定结束时间"), value: at(progress.effectiveEndAt) },
        ...(final?.cancelledAt ? [{ key: "cancelled", label: t("原单取消时间"), value: at(final.cancelledAt) }] : []),
        ...(final?.completedAt ? [{ key: "completed", label: t("原单完成时间"), value: at(final.completedAt) }] : []),
        ...(final ? [
          { key: "returns", label: t("尚有实物待归还"), value: pending(checks?.returnsPending) },
          { key: "service", label: t("原服务待执行"), value: pending(checks?.originalServicesPending) },
          { key: "security", label: t("押金或预授权待处理"), value: pending(checks?.securityPending) },
          { key: "unbilled", label: t("已进入但未出账的期次"), value: unbilled == null ? missing : unbilled.length ? unbilled.join("、") : t("无"), wide: true }
        ] : []),
        { key: "usage", label: t("用量依据"), value: t(usageLabels[checks?.usage ?? usage?.state ?? "incomplete"] ?? "待核实") }
      ]} />
      {(!progress.changesComplete || !handovers.evidenceComplete) && <Alert type="warning"
        title={t("交接或变更记录不完整，请回原单核对待归还数量。")} />}
      <RecordDisclosure title={t("实际交接明细")}>
        {!handovers.pickups.length && !handovers.returns.length && !handovers.warehouseReceipts.length && !handovers.consumptions?.length
          && <p>{t("本次没有可核的交接明细。")}</p>}
        <RecordFacts items={[
          ...handovers.pickups.map((row, i) => ({ key: "in" + i, label: t("领取") + " · " + at(row.pickedUpAt), wide: true,
            value: [row.orderLineId, qty(row.itemGroupId, row.quantity), t("待归还数量") + " " + (row.pendingReturnQuantity ?? missing)].join(" · ") })),
          ...(handovers.consumptions ?? []).map((row, i) => ({ key: "used" + i, label: t("已耗用"), wide: true,
            value: row.orderLineId + " · " + qty(row.itemGroupId, row.quantity) })),
          ...handovers.returns.map((row, i) => ({ key: "out" + i, label: t("归还") + " · " + at(row.returnedAt), wide: true,
            value: row.orderLineId + " · " + qty(row.itemGroupId, row.quantity) })),
          ...handovers.warehouseReceipts.map((row, i) => ({ key: "receipt" + i, label: t("仓库实收") + " · " + at(row.receivedAt),
            value: qty(row.itemGroupId, row.quantity), wide: true }))
        ]} />
      </RecordDisclosure>
      <RecordDisclosure title={t("当前账期与出账状态")}>
        <p>{t("区间按核对时点显示，交付和收款请分别查看原记录。")}</p>
        <RecordFacts items={periods.map(row => ({ key: String(row.sequence), label: [period(row.sequence),
          t(phaseLabels[row.phase] ?? "待核实"), t(issueLabels[row.issue] ?? "待核实")].join(" · "),
          value: [range(row.startAt, row.endAt), row.billId].filter(Boolean).join(" · "), wide: true }))} />
      </RecordDisclosure>
      {changes.map(({ changeId, type, sequence, exchange, amounts, appliedAt }) => <RecordDisclosure key={changeId}
        title={[sequence, t(changeLabels[type] ?? "待核实"), at(appliedAt)].join(" · ")}>
        <RecordFacts items={[
          { key: "change", label: t("原变更编号"), value: changeId, wide: true },
          ...(type === "post_pickup_exchange" ? [
            { key: "exchange", label: t("换出和换入型号"), value: exchange ? [exchange.orderLineId,
              qty(exchange.returnedItemGroupId, exchange.quantity) + " → " + qty(exchange.replacementItemGroupId, exchange.quantity)].join(" · ") : missing, wide: true },
            { key: "received", label: t("换出件入库时间"), value: exchange ? at(exchange.receivedAt) : missing }
          ] : []),
          ...(financial && amounts ? [
            { key: "extra", label: t("变更新增应付"), value: money(amounts.additional) },
            { key: "refund", label: t("变更应退"), value: money(amounts.refund) },
            { key: "deposit", label: t("押金变动"), value: money(amounts.depositDelta) },
            { key: "preauth", label: t("预授权变动"), value: money(amounts.preauthorizationDelta) }
          ] : [])
        ]} />
      </RecordDisclosure>)}
      {!!usage?.intervals.length && <RecordDisclosure title={t("原检查读数")}>
        <RecordFacts items={usage.intervals.map((row, i) => ({ key: String(i), wide: true,
          label: [row.sequence == null ? t("账期归属待核") : period(row.sequence), range(row.startAt, row.endAt)].join(" · "),
          value: [row.orderLineId, row.itemGroupId, row.fieldCode, row.baseline + " → " + row.current,
            t("用量") + " " + row.delta + " " + row.unit, row.corrected && t("已更正")].filter(Boolean).join(" · ") }))} />
      </RecordDisclosure>}
      {originalServices?.evidenceComplete !== true && <Alert type="warning" title={t("原报价服务执行情况待核")} />}
      {final && final.serviceReviews == null && <Alert type="warning" title={t("服务费用审核依据待核")} />}
      {originalServices?.items.map(service => {
        const review = final?.serviceReviews?.find(row => row.occurrenceId === service.occurrenceId);
        return <RecordDisclosure key={service.occurrenceId} title={[service.serviceId, service.occurrenceId,
          t(SERVICE_EXECUTION_STATUS_LABELS[service.executionStatus] ?? "待核实")].join(" · ")}>
          <RecordFacts items={[
            { key: "planned", label: t("原服务预约"), value: range(service.scheduledStartAt, service.scheduledEndAt), wide: true },
            { key: "site", label: t("服务地点"), value: service.serviceLocationId },
            { key: "quantity", label: t("报价量／现约定量／执行量"), value: [service.quotedQuantity, service.quantity, service.executedQuantity].join(" / ") },
            ...service.reductions.map(row => ({ key: "reduction" + row.sequence, label: t("核减数量") + " · " + at(row.appliedAt), value: row.quantity })),
            ...service.segments.map((row, i) => ({ key: "segment" + i, label: t("执行数量") + " · " + at(row.actualEndAt), value: row.quantity })),
            ...(review ? [{ key: "review", label: t("服务费用复核"), value: [t(reviewLabels[review.status] ?? "待核实"),
              review.reviewedAt && at(review.reviewedAt)].filter(Boolean).join(" · ") }] : []),
            ...(review?.status === "approved" ? [{ key: "reduced", label: t("核准费用减免"), value: money(review.reduction) }] : [])
          ]} />
        </RecordDisclosure>;
      })}
    </RecordDetailStack>
  </ListSection>;
}
