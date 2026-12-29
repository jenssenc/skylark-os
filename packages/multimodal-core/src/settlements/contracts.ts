/** 实际业务账务合同。费用、收入、资金、核销、退款和结单分别保留事实，不生成总账或平台钱包。 */
import { z } from "zod";
import { ContractMaterialDirectory } from "../orders/contracts";
import { BillingCalculatedLine, BillingDecimal, BillingEvidence, BillingMoney, BillingTotals } from "../billing/contracts";
import { ContractChargePricing, FixedTotalQuantityChange, RevisedFixedTotal } from "../billing/contract-line-pricing";
import { RevenuePerformanceBasis } from "./revenue-performance/contracts";
import { BenefitPreviewSchema } from "../benefits/contracts";
import { ContractAdjustmentLine } from "../orders/contract-adjustment-contracts";
import { ContractProjectSnapshot } from "../orders/project-contracts";
import { ClaimFeeBasisSchema } from "../exceptions/claim-contracts";
import { AllocationReversalSchema, PaymentAllocationPlanSchema, PaymentFundingSchema, PaymentOrderSchema, SellerPaymentItemSchema } from "./payment-orders/contracts";

export const SettlementId = z.string().uuid();
const PlatformId = z.string().min(1).max(191), Revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const ExpectedRevision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
export const SignedSettlementMoney = z.string().regex(/^-?(0|[1-9]\d{0,23})\.\d{2}$/);
export const SettlementDirection = z.enum(["receivable", "payable"]);
export const BusinessReference = z.object({ kind: z.enum(["transport", "service"]), id: SettlementId }).strict();
export type BusinessReference = z.infer<typeof BusinessReference>;
/** 原合同项目快照的财务窄投影；金额仍以本合同真实销购主体为准。 */
export const FinancialProjectSnapshot = ContractProjectSnapshot.pick({ projectId: true, mode: true, configurationRevision: true, scopeId: true, scopeRevision: true, sourceShareId: true });
export type FinancialProjectSnapshot = z.infer<typeof FinancialProjectSnapshot>;
export const FeeSourceReference = z.object({ kind: z.enum(["order", "service", "commission", "job", "claim"]), id: SettlementId,
  lineId: z.string().trim().min(1).max(80) }).strict();
export type FeeSourceReference = z.infer<typeof FeeSourceReference>;
export const LegalPartySnapshot = z.object({ kind: z.enum(["organization", "individual"]), legalName: z.string().min(1).max(160),
  registrationCode: z.string().min(1).max(80).nullable(), enterpriseId: SettlementId.nullable(), directoryPartyId: SettlementId.nullable(),
  revision: Revision }).strict();
export type LegalPartySnapshot = z.infer<typeof LegalPartySnapshot>;
const stamp = { id: SettlementId, tenantId: PlatformId, enterpriseId: SettlementId, revision: Revision,
  createdBy: PlatformId, updatedBy: PlatformId, createdAt: z.string().datetime(), updatedAt: z.string().datetime() };
export const TradeLinkSchema = z.object({ id: SettlementId, tenantId: PlatformId, seller: LegalPartySnapshot, buyer: LegalPartySnapshot,
  source: FeeSourceReference, currency: z.literal("CNY"), amounts: BillingTotals, fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  evidence: BillingEvidence, createdAt: z.string().datetime() }).strict();
export type TradeLink = z.infer<typeof TradeLinkSchema>;
const RetainedFixedTotal = z.object({ operationId: SettlementId, chargeRevision: Revision, actorId: PlatformId, recordedAt: z.string().datetime(),
  revisedFixedTotal: RevisedFixedTotal, evidence: BillingEvidence }).strict();
// 理赔税票是否适用由原财务岗另核。应收应付、免税和核销均不能替代该判据。
const ClaimInvoiceBasis = z.object({ applicability: z.enum(["required", "not_applicable"]),
  reference: z.string().trim().min(1).max(191), evidence: BillingEvidence, amounts: BillingTotals }).strict();
const ClaimInvoiceReview = ClaimInvoiceBasis.extend({ operationId: SettlementId, chargeRevision: Revision,
  claimRevision: Revision, actorId: PlatformId, recordedAt: z.string().datetime() }).strict();
export const ChargeSchema = z.object({ ...stamp, tradeId: SettlementId, business: BusinessReference, source: FeeSourceReference,
  project: FinancialProjectSnapshot.nullable().optional(),
  claim: ClaimFeeBasisSchema.optional(),
  claimInvoiceReviews: z.array(ClaimInvoiceReview).min(1).optional(),
  contractPricing: ContractChargePricing.optional(),
  segmentId: SettlementId.nullable(), waybillId: SettlementId.nullable(), jobId: SettlementId.nullable(), counterpartyId: SettlementId,
  direction: SettlementDirection, seller: LegalPartySnapshot, buyer: LegalPartySnapshot, currency: z.literal("CNY"),
  chargeDefinitionId: SettlementId, chargeName: z.string().min(1).max(160), accountCode: z.string().min(1).max(160),
  billing: BillingCalculatedLine, benefits: BenefitPreviewSchema.nullable(), amounts: BillingTotals, amountAuthority: z.enum(["core_calculation", "verified_external"]), amountEvidence: BillingEvidence,
  sourceFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  dueAt: z.string().datetime().nullable(), occurredAt: z.string().datetime(), state: z.enum(["draft", "confirmed", "void"]),
  confirmedAt: z.string().datetime().nullable(), confirmedBy: PlatformId.nullable(), evidence: BillingEvidence,
  noReceivable: z.object({ operationId: SettlementId, evidence: BillingEvidence }).strict().optional(),
  retainedFixedTotals: z.array(RetainedFixedTotal).min(1).max(200).optional(),
  deductibleTax: BillingMoney.nullable(), taxEvidence: BillingEvidence.nullable() }).strict();
