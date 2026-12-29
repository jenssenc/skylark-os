/** 核原合同义务。独立服务验收后仍须核交易、附加费、成本、票据与资金。运输缺完整依据时保持待核。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "./contracts";
import { financeContext, type createMultimodalFinanceSources } from "./finance-sources";
import { multimodalNative } from "./postgres";
import { contractReturnVersionIn } from "./handovers/container-usage/customer";
import type { MultimodalRepository } from "./service";
import { OrderSchema } from "./orders/contracts";
import type { MultimodalOrdersService } from "./orders/service";
import { FulfillmentStatusSchema } from "./exceptions/contracts";
import type { MultimodalExceptionsService } from "./exceptions/service";
import { BusinessReference } from "./settlements/contracts";
import type { SettlementContext, SettlementContextRunner } from "./settlements/context";
import type { SettlementSources } from "./settlements/ports";
import type { DirectCostBasisService } from "./settlements/direct-cost-basis/service";
import { createCloseoutRefundParticipant } from "./settlements/closeout-refunds/service";
import type { CloseoutRefundOptions } from "./settlements/closeout-refunds/ports";
import { PostgresCloseoutRefundCandidates } from "./settlements/closeout-refunds/postgres";
import { createCloseoutCostBasisParticipant } from "./settlements/closeout-cost-bases/service";
import { PostgresCloseoutCostBasisCandidates } from "./settlements/closeout-cost-bases/postgres";
import { createCloseoutClaimParticipant } from "./settlements/closeout-claims/service";
import type { CloseoutClaimOptions } from "./settlements/closeout-claims/ports";
import type { ClaimFinanceInput } from "./settlements/claim-finance";
import type { MultimodalSqlTransaction } from "./postgres";
import { createServiceContractFulfillmentSource } from "./settlements/service-fulfillment";

interface CloseoutSourceOptions {
  runner: SettlementContextRunner;
  readOrder: ReturnType<typeof createMultimodalFinanceSources>["readOrder"];
  orders(): Pick<MultimodalOrdersService, "assertReadIn" | "fulfillment">;
  exceptions(): Pick<MultimodalExceptionsService, "fulfillmentIn" | "claims" | "assertReadIn">;
  claimFinance: CloseoutClaimOptions<MultimodalSqlTransaction>["claimFinance"];
  failedRefundIn: NonNullable<CloseoutRefundOptions<MultimodalSqlTransaction>["failedRefundIn"]>;
  costBasis: Pick<DirectCostBasisService, "directCostIn">;
}

export function createMultimodalCloseoutSource(options: CloseoutSourceOptions): SettlementSources["closeout"] {
  const serviceFulfillmentIn = createServiceContractFulfillmentSource({ runner: options.runner, contextIn: financeContext, orders: options.orders });
  const principalIn = (context: SettlementContext) => financeContext(context.store, context.access).principal;
  const nativeIn = (context: ClaimFinanceInput) => multimodalNative(context.store as MultimodalRepository);
  const refunds = createCloseoutRefundParticipant({ runner: options.runner, principalIn, nativeIn, failedRefundIn: options.failedRefundIn,
    async repositoriesIn(input, native) {
      const context = financeContext(input.store, input.access);
      if (multimodalNative(context.store) !== native) throw new MultimodalError("denied", "结单退款须使用原Native");
      return { native, tenantId: input.access.tenantId, store: input.store,
        candidates: new PostgresCloseoutRefundCandidates(native, input.access.tenantId), applications: context.store.refundApplications };
    } });
  const costs = createCloseoutCostBasisParticipant({ runner: options.runner, costBasis: options.costBasis, principalIn, nativeIn,
    async repositoriesIn(input, native) {
      const context = financeContext(input.store, input.access);
      if (multimodalNative(context.store) !== native) throw new MultimodalError("denied", "结单成本须使用原Native");
      return { native, tenantId: input.access.tenantId, store: input.store,
        candidates: new PostgresCloseoutCostBasisCandidates(native, input.access.tenantId), bases: context.store.directCostBasis };
    } });
  const claims = createCloseoutClaimParticipant({ runner: options.runner, nativeIn,
    exceptions: options.exceptions, claimFinance: options.claimFinance,
    async joinIn(input, native) {
      const context = financeContext(input.store, input.access);
      if (multimodalNative(context.store) !== native) throw new MultimodalError("denied", "结单理赔须使用原Native");
      return { native, context };
    } });
  const original: SettlementSources["closeout"] = async (store, access, enterpriseId, input) => {
    const business = BusinessReference.parse(input), context = financeContext(store, access), native = multimodalNative(context.store);
    const read = async () => {
      const raw = await options.readOrder(store, access, enterpriseId, business);
      if (!raw) return undefined;
      const order = OrderSchema.parse(raw);
      if (order.id !== business.id || order.kind !== business.kind || order.tenantId !== access.tenantId || order.enterpriseId !== enterpriseId)
        throw new MultimodalError("denied", "结单须保持原合同与企业范围");
      const version = await context.store.orders.version("order", order.id, order.revision);
      if (!version || requestFingerprint(OrderSchema.parse(version)) !== requestFingerprint(order))
        throw new MultimodalError("state_conflict", "结单缺少准确原合同版本");
      const fulfillment = business.kind === "transport"
        ? FulfillmentStatusSchema.parse(await options.exceptions().fulfillmentIn(context, order.id)) : null;
      if (fulfillment && (fulfillment.orderId !== order.id || (fulfillment.projectId ?? null) !== (order.projectScope?.projectId ?? null)))
        throw new MultimodalError("state_conflict", "结单履约与原合同项目不一致");
      const serviceFulfillment = business.kind === "service" ? await serviceFulfillmentIn(store, access, enterpriseId, business) : undefined;
      if (serviceFulfillment && (serviceFulfillment.tenantId !== access.tenantId || serviceFulfillment.enterpriseId !== enterpriseId
        || serviceFulfillment.business.kind !== business.kind || serviceFulfillment.business.id !== order.id))
        throw new MultimodalError("state_conflict", "独立服务验收与原合同范围不一致");
      // 只保留原合同的实际生效结论，不把读取时间写入报告指纹。
      const gate = await options.orders().fulfillment.gatesIn(context, order);
      if (business.kind === "service") return { order, fulfillment, serviceFulfillment: serviceFulfillment ?? null, contract: gate.contract };
      let returnVersion: string | null = null, returnPending = false;
      try { returnVersion = await contractReturnVersionIn(context, order); }
      catch (error) {
        if (!(error instanceof MultimodalError) || error.code !== "state_conflict") throw error;
        returnPending = true;
      }
      return { order, fulfillment, contract: gate.contract, returnVersion, returnPending };
    };
    const facts = await read(); if (!facts) return undefined;
    await context.access.revalidate?.();
    const current = await read();
    if (!current || requestFingerprint(current) !== requestFingerprint(facts))
      throw new MultimodalError("revision_conflict", "结单原合同或履约范围已变化，请重新读取");
    if (financeContext(store, access).principal !== context.principal || multimodalNative(context.store) !== native)
      throw new MultimodalError("denied", "结单读取须保留原当前主体及Native");
    await options.runner.authorize(await options.runner.context(store, access, enterpriseId), "settlements:read");
    const { order, serviceFulfillment: service } = facts, quote = order.acceptedQuote;
    // 独立服务按原报价收费行和交付单位确定范围。运输委托、变更和参考估价不能套用此结论。
    const obligations = new Set(quote?.lines.flatMap(line => line.demandLineIds));
    const directService = business.kind === "service" && order.payload.kind === "service" && facts.contract === "effective"
      && !order.projectScope && !quote?.projectScope && !order.trunkFormation && !order.trunkFailureRelease
      && !quote?.terms.trunkFormation && !quote?.terms.containerReturnTerms?.length && !quote?.terms.measurementTolerances?.length
      && !order.contractAdjustments?.length && !order.returnedDeliveryTerminations?.length
      && quote?.calculation?.status === "ready" && quote.calculation.direction === "sales"
      && quote.lines.length === quote.calculation.lines.length && quote.lines.every(line => !line.routeReferences.length && line.contractPricing?.kind === "fixed_total")
      && obligations.size === order.allocations.length && order.allocations.every(line => obligations.has(line.lineId));
    const accepted = service?.fulfillmentComplete === true && Boolean(service.completedAt);
    const transportScopeReasons: string[] = [];
    if (business.kind === "transport") {
      if (facts.contract !== "effective" || order.payload.kind !== "transport" || !quote || quote.calculation?.status !== "ready"
        || quote.calculation.direction !== "sales" || quote.lines.length !== quote.calculation.lines.length
        || quote.lines.some(line => !line.contractPricing || line.contractPricing.kind === "reference_estimate")
        || obligations.size !== order.allocations.length || order.allocations.some(line => !obligations.has(line.lineId)))
        transportScopeReasons.push("请核对生效合同、逐行正式成交价和本份额全部货物的计费范围");
      if (!facts.fulfillment?.fulfillmentComplete || !facts.fulfillment.quantitySettled)
        transportScopeReasons.push("请核清本合同交接、签收、变更、实物去向及未决责任");
      if (facts.returnPending) transportScopeReasons.push("请核清合同约定的用箱周期、原场站实收和箱况");
    }
    const basis = facts.contract === "effective" && quote?.terms.materialDirectory && quote.enterpriseId === enterpriseId
      && quote.tenantId === access.tenantId ? { quoteId: quote.id, quoteVersion: quote.version, directory: quote.terms.materialDirectory } : undefined;
    const reasons = business.kind === "transport" ? [...transportScopeReasons, ...(!basis ? ["履约必需单证范围待核"] : [])]
      : [...service?.reasons ?? ["独立服务逐项验收完成依据待核"],
        ...(!directService ? ["须核实独立服务合同生效、固定收费范围及其变更"] : []),
        ...(!accepted ? ["独立服务须逐行取得客户验收回执后核清费用范围"] : [])];
    return { tenantId: access.tenantId, enterpriseId, business,
      ...(business.kind === "service" ? { serviceScopeReasons: [...reasons] } : { transportScopeReasons }),
      fulfillmentComplete: service?.fulfillmentComplete ?? facts.fulfillment?.fulfillmentComplete ?? null,
      ...(basis ? { materials: { ...basis, key: requestFingerprint({ tenantId: access.tenantId, enterpriseId, business, ...basis }) } } : {}),
      ...(basis && !facts.returnPending ? { archiveOrder: {
        version: requestFingerprint({ id: order.id, revision: order.revision, returnVersion: facts.returnVersion ?? null }),
        serviceDocuments: order.payload.kind === "service" ? order.payload.documents : []
      } } : {}),
      // 合同目录限定补件范围。文件关联本身不能证明单证有效。
      documentsComplete: null, invoicesComplete: null,
      financialSourceComplete: business.kind === "service" ? directService && accepted : transportScopeReasons.length === 0,
      sourceVersion: requestFingerprint({ kind: "original-order-closeout-v1", ...facts }), reasons };
  };
  return claims.wrapCloseoutSource(costs.wrapCloseoutSource(refunds.wrapCloseoutSource(original)));
}
