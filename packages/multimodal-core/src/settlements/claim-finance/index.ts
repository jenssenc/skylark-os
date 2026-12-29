/** MM09理赔同Native参加者：读取原双方确认、原费用状态与独立价税依据；不创建交易、身份或执行器。 */
import { createHash } from "node:crypto";
import type { CorePrincipal } from "@rental-os/core-contracts";
import { MultimodalError } from "../../contracts";
import { BillingCalculatedLine, BillingEvidence, BillingTotals } from "../../billing/contracts";
import { ClaimFeeBasisSchema, ClaimFinanceStatusSchema, type ClaimFeeBasis, type ClaimFinanceStatus } from "../../exceptions/claim-contracts";
import type { ExceptionsContext, ExceptionsDependencies, ExceptionsStore } from "../../exceptions/ports";
import type { MultimodalExceptionsService } from "../../exceptions/service";
import type { EnterpriseAccess, EnterpriseRepository } from "../../service";
import { FinancialProjectSnapshot, type Charge } from "../contracts";
import type { SettlementFeeFact, SettlementSources, SettlementStore } from "../ports";
import { chargeAmounts, moneyCents, movementBalance, netAllocated, positiveMoney, requireBalancedAmounts, requirePositiveAmount, settlementConflict } from "../ledger";
import { assertClaimChargeIdentity, claimParties, CLAIM_FEE_LINE } from "./authority";

/** 凭证可能早于核销。只返回同版债务的汇总，账户、流水和原件留在财务入口。 */
async function claimProgress(store: SettlementStore, basis: ClaimFeeBasis, charge?: Charge, gross?: string) {
  const ledger = store.settlements, { enterpriseId, tenantId, orderId } = basis;
  const claim = { id: basis.claimId, revision: basis.claimRevision };
  const movements = (await ledger.businessMovements(enterpriseId, { kind: "transport", id: orderId }, claim))
    .filter(row => row.claim?.id === claim.id && row.claim.revision === claim.revision);
  const rows = charge ? await ledger.allocations(enterpriseId, { chargeId: charge.id }) : [];
  const payment = basis.settlementDirection === "payable", other = payment ? basis.creditor : basis.debtor;
  const verified = new Set<string>();
  let confirmed = 0n, refunded = 0n, held = 0n, pending = 0, unknown = 0, rejected = 0;
  for (const movement of movements) {
    if (movement.tenantId !== tenantId || movement.enterpriseId !== enterpriseId || movement.currency !== basis.currency
      || movement.business?.kind !== "transport" || movement.business.id !== orderId
      || movement.counterpartyId !== other.directoryPartyId || movement.kind !== (payment ? "payment" : "receipt"))
      throw new MultimodalError("denied", "收付款与原理赔主体或合同不符");
    if (movement.state === "pending") { pending++; continue; }
    if (movement.state === "unknown") { unknown++; continue; }
    if (movement.state === "rejected") { rejected++; continue; }
    if (verified.has(movement.id) || !movement.bankReference || !movement.verifiedAt || !movement.verifiedBy || !movement.verificationEvidence)
      return settlementConflict("理赔收付款重复或缺少原核实依据");
    verified.add(movement.id);
    const allocations = await ledger.allocations(enterpriseId, { movementId: movement.id });
    if (allocations.some(row => row.chargeId !== charge?.id)) return settlementConflict("理赔款项关联了其他费用");
    const balance = movementBalance(movement, allocations, await ledger.movementRefunds(enterpriseId, movement.id));
    confirmed += moneyCents(balance.confirmedAmount);
    refunded += moneyCents(balance.refundedAmount);
    held += moneyCents(balance.reservedRefundAmount);
  }
  if (rows.some(row => row.chargeId !== charge?.id || row.enterpriseId !== enterpriseId || row.tenantId !== tenantId || !verified.has(row.movementId)))
    return settlementConflict("理赔核销缺少同一原债务的已核实收付依据");
  const parts: string[] = [];
  if (!charge) parts.push("原账尚无本理赔费用，待财务核定科目和价税");
  else if (charge.state === "draft") parts.push("本笔费用为草稿，待财务确认入账");
  else if (charge.state === "void") parts.push("本笔费用已作废，所列为原草稿金额");
  if (!movements.length) parts.push(payment ? "尚无赔付凭证" : "尚无追偿收款凭证");
  if (pending) parts.push(`${pending} 笔凭证待核实`);
  if (unknown) parts.push(`${unknown} 笔结果未明，请核对原凭证`);
  if (rejected) parts.push(`${rejected} 笔凭证未通过核实`);
  if (verified.size) {
    parts.push(`企业已核实${payment ? "赔付付款" : "追偿收款"} ${positiveMoney(confirmed)} 元`);
    if (refunded) parts.push(`已退 ${positiveMoney(refunded)} 元，净额 ${positiveMoney(confirmed - refunded)} 元`);
    if (held) parts.push(`退款在途 ${positiveMoney(held)} 元`);
  }
  if (charge?.state === "confirmed" && gross !== undefined) {
    const settled = netAllocated(rows), left = moneyCents(gross) - settled;
    parts.push(`已净核销 ${positiveMoney(settled)} 元`, left < 0n ? `超额待复核 ${positiveMoney(-left)} 元` : `尚待核销 ${positiveMoney(left)} 元`);
  }
  return parts.join("，") + "。实际到账以收款方回单为准。";
}