export type Charge = z.infer<typeof ChargeSchema>;
export const PrepareCharge = z.object({ operationId: SettlementId, source: FeeSourceReference, evidence: BillingEvidence,
  revisedFixedTotal: RevisedFixedTotal.optional(), expectedAdditionalApprovalId: SettlementId.optional() }).strict();
export const RefreshCharge = z.object({ operationId: SettlementId, expectedRevision: Revision, evidence: BillingEvidence, revisedFixedTotal: RevisedFixedTotal.optional() }).strict();
const DecideActualCharge = z.object({ operationId: SettlementId, expectedRevision: Revision, decision: z.enum(["confirm", "void", "confirm_no_receivable"]), evidence: BillingEvidence }).strict();
const ChargeDueBasis = z.object({ kind: z.enum(["accepted_contract", "bilateral_confirmation"]),
  reference: z.string().trim().min(1).max(160), trigger: z.string().trim().min(1).max(160),
  localDueAt: z.string().datetime({ offset: true }), timeZone: z.string().trim().min(1).max(80) }).strict();
export const ConfirmChargeDue = z.object({ operationId: SettlementId, expectedRevision: Revision, expectedDueRevision: ExpectedRevision,
  decision: z.literal("confirm_due"), basis: ChargeDueBasis, evidence: BillingEvidence }).strict();
export const ConfirmRetainedFixedTotal = z.object({ operationId: SettlementId, expectedRevision: Revision, decision: z.literal("retain_fixed_total"),
  revisedFixedTotal: RevisedFixedTotal, evidence: BillingEvidence }).strict();
export const ReviewClaimInvoice = ClaimInvoiceBasis.extend({ decision: z.literal("review_claim_invoice"),
  operationId: SettlementId, expectedRevision: Revision, expectedClaimRevision: Revision }).strict();
export const DecideCharge = z.discriminatedUnion("decision", [DecideActualCharge, ConfirmChargeDue, ConfirmRetainedFixedTotal, ReviewClaimInvoice]);
export const ChargeDueSchema = z.object({ ...stamp, chargeId: SettlementId, chargeRevision: Revision, tradeId: SettlementId,
  previousId: SettlementId.nullable(), dueAt: z.string().datetime(), basis: ChargeDueBasis, evidence: BillingEvidence }).strict();
export type ChargeDue = z.infer<typeof ChargeDueSchema>;
const ChargeAdjustmentReference = z.string().trim().min(1).max(160);
export const ChargeAdjustmentBasis = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("contract_term"), reference: ChargeAdjustmentReference }).strict(),
  z.object({ kind: z.literal("counterparty_confirmation"), reference: ChargeAdjustmentReference,
    confirmedBy: z.string().trim().min(1).max(160), confirmedAt: z.string().datetime() }).strict()
]);
export const ChargeQuantityChangeReference = FixedTotalQuantityChange;
export type ChargeQuantityChangeReference = z.infer<typeof ChargeQuantityChangeReference>;
export const ChargeQuantityChangeOption = z.object({ reference: ChargeQuantityChangeReference, appliedAt: z.string().datetime(),
  lines: z.array(ContractAdjustmentLine).min(1).max(100), postedAdjustmentId: SettlementId.nullable(), retainedOperationId: SettlementId.optional() }).strict();
export type ChargeQuantityChangeOption = z.infer<typeof ChargeQuantityChangeOption>;
export const ChargeAdjustmentSchema = z.object({ ...stamp, chargeId: SettlementId, kind: z.enum(["debit", "credit"]), amounts: BillingTotals,
  reason: z.string().trim().min(1).max(300), evidence: BillingEvidence, occurredAt: z.string().datetime(), sourceId: SettlementId,
  recordedBasis: z.object({ chargeRevision: Revision, tradeId: SettlementId, business: BusinessReference,
    direction: SettlementDirection, counterpartyId: SettlementId, basis: ChargeAdjustmentBasis,
    quantityChange: ChargeQuantityChangeReference.optional() }).strict().optional() }).strict();
export type ChargeAdjustment = z.infer<typeof ChargeAdjustmentSchema>;
export const AdjustCharge = z.object({ operationId: SettlementId, expectedRevision: Revision, sourceId: SettlementId, evidence: BillingEvidence }).strict();
export const PostChargeAdjustment = ChargeAdjustmentSchema.pick({ kind: true, amounts: true, reason: true, evidence: true, occurredAt: true })
  .extend({ operationId: SettlementId, expectedRevision: Revision, basis: ChargeAdjustmentBasis, quantityChange: ChargeQuantityChangeReference.optional() }).strict();
export const ChargeAdjustmentCommand = z.union([AdjustCharge, PostChargeAdjustment]);
export const DeductibleInvoiceReference = z.object({ bookId: SettlementId, matchId: SettlementId, eventId: SettlementId }).strict();
export type DeductibleInvoiceReference = z.infer<typeof DeductibleInvoiceReference>;
const DeductibleInvoiceReferences = z.array(DeductibleInvoiceReference).min(1).max(50);
export const DeductibleInvoiceBasis = z.object({ references: DeductibleInvoiceReferences, matchedTaxLimit: BillingMoney }).strict();
export const SetDeductibleTax = z.object({ operationId: SettlementId, expectedRevision: Revision, deductibleTax: BillingMoney,
  evidence: BillingEvidence, invoiceEvidence: DeductibleInvoiceReferences.optional() }).strict();
