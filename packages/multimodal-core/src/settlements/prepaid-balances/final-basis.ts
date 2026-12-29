/** 实测运输余款只认财务在原阶段报告上的专项核定。复用原计量与交易，资金占用另由逐笔处置核对。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../../contracts";
import type { MultimodalExceptionsService } from "../../exceptions/service";
import { financeContext, type createMultimodalFinanceSources } from "../../finance-sources";
import { contractReturnVersionIn } from "../../handovers/container-usage/customer";
import { multimodalNative } from "../../postgres";
import { assertCloseoutShareIn, matchesFee, postedTradeIn } from "../closeout-obligations";
import { MeasuredPrepaidScope, type BusinessReference, type Closeout, type CloseoutPrepaidReview } from "../contracts";
import type { SettlementContext, SettlementContextRunner } from "../context";
import { chargeAmounts, isNoReceivableCharge, moneyCents, positiveMoney } from "../ledger";
import { readFirstReceiptsIn } from "../order-charge-pricing";
import type { SettlementSources } from "../ports";
import { assertPrepaidBusiness, prepaidDenied, samePrepaidBusiness } from "./authority";
import { FinalPrepaidBasis } from "./contracts";
import { assertPrepaidBankEvidence } from "./funds";
import type { PrepaidFinalBasisHost } from "./services";

interface Sources {
  runner: SettlementContextRunner;
  readOrder: ReturnType<typeof createMultimodalFinanceSources>["readOrder"];
  exceptions(): Pick<MultimodalExceptionsService, "fulfillmentObservationIn">;
}

type ReviewIn = NonNullable<SettlementSources["prepaidReviewIn"]>;
type Report = Parameters<ReviewIn>[1];
const same = (a: unknown, b: unknown) => requestFingerprint(a) === requestFingerprint(b);
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
const pending = (reason: string): CloseoutPrepaidReview => ({ scope: null, reason, confirmedVersion: null });

/** 同一份核定必须同时存在于连续的报告历史和原操作收据中。不得跳过失效的新核定沿用旧版。 */
async function latestConclusion(context: SettlementContext, history: readonly Closeout[]) {
  const report = history.find(item => item.prepaidFinalization);
  const conclusion = report?.prepaidFinalization;
  if (!report || !conclusion) return;
  const receipt = await context.store.receipt(conclusion.operationId);
  if (!receipt || receipt.operationId !== conclusion.operationId || receipt.actorId !== report.createdBy || receipt.enterprise.id !== report.enterpriseId
    || receipt.enterprise.tenantId !== report.tenantId || report.business.kind !== "transport" || report.financialState !== "open"
    || receipt.settlement?.kind !== "closeout" || !same(receipt.settlement.value, report))
    throw new MultimodalError("state_conflict", "实测费用核定缺少一致的原结单收据，请核对原提交");
  return { report, conclusion };
}

function salesIssue(report: Report) {
  if (!report.fulfillmentComplete) return "原运输履约、回单或变更处置尚未完成";
  if (!report.contractFees?.salesRead) return "尚未取得客户接受的原报价和销售收费范围";
  const blocker = report.financialBlockers.find(item => item.area === "sales");
  if (blocker) return blocker.reason;
  if (report.contractFees.rows.some(row => row.direction === "receivable" && !["confirmed", "no_receivable"].includes(row.state)))
    return "请先核清每项对客收费。参考估价须取得正式成交依据";
  if (report.additionalFees?.some(row => row.direction === "receivable" && row.charge?.state !== "confirmed"))
    return "本合同尚有未确认入账的对客附加费或迟来费用";
}

