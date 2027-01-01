/** 分款只引用当前已核原交易。稳定原款身份独立于案件、保单视图和后续观察修订，原款仍归原资金域。 */
import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import { claimFundLink, claimFundReference, type InsuranceClaimCustomerFunds, type InsuranceClaimFundLine } from "./insurance-claim";
import { insuranceHash, insuranceTime } from "./rental-insurance";
import { paymentIdentity } from "./insurance-claim-evidence";
import { claimTransactionDigest, type ClaimIdentity, type ClaimLedger } from "./postgres-insurance-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";

const common = { key: insuranceHash, identity: insuranceHash, amount: claimFundLink.shape.unrelatedAmount,
  currency: claimFundLink.shape.currency, occurredAt: insuranceTime,
  instrument: z.enum(["insurance", "rental", "deposit"]), beneficiary: z.enum(["tenant", "order_customer", "repairer"]) };
export const claimFundSource = z.object({ ...common, reference: claimFundReference,
  direction: z.enum(["payment", "recovery", "receipt", "refund", "capture"]),
  original: z.object({ ...common, direction: z.enum(["payment", "receipt"]) }).strict().nullable()
}).strict();
export type ClaimFundSource = z.infer<typeof claimFundSource>;
export const claimFundRoot = (source: ClaimFundSource) => source.original?.key ?? source.key;
const invalid = () => new ConflictException("原收退、受益方或资金引用无法核对，请先读取当前原件");

export function insuranceClaimFundEvidence(scope: ClaimIdentity, line: InsuranceClaimFundLine, ledger: ClaimLedger,
  customer: InsuranceClaimCustomerFunds | null): ClaimFundSource {
  if (!line.verified) throw invalid();
  const reference = line.reference;
  let source: ClaimFundSource;
  if (reference.kind === "insurance_transaction") {
    const decision = ledger.decision, request = decision && ledger.applications.get(decision.requestId)?.request;
    const payment = decision?.payments.find(row => row.transactionId === reference.transactionId);
    if (reference.insuranceId !== scope.insuranceId || !request || !payment || !decision
      || !ledger.verified.has(payment.transactionId) || claimTransactionDigest(decision, payment) !== reference.version) throw invalid();
    const fact = (row: typeof payment) => {
      const key = hash(["insurance_transaction", paymentIdentity(request, row.transactionId)]);
      return { key, identity: hash([key, row]), amount: row.amount, currency: row.currency, occurredAt: row.occurredAt,
        instrument: "insurance" as const, beneficiary: row.beneficiary };
    };
    const original = payment.originalTransactionId && decision.payments.find(row => row.transactionId === payment.originalTransactionId);
    if (payment.direction === "recovery" && (!original || original.direction !== "payment"
      || !ledger.verified.has(original.transactionId) || original.currency !== payment.currency
      || original.beneficiary !== payment.beneficiary || original.recipientId !== payment.recipientId)) throw invalid();
    source = { ...fact(payment), reference, direction: payment.direction,
      original: original ? { ...fact(original), direction: "payment" } : null };
  } else {
    const event = customer?.events.find(row => row.id === reference.eventId);
    if (!event || !customer || customer.orderId !== scope.orderId || customer.caseId !== scope.caseId
      || reference.version !== hash(event) || event.accounting !== "original_recorded_funds" || !event.receipt || event.gaps.length) throw invalid();
    const fact = (row: typeof event) => {
      const key = hash(["customer_funding_event", scope.orderId, row.id]);
      return { key, identity: hash([key, row.instrument, row.action, row.amount, row.currency, row.occurredAt,
        row.recordedAt, row.originalEventId, row.receipt]), amount: row.amount, currency: row.currency,
        occurredAt: row.occurredAt, instrument: row.instrument, beneficiary: "tenant" as const };
    };
    const refund = event.instrument === "rental" && event.action === "refund";
    const receipt = event.instrument === "rental" && (event.action === "initiate" || event.action === "append");
    const capture = event.instrument === "deposit" && event.action === "capture";
    const original = refund && customer.events.find(row => row.id === event.originalEventId);
    if (!refund && !receipt && !capture || refund && (!original || original.instrument !== "rental"
      || original.action !== "initiate" && original.action !== "append" || !original.receipt || original.gaps.length
      || original.accounting !== "original_recorded_funds" || original.currency !== event.currency)) throw invalid();
    source = claimFundSource.parse({ ...fact(event), reference, beneficiary: refund ? "order_customer" : "tenant",
      direction: refund ? "refund" : capture ? "capture" : "receipt",
      original: original ? { ...fact(original), direction: "receipt" } : null });
  }
  if (source.amount !== line.amount || source.currency !== line.currency || source.occurredAt !== line.occurredAt
    || source.beneficiary !== line.beneficiary || source.direction !== line.direction || source.instrument !== line.instrument
    || (source.direction === "refund" || source.direction === "recovery") !== (source.original !== null)
    || source.original && Date.parse(source.original.occurredAt) > Date.parse(source.occurredAt)) throw invalid();
  return claimFundSource.parse(source);
}
