/** 按本方合同、历次委托和实际交易逐行复核；不代替收付核销、红冲或外部成本核准。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../contracts";
import { contractFeeReductions, fixedTotalQuantityChange } from "../billing/contract-line-pricing";
import { procurementCommissionsIn } from "../finance-procurement-scope";
import { acceptedProcurementLineIn, assertProcurementCommissionIn, originalProcurementAcceptanceIn } from "../finance-procurement-sources";
import { financialProjectSnapshot } from "../finance-payment-sources";
import { effectiveOrderAllocations } from "../orders/contract-obligations";
import { projectSnapshot } from "../orders/project-rules";
import type { financeContext } from "../finance-sources";
import { OrderSchema, QuoteSchema, type Order } from "../orders/contracts";
import { CommissionSchema, type Commission } from "../transport-plans/contracts";
import type { MultimodalTransportPlansService } from "../transport-plans/service";
import { ChargeSchema, TradeLinkSchema, type CloseoutAdditionalFee, CloseoutContractFees, type BusinessReference, type Charge, type CloseoutFinancialBlocker, type FeeSourceReference } from "./contracts";
import type { SettlementContextRunner } from "./context";
import { assertAppliedChargeQuantityChangeIn } from "./charge-quantity-changes";
import { tradeFingerprint } from "./charges";
import { chargeAmounts, moneyCents, settlementConflict } from "./ledger";
import { confirmedCancellationIn } from "./additional-charge-bases/original";
import type { SettlementAccess, SettlementCloseoutFact, SettlementFeeFact, SettlementSources, SettlementStore } from "./ports";

type ContractFee = CloseoutContractFees["rows"][number];
type Scope = { store: SettlementStore; access: SettlementAccess; enterpriseId: string; business: BusinessReference };

/** 逐运单核本方自营、项目直签或原委托。已接受但没有实际执行的委托仍须确认责任或办理取消。 */
function transportExecutionIn(enterpriseId: string, waybills: NonNullable<SettlementCloseoutFact["transportWaybills"]>,
  commissions: ReadonlyMap<string, Commission>, issues: Set<string>) {
  const executed = new Set<string>();
  let selfWaybills = 0, commissionedWaybills = 0;
  for (const bill of waybills) {
    if (["deleted", "cancelled", "draft"].includes(bill.state)) continue;
    if (bill.state !== "completed") {
      issues.add("本合同有运单尚未完成，须核交接、签收与实际执行责任");
      continue;
    }
    if (!bill.commissionId) {
      if (bill.operatorEnterpriseId !== enterpriseId || bill.commissionVersion !== null)
        return settlementConflict("直接执行运单与原销售企业或委托范围不符");
      selfWaybills++;
      continue;
    }
    const commission = commissions.get(bill.commissionId);
    if (!commission || commission.state !== "accepted" || commission.version !== bill.commissionVersion
      || commission.planId !== bill.planId || commission.segmentId !== bill.segmentId
      || (commission.supplierEnterpriseId ?? enterpriseId) !== bill.operatorEnterpriseId) {
      issues.add("已完成运单缺少相符的原委托接受版本或实际承运主体");
      continue;
    }
    executed.add(commission.id);
    if (commission.arrangement === "self") selfWaybills++;
    else commissionedWaybills++;
  }
  for (const commission of commissions.values()) {
    if (commission.state === "accepted" && !executed.has(commission.id))
      issues.add(`已接受委托 ${commission.id} 尚无相符的完成运单，请核执行或取消责任`);
  }
  if (!selfWaybills && !commissionedWaybills) issues.add("本合同尚无可核实的实际完成运单");
  return { selfWaybills, commissionedWaybills };
}
interface Options {
  runner: SettlementContextRunner;
  contextIn(store: SettlementStore, access: SettlementAccess): ReturnType<typeof financeContext>;
  nativeIn(store: SettlementStore, access: SettlementAccess): object;
  readOrder(store: SettlementStore, access: SettlementAccess, enterpriseId: string, business: BusinessReference): Promise<Order | undefined>;
  plans(): MultimodalTransportPlansService;
  reviewReductionIn?(context: ReturnType<typeof financeContext>, order: Order, lineIds: string[], charge: Charge,
    expectedReview: boolean): Promise<"no_receivable" | "review" | "unchanged">;
}
const sourceKey = (source: FeeSourceReference) => JSON.stringify([source.kind, source.id, source.lineId]);
const currentCharge = (charge: Charge | undefined) => charge ? { id: charge.id, revision: charge.revision, state: charge.state } : null;
const stateOf = (charge: Charge | undefined) => charge?.state ?? "not_posted";
const same = (left: unknown, right: unknown) => requestFingerprint(left ?? null) === requestFingerprint(right ?? null);