/** 核定时由企业复核生效计费。后续客户仅重读本人合同的同版实测和收费，不取得企业计费或结单权限。 */
async function readScope(sources: Sources, context: SettlementContext, business: BusinessReference,
  customerId?: string, report?: Report): Promise<CloseoutPrepaidReview | undefined> {
  const { store, access, enterprise } = context, enterpriseId = enterprise.id;
  if (business.kind !== "transport") return;
  const bound = financeContext(store, access);
  const order = await sources.readOrder(store, access, enterpriseId, business, bound.principal.audience === "client");
  if (!order || customerId && order.customerId !== customerId) return prepaidDenied();
  const quote = order.acceptedQuote;
  if (!quote?.lines.some(line => line.contractPricing?.kind === "measured")) return;
  if (order.state !== "customer_confirmed" || !order.acceptedAt || !order.acceptanceEvidence || quote.state !== "accepted"
    || quote.id !== order.quoteId || quote.version !== order.quoteVersion || quote.customerId !== order.customerId
    || quote.enterpriseId !== enterpriseId || quote.tenantId !== access.tenantId || quote.customerUserId !== order.customerUserId)
    return pending("请先核对原实测合同的客户接受记录");
  if (report) {
    const issue = salesIssue(report);
    if (issue) return pending(issue);
    if (report.contractFees?.orderRevision !== order.revision) return pending("原合同版本已变化，请重新读取结单");
  }
  const original = await bound.store.orders.version("order", order.id, order.revision);
  const accepted = await bound.store.orders.version("quote", quote.id, quote.revision);
  if (!original || !same(original, order) || !accepted || !same(accepted, quote)) return pending("原合同或成交报价的不可变版本待核");
  await assertCloseoutShareIn(bound.store.orders, order);
  const fulfillment = await sources.exceptions().fulfillmentObservationIn(bound, order.id);
  if (!fulfillment.status.fulfillmentComplete || !fulfillment.status.quantitySettled || fulfillment.status.orderId !== order.id
    || (fulfillment.status.projectId ?? null) !== (order.projectScope?.projectId ?? null))
    return pending("请核清原合同实收、交付、异常和变更");
  const returns = await contractReturnVersionIn(bound, order);
  const approvals = (await bound.store.additionalChargeBases.business(enterpriseId, business))
    .filter(row => row.basis.direction === "receivable").sort(byId);
  const charges = (await store.settlements.businessCharges(enterpriseId, business))
    .filter(row => row.direction === "receivable" && !row.claim && row.source.kind !== "claim").sort(byId);
  const movements = (await store.settlements.businessMovements(enterpriseId, business)).filter(row => row.kind === "receipt" && !row.claim
    && row.counterpartyId === order.customerId && samePrepaidBusiness(row.business, business)).sort(byId);
  if (!movements.some(row => row.state === "confirmed")) return pending("本合同尚无已核实的客户原收款");
  if (movements.some(row => row.tenantId !== access.tenantId || row.enterpriseId !== enterpriseId)) return prepaidDenied();
  if (movements.some(row => row.state === "pending" || row.state === "unknown")) return pending("请先核实本合同待核或结果未知的客户收款");
  for (const movement of movements) if (movement.state === "confirmed") assertPrepaidBankEvidence(movement);
  if (report && movements.some(row => !report.movements.some(item => item.movementId === row.id)))
    return pending("本合同原收款范围已变化，请重新核对报告");
  if (charges.length > 500 || movements.length > 500) return pending("原收费或预付款范围超过单次完整核定上限");
  const byLine = new Map(charges.map(row => [row.source.lineId, row]));
  if (byLine.size !== charges.length || new Set(movements.map(row => row.id)).size !== movements.length)
    return pending("原收费行或原预付款重复，须核实唯一来源");
  const covered = new Set<string>();
  for (const line of quote.lines) {
    const charge = byLine.get(line.lineId);
    if (!charge || covered.has(charge.id) || !line.contractPricing || line.contractPricing.kind === "reference_estimate"
      || !charge.contractPricing || charge.contractPricing.kind !== line.contractPricing.kind || charge.contractPricing.quoteId !== quote.id
      || charge.contractPricing.quoteRevision !== quote.revision || charge.contractPricing.quoteVersion !== quote.version)
      return pending("原成交收费行缺少一致的正式计价及入账依据");
    if (charge.contractPricing.kind === "measured") {
      const first = await readFirstReceiptsIn(bound, order, new Set(line.demandLineIds));
      if (first.projectId !== charge.contractPricing.projectId
        || !same(first.rows.map(({ occurredAt: _time, ...row }) => row), charge.contractPricing.receipts))
        return pending("原首接实测批次或计量凭据与已确认费用不符");
      if (report) {
        const fee = await sources.runner.sources.fee?.(store, access, enterpriseId, charge.source);
        if (!fee?.contractEffective || !matchesFee(charge, fee)) return pending("实测费用与当前原合同、有效数量或折后价税不一致");
      }
    }
    covered.add(charge.id);
  }
  for (const row of approvals) {
    const charge = byLine.get(row.source.lineId);
    if (!charge || covered.has(charge.id) || row.basis.counterpartyId !== order.customerId || !same(row.basis.business, business)
      || row.tenantId !== access.tenantId || row.enterpriseId !== enterpriseId || row.source.lineId !== `additional-${row.basisId}`
      || !same(charge.source, row.source) || charge.state !== "confirmed" || !same(row.details.amounts, charge.amounts)
      || report && !report.additionalFees?.some(fee => fee.approvalId === row.id && fee.version === row.version && fee.charge?.id === charge.id))
      return pending("本合同的对客附加费或迟来费用尚未按当前核准版本入账");
    if (report) {
      const fee = await sources.runner.sources.fee?.(store, access, enterpriseId, charge.source);
      if (!fee?.contractEffective || fee.additionalApproval?.id !== row.id || fee.additionalApproval.version !== row.version || !matchesFee(charge, fee))
        return pending("附加费或迟来费用的核准版本与已入账依据不符");
    }
    covered.add(charge.id);
  }
  if (covered.size !== charges.length) return pending("发现无法归入原成交或已核准附加费的对客费用");
  const lines = [];
  let total = 0n;
  for (const charge of charges) {
    if (charge.tenantId !== access.tenantId || charge.enterpriseId !== enterpriseId || !samePrepaidBusiness(charge.business, business)
      || charge.counterpartyId !== order.customerId || charge.seller.enterpriseId !== enterpriseId || charge.buyer.directoryPartyId !== order.customerId
      || charge.source.kind !== "order" || charge.source.id !== order.id) return prepaidDenied();
    const adjustments = (await store.settlements.adjustments(enterpriseId, charge.id)).sort(byId);
    const verified = charge.state === "confirmed" ? await postedTradeIn(store, charge) : isNoReceivableCharge(charge) && !adjustments.length;
    if (!verified)
      return pending("请核实每项原交易、费用确认和无应收核定");
    const amounts = chargeAmounts(charge, adjustments);
    if (report && !report.balances.some(row => row.chargeId === charge.id && same(row.amounts, amounts)))
      return pending("原费用已调整，请重新核对报告金额");
    total += moneyCents(amounts.gross);
    lines.push({ charge, adjustments });
  }
  // 银行可用余额、核销、退款及双签占用会随处置改变，不能混入已确认的收费版本。
  const movementIds = movements.map(row => row.id);
  const sourceVersion = requestFingerprint({ order, fulfillment, returns, approvals, lines, movements });
  return { scope: MeasuredPrepaidScope.parse({ customerId: order.customerId, orderRevision: order.revision, sourceVersion,
    finalGross: positiveMoney(total), chargeIds: charges.map(row => row.id), movementIds }), confirmedVersion: null, reason: null };
}

