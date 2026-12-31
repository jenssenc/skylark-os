/** 原受损事件和承保记录共同确定一个外部理赔案。逐修订验证原操作和累计回复，核款只追加交易证据。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { claimPaymentCheck, claimProviderEvidence, claimRequest, claimSubmission, type ClaimProviderEvidence,
  type InsuranceClaimDetail, type InsuranceClaimReceipt, type InsuranceClaimPayment, type InsuranceClaimCallbackReceipt } from "./insurance-claim";
import type { InsuranceClaimRequest } from "./insurance-claim-ports";
import { checkClaimEvidence, claimMismatch, eventIdentity, netClaimPayments, paymentIdentity } from "./insurance-claim-evidence";
import { insurancePolicy, type InsurancePolicy } from "./rental-insurance";
import type { InsuranceScope } from "./rental-insurance-ports";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";

type Tx = Prisma.TransactionClient;
export type ClaimIdentity = InsuranceScope & { caseId: string; insuranceId: string };
export const claimAction = "rental.insurance.claim";
export const claimKey = (userId: string, operationId: string) => hash([userId, operationId]);
const eventBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("submit"), command: claimSubmission, request: claimRequest, policy: insurancePolicy }).strict(),
  z.object({ kind: z.literal("observation"), evidence: claimProviderEvidence }).strict(),
  z.object({ kind: z.literal("unknown") }).strict(),
  z.object({ kind: z.literal("verify_payment"), command: claimPaymentCheck }).strict()
]);
export type InsuranceClaimEvent = z.infer<typeof eventBody>;
export type ClaimStored = { receipt: InsuranceClaimReceipt; fingerprint: string };
interface ClaimRow extends ClaimIdentity {
  revision: number; caseRevision: number; action: InsuranceClaimDetail["history"][number]["action"];
  requestId: string; operationId: string | null; actorId: string; recordedAt: Date; limitKey: string;
  submission: boolean; externalCaseKey: string | null; externalEventKey: string | null; paymentKey: string | null;
  previousHash: string | null; fingerprint: string; body: unknown;
}
type Submitted = { request: InsuranceClaimRequest; sentAt: string; caseRevision: number; policy: InsurancePolicy };
type Observed = { content: string; receipt: InsuranceClaimCallbackReceipt };
export type ClaimLedger = {
  revision: number; fingerprint: string | null; history: InsuranceClaimDetail["history"];
  limitKey?: string; latest?: Submitted; applications: Map<string, Submitted>; observations: Map<string, Observed>;
  pending: InsuranceClaimDetail["pending"]; decision?: ClaimProviderEvidence;
  verified: Map<string, string>; originals: Map<string, ClaimStored>; committedAmount: number;
};
const emptyLedger = (): ClaimLedger => ({ revision: 0, fingerprint: null, pending: null, history: [],
  applications: new Map(), observations: new Map(), verified: new Map(), originals: new Map(), committedAmount: 0 });
// 原保险人多次查询同一事件时观察时刻会变化，其余字段必须与第一份凭据一致。
const observationContent = (evidence: ClaimProviderEvidence) => hash({ ...evidence, observedAt: undefined });
const externalCaseKey = (evidence: ClaimProviderEvidence) =>
  hash([evidence.binding.provider, evidence.binding.merchantReference, evidence.externalClaimId]);
export const claimRequestDigest = (request: InsuranceClaimRequest) => hash({ ...request, requestHash: undefined });
export const claimTransactionDigest = (evidence: ClaimProviderEvidence, payment: InsuranceClaimPayment) =>
  hash([evidence.binding, evidence.externalClaimId, evidence.requestId, payment]);
export const claimLimit = (request: InsuranceClaimRequest, policy: InsurancePolicy) =>
  hash([request.binding.provider, request.binding.merchantReference, policy.product.insurer.id, policy.limitId]);
export const commandInput = (scope: ClaimIdentity, actorId: string, body: Extract<InsuranceClaimEvent, { command: unknown }>['command']) =>
  ({ ...scope, actorId, command: body });
const digest = ({ fingerprint: _, ...row }: ClaimRow) => hash({ ...row, recordedAt: row.recordedAt.toISOString() });

function applyRow(ledger: ClaimLedger, row: ClaimRow) {
  const body = eventBody.safeParse(row.body).data, recordedAt = row.recordedAt.toISOString();
  if (!body || row.revision !== ledger.revision + 1 || row.previousHash !== ledger.fingerprint
    || ledger.limitKey && ledger.limitKey !== row.limitKey || row.fingerprint !== digest(row)
    || row.submission !== (body.kind === "submit") || row.action !== (body.kind === "submit" ? body.command.action : body.kind)
    || row.operationId !== ("command" in body ? body.command.operationId : null)
    || (row.paymentKey !== null) !== (body.kind === "verify_payment")
    || (row.externalEventKey !== null) !== (body.kind === "observation")
    || row.externalCaseKey !== (body.kind === "observation" && !ledger.decision ? externalCaseKey(body.evidence) : null)
    || "command" in body && body.command.expectedRevision !== ledger.revision) throw claimMismatch();
  const stamp: ClaimLedger["history"][number] = { revision: row.revision, action: row.action, requestId: row.requestId, recordedAt };
  if (body.kind === "submit") {
    const { command, request, policy } = body, prior = ledger.decision;
    if (ledger.applications.has(row.requestId) || request.requestId !== row.requestId || row.orderId !== request.orderId || row.caseId !== request.caseId
      || row.insuranceId !== request.insuranceId || request.operationId !== row.operationId || request.action !== row.action
      || request.requestHash !== claimRequestDigest(request) || claimLimit(request, policy) !== row.limitKey
      || request.policyNo !== policy.policyNo || request.policyVersion !== policy.policyVersion || request.limitId !== policy.limitId
      || request.currency !== policy.currency || request.recipient !== command.recipient || request.permissionReference !== command.permissionReference
      || hash(request.materials) !== hash(command.materials) || request.requirementId !== command.requirementId
      || request.externalClaimId !== (prior?.externalClaimId ?? null) || ledger.pending
      || (command.action === "report") !== (ledger.revision === 0)
      || (command.action === "supplement" ? !command.requirementId || prior?.state !== "materials_requested" || command.requirementId !== prior.requirementId
        : command.requirementId !== null)
      || command.action === "reopen" && prior?.state !== "closed" && prior?.state !== "denied") throw claimMismatch();
    ledger.latest = { request, sentAt: recordedAt, caseRevision: row.caseRevision, policy };
    ledger.applications.set(request.requestId, ledger.latest);
    ledger.pending = { requestId: row.requestId, action: command.action, status: "dispatching" };
    stamp.reason = command.reason;
  } else if (body.kind === "verify_payment") {
    const decision = ledger.decision, command = body.command, request = ledger.latest?.request;
    const payment = decision?.payments.find(entry => entry.transactionId === command.transactionId);
    if (!payment || !request || !decision || command.requestId !== decision.requestId || command.requestId !== row.requestId
      || command.transactionVersion !== claimTransactionDigest(decision, payment) || ledger.verified.has(payment.transactionId)
      || paymentIdentity(request, command.transactionId) !== row.paymentKey
      || payment.originalTransactionId && !ledger.verified.has(payment.originalTransactionId)) throw claimMismatch();
    ledger.verified.set(payment.transactionId, recordedAt);
    stamp.evidenceReference = payment.evidenceReference;
    stamp.reason = command.reason;
  } else {
    const original = ledger.applications.get(row.requestId);
    if (!original) throw claimMismatch();
    if (body.kind === "unknown") {
      if (ledger.pending?.status !== "dispatching" || ledger.pending.requestId !== row.requestId) throw claimMismatch();
      ledger.pending.status = "unknown";
    } else {
      const { evidence } = body;
      const eventKey = eventIdentity(original.request, evidence.eventId);
      if (eventKey !== row.externalEventKey || ledger.observations.has(eventKey)) throw claimMismatch();
      checkClaimEvidence(original.request, original.policy, evidence, ledger.decision, original.sentAt, row.recordedAt.getTime());
      ledger.observations.set(eventKey, { content: observationContent(evidence), receipt: {
        status: "recorded", orderId: row.orderId, caseId: row.caseId, insuranceId: row.insuranceId, requestId: row.requestId,
        eventId: evidence.eventId, sequence: evidence.sequence, revision: row.revision, recordedAt } });
      ledger.decision = evidence;
      // 旧申请迟到的追回或拒赔保留在本案，不得替代另一次补件、重开的答复。
      if (ledger.pending?.requestId === row.requestId) ledger.pending = null;
      // 调查、补件或重开没有新的核定金额时，原已占用额度仍归该案。拒赔也不能抹去实付。
      ledger.committedAmount = Math.max(evidence.approved ?? ledger.committedAmount, netClaimPayments(evidence.payments));
      stamp.state = evidence.state;
      stamp.reason = evidence.reason;
      stamp.evidenceReference = evidence.evidenceReference;
    }
  }
  if ("command" in body) {
    const key = claimKey(row.actorId, body.command.operationId);
    if (ledger.originals.has(key)) throw claimMismatch();
    ledger.originals.set(key, { fingerprint: row.fingerprint, receipt: { orderId: row.orderId, caseId: row.caseId,
      insuranceId: row.insuranceId, operationId: body.command.operationId, revision: row.revision, recordedAt, requestId: row.requestId,
      action: body.kind === "submit" ? body.command.action : "verify_payment", status: "committed" } });
  }
  ledger.revision = row.revision;
  ledger.limitKey = row.limitKey;
  ledger.fingerprint = row.fingerprint;
  ledger.history.push(stamp);
  return body;
}

const columns = sql`"tenantId","workspaceId","orderId","caseId","insuranceId",revision,"caseRevision",action,"requestId",submission,
  "operationId","actorId","recordedAt","limitKey","externalCaseKey","externalEventKey","paymentKey","previousHash",fingerprint,body`;

/** 跨案共享一份保额，只向当前受权案件暴露剩余额度，不返回其他订单或收款人。 */
export async function readClaimLedger(tx: Tx, scope: ClaimIdentity, limitKey?: string) {
  const { tenantId, workspaceId, orderId, caseId, insuranceId } = scope;
  const rows = await tx.$queryRaw<ClaimRow[]>(sql`SELECT ${columns} FROM rental_insurance_claim_events
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND
      (("orderId"=${orderId} AND "caseId"=${caseId}) OR "limitKey"=${limitKey ?? null})
    ORDER BY "orderId","caseId","insuranceId",revision LIMIT 2001`);
  if (rows.length > 2000) throw new ConflictException("理赔额度和原件超过单次核对范围");
  const books = new Map<string, ClaimLedger>();
  const id = (r: ClaimIdentity) => JSON.stringify([r.orderId, r.caseId, r.insuranceId]);
  const operations = rows.flatMap(row => row.operationId ? [claimKey(row.actorId, row.operationId)] : []);
  const saved = operations.length ? await tx.rentalOrderIdempotencyRecord.findMany({ where: { tenantId, workspaceId,
    status: "succeeded", action: claimAction, idempotencyKey: { in: operations } }, select: {
    idempotencyKey: true, orderId: true, response: true, requestHash: true } }) : [];
  const originals = new Map(saved.map(row => [row.idempotencyKey, row]));
  for (const row of rows) {
    const ledger = books.get(id(row)) ?? emptyLedger();
    const body = applyRow(ledger, row);
    if ("command" in body) {
      const key = claimKey(row.actorId, body.command.operationId), saved = originals.get(key);
      const identity = { tenantId, workspaceId, orderId: row.orderId, caseId: row.caseId, insuranceId: row.insuranceId };
      if (!saved || saved.orderId !== row.orderId || saved.requestHash !== hash(commandInput(identity, row.actorId, body.command))
        || hash(ledger.originals.get(key)) !== hash(saved.response)) throw claimMismatch();
    }
    books.set(id(row), ledger);
  }
  const ledger = books.get(id(scope)) ?? emptyLedger();
  const used: number[] = [], sameLoss: ClaimLedger[] = [];
  for (const [key, value] of books) {
    if (key === id(scope)) continue;
    if (value.limitKey === limitKey) used.push(value.committedAmount);
    if (value.latest?.request.orderId === orderId && value.latest.request.caseId === caseId) sameLoss.push(value);
  }
  return { ledger, elsewhere: sumMoney(used), sameLoss };
}

