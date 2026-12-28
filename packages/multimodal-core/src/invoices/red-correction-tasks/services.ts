/** 中心只绑定原Native、获权新动作和同一红冲服务；原收据不是再次观察或金融执行许可。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../../contracts";
import { multimodalNative, type MultimodalSqlTransaction } from "../../postgres";
import type { MultimodalExecution, MultimodalRepository } from "../../service";
import type { Charge } from "../../settlements/contracts";
import { assertClaimChargeAuthority } from "../../settlements/claim-finance/authority";
import type { SettlementContextRunner, SettlementContext } from "../../settlements/context";
import type { SettlementSources, SettlementStoredReceipt } from "../../settlements/ports";
import { decodeSettlementResult } from "../../settlements/receipts";
import type { InvoiceContext, InvoiceContextRunner } from "../context";
import type { InvoiceChangeParticipant, InvoiceEnterpriseReader, InvoiceSources, InvoiceStoredReceipt } from "../ports";
import { decodeInvoiceResult } from "../receipts";
import { createInvoiceRedCorrectionTasks } from "./index";
import { confirmedSalesChargeIds, invoiceChangedChargeIds, previousInvoiceChargeIds, returnUnsentBlueRequestsIn } from "./changes";

export interface InvoiceRedCorrectionModuleContext {
  execution: MultimodalExecution; visible: InvoiceEnterpriseReader; clock: () => Date;
  invoiceRunner: InvoiceContextRunner; settlementRunner: SettlementContextRunner; invoiceSources: Partial<InvoiceSources>;
}
type Origin = { native: MultimodalSqlTransaction; domain: "invoice" | "settlement"; operationId: string; fingerprint: string;
  resultFingerprint: string; chargeIds: ReadonlySet<string>; authorize(): Promise<void> };
export function createInvoiceRedCorrectionServices(options: InvoiceRedCorrectionModuleContext) {
  const activeOrigins = new WeakMap<InvoiceContext, Origin>();
  const nativeIn = (context: InvoiceContext) => multimodalNative(context.store as MultimodalRepository);
  async function assertOriginIn(context: InvoiceContext, native: MultimodalSqlTransaction, origin: { operationId: string; chargeId: string }) {
    const current = activeOrigins.get(context);
    if (!current || current.native !== native || native !== nativeIn(context) || origin.operationId !== current.operationId
      || !current.chargeIds.has(origin.chargeId) || context.write !== true || context.access.principal?.audience !== "operator"
      || context.access.principal.subjectId !== context.access.userId || context.access.principal.tenantId !== context.access.tenantId)
      throw new MultimodalError("denied", "红冲观察缺少当前获权原动作及准确费用");
    await current.authorize();
    const stored = await context.store.receipt(origin.operationId);
    if (!stored || stored.actorId !== context.access.userId || stored.operationId !== current.operationId || stored.fingerprint !== current.fingerprint
      || stored.enterprise.id !== context.enterprise.id || stored.enterprise.tenantId !== context.access.tenantId)
      throw new MultimodalError("operation_conflict", "红冲观察与本次原操作收据不一致");
    const result = current.domain === "invoice" ? decodeInvoiceResult(stored.invoice, context.access.tenantId, context.enterprise.id)
      : decodeSettlementResult((stored as SettlementStoredReceipt).settlement, context.access.tenantId, context.enterprise.id);
    if (!result || requestFingerprint(result) !== current.resultFingerprint) throw new MultimodalError("operation_conflict", "红冲观察的原领域结果已变化");
  }
  const invoiceRedCorrectionTasks = createInvoiceRedCorrectionTasks({ execution: options.execution, visible: options.visible,
    sources: options.invoiceSources, clock: options.clock, nativeIn,
    async repositoriesIn(context, native) {
      const store = context.store as MultimodalRepository;
      if (native !== nativeIn(context) || !store.invoiceRedTasks) throw new MultimodalError("denied", "原红冲仓储尚未绑定本事务");
      return { native, tenantId: context.access.tenantId, store, tasks: store.invoiceRedTasks };
    }, assertOriginIn });
  async function observe(context: InvoiceContext, domain: Origin["domain"], receipt: InvoiceStoredReceipt | SettlementStoredReceipt,
    ids: readonly string[], authorize: Origin["authorize"], credit?: { charge: Charge; adjustmentId: string }) {
    if (activeOrigins.has(context)) throw new MultimodalError("state_conflict", "同一原红冲观察不能重入");
    const selected = await confirmedSalesChargeIds(context, options.invoiceSources, ids);
    const result = domain === "invoice" ? decodeInvoiceResult((receipt as InvoiceStoredReceipt).invoice, context.access.tenantId, context.enterprise.id)
      : decodeSettlementResult((receipt as SettlementStoredReceipt).settlement, context.access.tenantId, context.enterprise.id);
    if (!result) throw new MultimodalError("operation_conflict", "原动作缺少准确领域收据");
    activeOrigins.set(context, { native: nativeIn(context), domain, operationId: receipt.operationId, fingerprint: receipt.fingerprint,
      resultFingerprint: requestFingerprint(result), chargeIds: new Set(selected), authorize });
    try {
      if (credit) {
        await assertOriginIn(context, nativeIn(context), { operationId: receipt.operationId, chargeId: credit.charge.id });
        await returnUnsentBlueRequestsIn(options.invoiceRunner, context, credit.charge, credit.adjustmentId, receipt.operationId);
      }
      for (const chargeId of selected) await invoiceRedCorrectionTasks.observeIn(context, chargeId, receipt.operationId);
    }
    finally { activeOrigins.delete(context); }
  }
  const invoiceChanges: InvoiceChangeParticipant = {
    beforeIn: (context, change) => previousInvoiceChargeIds(context, change.action, change.input),
    async afterIn(context, change) {
      const result = decodeInvoiceResult(change.receipt.invoice, context.access.tenantId, context.enterprise.id);
      if (!result) throw new MultimodalError("operation_conflict", "原票据动作缺少领域结果");
      await observe(context, "invoice", change.receipt, await invoiceChangedChargeIds(context, result, change.previousChargeIds),
        () => options.invoiceRunner.authorize(context, change.permission, true));
    }
  };
  const invoiceContext = async (context: SettlementContext) => {
    const current = await options.invoiceRunner.context(context.store as MultimodalRepository, context.access, context.enterprise.id);
    current.write = true; return current;
  };
  const settlementChangedIn: NonNullable<SettlementSources["changedIn"]> = async (context, change) => {
    const result = decodeSettlementResult(change.receipt.settlement, context.access.tenantId, context.enterprise.id);
    if (!result) throw new MultimodalError("operation_conflict", "原账务动作缺少领域结果");
    // 核定只记录理赔所需凭据，不能抵销已进入普通票据账的真实义务或在途占用。
    if (result.kind === "charge" && result.value.claimInvoiceReviews?.at(-1)?.operationId === change.receipt.operationId) {
      const current = await invoiceContext(context);
      await options.invoiceRunner.authorize(current, "invoices:review", true);
      const facts = await options.invoiceRunner.facts(current, result.value.id);
      if (Object.values(facts).some(rows => rows.length))
        throw new MultimodalError("state_conflict", "理赔费用已关联普通票据记录，请核实原票差异后再办理");
    }
    if (result.kind === "closeout" && result.value.financialState === "settled") {
      await options.settlementRunner.authorize(context, change.permission, true);
      await invoiceRedCorrectionTasks.assertFinancialSettlementIn(await invoiceContext(context), result.value.business); return;
    }
    const ids = result.kind === "charge" ? [result.value.id] : result.kind === "statement" ? result.value.lines.map(line => line.chargeId) : [];
    const credit = context.postedChargeCreditId && result.kind === "charge" && result.value.direction === "receivable"
      && change.permission === "settlements:confirm" && change.action === `charge-adjust:${result.value.id}` && result.adjustment?.kind === "credit"
      && result.adjustment.id === context.postedChargeCreditId && result.adjustment.chargeId === result.value.id
      ? { charge: result.value, adjustmentId: result.adjustment.id } : undefined;
    if (context.postedChargeCreditId && !credit) throw new MultimodalError("operation_conflict", "本次调减与原费用收据不一致");
    // 追偿应收与客户赔付应付沿原理赔债务复权，不能用收付方向推定运输销购关系。
    const invoiceIds: string[] = [];
    for (const id of ids) {
      const charge = result.kind === "charge" ? result.value : await context.store.settlements.charge(context.enterprise.id, id);
      if (!charge || charge.id !== id || charge.tenantId !== context.access.tenantId || charge.enterpriseId !== context.enterprise.id)
        throw new MultimodalError("denied", "账务动作关联的原费用不属于本企业");
      if (charge.source.kind === "claim") await assertClaimChargeAuthority(context, options.settlementRunner.sources, charge);
      else invoiceIds.push(id);
    }
    if (invoiceIds.length !== ids.length) await options.settlementRunner.authorize(context, change.permission, true);
    if (invoiceIds.length) await observe(await invoiceContext(context), "settlement", change.receipt, invoiceIds,
      () => options.settlementRunner.authorize(context, change.permission, true), credit);
  };
  const invoiceCloseout: NonNullable<SettlementSources["invoiceCloseout"]> = async (store, access, enterpriseId, business, original) => {
    const projected = await invoiceRedCorrectionTasks.wrapCloseoutSource(async () => original,
      (sameStore, sameAccess, sameEnterprise) => options.invoiceRunner.context(sameStore as MultimodalRepository, sameAccess, sameEnterprise))(store, access, enterpriseId, business);
    if (!projected) throw new MultimodalError("state_conflict", "原结单来源在票据检查前缺失");
    return projected;
  };
  return { invoiceRedCorrectionTasks, invoiceRedCorrectionParticipants: { invoiceChanges, settlementChangedIn, invoiceCloseout } };
}
export type InvoiceRedCorrectionModuleServices = ReturnType<typeof createInvoiceRedCorrectionServices>;