export function matchesFee(charge: Charge, fee: Omit<SettlementFeeFact, "contractEffective">) {
  return fee.tenantId === charge.tenantId && fee.enterpriseId === charge.enterpriseId && fee.tradeId === charge.tradeId
    && fee.direction === charge.direction && fee.counterpartyId === charge.counterpartyId && same(fee.source, charge.source)
    && same(fee.business, charge.business) && same(fee.project, charge.project) && fee.segmentId === charge.segmentId
    && fee.waybillId === charge.waybillId && fee.jobId === charge.jobId && fee.occurredAt === charge.occurredAt && fee.dueAt === charge.dueAt
    && same(fee.seller, charge.seller) && same(fee.buyer, charge.buyer) && same(fee.billing, charge.billing)
    && same(fee.benefits, charge.benefits) && same(fee.amounts, charge.amounts) && same(fee.contractPricing, charge.contractPricing)
    && fee.amountAuthority === charge.amountAuthority && fee.amountEvidence === charge.amountEvidence && !charge.claim;
}

export async function postedTradeIn(store: SettlementStore, charge: Charge) {
  const raw = await store.settlements.trade(charge.tradeId);
  if (!raw || !charge.confirmedAt || !charge.confirmedBy) return false;
  const trade = TradeLinkSchema.parse(raw);
  if (trade.tenantId !== charge.tenantId || trade.id !== charge.tradeId) return settlementConflict("费用交易越出原租户或原交易号");
  return trade.fingerprint === tradeFingerprint(charge) && trade.fingerprint === tradeFingerprint({ ...trade, tradeId: trade.id });
}

/** 撤回尚未成立的邀约和双方解除已成立委托是两件事。只认原版本链，不按现态猜是否曾接受。 */
async function cancelledCommissionIn(bound: ReturnType<typeof financeContext>, plans: MultimodalTransportPlansService, current: Commission) {
  const repository = bound.store.transportPlans;
  const previous = current.revision > 1 ? await repository.version("commission", current.id, current.revision - 1) : undefined;
  if (!previous || previous.id !== current.id || previous.revision !== current.revision - 1 || previous.tenantId !== current.tenantId
    || previous.enterpriseId !== current.enterpriseId || previous.orderId !== current.orderId || previous.version !== current.version
    || previous.arrangement !== current.arrangement || previous.issuedAt !== current.issuedAt || !same(previous.supplier, current.supplier)
    || !same(previous.pricingLines, current.pricingLines) || !same(previous.procurementParties, current.procurementParties)
    || !same(previous.settlementTerms, current.settlementTerms) || !same(previous.cargo, current.cargo)
    || previous.planId !== current.planId || previous.segmentId !== current.segmentId || Date.parse(previous.updatedAt) > Date.parse(current.updatedAt))
    return settlementConflict("原委托撤回前的范围和版本待核");
  if ((previous.state === "draft" && !current.issuedAt || previous.state === "pending" && current.issuedAt)
    && !previous.respondedAt && !current.respondedAt && !current.responseEvidence)
    return { kind: "withdrawn" as const, previous };
  if (["rejected", "change_requested"].includes(previous.state) && previous.respondedBy && previous.respondedAt && previous.responseEvidence) {
    const invitation = await repository.version("commission", current.id, previous.revision - 1);
    if (invitation?.state === "pending" && invitation.id === current.id && invitation.revision === previous.revision - 1
      && invitation.orderId === current.orderId && invitation.tenantId === current.tenantId && invitation.enterpriseId === current.enterpriseId
      && invitation.issuedAt === current.issuedAt && invitation.version === current.version && same(invitation.supplier, current.supplier))
      return { kind: "withdrawn" as const, previous };
  }
  if (previous.state !== "cancel_pending") return settlementConflict("委托缺少取消申请与原对应答复");
  const accepted = await originalProcurementAcceptanceIn(bound, current);
  if (accepted.state !== "accepted") return settlementConflict("取消申请缺少已接受委托");
  const cancellation = await confirmedCancellationIn(bound, current, accepted);
  const execution = await plans.workflow.dependencies.executionFacts?.commissionIn(bound, current);
  if (!execution || execution.status !== "known" || execution.tenantId !== current.tenantId || execution.commissionId !== current.id
    || execution.hasExecution || execution.hasReservations) return settlementConflict("已取消委托仍有执行、保管或预留待核");
  return { kind: "cancelled" as const, accepted, cancellation };
}