export async function appendClaim(tx: Tx, scope: ClaimIdentity, ledger: ClaimLedger, actorId: string, caseRevision: number,
  requestId: string, limitKey: string, body: InsuranceClaimEvent) {
  const { tenantId, workspaceId, orderId, caseId, insuranceId } = scope;
  const request = body.kind === "submit" ? body.request : ledger.applications.get(requestId)?.request;
  if (!request) throw claimMismatch();
  const row: ClaimRow = { ...scope, revision: ledger.revision + 1, caseRevision, submission: body.kind === "submit",
    operationId: "command" in body ? body.command.operationId : null, actorId, recordedAt: new Date(), limitKey,
    externalCaseKey: body.kind === "observation" && !ledger.decision ? externalCaseKey(body.evidence) : null,
    externalEventKey: body.kind === "observation" ? eventIdentity(request, body.evidence.eventId) : null,
    paymentKey: body.kind === "verify_payment" ? paymentIdentity(request, body.command.transactionId) : null,
    previousHash: ledger.fingerprint, fingerprint: "", body, requestId, action: body.kind === "submit" ? body.command.action : body.kind };
  row.fingerprint = digest(row);
  applyRow(ledger, row);
  await tx.$executeRaw(sql`INSERT INTO rental_insurance_claim_events (${columns}) VALUES
    (${tenantId},${workspaceId},${orderId},${caseId},${insuranceId}::uuid,${row.revision},${caseRevision},${row.action},${requestId}::uuid,
      ${row.submission},${row.operationId},${actorId},${row.recordedAt},${limitKey},${row.externalCaseKey},${row.externalEventKey},${row.paymentKey},${row.previousHash},
      ${row.fingerprint},CAST(${JSON.stringify(body)} AS JSONB))`);
  return row.operationId ? ledger.originals.get(claimKey(actorId, row.operationId)) : undefined;
}