// 归属随本次收入净额和确认依据留存。早期记录没有分摊，不能从运输起讫地补造。
const RevenueRegions = z.array(z.object({ region: z.string().trim().min(1).max(160), amountNet: BillingMoney }).strict()).min(1).max(100);
export const RevenueRecognitionSchema = z.object({ ...stamp, chargeId: SettlementId, kind: z.enum(["recognize", "reverse"]),
  originalId: SettlementId.nullable(), performanceId: SettlementId, amountNet: BillingMoney, recognizedAt: z.string().datetime(), evidence: BillingEvidence,
  performanceBasis: RevenuePerformanceBasis.optional(), regions: RevenueRegions.optional() }).strict();
export type RevenueRecognition = z.infer<typeof RevenueRecognitionSchema>;
export const RecognizeRevenue = z.object({ operationId: SettlementId, chargeId: SettlementId, performanceId: SettlementId,
  amountNet: BillingMoney, recognizedAt: z.string().datetime(), evidence: BillingEvidence, regions: RevenueRegions.optional() }).strict();
export const ReverseRevenue = z.object({ operationId: SettlementId, originalId: SettlementId, amountNet: BillingMoney,
  recognizedAt: z.string().datetime(), evidence: BillingEvidence, regions: RevenueRegions.optional() }).strict();

export const MoneyMovementFields = z.object({ counterpartyId: SettlementId, business: BusinessReference.nullable(), kind: z.enum(["receipt", "payment"]),
  claim: z.object({ id: SettlementId, revision: Revision }).strict().optional(),
  accountId: SettlementId, currency: z.literal("CNY"), amount: BillingMoney, actualPayer: z.string().trim().min(1).max(160),
  actualPayee: z.string().trim().min(1).max(160), occurredAt: z.string().datetime(), voucherEvidence: BillingEvidence }).strict();
export const MoneyMovementSchema = MoneyMovementFields.extend({ ...stamp, state: z.enum(["pending", "unknown", "confirmed", "rejected"]),
  accountSnapshot: z.object({ id: SettlementId, revision: Revision, accountName: z.string(), bankName: z.string(), accountNumber: z.string() }).strict(),
  bankReference: z.string().trim().min(1).max(191).nullable(), verificationEvidence: BillingEvidence.nullable(), verifiedBy: PlatformId.nullable(), verifiedAt: z.string().datetime().nullable() }).strict();
export type MoneyMovement = z.infer<typeof MoneyMovementSchema>;
export const SaveMoneyMovement = MoneyMovementFields.extend({ operationId: SettlementId, id: SettlementId.optional(), expectedRevision: ExpectedRevision }).strict();
export const VerifyMoneyMovement = z.object({ operationId: SettlementId, expectedRevision: Revision, decision: z.enum(["confirm", "reject", "unknown"]),
  bankReference: z.string().trim().min(1).max(191).nullable(), evidence: BillingEvidence }).strict();
export const SettlementAllocationSchema = z.object({ ...stamp, movementId: SettlementId, chargeId: SettlementId, amount: BillingMoney,
  kind: z.enum(["allocate", "correction", "refund"]), originalId: SettlementId.nullable(), refundId: SettlementId.nullable(), evidence: BillingEvidence,
  reconciliationId: SettlementId.optional(), statementId: SettlementId.optional() }).strict();