async function cancelledChargeCleared(store: SettlementStore, tradeId: string, charge: Charge | undefined, cancelledAt: string) {
  // 对方可能先确认了同一笔交易；本方没有费用行不能抹掉既存的交易依据。
  if (!charge) return !await store.settlements.trade(tradeId);
  if (charge.state === "void") return !charge.confirmedAt && !charge.confirmedBy && !await store.settlements.trade(charge.tradeId)
    && !(await store.settlements.adjustments(charge.enterpriseId, charge.id)).length
    && !(await store.settlements.allocations(charge.enterpriseId, { chargeId: charge.id })).length
    && !(await store.settlements.statementsForCharge(charge.enterpriseId, charge.id)).length;
  if (charge.state !== "confirmed") return false;
  const changes = await store.settlements.adjustments(charge.enterpriseId, charge.id);
  const totals = chargeAmounts(charge, changes);
  // 每笔冲减都要有本交易的双方凭据，不能用取消后的一笔小额补差替前面的冲减背书。
  if (totals.gross !== "0.00" || totals.net !== "0.00" || totals.tax !== "0.00"
    || new Set(changes.map(change => change.sourceId)).size !== changes.length) return false;
  let cancellationCredit = false;
  for (const change of changes) {
    const proof = change.recordedBasis;
    if (!proof || proof.tradeId !== charge.tradeId || proof.direction !== "payable" || !same(proof.business, charge.business)
      || proof.counterpartyId !== charge.counterpartyId || proof.quantityChange || proof.chargeRevision >= charge.revision
      || proof.basis.kind !== "counterparty_confirmation" || moneyCents(change.amounts.gross) <= 0n) return false;
    if (Date.parse(change.occurredAt) >= Date.parse(cancelledAt)) {
      if (change.kind !== "credit" || Date.parse(proof.basis.confirmedAt) < Date.parse(cancelledAt)) return false;
      cancellationCredit = true;
    }
  }
  return cancellationCredit;
}

/** 项目只用于核验本份额归属。相邻段可以承运相同货物，不能汇入另一份合同的收费行。 */
export async function assertCloseoutShareIn(orders: ReturnType<typeof financeContext>["store"]["orders"], order: Order) {
  const quote = order.acceptedQuote;
  if (!quote) return;
  const scope = order.projectScope;
  if (quote.demandId !== order.demandId || quote.shareId !== order.shareId || quote.seller.id !== order.enterpriseId
    || quote.customer.id !== order.customerId || !same(scope, quote.projectScope))
    return settlementConflict("成交报价与本合同需求、份额或项目范围不一致");
  const share = await orders.get("share", order.shareId);
  if (!share || share.id !== order.shareId || share.tenantId !== order.tenantId || share.demandId !== order.demandId
    || share.state !== "accepted" || share.orderId !== order.id || share.acceptedQuoteId !== quote.id
    || share.confirmedBy !== order.acceptedBy || share.confirmationEvidence !== order.acceptanceEvidence
    || !same(share.allocations, order.allocations) || !!scope !== !!share.projectScope)
    return settlementConflict("原成交份额未唯一指向本合同与报价");
  if (!scope) return;
  const project = await orders.project(scope.projectId);
  if (order.kind !== "transport" || !project || project.tenantId !== order.tenantId || project.id !== scope.projectId
    || project.requesterUserId !== order.customerUserId || project.demandId !== order.demandId
    || project.contractIds.filter(id=>id===order.id).length !== 1 || !project.modeLockedAt
    || !same(projectSnapshot(project,share),scope))
    return settlementConflict("当前项目与原成交服务范围不一致，不能合并其他合同收费");
}
const chargeNote = (charge: Charge | undefined) => charge?.state === "confirmed" ? "本企业费用已确认；收付与对账另核"
  : charge?.state === "draft" ? "原费用待确认" : charge?.state === "void" ? "原费用已作废，须核实本行是否仍应入账" : "未找到同一原收费行的账务记录";

