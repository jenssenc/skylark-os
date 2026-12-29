/** 理赔债务按原债务人/债权人复权；不把赔付、追偿解释为运输销售或采购，也不改历史金额。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../../contracts";
import { ClaimFeeBasisSchema, type ClaimFeeBasis } from "../../exceptions/claim-contracts";
import { LegalPartySnapshot, type Charge, type MoneyMovement } from "../contracts";
import type { SettlementContext } from "../context";
import type { SettlementAccess, SettlementFeeFact, SettlementSources, SettlementStore } from "../ports";
import { requireBalancedAmounts, settlementConflict } from "../ledger";

export const CLAIM_FEE_LINE = "claim";

/** 费用与凭证须引用同一版确认债务。普通运费和理赔不能互相核销。 */
export function matchesClaimMovement(charge: Charge, movement: MoneyMovement) {
  if (charge.source.kind !== "claim") return !charge.claim && !movement.claim;
  const basis = charge.claim;
  return Boolean(basis && movement.claim && charge.source.id === basis.claimId && charge.source.lineId === CLAIM_FEE_LINE
    && movement.claim.id === basis.claimId && movement.claim.revision === basis.claimRevision
    && movement.tenantId === charge.tenantId && movement.enterpriseId === charge.enterpriseId
    && movement.business?.kind === "transport" && movement.business.id === basis.orderId
    && movement.counterpartyId === charge.counterpartyId && movement.currency === charge.currency
    && movement.kind === (basis.settlementDirection === "payable" ? "payment" : "receipt"));
}

/** 已经核过企业、原理赔和账务读权。原票据明细还须票据读权，独立运营沿原企业范围只读。 */
export function canReadClaimInvoiceReviews(access: SettlementAccess) {
  return access.operationsRead || access.invoicePermissions?.includes("invoices:read");
}

export function withoutClaimInvoiceReviews(charge: Charge): Charge {
  const { claimInvoiceReviews: _reviews, ...financial } = charge;
  return financial;
}

export function claimParties(basis: ClaimFeeBasis) {
  const compensation = basis.direction === "customer_compensation";
  if (basis.settlementDirection !== (compensation ? "payable" : "receivable")) settlementConflict("理赔债务方向与原确认不一致");
  const own = compensation ? basis.debtor : basis.creditor, other = compensation ? basis.creditor : basis.debtor;
  if (own.kind === null || other.kind === null) settlementConflict("理赔原主体类别尚待核，不能用当前目录补造历史主体");
  if (own.enterpriseId !== basis.enterpriseId || own.directoryPartyId !== null || !other.directoryPartyId || other.enterpriseId === basis.enterpriseId)
    settlementConflict("理赔债务缺少原责任企业或真实往来主体");
  return { own, other, partyKind: compensation ? "customer" as const : "carrier" as const,
    seller: LegalPartySnapshot.parse(compensation ? own : other), buyer: LegalPartySnapshot.parse(compensation ? other : own) };
}
export function assertClaimChargeIdentity(value: Pick<Charge, "tenantId" | "enterpriseId" | "source" | "claim" | "claimInvoiceReviews" | "business" | "direction" | "counterpartyId" | "seller" | "buyer" | "amounts" | "dueAt" | "occurredAt" | "benefits">) {
  if (value.source.kind !== "claim") {
    if (value.claim || value.claimInvoiceReviews) settlementConflict("普通运输费用不能携带理赔债务或票据依据");
    return;
  }
  if (!value.claim) settlementConflict("原理赔费用缺少已确认债务快照");
  const basis = ClaimFeeBasisSchema.parse(value.claim), parties = claimParties(basis);
  if (value.tenantId !== basis.tenantId || value.enterpriseId !== basis.enterpriseId || value.source.id !== basis.claimId || value.source.lineId !== CLAIM_FEE_LINE
    || value.business.kind !== "transport" || value.business.id !== basis.orderId || value.direction !== basis.settlementDirection
    || value.counterpartyId !== parties.other.directoryPartyId || value.amounts.gross !== basis.amount || value.dueAt !== basis.dueAt
    || value.occurredAt !== basis.confirmedAt || value.benefits !== null
    || JSON.stringify(value.seller) !== JSON.stringify(parties.seller) || JSON.stringify(value.buyer) !== JSON.stringify(parties.buyer))
    settlementConflict("理赔费用与原确认债务、期限或历史销购主体不一致");
  return basis;
}
/** 核定只适用于办理时的原费用修订。后继调整保留原决定，但不能继续据此认定免除票据义务。 */
export function assertClaimInvoiceReviews(charge: Charge) {
  if (!charge.claimInvoiceReviews) return;
  const claim = assertClaimChargeIdentity(charge);
  if (!claim || charge.state !== "confirmed" || !charge.confirmedAt) return settlementConflict("只有已确认理赔费用可记录票据适用性");
  const seen = new Set<string>();
  let revision = 2, time = Date.parse(charge.confirmedAt);
  for (const review of charge.claimInvoiceReviews) {
    const recorded = Date.parse(review.recordedAt);
    requireBalancedAmounts(review.amounts);
    if (seen.has(review.operationId) || review.claimRevision !== claim.claimRevision || review.chargeRevision <= revision
      || review.chargeRevision > charge.revision || recorded < time || recorded > Date.parse(charge.updatedAt)
      || review.chargeRevision === charge.revision && (review.actorId !== charge.updatedBy || review.recordedAt !== charge.updatedAt))
      settlementConflict("理赔票据核定与原债务、费用修订或办理人不符");
    seen.add(review.operationId); revision = review.chargeRevision; time = recorded;
  }
}

