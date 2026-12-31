/** 核对保险人同案的有序决定、逐项损失与交易凭证。拒赔或追回不能覆盖原到账。 */
import { ConflictException } from "@nestjs/common";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";
import type { ClaimProviderEvidence, InsuranceClaimPayment } from "./insurance-claim";
import type { InsuranceClaimRequest } from "./insurance-claim-ports";
import type { InsurancePolicy } from "./rental-insurance";

export const claimMismatch = () => new ConflictException("原报案、承保版本或赔款依据不一致，须核对原申请");
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const origin = (v: {inspectionId:string; exceptionIndex:number}) => v.inspectionId + "/" + v.exceptionIndex;
export const paymentIdentity = (request: InsuranceClaimRequest, transactionId: string) =>
  hash([request.binding.provider, request.binding.merchantReference, transactionId]);
export const eventIdentity = (request: InsuranceClaimRequest, eventId: string) =>
  hash([request.binding.provider, request.binding.merchantReference, eventId]);

export function checkClaimEvidence(request: InsuranceClaimRequest, policy: InsurancePolicy,
  evidence: ClaimProviderEvidence, previous: ClaimProviderEvidence | undefined, sentAt: string, recordedAt = Date.now()) {
  if (request.requestId !== evidence.requestId || request.requestHash !== evidence.requestHash
    || !same(request.binding, evidence.binding) || request.policyNo !== evidence.policyNo
    || request.policyVersion !== evidence.policyVersion || request.limitId !== evidence.limitId
    || request.currency !== evidence.currency || request.externalClaimId && request.externalClaimId !== evidence.externalClaimId
    || Date.parse(evidence.observedAt) < Date.parse(evidence.occurredAt)
    || Date.parse(evidence.occurredAt) < Date.parse(sentAt) || Date.parse(evidence.observedAt) > recordedAt
    || (evidence.state === "materials_requested") !== !!evidence.requirementId) throw claimMismatch();
  if (previous && (previous.externalClaimId !== evidence.externalClaimId || previous.sequence >= evidence.sequence
    || Date.parse(previous.occurredAt) > Date.parse(evidence.occurredAt)
    || previous.requestId === request.requestId && previous.state !== "reported" && evidence.state === "reported")) throw claimMismatch();
  const accepted = evidence.state === "partial" || evidence.state === "approved";
  if (accepted && !evidence.approved || evidence.state === "denied" && evidence.approved !== 0
    || !accepted && evidence.state !== "closed" && evidence.state !== "denied" && evidence.approved !== null
    || evidence.approved != null && evidence.approved > policy.sumInsured) throw claimMismatch();
  const decisions = new Set<string>();
  for (const decision of evidence.decisions) {
    const key = origin(decision.source);
    const loss = request.losses.find(loss => origin(loss.source) === key);
    if (decisions.has(key) || !loss) throw claimMismatch();
    decisions.add(key);
  }
  if (evidence.approved === null ? decisions.size > 0 : sumMoney(evidence.decisions.map(row => row.amount)) !== evidence.approved)
    throw claimMismatch();
  if (accepted && decisions.size !== request.losses.length) throw claimMismatch();
  const payments = new Map<string, InsuranceClaimPayment>();
  for (const payment of evidence.payments) {
    if (payments.has(payment.transactionId) || payment.currency !== request.currency
      || Date.parse(payment.occurredAt) < Date.parse(request.incidentAt)
      || Date.parse(payment.occurredAt) > Date.parse(evidence.observedAt)
      || (payment.direction === "recovery") !== (payment.originalTransactionId !== null)) throw claimMismatch();
    if (payment.beneficiary !== "repairer" && (payment.beneficiary !== policy.beneficiary.kind
      || payment.recipientId !== policy.beneficiary.id)) throw claimMismatch();
    payments.set(payment.transactionId, payment);
  }
  // 补件、换版或重开仍使用原外部案件的完整交易历史。不能仅凭相同金额合并交易。
  for (const old of previous?.payments ?? []) {
    const row = payments.get(old.transactionId);
    if (!row || !same(row, old)) throw claimMismatch();
  }
  const recovered = new Map<string,number>();
  for (const row of payments.values()) {
    if (row.direction !== "recovery") continue;
    const original = payments.get(row.originalTransactionId!);
    if (!original || original.direction !== "payment" || original.recipientId !== row.recipientId
      || original.beneficiary !== row.beneficiary || Date.parse(original.occurredAt) > Date.parse(row.occurredAt)) throw claimMismatch();
    const amount = sumMoney([recovered.get(original.transactionId) ?? 0, row.amount]);
    if (amount > original.amount) throw claimMismatch();
    recovered.set(original.transactionId, amount);
  }
}

export function netClaimPayments(payments: Iterable<InsuranceClaimPayment>) {
  const amounts: number[] = [];
  for (const row of payments) amounts.push(row.direction === "recovery" ? -row.amount : row.amount);
  return sumMoney(amounts);
}