export function createMeasuredPrepaidSource(sources: Sources) {
  const reviewIn: ReviewIn = async (context, report, history) => {
    const { access } = context;
    if (access.operationsRead || access.globalRead || access.supervisionRead || access.principal?.audience !== "operator") return;
    try {
      const review = await readScope(sources, context, report.business, undefined, report);
      if (!review?.scope) return review;
      const previous = await latestConclusion(context, history);
      if (previous && same(previous.conclusion.scope, review.scope)) return { ...review, confirmedVersion: previous.report.version };
      return review;
    } catch (error) {
      // 旧合同缺计价凭据时仍允许读取阶段报告，不能据此开放余款处置。
      if (!(error instanceof MultimodalError)) throw error;
      if (error.code === "state_conflict" || error.code === "not_found") return pending(error.message);
      throw error;
    }
  };
  const host: PrepaidFinalBasisHost = {
    async finalBasisIn(context, selection, repositories) {
      const { business, customerId, enterpriseId } = selection;
      if (business.kind !== "transport") return;
      const bound = financeContext(context.store, context.access);
      if (enterpriseId !== context.enterprise.id || repositories.native !== multimodalNative(bound.store)
        || repositories.store !== context.store || repositories.tenantId !== context.access.tenantId) return prepaidDenied();
      await assertPrepaidBusiness(context, sources.runner, customerId, business);
      const latest = await latestConclusion(context, await sources.runner.closeoutHistory(context, business));
      if (!latest) return;
      const { report, conclusion } = latest;
      if (conclusion.scope.customerId !== customerId || !conclusion.scope.movementIds.includes(selection.movementId)) return;
      let current: CloseoutPrepaidReview | undefined;
      try { current = await readScope(sources, context, business, customerId); }
      catch (error) {
        // 原始凭据缺失时仍能查看旧方案和办理撤回。客户只取得缺项状态。
        if (error instanceof MultimodalError && ["state_conflict", "not_found"].includes(error.code)) return;
        throw error;
      }
      if (!current?.scope || !same(current.scope, conclusion.scope)) return;
      return FinalPrepaidBasis.parse({ tenantId: report.tenantId, enterpriseId, customerId, business, complete: true,
        sourceVersion: conclusion.scope.sourceVersion, finalizedAt: report.createdAt, finalGross: conclusion.scope.finalGross,
        refundSourceId: report.id, chargeIds: conclusion.scope.chargeIds, movementIds: conclusion.scope.movementIds,
        evidence: `本合同第 ${report.version} 版实测结算核定，原结算凭据 ${conclusion.reference}` });
    }
  };
  return { reviewIn, host };
}