export function createCloseoutContractFeesSource(options: Options) {
  const binding = (store: SettlementStore, access: SettlementAccess) => {
    const bound = options.contextIn(store, access), native = options.nativeIn(store, access);
    if (bound.store !== store || bound.access !== access || bound.principal !== access.principal || bound.principal.audience !== "operator"
      || bound.principal.tenantId !== access.tenantId || bound.principal.subjectId !== access.userId || !native || "$transaction" in native)
      throw new MultimodalError("denied", "合同费用核对须沿同一原财务事务及当前人员");
    return { bound, native };
  };
  const finish = async (store: SettlementStore, access: SettlementAccess, enterpriseId: string, original: ReturnType<typeof binding>) => {
    await original.bound.access.revalidate?.();
    const { bound, native } = binding(store, access);
    if (bound.principal !== original.bound.principal || native !== original.native)
      throw new MultimodalError("denied", "合同费用核对已切换原事务或当前人员");
    await options.runner.authorize(await options.runner.context(store, access, enterpriseId), "settlements:read");
  };
  const assertReadIn: NonNullable<SettlementSources["closeoutContractFeesRead"]> = async ({ store, access, enterprise }, value) => {
    const original = binding(store, access), { bound } = original;
    const reject = () => { throw new MultimodalError("denied", "当前身份不可读取原结单采购收费行"); };
    if (value.tenantId !== access.tenantId || value.enterpriseId !== enterprise.id || value.business.kind !== "transport"
      || !bound.access.operationsRead && !bound.access.planPermissions?.includes("plans:read")) return reject();
    const plans = options.plans(), repository = bound.store.transportPlans;
    if (!bound.access.operationsRead) await plans.workflow.enterprise(bound, enterprise.id, "plans:read");
    const versions = new Map<string, ReturnType<typeof CommissionSchema.parse>>();
    for (const row of value.rows) {
      if (row.contract.kind !== "commission" && row.source.kind !== "commission" && row.direction !== "payable") continue;
      if (row.contract.kind !== "commission" || row.source.kind !== "commission" || row.direction !== "payable" || row.source.id !== row.contract.id)
        return reject();
      const key = `${row.contract.id}/${row.contract.revision}`;
      let saved = versions.get(key);
      if (!saved) {
        const [previous, current] = await Promise.all([repository.version("commission", row.contract.id, row.contract.revision), repository.get("commission", row.contract.id)]);
        if (!previous || previous.id !== row.contract.id || previous.revision !== row.contract.revision || previous.orderId !== value.business.id
          || previous.state !== "accepted" || !current || current.id !== previous.id || current.orderId !== previous.orderId || current.version !== previous.version
          || current.revision < previous.revision) return reject();
        await assertProcurementCommissionIn(bound, plans, enterprise.id, previous, "owner");
        await assertProcurementCommissionIn(bound, plans, enterprise.id, current, "owner");
        saved = previous;
        versions.set(key, saved);
      }
      if (saved.version !== row.contract.version || !saved.pricingLines.some(line => line.lineId === row.source.lineId)) return reject();
    }
    await finish(store, access, enterprise.id, original);
  };
  const readIn = async ({ store, access, enterpriseId, business }: Scope, additional: readonly CloseoutAdditionalFee[],
    waybills?: SettlementCloseoutFact["transportWaybills"]) => {
    const original = binding(store, access), { bound } = original;
    await options.runner.authorize(await options.runner.context(store, access, enterpriseId), "settlements:read");
    const raw = await options.readOrder(store, access, enterpriseId, business);
    if (!raw) return;
    const order = OrderSchema.parse(raw);
    if (order.tenantId !== access.tenantId || order.enterpriseId !== enterpriseId || order.kind !== business.kind || order.id !== business.id)
      throw new MultimodalError("denied", "合同费用核对越出本企业原业务");
    const originalOrder = await bound.store.orders.version("order", order.id, order.revision);
    if (!originalOrder || requestFingerprint(OrderSchema.parse(originalOrder)) !== requestFingerprint(order))
      return settlementConflict("合同费用缺少准确原订单版本");
    const ownCharges = new Map<string, Charge>();
    const tradeIds = new Set<string>();
    const project = financialProjectSnapshot(order);
    await assertCloseoutShareIn(bound.store.orders,order);
    for (const charge of ChargeSchema.array().parse(await store.settlements.businessCharges(enterpriseId, business))) {
      const key = sourceKey(charge.source);
      if (charge.tenantId !== access.tenantId || charge.enterpriseId !== enterpriseId || charge.business.kind !== business.kind || charge.business.id !== business.id
        || ownCharges.has(key) || tradeIds.has(charge.tradeId)) return settlementConflict("合同费用原账存在重复或越出本企业原业务");
      if (["order","service","commission"].includes(charge.source.kind) && !same(charge.project,project))
        return settlementConflict("费用与本合同项目、承运模式或服务范围不一致");
      tradeIds.add(charge.tradeId);
      ownCharges.set(key, charge);
    }
    const rows: ContractFee[] = [], seen = new Set<string>(), facts: unknown[] = [], reasons: string[] = [];
    let pending = 0;
    const pendingReview: CloseoutFinancialBlocker[] = [];
    const review = (area: CloseoutFinancialBlocker["area"], reason: string, charge?: Charge) => {
      pending++;
      pendingReview.push({ area, reason, source: charge ? { kind: "charges", id: charge.id } : null });
      reasons.push(reason);
    };
    // 已入账的行也要回查每次合同减量的原实施收据，不能凭最新订单状态推定调整生效。
    const changes = order.contractAdjustments ?? [];
    effectiveOrderAllocations(order);
    const unverifiedChanges = new Set<string>();
    for (const change of changes) {
      try {
        await assertAppliedChargeQuantityChangeIn(bound, order, change, fixedTotalQuantityChange(change));
      } catch (error) {
        if (!(error instanceof MultimodalError) || !["state_conflict", "not_found"].includes(error.code)) throw error;
        unverifiedChanges.add(change.id);
        review("sales", `合同第 ${change.resultOrderRevision} 版变更的原实施收据或生效版本待核`);
      }
    }
    const missingTrades = new Set<string>();
    for (const charge of ownCharges.values()) {
      if (charge.state !== "confirmed" || charge.source.kind === "claim") continue;
      if (!await postedTradeIn(store, charge)) {
        missingTrades.add(charge.id);
        review(charge.direction === "payable" ? "procurement" : "sales", `费用 ${charge.id} 缺少一致的原交易、确认人或确认时间`, charge);
      }
    }
    const append = (row: ContractFee, blocking: boolean) => {
      const key = sourceKey(row.source);
      if (seen.has(key)) return settlementConflict("原合同包含重复收费行");
      seen.add(key); rows.push(row); if (blocking) pending++;
    };

    const quote = order.acceptedQuote;
    let salesRead = false;
    if (quote) {
      if (quote.id !== order.quoteId || quote.version !== order.quoteVersion || quote.tenantId !== order.tenantId || quote.enterpriseId !== enterpriseId
        || quote.customerId !== order.customerId || quote.customerUserId !== order.customerUserId || quote.state !== "accepted")
        return settlementConflict("销售费用未关联原客户接受报价");
      const version = await bound.store.orders.version("quote", quote.id, quote.revision);
      salesRead = Boolean(order.acceptedAt && order.acceptanceEvidence && version && requestFingerprint(QuoteSchema.parse(version)) === requestFingerprint(quote));
      if (salesRead) {
        const contract = { kind: "quote" as const, id: quote.id, version: quote.version, revision: quote.revision };
        facts.push([contract, requestFingerprint(quote)]);
        for (const line of quote.lines) {
          const source = { kind: business.kind === "transport" ? "order" as const : "service" as const, id: order.id, lineId: line.lineId };
          const charge = ownCharges.get(sourceKey(source));
          if (charge && (charge.direction !== "receivable" || charge.counterpartyId !== order.customerId || charge.buyer.directoryPartyId !== quote.customer.id
            || charge.buyer.registrationCode !== quote.customer.registrationCode || charge.seller.enterpriseId !== enterpriseId
            || charge.seller.registrationCode !== quote.seller.creditCode)) return settlementConflict("对客费用与原合同销购主体不一致");
          const pricing = line.contractPricing, basis = charge?.contractPricing;
          const referenceOnly = pricing?.kind === "reference_estimate" && (!charge || charge.state === "void");
          const calc = quote.calculation, calculated = calc?.lines.filter(value => value.lineId === source.lineId) ?? [];
          const established = calc?.status === "ready" && calc.direction === "sales" && calc.tenantId === access.tenantId && calc.enterpriseId === enterpriseId
            && calculated.length === 1 && calculated[0].status === "ready" && calculated[0].ruleId === line.billingInput.ruleId;
          // 旧成交只认已保存且与原计算一致的账行，不补写历史价格性质。
          const legacyCharge = !pricing && established && charge?.state === "confirmed" && requestFingerprint(calculated[0]) === requestFingerprint(charge.billing);
          const related = contractFeeReductions(changes, line.demandLineIds);
          const expectedReview = business.kind === "transport" && pricing?.kind === "fixed_total" && pricing.quantityReduction === "review_price";
          // 入账后才生效的减量按原调差或维持总价收据核实。不得拿最新总价反过来改算旧收费行。
          const changedAfterPosting = expectedReview && related.length > 0 && basis?.kind === "fixed_total"
            && basis.revisedTotal?.quantityChange.adjustmentId !== related.at(-1)?.id;
          const verifyFee = business.kind === "service" ? pricing?.kind === "fixed_total"
            : !!waybills && !!pricing && pricing.kind !== "reference_estimate" && !changedAfterPosting;
          if (verifyFee && charge?.state === "confirmed" && !missingTrades.has(charge.id)) {
            try {
              const revisedTotal = basis?.kind === "fixed_total" ? basis.revisedTotal : undefined;
              const fee = await options.runner.sources.fee?.(store, access, enterpriseId, source, revisedTotal);
              if (!fee?.contractEffective || !matchesFee(charge, fee)) missingTrades.add(charge.id);
            } catch (error) {
              if (!(error instanceof MultimodalError) || !["state_conflict", "not_found"].includes(error.code)) throw error;
              missingTrades.add(charge.id);
            }
          }
          const missingBasis = !!charge && missingTrades.has(charge.id) || !legacyCharge && (!established || !pricing || pricing.kind === "reference_estimate"
            || charge && (!basis || basis.quoteId !== contract.id || basis.quoteVersion !== contract.version || basis.quoteRevision !== contract.revision
              || basis.lineId !== source.lineId || basis.kind !== pricing.kind));
          // 减量只影响关联货物。待准备的运输费用仍沿原计费服务核实首接量或双方新总价。
          const changesPending = related.some(change => unverifiedChanges.has(change.id)) || !charge &&
            (business.kind !== "transport" && changes.length > 0 || changes.some(change => change.kind === "cancel"));
          const cancelled = order.state === "cancelled";
          const zeroDecision = charge && "noReceivable" in charge && !!charge.noReceivable;
          const reduction = charge && (zeroDecision || expectedReview && related.length)
            ? await options.reviewReductionIn?.(bound,order,line.demandLineIds,charge,expectedReview) ?? "review" : "unchanged";
          const noReceivable = !missingBasis && !changesPending && order.state === "customer_confirmed" && zeroDecision && reduction === "no_receivable";
          const priceReviewPending = reduction === "review";
          const state = noReceivable ? "no_receivable" : zeroDecision || priceReviewPending ? "review" : referenceOnly ? "reference_only"
            : missingBasis || changesPending || order.state !== "customer_confirmed" ? "review" : stateOf(charge);
          const note = noReceivable ? "最新双方包干核价为零且已核财务原操作；不形成应收，已收资金仍单独处理"
            : zeroDecision ? "原无应收核定的收费行、最新减量或原操作待核，不能认定本行已处理"
            : priceReviewPending ? "原合同约定减量后重议包干价；须核最新减量的价税差额或双方维持总价的原记录"
            : referenceOnly ? "原报价仅供参考，不列应收" : cancelled ? "原合同已取消，按原变更与已入账影响核对"
            : order.state !== "customer_confirmed" ? "须先核实原客户合同已生效的范围"
              : missingBasis ? "原计价性质或与费用对应的接受依据待核" : changesPending ? "合同已变更，须核实本行剩余义务"
              : !charge && related.length && expectedReview ? "按本行最新减量填写双方确认的包干价税和凭据"
              : !charge && related.length && pricing?.kind === "measured" ? "按本行生效减量后的合同范围核实首接净重"
              : !charge && related.length && pricing?.kind === "fixed_total" ? "本行减量后按原合同维持包干总价" : chargeNote(charge);
          append({ source, direction: "receivable", name: line.title, contract, state, charge: currentCharge(charge), note },
            (!cancelled || Boolean(zeroDecision || priceReviewPending)) && state !== "confirmed" && state !== "reference_only" && state !== "no_receivable");
        }
      }
    }
    if (!salesRead) reasons.push("原销售接受报价或不可变版本待核，未推定应收齐备");

    const procurementIssues = new Set<string>();
    let transportExecution: SettlementCloseoutFact["transportExecution"];
    let procurementRead: CloseoutContractFees["procurementRead"] = business.kind === "service" ? "not_applicable" : "unavailable";
    if (business.kind === "transport" && (bound.access.operationsRead || bound.access.planPermissions?.includes("plans:read"))) {
      const plans = options.plans();
      const salesRows = rows.length, salesFacts = facts.length, salesPending = pending;
      const salesReviews = pendingReview.length, salesReasons = reasons.length;
      try {
        if (!bound.access.operationsRead) await plans.workflow.enterprise(bound, enterpriseId, "plans:read");
        const commissions = CommissionSchema.array().parse(await procurementCommissionsIn(bound, enterpriseId, "owner", order.id));
        const byId = new Map(commissions.map(item => [item.id, item])), successors = new Map<string, Commission>();
        for (const item of commissions) {
          if (!item.baseCommissionId) continue;
          const base = byId.get(item.baseCommissionId);
          if (!base || successors.has(base.id) || item.version !== base.version + 1 || !["cancelled", "rejected", "change_requested"].includes(base.state)
            || base.reverseExecution?.flowId !== item.reverseExecution?.flowId || base.reverseExecution?.pickupId !== item.reverseExecution?.pickupId)
            return settlementConflict("委托改约缺少本合同唯一连续的原委托与后继版本");
          successors.set(base.id, item);
        }
        const acceptedFacts: Array<{ contract: ContractFee["contract"]; current: Commission; accepted: Commission; cancelledAt?: string }> = [];
        let missingHistory = false, selfExecuted = false, selfUnknown = false;
        for (const current of commissions) {
          // 逆向委托沿原接回计划归属，不要求它携带正向计划的份额字段。
          const ref = current.projectScope, reverse = current.reverseExecution;
          if (current.orderId !== order.id || current.enterpriseId !== enterpriseId || current.tenantId !== order.tenantId
            || (reverse ? !!ref || reverse.orderId !== order.id || reverse.projectId !== (project?.projectId ?? null)
              || reverse.planId !== current.planId : project ? !ref || ref.projectId !== project.projectId || ref.scopeId !== project.scopeId
              || ref.scopeRevision !== project.scopeRevision || ref.configurationRevision !== project.configurationRevision : !!ref))
            return settlementConflict("采购委托不属于原合同承运范围");
          if (current.state === "draft" && !current.issuedAt) continue;
          const persisted = await bound.store.transportPlans.version("commission", current.id, current.revision);
          if (!persisted || !same(persisted, current)) { missingHistory = true; continue; }
          if (current.arrangement === "self") {
            if (waybills) facts.push(["self", current.id, current.revision, requestFingerprint(current)]);
            if (current.state === "cancelled") continue;
            if (!bound.access.operationsRead) await plans.assertReadIn(bound, { kind: "commission", value: current }, enterpriseId, "owner");
            const execution = await plans.workflow.dependencies.executionFacts?.commissionIn(bound, current);
            if (current.state !== "accepted" || !current.issuedAt || current.responseMethod !== "self_arrangement"
              || !execution || execution.status !== "known" || execution.tenantId !== order.tenantId || execution.commissionId !== current.id) selfUnknown = true;
            else {
              selfExecuted ||= execution.hasExecution;
              if (waybills && execution.hasReservations) procurementIssues.add(`自营委托 ${current.id} 尚有保管或预留责任，须先核实原执行`);
            }
            continue;
          }
          if (current.issuedAt) await assertProcurementCommissionIn(bound, plans, enterpriseId, current, "owner");
          else if (current.state !== "cancelled") { missingHistory = true; continue; }
          let accepted: Commission, cancelledAt: string | undefined;
          try {
            if (current.state === "cancelled") {
              const result = await cancelledCommissionIn(bound, plans, current);
              if (result.kind === "withdrawn") {
                facts.push(["withdrawn", current.id, current.revision, requestFingerprint(result.previous), requestFingerprint(current)]);
                continue;
              }
              facts.push(["cancelled", current.id, result.cancellation]);
              accepted = result.accepted;
              cancelledAt = result.cancellation.effectiveAt;
            } else if (current.state === "accepted" || current.state === "cancel_pending") {
              accepted = await originalProcurementAcceptanceIn(bound, current);
            } else {
              facts.push(["invitation", current.id, current.revision, current.state, requestFingerprint(current)]);
              if (current.state === "pending") {
                pending++;
                procurementIssues.add(`采购委托 ${current.id} 仍待对方应答`);
              } else if (!["rejected", "change_requested"].includes(current.state) || !current.respondedBy || !current.respondedAt || !current.responseEvidence) {
                missingHistory = true;
              } else if (current.state === "change_requested") {
                // 后继签发后由该版的应答、取消及收费行继续核对。仅起草新版本不解除原改约待办。
                const next = successors.get(current.id);
                if (!next?.issuedAt || Date.parse(next.issuedAt) < Date.parse(current.respondedAt)) {
                  pending++;
                  procurementIssues.add(`采购委托 ${current.id} 待签发改约版本或撤回`);
                }
              }
              continue;
            }
          }
          catch (error) {
            if (!(error instanceof MultimodalError) || error.code !== "state_conflict") throw error;
            missingHistory = true; continue;
          }
          const saved = await bound.store.transportPlans.version("commission", current.id, accepted.revision);
          if (accepted.state !== "accepted" || !accepted.respondedAt || !accepted.respondedBy || !accepted.responseEvidence
            || !["platform", "external_evidence"].includes(accepted.responseMethod ?? "")
            || !saved || requestFingerprint(saved) !== requestFingerprint(accepted)) {
            missingHistory = true; continue;
          }
          acceptedFacts.push({ current, accepted, ...(cancelledAt ? { cancelledAt } : {}),
            contract: { kind: "commission", id: accepted.id, version: accepted.version, revision: accepted.revision } });
        }
        procurementRead = missingHistory ? "unavailable" : "read";
        if (missingHistory) procurementIssues.add("采购委托的原签发、应答、撤回或取消执行依据未核齐");
        for (const { contract, current, accepted, cancelledAt } of acceptedFacts) {
          facts.push([contract, current.state, current.revision, requestFingerprint(accepted)]);
          const supplier = accepted.procurementParties?.supplier, buyer = accepted.procurementParties?.buyer;
          if (!accepted.pricingLines.length || current.state === "cancel_pending") pending++;
          if (!accepted.pricingLines.length) procurementIssues.add("原接受委托缺少采购收费行");
          for (const line of accepted.pricingLines) {
            const source = { kind: "commission" as const, id: accepted.id, lineId: line.lineId }, charge = ownCharges.get(sourceKey(source));
            if (charge && supplier && buyer && (charge.direction !== "payable" || charge.counterpartyId !== supplier.directoryPartyId
              || charge.seller.registrationCode !== supplier.registrationCode || charge.buyer.enterpriseId !== buyer.enterpriseId
              || charge.buyer.registrationCode !== buyer.registrationCode)) return settlementConflict("采购费用与原接受委托销购主体不一致");
            // 取消后仍按首次接受的价格、主体和期限核原账，不调用仅对现行有效委托开放的入账入口。
            const fee = supplier && buyer && accepted.settlementTerms && accepted.calculation?.lines.filter(item => item.lineId === line.lineId).length === 1
              ? await acceptedProcurementLineIn(bound, enterpriseId, accepted, source) : undefined;
            if (fee && (!same(fee.business, business) || charge && !matchesFee(charge, fee)))
              return settlementConflict("采购原账与本合同首次接受的交易、主体、价税或期限不一致");
            const valid = fee && (!charge || !missingTrades.has(charge.id));
            const cancelled = cancelledAt && fee && valid && await cancelledChargeCleared(store, fee.tradeId, charge, cancelledAt);
            const state = cancelled ? "commission_cancelled" : current.state !== "accepted" || !valid ? "review" : stateOf(charge);
            append({ source, direction: "payable", name: charge?.chargeName ?? `采购收费行 ${line.lineId}`, contract, state, charge: currentCharge(charge),
              note: cancelled ? charge?.state === "confirmed" ? "双方已取消，原运费已按双方确认冲减；核销、退款和红冲另核" : "双方已取消且无原运费债务；另行核准的实际附加费单列"
                : !valid ? "原采购双方、价税或逐行结算期限待核" : current.state === "cancel_pending" ? "等待受托方确认取消，原采购责任保留"
                : cancelledAt ? "双方已取消，原交易、运费草稿或已入账差额尚待处理" : chargeNote(charge) },
              state !== "confirmed" && state !== "commission_cancelled");
          }
        }
        if (waybills && !missingHistory) {
          transportExecution = transportExecutionIn(enterpriseId, waybills, byId, procurementIssues);
          selfExecuted ||= transportExecution.selfWaybills > 0;
        }
        // 自营不生成采购票。已执行仍需核对实际成本版本，财务在结清时另行留存全部成本的截止依据。
        if (selfUnknown) review("cost", "本合同自营段执行依据未齐，须先核实际作业与成本范围");
        if (selfExecuted && !(await store.settlements.businessCosts(enterpriseId, business)).some(cost =>
          cost.allocations.some(item => same(item.business, business) && moneyCents(item.amount) > 0n)))
          review("cost", "本合同自营段已有执行，未见有效直接成本分摊，须核漏记成本或无成本依据");
      } catch (error) {
        if (!(error instanceof MultimodalError) || error.code !== "denied") throw error;
        // 某行复权失败时不保留此前已读取的采购投影或其指纹。
        for (const row of rows.splice(salesRows)) seen.delete(sourceKey(row.source));
        facts.length = salesFacts;
        pending = salesPending;
        pendingReview.length = salesReviews;
        reasons.length = salesReasons;
        procurementIssues.clear();
        transportExecution = undefined;
        procurementRead = "unavailable";
      }
    }
    reasons.push(...procurementIssues);
    if (procurementRead === "unavailable") reasons.push("当前未取得本合同完整获权的原采购委托范围，未推定应付齐备");
    if (order.state !== "customer_confirmed") {
      pending++;
      reasons.push("原合同尚未成交或已经取消，须另核合同变更及已发生费用");
    }
    // 同一合同的附加费只认已复权的核准版及原账；普通费用不得凭行号前缀绕过未匹配检查。
    for (const fee of additional) {
      const key = sourceKey(fee.source), charge = ownCharges.get(key);
      if (seen.has(key) || fee.source.lineId !== `additional-${fee.basisId}` || (fee.charge ? !charge
        || charge.id !== fee.charge.id || charge.state !== fee.charge.state || charge.revision !== fee.charge.revision
        || charge.direction !== fee.direction || charge.amountAuthority !== "verified_external" || !same(charge.amounts, fee.amounts) : !!charge))
        return settlementConflict("附加费核准依据与本合同原入账价税不一致");
      seen.add(key);
    }
    for (const [key, charge] of ownCharges) {
      if (charge.state === "void" || seen.has(key)) continue;
      if (business.kind === "service" || ["order", "service", "job"].includes(charge.source.kind)
        || charge.source.kind === "commission" && procurementRead === "read")
        review(charge.direction === "payable" ? "procurement" : "sales", `费用 ${charge.id} 无法对应原成交或采购约定，须核实原收费依据`, charge);
    }
    if (pending) reasons.push("原合同或采购委托有收费行、接受依据或取消事项待核，请查看逐行核对");

    const current = await options.readOrder(store, access, enterpriseId, business);
    if (!current || requestFingerprint(current) !== requestFingerprint(order))
      throw new MultimodalError("revision_conflict", "费用核对期间原合同已变化，请重新读取");
    await finish(store, access, enterpriseId, original);
    rows.sort((a, b) => sourceKey(a.source).localeCompare(sourceKey(b.source)));
    const contractFees = CloseoutContractFees.parse({ tenantId: access.tenantId, enterpriseId, business, orderRevision: order.revision, salesRead, procurementRead, rows });
    return { contractFees, reasons, procurementIssues, pendingReview, transportExecution,
      covered: salesRead && procurementRead !== "unavailable" && !pending && !procurementIssues.size,
      sourceVersion: requestFingerprint([contractFees, facts.map(fact => requestFingerprint(fact)).sort()]) };
  };
  const wrapCloseoutSource = (original: NonNullable<SettlementSources["closeout"]>): NonNullable<SettlementSources["closeout"]> => async (store, access, enterpriseId, business) => {
    const base = await original(store, access, enterpriseId, business);
    if (!base) return;
    const value = await readIn({ store, access, enterpriseId, business }, base.additionalFees ?? [], base.transportWaybills);
    if (!value) return { ...base, financialSourceComplete: false, reasons: [...base.reasons, "未取得当前原合同费用核对"] };
    const sourceVersion = requestFingerprint([base.sourceVersion, value.sourceVersion]);
    return { ...base, sourceVersion, contractFees: value.contractFees, financialSourceComplete: base.financialSourceComplete && value.covered,
      ...(value.transportExecution ? { transportExecution: value.transportExecution } : {}),
      ...(base.financialSourceVersion && base.additionalFeeVersion ? { financialSourceVersion:
        requestFingerprint([base.financialSourceVersion, base.additionalFeeVersion, value.sourceVersion]) } : {}),
      pendingReview: [...base.pendingReview ?? [], ...value.pendingReview, ...[...value.procurementIssues].map(reason => ({ area: "procurement" as const, reason, source: null }))],
      reasons: [...base.reasons, ...value.reasons], ...(base.details ? { details: { ...base.details, sourceVersion } } : {}) };
  };
  return { wrapCloseoutSource, assertReadIn, readIn };
}