/** 提交答复、原号查询和已验签回调走同一判定。无论从哪个入口收到，均核最初的申请与案号。 */
export async function recordClaimObservation(tx: Tx, scope: ClaimIdentity, actorId: string, ledger: ClaimLedger,
  requestId: string, input: unknown): Promise<InsuranceClaimCallbackReceipt> {
  const evidence = claimProviderEvidence.safeParse(input).data, original = ledger.applications.get(requestId);
  if (!evidence || !original || !ledger.limitKey) throw claimMismatch();
  checkClaimEvidence(original.request, original.policy, evidence, undefined, original.sentAt);
  const key = eventIdentity(original.request, evidence.eventId), prior = ledger.observations.get(key);
  if (prior) {
    if (prior.content !== observationContent(evidence)) throw claimMismatch();
    return prior.receipt;
  }
  const latest = ledger.decision;
  if (latest && latest.externalClaimId !== evidence.externalClaimId) throw claimMismatch();
  if (latest && evidence.sequence < latest.sequence) {
    // 较新事件必须已包含迟到原件中的每笔支付。若少了到账或追回，不能把迟到原件静默丢弃。
    const current = new Map(latest.payments.map(item => [item.transactionId, hash(item)]));
    if (Date.parse(evidence.occurredAt) > Date.parse(latest.occurredAt)
      || evidence.payments.some(item => current.get(item.transactionId) !== hash(item))) throw claimMismatch();
    const position = ledger.observations.get(eventIdentity(original.request, latest.eventId))?.receipt;
    if (!position) throw claimMismatch();
    return { ...position, status: "superseded", eventId: evidence.eventId, requestId, sequence: evidence.sequence };
  }
  await appendClaim(tx, scope, ledger, actorId, original.caseRevision, requestId, ledger.limitKey, { kind: "observation", evidence });
  const receipt = ledger.observations.get(key)?.receipt;
  if (!receipt) throw claimMismatch();
  return receipt;
}
