/** 索赔是人工核定及双方确认的业务依据；客户赔付和供应商追偿分别留据，金额不构成资金收付或法律裁判。 */
import { z } from "zod";
import { Id, PlatformId } from "../enterprise-contracts";
import { BillingMoney } from "../billing/contracts";
import { CargoLine } from "../transport-plans/contracts";
import { ContractProjectSnapshot } from "../orders/project-contracts";
import { TransportEvidence as Evidence, TransportRevision as Revision } from "../transport-resources/contracts";
import { InsurancePolicySchema } from "./insurance-contracts";
const At = z.string().datetime(), title = z.string().trim().min(1).max(160);
export const ClaimParty = z.object({ kind: z.enum(["organization", "individual"]).nullable(), legalName: title, registrationCode: z.string().nullable(),
  enterpriseId: Id.nullable(), directoryPartyId: Id.nullable(), revision: Revision }).strict();
export const ClaimDirection = z.enum(["customer_compensation", "supplier_recovery"]);
export const ClaimRequestFields = z.object({ cargo: z.array(CargoLine).min(1).max(100), requestedAmount: BillingMoney, currency: z.literal("CNY"),
  reason: Evidence, evidence: Evidence, deadlineAt: At.nullable(), deadlineEvidence: Evidence,
  policy: z.object({ id: Id, revision: Revision }).strict().nullable() }).strict();
export const ClaimDecision = z.object({ decision: z.enum(["accept", "reject"]), method: z.enum(["customer_platform", "external_counterparty_document"]),
  by: PlatformId, signedBy: title, signedAt: At, recordedAt: At, identityEvidence: Evidence, evidence: Evidence }).strict();
export const TransportClaimSchema = ClaimRequestFields.extend({ id: Id, tenantId: PlatformId, enterpriseId: Id, operatorEnterpriseId: Id, orderId: Id, customerUserId: PlatformId,
  projectId: Id.optional(), project: ContractProjectSnapshot.nullable(), revision: Revision, createdBy: PlatformId, createdAt: At, updatedBy: PlatformId, updatedAt: At,
  state: z.enum(["submitted", "offered", "confirmed", "rejected", "withdrawn"]), direction: ClaimDirection, requesterEnterpriseId: Id.nullable(),
  incidentId: Id, incidentRevision: Revision, incidentOccurredAt: At, relatedClaimId: Id.nullable(), commissionId: Id.nullable(), commissionRevision: Revision.nullable(),
  counterparty: ClaimParty, responsible: ClaimParty, originEvidence: Evidence,
  offer: z.object({ amount: BillingMoney, currency: z.literal("CNY"), dueAt: At, by: PlatformId, at: At, evidence: Evidence,
    liabilityEvidence: Evidence, handoverEvidence: Evidence }).strict().nullable(),
  decision: ClaimDecision.nullable(), closedAt: At.nullable(), closeEvidence: Evidence.nullable(), revisionEvidence: Evidence }).strict();
export type TransportClaim = z.infer<typeof TransportClaimSchema>;
export const ReferencedClaimPolicyQuery = z.object({ expectedClaimRevision: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }).strict();
export const ReferencedClaimPolicyRecord = z.object({ kind: z.literal("policy"), value: InsurancePolicySchema }).strict();
export const SubmitTransportClaim = ClaimRequestFields.extend({ operationId: Id, incidentId: Id, expectedIncidentRevision: Revision,
  originEvidence: Evidence }).strict();
export const SubmitSupplierRecovery = SubmitTransportClaim.extend({ relatedClaimId: Id, expectedRelatedClaimRevision: Revision, commissionId: Id, expectedCommissionRevision: Revision }).strict();
export const OfferTransportClaim = z.object({ operationId: Id, expectedRevision: Revision, amount: BillingMoney, currency: z.literal("CNY"), dueAt: At,
  liabilityEvidence: Evidence, handoverEvidence: Evidence, evidence: Evidence }).strict();
export const DecideTransportClaim = z.object({ operationId: Id, expectedRevision: Revision, decision: z.enum(["accept", "reject"]), evidence: Evidence }).strict();
export const RegisterClaimDecision = DecideTransportClaim.extend({ signedBy: title, signedAt: At, identityEvidence: Evidence }).strict();
export const ClaimFeeBasisSchema = z.object({ tenantId: PlatformId, enterpriseId: Id, claimId: Id, claimRevision: Revision, orderId: Id,
  project: ContractProjectSnapshot.nullable(), direction: ClaimDirection, settlementDirection: z.enum(["payable", "receivable"]),
  debtor: ClaimParty, creditor: ClaimParty, amount: BillingMoney, currency: z.literal("CNY"), dueAt: At, confirmedAt: At,
  incidentId: Id, commissionId: Id.nullable(), evidence: Evidence }).strict();
export type ClaimFeeBasis = z.infer<typeof ClaimFeeBasisSchema>;
export const ClaimPreparationSchema = z.object({ incidentId: Id, incidentRevision: Revision, orderId: Id,
  cargo: z.array(CargoLine.extend({ title })), policies: z.array(z.object({ id: Id, revision: Revision, policyNumber: title }).strict()),
  commissions: z.array(z.object({ id: Id, revision: Revision, title, supplier: title }).strict()),
  confirmedClaims: z.array(z.object({ id: Id, revision: Revision, amount: BillingMoney }).strict()) }).strict();
/** 仅合同责任企业的申请页选读。原查询和本人入口沿用原始合同分配量及原响应结构。 */
export const ClaimPreparationQuery = z.object({ view: z.literal("application").optional() }).strict();
export const OperatorClaimPreparation = ClaimPreparationSchema.extend({
  application: z.object({
    affected: z.array(CargoLine),
    existing: z.array(z.object({ id: Id, revision: Revision, direction: ClaimDirection, counterparty: title,
      state: z.enum(["submitted", "offered", "confirmed"]) }).strict()),
    recoveries: z.array(z.object({ claimId: Id, commissionId: Id, cargo: z.array(CargoLine).min(1) }).strict())
  }).strict().optional()
}).strict();
export const ClaimFinanceStatusSchema = z.object({ claimId: Id, claimRevision: Revision, status: z.enum(["not_ready", "not_connected", "available"]),
  charges: z.array(z.object({ id: Id, revision: Revision, state: z.string().min(1).max(32), amount: BillingMoney, currency: z.literal("CNY") }).strict()), evidence: Evidence }).strict();
export type ClaimFinanceStatus = z.infer<typeof ClaimFinanceStatusSchema>;

/** 合同责任企业按异常核账。保险人定损、客户赔付、供应商追偿各自保留原依据。 */
export const IncidentClaimsQuery = z.object({
  orderId: Id, expectedRevision: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  offset: z.coerce.number().int().min(0).max(1000000).default(0), limit: z.coerce.number().int().min(1).max(100).default(20)
}).strict();
const incidentClaim = TransportClaimSchema.pick({ id: true, revision: true, direction: true, state: true, policy: true,
  requestedAmount: true, currency: true, relatedClaimId: true }).extend({
  counterparty: title, offerAmount: BillingMoney.nullable(), dueAt: At.nullable(), finance: ClaimFinanceStatusSchema.nullable()
});
export type IncidentClaim = z.infer<typeof incidentClaim>;
export const IncidentClaimsPage = z.object({
  enterpriseId: Id, orderId: Id, incidentId: Id, incidentRevision: Revision,
  rows: z.array(incidentClaim).max(100), total: z.number().int().nonnegative()
}).strict();