export interface ClaimFinanceInput { store: EnterpriseRepository; access: EnterpriseAccess; principal?: CorePrincipal }
export interface ClaimFinanceOptions<Native extends object> {
  nativeIn(context: ClaimFinanceInput): Native;
  /** 原执行器登记的同一store/Native；不得在此新增权限、身份或事务。 */
  repositoriesIn(context: ClaimFinanceInput, native: Native): Promise<{ native: Native; context: ExceptionsContext & { store: ExceptionsStore & SettlementStore } }>;
  exceptions(): Pick<MultimodalExceptionsService, "claims" | "assertReadIn">;
  /** 必须来自本理赔已核费用科目及独立价税依据；缺失保持待核，不用运输费税率或零税补位。 */
  accountingIn?(context: ExceptionsContext, basis: ClaimFeeBasis): Promise<{
    billing: BillingCalculatedLine; amounts: BillingTotals; sourceVersion: string; evidence: string;
  } | undefined>;
}
export function createSettlementClaimParticipants<Native extends object>(options: ClaimFinanceOptions<Native>): {
  claimFinance: NonNullable<ExceptionsDependencies["claimFinance"]>;
  claimBasis: NonNullable<SettlementSources["claimBasis"]>;
  fee: SettlementSources["fee"];
} {
  const join = async (input: ClaimFinanceInput) => {
    const native = options.nativeIn(input), joined = await options.repositoriesIn(input, native), context = joined.context;
    const principal = input.principal ?? input.access.principal;
    if (!native || joined.native !== native || context.store !== input.store || context.access !== input.access || !principal
      || context.principal !== principal || principal.tenantId !== input.access.tenantId || principal.subjectId !== input.access.userId)
      throw new MultimodalError("denied", "理赔费用读取须沿原身份、仓储及同一Native");
    return context;
  };
  const read = async (input: ClaimFinanceInput, enterpriseId: string, id: string, revision?: number) => {
    const context = await join(input), native = options.nativeIn(input), services = options.exceptions(), value = await context.store.exceptions.get("claim", id);
    if (!value || value.id !== id || value.tenantId !== input.access.tenantId || value.enterpriseId !== enterpriseId)
      throw new MultimodalError("not_found", "原理赔不存在或不属于本企业");
    await services.assertReadIn(context, { kind: "claim", value }, context.principal.audience === "operator" ? enterpriseId : undefined);
    const original = revision === undefined || revision === value.revision ? value : await context.store.exceptions.version("claim", id, revision);
    if (!original || original.id !== id || original.tenantId !== value.tenantId || original.enterpriseId !== enterpriseId || original.orderId !== value.orderId
      || original.direction !== value.direction || original.state !== "confirmed" || !original.offer || original.decision?.decision !== "accept")
      settlementConflict("理赔原确认历史缺失，不能用当前版本补写原债务");
    if (original !== value) await services.assertReadIn(context, { kind: "claim", value: original! }, context.principal.audience === "operator" ? enterpriseId : undefined);
    // 新费用取MM09当前唯一权威；历史只按原已确认版本投影，不把后继金额写入旧收据。
    const basis = ClaimFeeBasisSchema.parse(revision === undefined ? await services.claims.feeBasisIn(context, enterpriseId, id, value.revision) : {
      tenantId: original!.tenantId, enterpriseId, claimId: id, claimRevision: original!.revision, orderId: original!.orderId, project: original!.project,
      direction: original!.direction, settlementDirection: original!.direction === "customer_compensation" ? "payable" : "receivable",
      debtor: original!.direction === "customer_compensation" ? original!.responsible : original!.counterparty,
      creditor: original!.direction === "customer_compensation" ? original!.counterparty : original!.responsible,
      amount: original!.offer!.amount, currency: original!.offer!.currency, dueAt: original!.offer!.dueAt, confirmedAt: original!.decision!.signedAt,
      incidentId: original!.incidentId, commissionId: original!.commissionId, evidence: original!.decision!.evidence
    });
    if (basis.claimId !== id || basis.claimRevision !== (revision ?? value.revision) || basis.enterpriseId !== enterpriseId || basis.tenantId !== input.access.tenantId)
      settlementConflict("理赔费用来源不是准确原确认版本");
    const finish = async () => { await services.assertReadIn(context, { kind: "claim", value }, context.principal.audience === "operator" ? enterpriseId : undefined);
      if (original !== value) await services.assertReadIn(context, { kind: "claim", value: original! }, context.principal.audience === "operator" ? enterpriseId : undefined);
      if (options.nativeIn(input) !== native || options.nativeIn(context) !== native) throw new MultimodalError("denied", "理赔读取离开原事务"); };
    return { context, basis, finish };
  };
  const claimBasis: NonNullable<SettlementSources["claimBasis"]> = async (store, access, enterpriseId, id, revision) => {
    const current = await read({ store, access }, enterpriseId, id, revision); await current.finish(); return current.basis;
  };
  const fee: SettlementSources["fee"] = async (store, access, enterpriseId, source) => {
    if (source.kind !== "claim") return;
    if (source.lineId !== CLAIM_FEE_LINE) settlementConflict("理赔只使用该已确认债务的唯一原费用行 claim，不能换行重复入账");
    const current = await read({ store, access }, enterpriseId, source.id), { basis, context } = current;
    const parties = claimParties(basis), accounting = await options.accountingIn?.(context, basis);
    if (!accounting) settlementConflict("理赔金额已确认，赔付科目及具体价税依据仍待核，不能套原运费或补零税额");
    const billing = BillingCalculatedLine.parse(accounting!.billing), amounts = BillingTotals.parse(accounting!.amounts);
    requireBalancedAmounts(amounts); requirePositiveAmount(amounts.gross);
    if (!accounting!.sourceVersion.trim() || billing.status !== "ready" || billing.lineId !== CLAIM_FEE_LINE || amounts.gross !== basis.amount
      || JSON.stringify(billing.amounts) !== JSON.stringify(amounts) || billing.snapshot.tenantId !== basis.tenantId || billing.snapshot.enterpriseId !== enterpriseId
      || billing.snapshot.charge.category !== "compensation" || billing.snapshot.rule.direction !== (basis.direction === "customer_compensation" ? "sales" : "purchase")
      || billing.snapshot.seller.id !== (basis.direction === "customer_compensation" ? enterpriseId : parties.other.directoryPartyId)
      || billing.snapshot.seller.registrationCode !== parties.seller.registrationCode)
      settlementConflict("赔付费用科目、价税金额或原销购主体尚未核平");
    const hex = createHash("sha256").update(JSON.stringify(["multimodal-trade-v1", basis.tenantId, source])).digest("hex");
    const fact: SettlementFeeFact = { tenantId: basis.tenantId, enterpriseId, tradeId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
      source, business: { kind: "transport", id: basis.orderId }, direction: basis.settlementDirection, counterpartyId: parties.other.directoryPartyId!,
      seller: parties.seller, buyer: parties.buyer, segmentId: null, waybillId: null, jobId: null, billing, benefits: null, amounts,
      amountAuthority: "verified_external", amountEvidence: BillingEvidence.parse(`${accounting!.sourceVersion}\n${accounting!.evidence}`),
      occurredAt: basis.confirmedAt, dueAt: basis.dueAt, evidence: basis.evidence, contractEffective: true,
      project: basis.project ? FinancialProjectSnapshot.parse({ projectId: basis.project.projectId, mode: basis.project.mode,
        configurationRevision: basis.project.configurationRevision, scopeId: basis.project.scopeId,
        scopeRevision: basis.project.scopeRevision, sourceShareId: basis.project.sourceShareId }) : null, claim: basis };
    assertClaimChargeIdentity(fact); await current.finish(); return fact;
  };
  const claimFinance: NonNullable<ExceptionsDependencies["claimFinance"]> = {
    async readIn(input, expected, view) {
      const current = await read(input, expected.enterpriseId, expected.claimId), { basis, context } = current;
      if (JSON.stringify(ClaimFeeBasisSchema.parse(expected)) !== JSON.stringify(basis)) settlementConflict("费用状态查询与原理赔确认版本不一致");
      const value = await context.store.settlements.chargeBySource(basis.enterpriseId, { kind: "claim", id: basis.claimId, lineId: CLAIM_FEE_LINE });
      const charges: ClaimFinanceStatus["charges"] = [];
      let evidence = "原账尚无本理赔费用；须由财务核定赔付科目及具体价税依据后沿原费用入口办理。";
      if (value) {
        assertClaimChargeIdentity(value);
        if (JSON.stringify(value.claim) !== JSON.stringify(basis)) settlementConflict("原理赔费用版本与当前确认不一致，须核原调整依据");
        const adjustments = await context.store.settlements.adjustments(basis.enterpriseId, value.id);
        if (adjustments.some(row => row.tenantId !== basis.tenantId || row.enterpriseId !== basis.enterpriseId || row.chargeId !== value.id))
          throw new MultimodalError("denied", "理赔费用调整越出原债务范围");
        const amounts = chargeAmounts(value, adjustments);
        // 结单按原入账口径形成历史指纹。详情另列未入账原金额和正反流水抵销后的进度。
        const amount = view === "progress" && value.state !== "confirmed" ? value.amounts.gross : amounts.gross;
        charges.push({ id: value.id, revision: value.revision, state: value.state, amount, currency: value.currency });
        evidence = "已读取原理赔费用状态；费用确认不表示赔付款已付出或追偿款已到账。";
      }
      if (view === "progress") evidence = await claimProgress(context.store, basis, value, charges[0]?.amount);
      await current.finish();
      return ClaimFinanceStatusSchema.parse({ claimId: basis.claimId, claimRevision: basis.claimRevision, status: "available", charges, evidence });
    }
  };
  return { claimFinance, claimBasis, fee };
}
