/** 保险报案、理赔核定和赔款核实各自保留原件。操作仅接受既有订单、案件、保单和材料引用。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { claimOperationId, claimOrigin } from "./inspection-claims";
import { insuranceBinding, insuranceHash, insuranceTime, insurancePolicy } from "./rental-insurance";
import { roundMoney } from "./money";

export const CLAIM_SUBMIT = "rental-core:claim:submit";
export const CLAIM_VERIFY = "rental-core:claim:verify-payment";
export const INSURANCE_CLAIM_ACTIONS = ["report", "supplement", "reopen"] as const;
export const INSURANCE_CLAIM_STATES = ["reported", "investigating", "materials_requested", "approved", "partial", "denied", "closed"] as const;
const reference = z.string().trim().min(1).max(191);
const reason = z.string().trim().min(1).max(1000);
const amount = z.number().finite().min(0).max(9999999999.99).refine(value => roundMoney(value) === value);
const money = amount.refine(value => value > 0);
const common = { operationId: claimOperationId, expectedRevision: z.number().int().min(0).max(2147483646),
  sourceVersion: insuranceHash, confirmed: z.literal(true), reason };
const material = z.object({ materialId: insuranceHash, contentHash: insuranceHash }).strict();
export const claimSubmission = z.object({ ...common, action: z.enum(INSURANCE_CLAIM_ACTIONS),
  recipient: reference, permissionReference: reason, requirementId: reference.nullable(),
  materials: z.array(material).min(1).max(50).refine(list => new Set(list.map(m => m.materialId)).size === list.length)
}).strict();
export type ClaimSubmission = z.infer<typeof claimSubmission>;
export const claimPaymentCheck = z.object({ ...common, requestId: z.string().uuid(), transactionId: reference,
  transactionVersion: insuranceHash }).strict();
export type ClaimPaymentCheck = z.infer<typeof claimPaymentCheck>;

/** 只有受信保险人回传的逐项核定和交易原件才可进入核对，客户端不能报金额、币种或收款人。 */
export const insuranceClaimPayment = z.object({ transactionId: reference, occurredAt: insuranceTime, amount: money,
  direction: z.enum(["payment","recovery"]), originalTransactionId: reference.nullable(),
  beneficiary: z.enum(["tenant","order_customer","repairer"]), recipientId: reference,
  authorityReference: reason, currency: insurancePolicy.shape.currency, evidenceReference: reason
}).strict();
export type InsuranceClaimPayment = z.infer<typeof insuranceClaimPayment>;
export const claimProviderEvidence = z.object({ requestId: z.string().uuid(), requestHash: insuranceHash,
  binding: insuranceBinding, policyNo: reference, policyVersion: reference, limitId: reference,
  externalClaimId: reference, sequence: z.number().int().positive().max(2147483647), eventId: reference,
  occurredAt: insuranceTime, observedAt: insuranceTime, state: z.enum(INSURANCE_CLAIM_STATES),
  requirementId: reference.nullable(), reason, evidenceReference: reason,
  currency: insurancePolicy.shape.currency, approved: amount.nullable(),
  // 支付和追回均为原案件截至本次凭据的累计清单，后续版本不得抹去已核实的交易。
  payments: z.array(insuranceClaimPayment).max(200),
  decisions: z.array(z.object({ source: claimOrigin, amount, decisionReference: reason }).strict()).max(100)
}).strict();
export type ClaimProviderEvidence = z.infer<typeof claimProviderEvidence>;
/** 重复回调返回首次记录的修订，较旧事件只告知已由新原件覆盖。 */
export interface InsuranceClaimCallbackReceipt {
  status: "recorded" | "superseded"; orderId: string; caseId: string; insuranceId: string;
  requestId: string; eventId: string; sequence: number; revision: number; recordedAt: string;
}
export const coveredLoss = z.object({ source: claimOrigin, allocationId: assetProfileId,
  itemGroupId: assetProfileId, assetId: assetProfileId.nullable(), quantity: z.number().int().positive(),
  assessed: amount.nullable(), customerCharge: amount.nullable(), waiverReduction: amount.nullable()
}).strict();
export type CoveredLoss = z.infer<typeof coveredLoss>;
export const claimRequest = z.object({ orderId: assetProfileId, caseId: assetProfileId, insuranceId: z.string().uuid(),
  policyVersion: reference, policyNo: reference, limitId: reference, incidentAt: insuranceTime,
  currency: insurancePolicy.shape.currency, losses: z.array(coveredLoss).min(1).max(100),
  requestId: z.string().uuid(), requestHash: insuranceHash, binding: insuranceBinding, externalClaimId: reference.nullable(),
  action: claimSubmission.shape.action, requirementId: reference.nullable(), materials: claimSubmission.shape.materials,
  recipient: reference, permissionReference: reason, operationId: claimOperationId
}).strict();
export type InsuranceClaimAction = ClaimSubmission["action"] | "verify_payment";
export interface InsuranceClaimReceipt {
  status: "committed"; orderId: string; caseId: string; insuranceId: string; operationId: string;
  revision: number; recordedAt: string; requestId: string; action: InsuranceClaimAction;
}
export type InsuranceClaimOriginal = InsuranceClaimReceipt | { status: "unknown"; retryable: false };
export interface InsuranceClaimDetail {
  orderId: string; caseId: string; insuranceId: string; revision: number; sourceVersion: string;
  caseRevision: number; insuranceRevision: number; incidentAt: string | null; losses: CoveredLoss[];
  policy: Pick<z.infer<typeof insurancePolicy>, "policyNo" | "policyVersion" | "sumInsured" | "deductible" | "currency"> | null;
  recipient: { id: string; name: string } | null;
  materials: Array<z.infer<typeof material> & { source: z.infer<typeof claimOrigin> }>;
  allowed: ClaimSubmission["action"][]; gaps: string[]; canVerify: boolean; canQuery: boolean;
  latestRequestId: string | null;
  pending: { requestId: string; action: ClaimSubmission["action"]; status: "dispatching" | "unknown" } | null;
  decision: { externalClaimId: string; state: ClaimProviderEvidence["state"]; requirementId: string | null;
    approved: number | null; reason: string; observedAt: string; decisions: ClaimProviderEvidence["decisions"] } | null;
  history: Array<{ revision: number; recordedAt: string; action: InsuranceClaimAction | "observation" | "unknown";
    requestId: string; state?: ClaimProviderEvidence["state"]; evidenceReference?: string; reason?: string }>;
  remainingLimit: number | null;
  payments: Array<InsuranceClaimPayment & { requestId: string; transactionVersion: string; verifiedAt: string | null }>;
  verified: { tenant: number | null; order_customer: number | null; repairer: number | null } | null;
  /** 应收只沿原复核，保险只读原收款人已核交易。需要逐笔复核的客户资金不能当成已退。 */
  reconciliation: { assessed: number | null; customerCharge: number | null; verifiedTenantPayment: number | null;
    reviewRequired: boolean; reasons: string[] } | null;
}
