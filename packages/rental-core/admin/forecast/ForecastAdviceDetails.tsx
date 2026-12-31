/** 建议、准备与实际结果分别投影，金额只取原记录；原来源和原退出仍逐次核权。 */
import { ActionButton, Alert, Button, ConfirmAction, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { formatRentalMoney, type ForecastAdvice, type ForecastAdviceReceipt } from "@rental-os/rental-core";
import { assetExitLocation } from "../catalog/pages";
import { useUtilizationDuration } from "../catalog/UtilizationPanel";
import { adviceActions, adviceKinds, adviceReadiness, adviceStates, useAdviceText } from "./advice-messages";
import { ForecastExitPreparation } from "./ForecastExitPreparation";
import { ForecastMaintenancePreparationForm } from "./ForecastMaintenancePreparationForm";
import { ForecastSupplyPreparationForm } from "./ForecastSupplyPreparationForm";
import { ForecastMarketingPreparationForm } from "./ForecastMarketingPreparationForm";
import { PartnerAmount } from "../partners/PartnerTerms";
import { exitStates } from "../catalog/AssetExitDetails";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { WORK_ORDER_STATUS_LABELS } from "../work-orders/work-order-labels";
import { partnerStatuses } from "../partners/partner-messages";
import { marketingStatusLabels } from "../commercial/MarketingPlanEditor";
import { RENTAL_COMMERCIAL_PAGES } from "../commercial/pages";
import type { RentalOrderPageContext } from "../orders/page-context";

export function ForecastAdviceDetails({ value, context, scope, busy, canWrite, expired, historical = false, assertCurrent, command, openRun }: {
  value: ForecastAdvice; context: RentalOrderPageContext; scope: string; busy: boolean; canWrite: boolean; expired: boolean;
  historical?: boolean; assertCurrent(): void; command?(action: Exclude<ForecastAdviceReceipt["action"], "generate">): Promise<void>; openRun(id: string): Promise<void>;
}) {
  const { t, gap } = useAdviceText(), host = useCorePageHost(), duration = useUtilizationDuration();
  const number = (n: unknown) => typeof n === "number" && Number.isFinite(n) ? n : t("待核实");
  const money = (n: unknown, currency: string | null) => typeof n === "number" && Number.isFinite(n) && currency
    ? formatRentalMoney(n, currency) : t("待核实");
  const { evidence, preparation, effect } = value;
  const originalState = (status: string | null) => {
    if (!status) return t("待核实");
    if (preparation?.target.kind === "preventive.arrange") return t(WORK_ORDER_STATUS_LABELS[status]?.label ?? "待核实");
    const labels: Record<string, string> = preparation?.target.kind === "marketing.save_draft" ? marketingStatusLabels
      : preparation?.target.kind === "partner.draft" ? partnerStatuses : exitStates;
    return t(Object.prototype.hasOwnProperty.call(labels, status) ? labels[status] : "待核实");
  };
  const effects = { unknown: "原业务结果待核", original_saved: "原申请已保存", effective: "原业务已生效", rejected: "原申请已拒绝", cancelled: "原业务已取消" };
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "id", label: t("原建议编号"), value: value.adviceId, wide: true },
      { key: "version", label: t("原建议修订"), value: value.revision },
      { key: "type", label: t("建议类型"), value: t(adviceKinds[value.kind]) },
      { key: "state", label: t("状态"), value: t(adviceStates[value.state]) },
      { key: "ready", label: t("建议依据"), value: t(adviceReadiness[value.readiness]) },
      { key: "model", label: t("型号"), value: value.itemGroupId },
      { key: "location", label: t("地点"), value: value.locationId },
      { key: "expires", label: t("建议有效至（UTC）"), value: value.expiresAt },
      { key: "reason", label: t("建议理由"), value: t(value.reason), wide: true },
      { key: "impact", label: t("预计影响范围"), value: t(value.expectedImpact), wide: true }
    ]} />
    {expired && <Alert type="warning" title={t("建议已到期，仅可查阅原记录与原结果。")} />}
    <RecordDisclosure title={t("原假设")}><ul>{value.assumptions.map((text, index) => <li key={index}>{t(text)}</li>)}</ul></RecordDisclosure>
    <RecordDisclosure title={t("失效条件")}><ul>{value.invalidation.map((text, index) => <li key={index}>{t(text)}</li>)}</ul></RecordDisclosure>
    <RecordFacts items={[
      { key: "source", label: t("原固定输入"), value: <ActionButton label={t("查看原运行")} disabled={busy} onAction={() => openRun(evidence.sourceRunId)} /> },
      ...(evidence.evaluationRunId ? [{ key: "evaluation", label: t("原评估"), value: <ActionButton label={t("查看原运行")} disabled={busy}
        onAction={() => openRun(evidence.evaluationRunId!)} /> }] : []),
      { key: "hash", label: t("原输入摘要"), value: evidence.inputSha256, wide: true },
      { key: "asOf", label: t("原来源截止（UTC）"), value: evidence.sourceAsOf },
      { key: "observed", label: t("依据观察时点（UTC）"), value: evidence.observedAt },
      { key: "bookings", label: t("原观察订单数"), value: number(evidence.observedBookings) },
      { key: "intents", label: t("独立未成交意向数"), value: number(evidence.unfulfilledIntents) },
      { key: "missing", label: t("原缺件数量"), value: number(evidence.missingQuantity) },
      { key: "available", label: t("原可承诺数量"), value: number(evidence.availableQuantity) },
      { key: "contribution", label: t("原经营贡献"), value: money(evidence.contribution, evidence.currency) },
      { key: "residual", label: t("原政策残值"), value: evidence.residualBasis === "original_depreciation_policy" ? money(evidence.residual, evidence.currency) : t("待核实") },
      { key: "idle", label: t("原可证闲置数量时长"), value: duration(evidence.idleQuantityMillis) },
      { key: "gaps", label: t("来源缺口"), value: evidence.gaps.length ? evidence.gaps.map(gap).join(" · ") : "—", wide: true }
    ]} />
    {evidence.idleQuantityMillis !== null && <RecordDisclosure title={t("原精确读数")}>
      <RecordFacts items={[{ key: "idle", label: t("数量 × ms"), value: evidence.idleQuantityMillis }]} />
    </RecordDisclosure>}
    {evidence.maintenance && <RecordFacts items={[
      { key: "plan", label: t("原养护计划编号"), value: evidence.maintenance.planId + " · " + evidence.maintenance.planRevision },
      { key: "project", label: t("原养护项目编号"), value: evidence.maintenance.projectId },
      { key: "cycle", label: t("原养护周期"), value: evidence.maintenance.cycleId, wide: true },
      { key: "latest", label: t("最晚开始（UTC）"), value: evidence.maintenance.latestStartAt },
      { key: "start", label: t("原安排开始（UTC）"), value: evidence.maintenance.startAt },
      { key: "end", label: t("原预计结束（UTC）"), value: evidence.maintenance.plannedEndAt },
      { key: "capacity", label: t("容量观察时点（UTC）"), value: evidence.maintenance.capacityObservedAt }
    ]} />}
    {evidence.supply && <RecordFacts items={[
      { key: "agreement", label: t("原合作协议编号"), value: evidence.supply.agreementId + " · " + evidence.supply.revision, wide: true },
      { key: "expected", label: t("原预计到达（UTC）"), value: evidence.supply.expectedAt },
      { key: "start", label: t("原供给开始（UTC）"), value: evidence.supply.startAt },
      { key: "end", label: t("原供给结束（UTC）"), value: evidence.supply.endAt },
      { key: "quantity", label: t("原计划数量"), value: number(evidence.supply.plannedQuantity) },
      { key: "fee", label: t("原费用机制"), value: evidence.supply.fee.mode === "share"
        ? t("分成比例（基点）") + " · " + evidence.supply.fee.rateBps
        : <PartnerAmount value={evidence.supply.fee.dailyUnitFee} currency={evidence.supply.currency} /> }
    ]} />}
    {evidence.pricing && <RecordFacts items={[
      { key: "plan", label: t("原营销方案编号"), value: evidence.pricing.planId, wide: true },
      { key: "revision", label: t("原修订"), value: evidence.pricing.revision },
      { key: "rules", label: t("原规则条数"), value: number(evidence.pricing.ruleCount) },
      { key: "published", label: t("原已发布版本"), value: evidence.pricing.publishedVersion ?? t("待核实") },
      { key: "quotes", label: t("原历史报价数"), value: number(evidence.pricing.historicalQuotes) },
      { key: "observed", label: t("营销历史观察时点（UTC）"), value: evidence.pricing.historyObservedAt }
    ]} />}
    {evidence.transfer && <RecordFacts items={[
      { key: "run", label: t("原比较运行编号"), value: <ActionButton label={t("查看原运行")} disabled={busy}
        onAction={() => openRun(evidence.transfer!.comparisonRunId)} /> },
      { key: "location", label: t("原对照地点"), value: evidence.transfer.locationId },
      { key: "cutoff", label: t("原对照来源截止（UTC）"), value: evidence.transfer.sourceAsOf },
      { key: "quantity", label: t("原对照可承诺数量"), value: number(evidence.transfer.availableQuantity) },
      { key: "cost", label: t("原运输成本"), value: money(evidence.transfer.transportCost, evidence.transfer.transportCurrency) },
      { key: "travel", label: t("原行驶时长（分钟）"), value: number(evidence.transfer.travelMinutes) }
    ]} />}
    {!historical && command && <div>{value.actions.map(action => action === "observe" || !expired ? <ConfirmAction key={action} label={t(adviceActions[action])}
      disabled={busy || !canWrite} prompt={value.adviceId + " · " + value.revision + " · " + t(adviceActions[action])}
      onConfirm={async () => { assertCurrent(); await command(action); }} /> : null)}</div>}
    {preparation && <>
      <RecordFacts items={[
        { key: "id", label: t("原准备编号"), value: preparation.preparationId, wide: true },
        { key: "expires", label: t("准备有效至（UTC）"), value: preparation.expiresAt },
        { key: "hash", label: t("原准备来源摘要"), value: preparation.sourceHash, wide: true },
        ...(preparation.target.kind !== "preventive.arrange" ? [{ key: "object", label: t("原对象编号"), value: preparation.target.objectId }] : []),
        { key: "operation", label: t("原操作号"), value: preparation.target.operationId, wide: true }
      ]} />
      {!historical && (preparation.target.kind === "asset_exit.propose"
        ? <ForecastExitPreparation key={preparation.preparationId} value={value} preparation={preparation} target={preparation.target}
          context={context} scope={scope} assertAdvice={assertCurrent} />
        : preparation.target.kind === "preventive.arrange" ? <ForecastMaintenancePreparationForm key={preparation.preparationId} value={value}
          preparation={preparation} target={preparation.target} context={context} scope={scope} assertAdvice={assertCurrent} />
          : preparation.target.kind === "partner.draft" ? <ForecastSupplyPreparationForm key={preparation.preparationId} value={value}
            preparation={preparation} target={preparation.target} context={context} scope={scope} assertAdvice={assertCurrent} />
            : <ForecastMarketingPreparationForm key={preparation.preparationId} value={value} preparation={preparation}
              target={preparation.target} context={context} scope={scope} assertAdvice={assertCurrent} />)}
    </>}
    {effect && <>
      <Alert type={effect.state === "unknown" ? "warning" : "info"} title={t(effects[effect.state])}
        description={t("仅列原业务及原资金事实，效果未归因为建议收益。")} />
      <RecordFacts items={[
        { key: "time", label: t("效果观察时点（UTC）"), value: effect.observedAt },
        { key: "revision", label: t("原业务修订"), value: number(effect.originalRevision) },
        { key: "status", label: t("原业务状态"), value: originalState(effect.originalStatus) },
        ...(value.kind === "asset_exit" ? [
          { key: "quantity", label: t("实际处置数量"), value: number(effect.disposedQuantity) },
          { key: "received", label: t("原处置实收"), value: money(effect.received, effect.currency) },
          { key: "refunded", label: t("原处置退款"), value: money(effect.refunded, effect.currency) }
        ] : []),
        ...(value.kind === "replenish" ? [{ key: "accepted", label: t("原供给已验收数量"), value: number(effect.acceptedSupplyQuantity) }] : []),
        ...(effect.publishedVersion ? [{ key: "published", label: t("原已发布版本"), value: effect.publishedVersion }] : []),
        { key: "gaps", label: t("来源缺口"), value: effect.gaps.length ? effect.gaps.map(gap).join(" · ") : "—", wide: true }
      ]} />
      {preparation?.target.kind === "asset_exit.propose" && effect.objectId && effect.originalRevision !== null && effect.originalStatus !== null && <Button onClick={() => {
        assertCurrent(); host.navigate(resolveCorePageLocation(host.pages, assetExitLocation(effect.objectId!)));
      }}>{t("读取原退出单")}</Button>}
      {effect.workOrderId && <Button onClick={() => {
        assertCurrent(); host.navigate(resolveCorePageLocation(host.pages, rentalWorkOrderLocation(effect.workOrderId!)));
      }}>{t("打开原工单")}</Button>}
      {preparation?.target.kind === "marketing.save_draft" && effect.objectId && <Button onClick={() => {
        assertCurrent(); host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.id,
          params: { planId: effect.objectId! } }));
      }}>{t("打开原营销方案")}</Button>}
    </>}
  </RecordDetailStack>;
}
