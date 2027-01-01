/** 核对保险人同案的有序决定、逐项损失与交易凭证。拒赔或追回不能覆盖原到账。 */
import { ConflictException } from "@nestjs/common";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";
import type { ClaimProviderEvidence, InsuranceClaimPayment } from "./insurance-claim";
import type { InsuranceClaimRequest } from "./insurance-claim-ports";
import type { InsuranceBinding, InsurancePolicy } from "./rental-insurance";
import type { InsuranceRecord } from "./postgres-rental-insurance";

export const claimMismatch = () => new ConflictException("原报案、承保版本或赔款依据不一致，须核对原申请");
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const origin = (v: {inspectionId:string; exceptionIndex:number}) => v.inspectionId + "/" + v.exceptionIndex;
export const paymentIdentity = (request: InsuranceClaimRequest, transactionId: string) =>
  hash([request.binding.provider, request.binding.merchantReference, transactionId]);
export const eventIdentity = (request: InsuranceClaimRequest, eventId: string) =>
  hash([request.binding.provider, request.binding.merchantReference, eventId]);

/** 调用方传同一事务内已核的事故时段保单，不能传当前配置或客户端保额。 */
export type ClaimLimitBasis = { binding: InsuranceBinding; policy: InsurancePolicy; incidentAt: string };

export function claimPolicyCoversIncident({ policy, incidentAt }: ClaimLimitBasis) {
  const at = Date.parse(incidentAt);
  return Number.isFinite(at) && Date.parse(policy.issuedAt) <= at && Date.parse(policy.effectiveAt) <= at
    && Date.parse(policy.coverageFrom) <= at && at < Date.parse(policy.coverageTo)
    && (policy.cancelledAt === null || at < Date.parse(policy.cancelledAt));
}

/** 保额变化只沿同一原申请的已承保批改链取证，事故后的批改不能倒填到原事故。 */
export function claimPolicyVersionAtIncident(record: InsuranceRecord, basis: ClaimLimitBasis) {
  if (!claimPolicyCoversIncident(basis)) return false;
  const at = Date.parse(basis.incidentAt);
  let applicable: InsurancePolicy | null = null;
  for (const request of record.requests) {
    if (request.status !== "observed" || request.observation?.outcome === "pending") {
      if (Date.parse(request.dispatch.plan.effectiveAt) <= at) return false;
      continue;
    }
    const policy = request.observation?.policy;
    if (request.observation?.outcome !== "accepted" || !policy) continue;
    if (policy.cancelledAt !== null) {
      if (Date.parse(policy.cancelledAt) <= at) applicable = null;
      continue;
    }
    if (Date.parse(policy.effectiveAt) > at) continue;
    if (Date.parse(policy.issuedAt) > at || Date.parse(request.createdAt) > at
      || !same(request.binding, basis.binding)) return false;
    applicable = policy;
  }
  return applicable !== null && same(applicable, basis.policy);
}

export function checkClaimEvidence(request: InsuranceClaimRequest, policy: InsurancePolicy,
  evidence: ClaimProviderEvidence, previous: ClaimProviderEvidence | undefined, sentAt: string, recordedAt = Date.now(),
  knownPayments: ReadonlyMap<string, InsuranceClaimPayment> = new Map(), keepConflictingAmounts = false) {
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
    || evidence.approved != null && evidence.approved > policy.sumInsured && !keepConflictingAmounts) throw claimMismatch();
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
  const previousPayments = new Map(previous?.payments.map(payment => [payment.transactionId, payment]));
  for (const payment of evidence.payments) {
    if (payments.has(payment.transactionId) || payment.currency !== request.currency
      || Date.parse(payment.occurredAt) < Date.parse(request.incidentAt)
      || Date.parse(payment.occurredAt) > Date.parse(evidence.observedAt)
      || (payment.direction === "recovery") !== (payment.originalTransactionId !== null)) throw claimMismatch();
    const known = knownPayments.get(payment.transactionId) ?? previousPayments.get(payment.transactionId);
    // 原款及其追回沿首次受信原件的受益方，后续批改只约束新增付款。
    if (known) {
      if (!same(payment, known)) throw claimMismatch();
    } else if (payment.direction === "payment" && payment.beneficiary !== "repairer"
      && (payment.beneficiary !== policy.beneficiary.kind || payment.recipientId !== policy.beneficiary.id)) throw claimMismatch();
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
    const original = payments.get(row.originalTransactionId!) ?? knownPayments.get(row.originalTransactionId!);
    if (!original || original.direction !== "payment" || original.recipientId !== row.recipientId
      || original.currency !== row.currency || original.beneficiary !== row.beneficiary
      || Date.parse(original.occurredAt) > Date.parse(row.occurredAt)) throw claimMismatch();
    const amount = sumMoney([recovered.get(original.transactionId) ?? 0, row.amount]);
    // 新观察保留受信但超额的追回原件，由原账冲突投影阻止核款和释放额度。
    if (amount > original.amount && !keepConflictingAmounts) throw claimMismatch();
    recovered.set(original.transactionId, amount);
  }
}

export function netClaimPayments(payments: Iterable<InsuranceClaimPayment>) {
  const amounts: number[] = [];
  for (const row of payments) amounts.push(row.direction === "recovery" ? -row.amount : row.amount);
  return sumMoney(amounts);
}