/** 核实指定版本的原办收据。历史报告只核该版本与当前关联，不用今天的判断替换历史。 */
export async function readClaimInvoiceReview(store: SettlementStore, charge: Charge, revision = charge.revision) {
  assertClaimInvoiceReviews(charge);
  const review = charge.claimInvoiceReviews?.find(item => item.chargeRevision === revision);
  if (!review) return null;
  const stored = await store.receipt(review.operationId), result = stored?.settlement;
  if (!stored || stored.operationId !== review.operationId || stored.actorId !== review.actorId || stored.enterprise.id !== charge.enterpriseId
    || stored.enterprise.tenantId !== charge.tenantId || result?.kind !== "charge" || result.adjustment || result.deductionBasis
    || result.evidence !== review.evidence || result.value.tenantId !== charge.tenantId || result.value.enterpriseId !== charge.enterpriseId
    || result.value.id !== charge.id || result.value.tradeId !== charge.tradeId || result.value.revision !== revision
    || result.value.sourceFingerprint !== charge.sourceFingerprint || requestFingerprint(result.value.claim ?? null) !== requestFingerprint(charge.claim)
    || requestFingerprint(result.value.claimInvoiceReviews?.at(-1) ?? null) !== requestFingerprint(review))
    return settlementConflict("理赔票据核定缺少本费用对应修订的原办理收据");
  return review;
}
const denied = (): never => { throw new MultimodalError("denied", "当前不可读取该理赔原债务及真实往来主体"); };
export async function currentClaimBasis(context: SettlementContext, sources: Partial<SettlementSources>, id: string, revision?: number) {
  const raw = await sources.claimBasis?.(context.store, context.access, context.enterprise.id, id, revision);
  if (!raw) return denied();
  const basis = ClaimFeeBasisSchema.parse(raw);
  if (basis.tenantId !== context.access.tenantId || basis.enterpriseId !== context.enterprise.id || basis.claimId !== id
    || revision !== undefined && basis.claimRevision !== revision) return denied();
  const parties = claimParties(basis), party = await context.store.directory.party(context.enterprise.id, parties.other.directoryPartyId!);
  if (!party || party.id !== parties.other.directoryPartyId || party.tenantId !== basis.tenantId || party.enterpriseId !== basis.enterpriseId
    || party.state === "deleted" || party.kind !== parties.partyKind || party.entityKind !== parties.other.kind
    || party.registrationCode !== parties.other.registrationCode || parties.other.enterpriseId !== null && party.linkedEnterpriseId !== parties.other.enterpriseId
    || parties.own.registrationCode !== context.enterprise.creditCode) return denied();
  return basis;
}
export async function assertClaimChargeAuthority(context: SettlementContext, sources: Partial<SettlementSources>, value: Charge | SettlementFeeFact) {
  const historical = assertClaimChargeIdentity(value);
  if (!historical) return;
  // 读取原收据只核当前权威和原范围；不以当前金额、修订或到期日重写当次结果。
  const original = await currentClaimBasis(context, sources, historical.claimId, historical.claimRevision);
  if (JSON.stringify(original) !== JSON.stringify(historical)) return denied();
}
export async function assertClaimMovementAuthority(context: SettlementContext, sources: Partial<SettlementSources>,
  value: Pick<MoneyMovement, "business" | "counterpartyId" | "kind" | "claim">, currentRevision = false) {
  if (!value.claim) return denied();
  const basis = await currentClaimBasis(context, sources, value.claim.id, currentRevision ? undefined : value.claim.revision), parties = claimParties(basis);
  if (!value.business || value.business.kind !== "transport" || value.business.id !== basis.orderId || value.counterpartyId !== parties.other.directoryPartyId
    || value.kind !== (basis.settlementDirection === "receivable" ? "receipt" : "payment")) return denied();
  if (currentRevision && value.claim.revision !== basis.claimRevision) throw new MultimodalError("revision_conflict", "理赔确认版本已变化，请核对原债务");
  return basis;
}