export type SettlementAllocation = z.infer<typeof SettlementAllocationSchema>;
export const AllocateMoney = z.object({ operationId: SettlementId, movementId: SettlementId,
  lines: z.array(z.object({ chargeId: SettlementId, amount: BillingMoney }).strict()).min(1).max(100), evidence: BillingEvidence,
  reconciliation: z.object({ id: SettlementId, sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional() }).strict();
export const ReverseAllocation = z.object({ operationId: SettlementId, originalId: SettlementId, amount: BillingMoney, evidence: BillingEvidence }).strict();
export const RefundSelection = z.object({ allocationId: SettlementId, amount: BillingMoney }).strict();
export const RefundFields = z.object({ movementId: SettlementId, accountId: SettlementId, allocations: z.array(RefundSelection).max(100), unallocatedAmount: BillingMoney,
  reason: z.string().trim().min(1).max(300), changeSourceId: SettlementId, evidence: BillingEvidence }).strict();
export const RefundSchema = RefundFields.extend({ ...stamp, amount: BillingMoney, state: z.enum(["draft", "reserved", "unknown", "succeeded", "failed", "cancelled"]),
  resultReference: z.string().trim().min(1).max(191).nullable(), resultEvidence: BillingEvidence.nullable(), resultAt: z.string().datetime().nullable(),
  reservedAt: z.string().datetime().nullable(), resultBy: PlatformId.nullable() }).strict();
export type Refund = z.infer<typeof RefundSchema>;
export const SaveRefund = RefundFields.extend({ operationId: SettlementId, id: SettlementId.optional(), expectedRevision: ExpectedRevision }).strict();
export const SubmitRefund = z.object({ operationId: SettlementId, expectedRevision: Revision, evidence: BillingEvidence }).strict();
export const RecordRefundResult = z.object({ operationId: SettlementId, expectedRevision: Revision, result: z.enum(["unknown", "succeeded", "failed"]),
  resultReference: z.string().trim().min(1).max(191).nullable(), resultAt: z.string().datetime().nullable(), evidence: BillingEvidence }).strict();
export const CancelRefundDraft = z.object({ operationId: SettlementId, expectedRevision: Revision, evidence: BillingEvidence }).strict();

export const StatementFields = z.object({ counterpartyId: SettlementId, direction: SettlementDirection, currency: z.literal("CNY"),
  lines: z.array(z.object({ chargeId: SettlementId, amount: BillingMoney }).strict()).min(1).max(200),
  replacesId: SettlementId.nullable(), evidence: BillingEvidence }).strict();
export const StatementConfirmation = z.object({ method: z.enum(["member", "client_member", "external_evidence"]), userId: PlatformId.nullable(),
  name: z.string().trim().min(1).max(160), at: z.string().datetime(), evidence: BillingEvidence }).strict();
export const StatementChargeSnapshot = z.object({ chargeId: SettlementId, revision: Revision, sourceUpdatedAt: z.string().datetime(),
  business: BusinessReference, name: z.string().min(1), amounts: BillingTotals }).strict();
export const StatementSchema = StatementFields.extend({ ...stamp, amount: BillingMoney, seller: LegalPartySnapshot, buyer: LegalPartySnapshot,
  chargeSnapshots: z.array(StatementChargeSnapshot).max(200).default([]),
  state: z.enum(["draft", "pending", "disputed", "confirmed", "superseded"]), ownerConfirmation: StatementConfirmation.nullable(),
  counterpartyConfirmation: StatementConfirmation.nullable(), dispute: BillingEvidence.nullable() }).strict();
export type Statement = z.infer<typeof StatementSchema>;
export const StatementPaymentStatus = z.enum(["unpaid", "partial", "settled", "needs_review"]);
export type StatementPaymentStatus = z.infer<typeof StatementPaymentStatus>;
export const StatementPaymentAmounts = z.object({ assignedGross: BillingMoney, unattributedGross: BillingMoney, heldGross: BillingMoney,
  reservedRefundGross: BillingMoney, availableGross: BillingMoney, remainingGross: BillingMoney.nullable() }).strict();
export const StatementPaymentSummary = StatementPaymentAmounts.extend({ status: StatementPaymentStatus }).strict();
export type StatementPaymentSummary = z.infer<typeof StatementPaymentSummary>;
export const ReconciliationDraftFields = z.object({ movementId: SettlementId, chargeIds: z.array(SettlementId).min(1).max(50),
  statementId: SettlementId.nullable(), replacesId: SettlementId.nullable(), evidence: BillingEvidence }).strict();
export const SaveReconciliationDraft = ReconciliationDraftFields.extend({ operationId: SettlementId }).strict();
export const ReconciliationCandidate = z.object({ chargeId: SettlementId, chargeRevision: Revision, business: BusinessReference,
  outstandingAmount: SignedSettlementMoney, proposedAmount: BillingMoney, statementAmount: BillingMoney.nullable(), reason: z.string().min(1).max(500) }).strict();
export const ReconciliationDraftSchema = ReconciliationDraftFields.extend({ ...stamp, state: z.literal("draft"), currency: z.literal("CNY"),
  counterpartyId: SettlementId, direction: SettlementDirection, movementRevision: Revision, movementState: MoneyMovementSchema.shape.state,
  statementRevision: Revision.nullable(), availableAmount: BillingMoney, unmatchedAmount: BillingMoney, candidates: z.array(ReconciliationCandidate).min(1).max(50),
  sourceFingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type ReconciliationDraft = z.infer<typeof ReconciliationDraftSchema>;
export const ReconciliationDraftPage = z.object({ rows: z.array(ReconciliationDraftSchema), total: z.number().int().min(0) }).strict();
export const ReconciliationDraftView = z.object({ draft: ReconciliationDraftSchema, sourceChanged: z.boolean(),
  currentSourceFingerprint: z.string().regex(/^[0-9a-f]{64}$/), humanAction: z.literal("核对到账及费用依据后到原财务页面办理") }).strict();
export const SaveStatement = StatementFields.extend({ operationId: SettlementId, id: SettlementId.optional(), expectedRevision: ExpectedRevision }).strict();
export const SubmitStatement = z.object({ operationId: SettlementId, expectedRevision: Revision, evidence: BillingEvidence }).strict();
export const ConfirmStatement = z.object({ operationId: SettlementId, expectedRevision: Revision, side: z.enum(["owner", "counterparty_evidence"]),
  confirmedName: z.string().trim().min(1).max(160), confirmedAt: z.string().datetime(), evidence: BillingEvidence }).strict();
export const DisputeStatement = z.object({ operationId: SettlementId, expectedRevision: Revision, evidence: BillingEvidence }).strict();

export const CostAllocationFields = z.object({ sourceId: SettlementId, category: z.enum(["labour", "fuel", "toll", "handling", "other"]),
  replacesId: SettlementId.nullable(),
  amount: BillingMoney, taxStatus: z.enum(["verified", "estimated"]), basis: z.enum(["weight", "volume", "distance", "ratio"]),
  items: z.array(z.object({ business: BusinessReference, weight: BillingDecimal }).strict()).min(1).max(100),
  remainderBusinessId: SettlementId, occurredAt: z.string().datetime(), evidence: BillingEvidence }).strict();
export const CostAllocationSchema = CostAllocationFields.extend({ ...stamp, state: z.literal("confirmed"),
  allocations: z.array(z.object({ business: BusinessReference, amount: BillingMoney }).strict()).min(1).max(100) }).strict();
export type CostAllocation = z.infer<typeof CostAllocationSchema>;
export const AllocateDirectCost = CostAllocationFields.extend({ operationId: SettlementId, replacesId: SettlementId.nullable().default(null) }).strict();
export const ChargeBalanceSchema = z.object({ chargeId: SettlementId, amounts: BillingTotals, recognizedNet: BillingMoney,
  settledGross: BillingMoney, outstandingGross: SignedSettlementMoney, refundableAllocationGross: BillingMoney }).strict();
export type ChargeBalance = z.infer<typeof ChargeBalanceSchema>;
const CollectionReceiptIssue = z.enum(["payment_result", "bank_evidence", "unallocated_receipt"]);
const CollectionFacts = z.object({ chargeId: SettlementId, chargeRevision: Revision, cutoff: z.string().datetime(),
  dueAt: z.string().datetime().nullable(), outstandingGross: SignedSettlementMoney }).strict();
export const ChargeCollection = z.discriminatedUnion("status", [
  CollectionFacts.extend({ status: z.literal("due"), dueAt: z.string().datetime(), reminderGross: BillingMoney }).strict(),
  CollectionFacts.extend({ status: z.literal("verify_original"), issue: CollectionReceiptIssue,
    reviewMovementId: SettlementId.nullable() }).strict(),
  CollectionFacts.extend({ status: z.enum(["not_due", "due_unconfirmed", "no_outstanding", "awaiting_payment", "disputed", "unavailable"]) }).strict()
]);
export type ChargeCollection = z.infer<typeof ChargeCollection>;
export const MovementBalanceSchema = z.object({ movementId: SettlementId, confirmedAmount: BillingMoney, refundedAmount: BillingMoney,
  allocatedAmount: BillingMoney, availableAmount: BillingMoney, reservedRefundAmount: BillingMoney, refundableAmount: BillingMoney }).strict();
export type MovementBalance = z.infer<typeof MovementBalanceSchema>;
export const CloseoutDocumentLine = z.object({ kind: z.enum(["through", "carrier"]), sourceId: SettlementId,
  delegated: z.object({ commissionId: SettlementId, version: Revision, revision: Revision,
    sourceVersion: z.string().regex(/^[0-9a-f]{64}$/) }).strict().optional(),
  lineId: SettlementId, label: z.string().min(1), unit: z.string().min(1), expected: BillingDecimal,
  covered: BillingDecimal.nullable(), state: z.enum(["covered", "missing", "short", "excess", "review", "operator", "expired", "file_pending"]),
  documents: z.array(z.object({ id: SettlementId, revision: Revision, number: z.string().min(1), validUntil: z.string().datetime().optional() }).strict()) }).strict();
export type CloseoutDocumentLine = z.infer<typeof CloseoutDocumentLine>;
/** 作业材料只存获权的原记录定位和核对结果，人员、库位、照片与磅单仍由原域提供。 */
export const CloseoutWorkItem = z.object({ kind: z.enum(["handover", "pickup_handover", "stay", "task", "quality"]),
  id: SettlementId, revision: Revision, state: z.string().min(1).max(80), updatedAt: z.string().datetime(),
  topic: z.enum(["transfer", "weighing", "box", "storage", "work", "inspection"]),
  role: z.enum(["sender", "receiver", "station", "inspection"]),
  status: z.enum(["matched", "pending", "review", "superseded"]),
  basis: z.string().min(1).max(500), next: z.string().min(1).max(500).optional() }).strict();
export type CloseoutWorkItem = z.infer<typeof CloseoutWorkItem>;
export const CloseoutDetails = z.object({ sourceVersion: z.string().min(1).max(191),
  operations: z.object({ items: z.array(CloseoutWorkItem) }).strict().optional(),
  documentLines: z.array(CloseoutDocumentLine).optional(),
  quantities: z.array(z.object({ cargoId: SettlementId, unit: z.string().min(1).max(80), contracted: BillingDecimal, firstReceived: BillingDecimal.nullable(),
    title: z.string().min(1).optional(), received: BillingDecimal.optional(), handedOver: BillingDecimal.optional(),
    terminatedDelivery: BillingDecimal.optional(), requiredDelivery: BillingDecimal.optional(),
    delivered: BillingDecimal.nullable(), returned: BillingDecimal.nullable(), lost: BillingDecimal.nullable(), remaining: BillingDecimal.nullable() }).strict()).max(1000),
  documents: z.array(z.object({ id: SettlementId, kind: z.string().min(1).max(80), state: z.string().min(1).max(80), version: z.string().min(1).max(80),
    number: z.string().min(1).optional(),
    receipt: z.object({ status: z.enum(["matched", "original_pending", "authority_pending", "release_pending", "pickup_pending", "file_pending"]),
      method: z.enum(["customer_platform", "external_receipt"]).nullable(), signedAt: z.string().datetime().nullable(),
      releaseRevision: Revision.nullable(), pickupRevision: Revision.nullable(), authorityRevision: Revision.nullable(),
      fileVersion: z.string().datetime().nullable() }).strict().optional() }).strict()).max(1000),
  exceptions: z.array(z.object({ id: SettlementId, state: z.string().min(1).max(80), summary: z.string().max(2000), financialImpact: BillingMoney.nullable() }).strict()).max(1000),
  invoiceObligations: z.array(z.object({ chargeId: SettlementId, direction: z.enum(["outgoing", "incoming"]), remainingGross: SignedSettlementMoney.nullable(),
    state: z.string().min(1).max(80), evidence: BillingEvidence }).strict()).max(1000),
  claimInvoices: z.array(z.object({ chargeId: SettlementId, claimId: SettlementId, claimRevision: Revision,
    direction: ClaimFeeBasisSchema.shape.direction, chargeRevision: Revision, amounts: BillingTotals,
    review: ClaimInvoiceReview.nullable() }).strict()).min(1).max(1000).optional(),
  attachments: z.array(z.object({ attachmentId: PlatformId, fileName: z.string().min(1).max(255) }).strict()).max(200) }).strict();
export type CloseoutDetails = z.infer<typeof CloseoutDetails>;

/** 原合同、履约货账和单证版本已参与来源摘要；增加它们的展示列不应重开已结报告。 */
export function closeoutReferenceRows(value: Pick<CloseoutDetails, "quantities" | "documents">) {
  return {
    quantities: value.quantities.map(({ title: _title, received: _received, handedOver: _handover,
      terminatedDelivery: _terminated, requiredDelivery: _required, ...original }) => original),
    documents: value.documents.map(({ number: _number, ...original }) => original)
  };
}
export const CloseoutContractFee = z.object({ source: FeeSourceReference, direction: SettlementDirection, name: z.string().min(1).max(160),
  contract: z.object({ kind: z.enum(["quote", "commission"]), id: SettlementId, version: Revision, revision: Revision }).strict(),
  state: z.enum(["not_posted", "draft", "confirmed", "void", "no_receivable", "reference_only", "commission_cancelled", "review"]),
  charge: z.object({ id: SettlementId, revision: Revision, state: ChargeSchema.shape.state }).strict().nullable(), note: z.string().min(1).max(300)
}).strict();
export const CloseoutContractFees = z.object({ tenantId: PlatformId, enterpriseId: SettlementId, business: BusinessReference, orderRevision: Revision,
  salesRead: z.boolean(), procurementRead: z.enum(["read", "unavailable", "not_applicable"]), rows: z.array(CloseoutContractFee) }).strict();
export type CloseoutContractFees = z.infer<typeof CloseoutContractFees>;
export const CloseoutAdditionalFee = z.object({ basisId: SettlementId, approvalId: SettlementId, version: Revision, source: FeeSourceReference,
  direction: SettlementDirection, name: z.string().min(1).max(300), amounts: BillingTotals, approvedAt: z.string().datetime(),
  charge: CloseoutContractFee.shape.charge }).strict();
export type CloseoutAdditionalFee = z.infer<typeof CloseoutAdditionalFee>;
/** 只核本合同的最终对客费用。原预付款及核销、退还、结转的可用金额仍逐笔读原资金账。 */
export const MeasuredPrepaidScope = z.object({
  customerId: SettlementId, orderRevision: Revision, sourceVersion: z.string().regex(/^[0-9a-f]{64}$/),
  finalGross: BillingMoney, chargeIds: z.array(SettlementId).min(1).max(500), movementIds: z.array(SettlementId).min(1).max(500)
}).strict();
export type MeasuredPrepaidScope = z.infer<typeof MeasuredPrepaidScope>;
const PrepaidConclusion = z.object({ reference: z.string().trim().min(1).max(160), cutoffEvidence: BillingEvidence }).strict();
export const CloseoutPrepaidReview = z.object({ scope: MeasuredPrepaidScope.nullable(), reason: z.string().nullable(),
  confirmedVersion: Revision.nullable() }).strict();
export type CloseoutPrepaidReview = z.infer<typeof CloseoutPrepaidReview>;
/** 运输结清按本合同的实际执行、核准费用与成本留据。费用截止和成本范围由本企业财务逐项核实。 */
export const TransportSettlementProof = z.object({
  cutoffReference: z.string().trim().min(1).max(160), additionalEvidence: BillingEvidence, costEvidence: BillingEvidence
}).strict();
export const TransportSettlementScope = z.object({
  orderRevision: Revision, selfWaybills: z.number().int().nonnegative(), commissionedWaybills: z.number().int().nonnegative(),
  costs: z.array(CostAllocationSchema.pick({ id: true, category: true, taxStatus: true, occurredAt: true, replacesId: true })
    .extend({ amount: BillingMoney }).strict()), directCost: BillingMoney.nullable(), additionalCount: z.number().int().nonnegative()
}).strict();
export type TransportSettlementScope = z.infer<typeof TransportSettlementScope>;
const MaterialLink = z.object({ position: ExpectedRevision.max(99), attachmentId: PlatformId }).strict();
const ArchiveRecord = z.object({ number: z.string().trim().min(1).max(160), issuedAt: z.string().datetime(),
  validUntil: z.string().datetime().nullable() }).strict();
const ArchiveProof = z.object({ basis: z.string().regex(/^[a-f0-9]{64}$/), originals: z.array(ArchiveRecord).max(100),
  serviceFiles: z.array(PlatformId).max(100) }).strict();
const MaterialBasis = z.object({ quoteId: SettlementId, quoteVersion: Revision, directory: ContractMaterialDirectory,
  key: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const CloseoutSchema = z.object({ ...stamp, business: BusinessReference, version: Revision, financialState: z.enum(["open", "settled"]),
  archive: ArchiveProof.extend({ reportVersion: Revision, confirmedAt: z.string().datetime(), confirmedBy: PlatformId,
    evidence: BillingEvidence }).optional(),
  archiveReview: z.object({ basis: ArchiveProof.shape.basis.optional(), blockers: z.array(z.string()),
    serviceDocuments: z.array(BillingEvidence).max(100) }).strict().optional(),
  materials: MaterialBasis.extend({ files: z.array(MaterialLink.extend({ fileName: z.string().min(1).max(255),
    version: z.string().datetime(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).max(100) }).optional(),
  fulfillmentComplete: z.boolean().nullable(), documentsComplete: z.boolean().nullable(), invoicesComplete: z.boolean().nullable(),
  reasons: z.array(z.string()).max(500), balances: z.array(ChargeBalanceSchema), movements: z.array(MovementBalanceSchema),
  details: CloseoutDetails.nullable(), contractFees: CloseoutContractFees.optional(), additionalFees: z.array(CloseoutAdditionalFee).nonempty().optional(),
  prepaidFinalization: PrepaidConclusion.extend({ operationId: SettlementId, scope: MeasuredPrepaidScope }).strict().optional(),
  transportScope: TransportSettlementScope.optional(), transportProof: TransportSettlementProof.optional(),
  /** 区分影响财务结论的更正与普通开票进度。旧版仍按整份报告核对。 */
  financialFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  sourceFingerprint: z.string().regex(/^[0-9a-f]{64}$/), evidence: BillingEvidence }).strict();
export type Closeout = z.infer<typeof CloseoutSchema>;
export const CloseoutFinancialBlocker = z.object({ reason: z.string(),
  area: z.enum(["scope", "sales", "procurement", "additional", "cost", "claim", "statement", "payment", "refund", "invoice"]).optional(),
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.enum(["charges", "movements", "payment-items", "allocation-reversals"]), id: SettlementId }).strict(),
    z.object({ kind: z.literal("payment-allocations"), id: SettlementId, itemId: SettlementId.optional() }).strict(),
    z.object({ kind: z.literal("additional"), id: SettlementId, approvalId: SettlementId, version: Revision }).strict()
  ]).nullable() }).strict();
export type CloseoutFinancialBlocker = z.infer<typeof CloseoutFinancialBlocker>;
export const CloseoutFinancialReview = z.object({ state: z.enum(["unconfirmed", "settled", "reopened"]),
  lastConfirmed: z.object({ reportId: SettlementId, version: Revision }).strict().nullable(), blockers: z.array(CloseoutFinancialBlocker) }).strict();
export type CloseoutFinancialReview = z.infer<typeof CloseoutFinancialReview>;
/** 仅本报告可核费用的分向小计，独立于正式结清和历史报告快照。 */
export const CloseoutLineSummary = z.object({
  kind: z.enum(["sales", "procurement", "recovery", "compensation"]),
  confirmed: z.number().int().nonnegative(), draft: z.number().int().nonnegative(),
  gross: SignedSettlementMoney.nullable(), settled: SignedSettlementMoney.nullable(),
  outstanding: SignedSettlementMoney.nullable(), excess: SignedSettlementMoney.nullable(),
  invoices: z.object({ balanced: z.number().int().nonnegative(), outstanding: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(), redRequired: z.number().int().nonnegative(), unknown: z.number().int().nonnegative(),
    notApplicable: z.number().int().positive().optional() }).strict()
}).strict();
export type CloseoutLineSummary = z.infer<typeof CloseoutLineSummary>;
/** 本企业在项目中的合同核对结果。仅已保存报告才有编号和版本，不合并不同主体的余额。 */
export const ProjectCloseoutScope = z.object({ tenantId: PlatformId, enterpriseId: SettlementId, projectId: SettlementId,
  projectRevision: Revision, mode: z.enum(["SINGLE_LEAD", "MULTI_DIRECT"]),
  contracts: z.array(z.object({ orderId: SettlementId, orderRevision: Revision }).strict()).nonempty() }).strict();
export const ProjectCloseoutRow = ProjectCloseoutScope.shape.contracts.element.extend({
  materialReview: z.object({ total: ExpectedRevision.max(100), missing: ExpectedRevision.max(100), archivedVersion: Revision.optional() }).strict().optional(),
  operationalReview: z.object({ total: z.number().int().positive(),
    pending: z.array(CloseoutWorkItem.pick({ role: true, topic: true, next: true })) }).strict().optional(),
  report: CloseoutSchema.pick({ fulfillmentComplete: true, documentsComplete: true, invoicesComplete: true, financialState: true }),
  latest: CloseoutSchema.pick({ id: true, version: true }).nullable(), originalReportChanged: z.boolean(),
  financialReview: CloseoutFinancialReview, lineSummary: z.array(CloseoutLineSummary).max(4)
}).strict();
export const ProjectCloseoutView = ProjectCloseoutScope.extend({ contracts: z.array(ProjectCloseoutRow).nonempty() }).strict();
/** 本合同在原款项中的实际核销；整笔原凭证、结转及历史报告仍独立保存。 */
export const CloseoutMovementUse = z.object({ movementId: SettlementId, state: MoneyMovementSchema.shape.state,
  kind: z.enum(["receipt", "payment", "recovery", "compensation"]),
  allocated: BillingMoney.nullable(), undisposed: BillingMoney.nullable(), sourceBound: z.boolean() }).strict();
export const CloseoutViewSchema = z.object({ current: CloseoutSchema, history: z.array(CloseoutSchema), originalReportChanged: z.boolean(),
  prepaidReview: CloseoutPrepaidReview.optional(),
  movementUses: z.array(CloseoutMovementUse).optional(),
  lineSummary: z.array(CloseoutLineSummary).max(4).optional(),
  financialReview: CloseoutFinancialReview.optional() }).strict();
export const CreateCloseout = z.object({ operationId: SettlementId, business: BusinessReference, confirmFinancialSettlement: z.boolean(), evidence: BillingEvidence,
  confirmArchive: ArchiveProof.extend({ expectedVersion: ExpectedRevision }).optional(),
  materialSelection: z.object({ key: MaterialBasis.shape.key, expectedVersion: ExpectedRevision,
    files: z.array(MaterialLink).min(1).max(100) }).strict().optional(),
  confirmPrepaid: PrepaidConclusion.extend({ expectedVersion: ExpectedRevision, sourceVersion: MeasuredPrepaidScope.shape.sourceVersion }).strict().optional(),
  transportProof: TransportSettlementProof.extend({ expectedVersion: ExpectedRevision }).strict().optional(),
  sourceFingerprint: CloseoutSchema.shape.sourceFingerprint.optional(),
  attachments: CloseoutDetails.shape.attachments.optional() }).strict();
export const ExportCloseout = BusinessReference.extend({ reportId: SettlementId.nullable() }).strict();
export const SettlementExportSchema = z.object({ fileName: z.string(), mediaType: z.literal("application/json"), content: z.string() }).strict();
export const SettlementQuery = z.object({ offset: z.number().int().min(0).max(1000000).default(0), limit: z.number().int().min(1).max(100).default(20),
  counterpartyId: SettlementId.optional(), direction: SettlementDirection.optional(), businessId: SettlementId.optional(), search: z.string().trim().max(160).optional(),
  from: z.string().datetime().optional(), until: z.string().datetime().optional() }).strict();
export type SettlementQuery = z.infer<typeof SettlementQuery>;
export const ChargeListQuery = SettlementQuery.extend({ forMovementId: SettlementId.optional() }).strict();
export const MovementListQuery = SettlementQuery.extend({ claimChargeId: SettlementId.optional() }).strict();
export const StatementListQuery = SettlementQuery.extend({ statementState: StatementSchema.shape.state.optional(),
  counterpartySearch: z.string().trim().max(160).optional(), payment: z.literal("current").optional(), paymentStatus: StatementPaymentStatus.optional() }).strict();
export type StatementRepositoryQuery = Omit<z.infer<typeof StatementListQuery>, "payment" | "paymentStatus">;
export const ChargePage = z.object({ rows: z.array(ChargeSchema), total: z.number().int().min(0) }).strict();
export const MovementPage = z.object({ rows: z.array(MoneyMovementSchema), total: z.number().int().min(0) }).strict();
export const RefundPage = z.object({ rows: z.array(RefundSchema), total: z.number().int().min(0) }).strict();
export const StatementPage = z.object({ rows: z.array(StatementSchema), total: z.number().int().min(0),
  payments: z.array(z.object({ statementId: SettlementId, payment: StatementPaymentSummary.nullable() }).strict()).max(100).optional() }).strict();
export const CostAllocationPage = z.object({ rows: z.array(CostAllocationSchema), total: z.number().int().min(0) }).strict();
export const StatementChargeCapacity = z.object({ chargeId: SettlementId, confirmedGross: BillingMoney, assignedGross: BillingMoney,
  availableGross: SignedSettlementMoney }).strict();
export const ChargeDetailSchema = z.object({ charge: ChargeSchema, due: ChargeDueSchema.nullable().optional(), adjustments: z.array(ChargeAdjustmentSchema), revenues: z.array(RevenueRecognitionSchema),
  allocations: z.array(SettlementAllocationSchema), balance: ChargeBalanceSchema, statementCapacity: StatementChargeCapacity.optional(),
  quantityChanges: z.array(ChargeQuantityChangeOption).max(200).optional(),
  collection: ChargeCollection.nullable().optional() }).strict();
export const MovementDetailSchema = z.object({ movement: MoneyMovementSchema, allocations: z.array(SettlementAllocationSchema), refunds: z.array(RefundSchema), balance: MovementBalanceSchema, funding: PaymentFundingSchema }).strict();
export const SettlementResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("charge"), value: ChargeSchema, adjustment: ChargeAdjustmentSchema.nullable(), evidence: BillingEvidence,
    deductionBasis: DeductibleInvoiceBasis.optional() }).strict(),
  z.object({ kind: z.literal("charge_due"), value: ChargeDueSchema }).strict(),
  z.object({ kind: z.literal("revenue"), value: RevenueRecognitionSchema }).strict(),
  z.object({ kind: z.literal("movement"), value: MoneyMovementSchema, evidence: BillingEvidence }).strict(),
  z.object({ kind: z.literal("allocation"), values: z.array(SettlementAllocationSchema).min(1).max(100) }).strict(),
  z.object({ kind: z.literal("refund"), value: RefundSchema, reversals: z.array(SettlementAllocationSchema).max(100) }).strict(),
  z.object({ kind: z.literal("statement"), value: StatementSchema, evidence: BillingEvidence }).strict(),
  z.object({ kind: z.literal("cost"), value: CostAllocationSchema }).strict(),
  z.object({ kind: z.literal("closeout"), value: CloseoutSchema }).strict(),
  z.object({ kind: z.literal("reconciliation"), value: ReconciliationDraftSchema }).strict(),
  z.object({ kind: z.literal("payment_order"), value: PaymentOrderSchema }).strict(),
  z.object({ kind: z.literal("payment_item"), value: SellerPaymentItemSchema }).strict(),
  z.object({ kind: z.literal("payment_allocation"), value: PaymentAllocationPlanSchema }).strict(),
  z.object({ kind: z.literal("allocation_reversal"), value: AllocationReversalSchema }).strict()
]);
export type SettlementResult = z.infer<typeof SettlementResultSchema>;
export const SETTLEMENT_PERMISSIONS = ["settlements:read", "settlements:prepare", "settlements:confirm", "settlements:money", "settlements:allocate", "settlements:refund",
  "settlements:reconcile", "settlements:revenue", "settlements:cost", "settlements:close", "settlements:self"] as const;
export type SettlementPermission = typeof SETTLEMENT_PERMISSIONS[number];
