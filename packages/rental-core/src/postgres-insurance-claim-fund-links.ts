/** 原交易的分款关联账。官方收据与关联修订同事务提交，同原款互斥只保护份额，绝不产生收款、退款或责任。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql, type Sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { assetProfileId } from "./asset-operating-profile";
import { CLAIM_VIEW } from "./inspection-claims";
import { CLAIM_VERIFY, claimFundLink, claimFundLinkReceipt, insuranceClaimFundLinks,
  type ClaimFundLink, type InsuranceClaimFundLinks, type InsuranceClaimFundReceipt } from "./insurance-claim";
import { INSURANCE_VIEW, insuranceHash, insuranceTime } from "./rental-insurance";
import { claimFundRoot, claimFundSource, type ClaimFundSource } from "./insurance-claim-fund-link-evidence";
import { claimKey, type ClaimIdentity } from "./postgres-insurance-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { sumMoney } from "./money";

type Tx = Prisma.TransactionClient;
export const claimFundAction = "rental.insurance.claim.fund-link";
export const claimFundOperationKey = claimKey;
const identity = { tenantId: assetProfileId, workspaceId: assetProfileId, orderId: assetProfileId,
  caseId: assetProfileId, insuranceId: z.string().uuid() };
const positive = z.number().int().positive().max(2147483647);
const body = z.object({ input: claimFundLink, source: claimFundSource }).strict();
const eventSchema = z.object({ ...identity, revision: positive, caseRevision: positive,
  claimRevision: z.number().int().nonnegative().max(2147483647), actorId: assetProfileId,
  operationId: claimFundLink.shape.operationId, receiptKey: insuranceHash,
  sourceKey: insuranceHash, rootKey: insuranceHash, recordedAt: insuranceTime,
  previousHash: insuranceHash.nullable(), fingerprint: insuranceHash, body });
type Event = z.infer<typeof eventSchema>;
type Raw = Omit<Event, "recordedAt" | "body"> & { recordedAt: Date; body: unknown;
  receiptOrderId: string | null; receiptRequestHash: string | null; receiptStatus: string | null; receiptResponse: unknown };
export type ClaimFundStored = { receipt: InsuranceClaimFundReceipt; fingerprint?: string; rejectionFingerprint?: string };
export type ClaimFundLedger = { revision: number; fingerprint: string | null; events: Event[]; current: Map<string, Event> };
const broken = () => new ConflictException("原分款、官方收据或同源份额不可完整核对，请沿原号处理");
const overdrawn = () => new ConflictException("该原款或对应损失份额已被分配、退回或追回，请核对当前原件");
const target = (value: ClaimIdentity): ClaimIdentity => ({ tenantId: value.tenantId, workspaceId: value.workspaceId,
  orderId: value.orderId, caseId: value.caseId, insuranceId: value.insuranceId });
const scopeKey = (value: ClaimIdentity) => JSON.stringify([value.workspaceId, value.orderId, value.caseId, value.insuranceId]);
const lossKey = (value: ClaimFundLink["allocations"][number]) => JSON.stringify([value.source.inspectionId,
  value.source.exceptionIndex, value.purpose]);
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
export const claimFundRequest = (scope: ClaimIdentity, actorId: string, input: ClaimFundLink) => ({ ...target(scope), actorId, input });
const digest = ({ fingerprint: _, ...event }: Event) => hash(event);
const stored = (event: Event): ClaimFundStored => ({ fingerprint: event.fingerprint, receipt: {
  ...{ orderId: event.orderId, caseId: event.caseId, insuranceId: event.insuranceId }, status: "committed",
  operationId: event.operationId, revision: event.revision, recordedAt: event.recordedAt } });

/** 领域内部读口仍要求当前核款和财务读权；原订单、案件和地点对象权由调用方原事务逐次裁定。 */
export function claimFundAccess(tx: Tx, scope: ClaimIdentity) {
  const actor = structuredClone(getRentalHumanRequestIdentity()), locations = structuredClone(getRequestLocationIds());
  const has = (code: string) => !!actor?.permissions?.some(value => value === "*" || value === code);
  if (!tx || "$transaction" in tx || !z.object(identity).safeParse(scope).success)
    throw new BadRequestException("分款须沿原订单和案件事务办理");
  if (!actor?.userId || actor.tenantId !== scope.tenantId || actor.workspaceId !== scope.workspaceId
    || actor.isSaasAdmin || !["operator", "staff"].includes(actor.audience ?? "")
    || ![INSURANCE_VIEW, CLAIM_VIEW, CLAIM_VERIFY, "rental-os:order:view"].every(has)
    || !has("rental-os:finance:view") && !has("rental-os:finance:reconcile") || locations?.length === 0)
    throw new ForbiddenException("当前缺少原案件、原订单或财务核款读权");
  const version = hash([actor, locations]);
  return () => {
    if (version !== hash([getRentalHumanRequestIdentity(), getRequestLocationIds()]))
      throw new ForbiddenException("核款期间身份或可见范围已变化");
  };
}

function decode(row: Raw): Event {
  if (!(row.recordedAt instanceof Date) || !Number.isFinite(row.recordedAt.getTime())) throw broken();
  const event = eventSchema.safeParse({ ...row, recordedAt: row.recordedAt.toISOString() }).data;
  if (!event || event.recordedAt > new Date().toISOString() || event.fingerprint !== digest(event)
    || event.revision !== event.body.input.expectedRevision + 1 || event.operationId !== event.body.input.operationId
    || event.receiptKey !== claimFundOperationKey(event.actorId, event.operationId)
    || event.sourceKey !== event.body.source.key || event.rootKey !== claimFundRoot(event.body.source)
    || !same(event.body.source.reference, event.body.input.reference)
    || event.body.source.currency !== event.body.input.currency
    || sumMoney([event.body.input.unrelatedAmount, ...event.body.input.allocations.map(value => value.amount)]) !== event.body.source.amount
    || row.receiptStatus !== "succeeded" || row.receiptOrderId !== event.orderId
    || row.receiptRequestHash !== hash(claimFundRequest(event, event.actorId, event.body.input))
    || !same(row.receiptResponse, stored(event))) throw broken();
  return event;
}

async function rows(tx: Tx, tenantId: string, where: Sql, limit: number) {
  const found = await tx.$queryRaw<Raw[]>(sql`SELECT e.*, r."orderId" AS "receiptOrderId", r."requestHash" AS "receiptRequestHash",
      r.status AS "receiptStatus", r.response AS "receiptResponse"
    FROM rental_claim_fund_link_events e LEFT JOIN rental_order_idempotency_records r
      ON r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId" AND r.action=${claimFundAction}
      AND r."idempotencyKey"=e."receiptKey"
    WHERE e."tenantId"=${tenantId} AND ${where}
    ORDER BY e."workspaceId",e."orderId",e."caseId",e."insuranceId",e.revision LIMIT ${limit + 1}`);
  if (found.length > limit) throw new ConflictException("原分款关联超过完整核对范围");
  return found.map(decode);
}

function selected(scope: ClaimIdentity) {
  return sql`e."workspaceId"=${scope.workspaceId} AND e."orderId"=${scope.orderId}
    AND e."caseId"=${scope.caseId} AND e."insuranceId"=${scope.insuranceId}::uuid`;
}

export async function readClaimFundLedger(tx: Tx, scope: ClaimIdentity): Promise<ClaimFundLedger> {
  const currentAccess = claimFundAccess(tx, scope), events = await rows(tx, scope.tenantId, selected(scope), 4000);
  const ledger: ClaimFundLedger = { revision: 0, fingerprint: null, events, current: new Map() };
  for (const event of events) {
    if (event.revision !== ledger.revision + 1 || event.previousHash !== ledger.fingerprint) throw broken();
    ledger.current.set(event.sourceKey, event);
    ledger.revision = event.revision; ledger.fingerprint = event.fingerprint;
  }
  if (ledger.current.size > 400) throw new ConflictException("原分款交易超过单次完整读取范围");
  conservation(await rootEvents(tx, scope.tenantId, [...ledger.current.values()].map(event => event.rootKey)));
  currentAccess();
  return ledger;
}

export function claimFundLinks(scope: ClaimIdentity, ledger: ClaimFundLedger): InsuranceClaimFundLinks {
  const current = [...ledger.current.values()].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  return insuranceClaimFundLinks.parse({ orderId: scope.orderId, caseId: scope.caseId, insuranceId: scope.insuranceId,
    revision: ledger.revision, sourceVersion: hash([target(scope), ledger.fingerprint]),
    links: current.map(event => ({ revision: event.revision, recordedAt: event.recordedAt, input: event.body.input })) });
}

const immutable = ({ reference: _, ...source }: ClaimFundSource) => source;

function conservation(events: Event[]) {
  const facts = new Map<string, ClaimFundSource>(), latest = new Map<string, Event>();
  for (const event of events) {
    const source = event.body.source, previous = facts.get(source.key);
    if (previous && !same(immutable(previous), immutable(source))) throw broken();
    facts.set(source.key, source);
    const key = JSON.stringify([scopeKey(event), source.key]), prior = latest.get(key);
    if (!prior || prior.revision < event.revision) latest.set(key, event);
  }
  const assigned = new Map<string, number>(), returns = new Map<string, number>();
  const consumed = new Map<string, Map<string, number>>();
  for (const source of facts.values()) if (source.original) {
    const original = facts.get(source.original.key);
    if (!original || original.original || !same(immutable(original), { ...source.original, original: null })) throw broken();
    const total = sumMoney([returns.get(original.key) ?? 0, source.amount]);
    if (total > original.amount) throw overdrawn();
    returns.set(original.key, total);
  }
  for (const event of latest.values()) {
    const { source, input } = event.body;
    const total = sumMoney([assigned.get(source.key) ?? 0, ...input.allocations.map(value => value.amount)]);
    if (total > source.amount) throw overdrawn();
    assigned.set(source.key, total);
    if (!source.original) continue;
    const parentKey = JSON.stringify([scopeKey(event), source.original.key]), parent = latest.get(parentKey);
    if (!parent || parent.body.source.identity !== source.original.identity || parent.body.source.currency !== source.currency
      || Date.parse(source.occurredAt) < Date.parse(parent.body.source.occurredAt)) throw overdrawn();
    const amounts = consumed.get(parentKey) ?? new Map<string, number>();
    const add = (key: string, amount: number, available: number) => {
      const next = sumMoney([amounts.get(key) ?? 0, amount]);
      if (next > available) throw overdrawn();
      amounts.set(key, next);
    };
    const byLoss = new Map(parent.body.input.allocations.map(value => [lossKey(value), value.amount]));
    add("unrelated", input.unrelatedAmount, parent.body.input.unrelatedAmount);
    for (const allocation of input.allocations) add(lossKey(allocation), allocation.amount, byLoss.get(lossKey(allocation)) ?? 0);
    consumed.set(parentKey, amounts);
  }
}

/** 只读同源关联的原收据，不向调用者返回其他案件或空间的原件。过期来源仍占原份额，显式更正才能释放。 */
async function rootEvents(tx: Tx, tenantId: string, roots: readonly string[]) {
  if (!roots.length) return [];
  return rows(tx, tenantId, sql`e."rootKey" IN
    (SELECT jsonb_array_elements_text(${JSON.stringify([...new Set(roots)])}::jsonb))`, 4000);
}

export async function readInsuranceClaimFundLinks(tx: Tx, scope: ClaimIdentity): Promise<InsuranceClaimFundLinks> {
  const current = claimFundAccess(tx, scope), ledger = await readClaimFundLedger(tx, scope);
  current();
  return claimFundLinks(scope, ledger);
}

export async function appendClaimFundLink(tx: Tx, scope: ClaimIdentity, actorId: string, ledger: ClaimFundLedger,
  caseRevision: number, claimRevision: number, input: ClaimFundLink, source: ClaimFundSource): Promise<ClaimFundStored> {
  const current = claimFundAccess(tx, scope), rootKey = claimFundRoot(source);
  if (input.expectedRevision !== ledger.revision || actorId !== getRentalHumanRequestIdentity()?.userId) throw broken();
  if (ledger.events.length >= 4000 || !ledger.current.has(source.key) && ledger.current.size >= 400)
    throw new ConflictException("原分款关联已达完整核对范围，请先核对原账");
  // 只锁原款标识，不锁他案订单。冲突行也写一次 MVCC 版本，使旧 Serializable 快照必须重读原号。
  await tx.$executeRaw(sql`INSERT INTO rental_claim_fund_link_roots ("tenantId","rootKey") VALUES (${scope.tenantId},${rootKey})
    ON CONFLICT ("tenantId","rootKey") DO UPDATE SET "rootKey"=EXCLUDED."rootKey"`);
  const event: Event = { ...target(scope), actorId, caseRevision, claimRevision, revision: ledger.revision + 1,
    operationId: input.operationId, receiptKey: claimFundOperationKey(actorId, input.operationId), recordedAt: new Date().toISOString(),
    sourceKey: source.key, rootKey, previousHash: ledger.fingerprint, fingerprint: "", body: { input, source } };
  event.fingerprint = digest(event);
  eventSchema.parse(event);
  if (sumMoney([input.unrelatedAmount, ...input.allocations.map(value => value.amount)]) !== source.amount) throw overdrawn();
  const related = await rootEvents(tx, scope.tenantId, [...ledger.current.values()].map(value => value.rootKey).concat(rootKey));
  if (related.length >= 4000) throw new ConflictException("同源分款关联已达完整核对范围，请先核对原账");
  conservation([...related, event]);
  const changed = await tx.$executeRaw(sql`INSERT INTO rental_claim_fund_link_events
    ("tenantId","workspaceId","orderId","caseId","insuranceId",revision,"caseRevision","claimRevision","actorId",
      "operationId","receiptKey","recordedAt","sourceKey","rootKey","previousHash",fingerprint,body)
    VALUES (${event.tenantId},${event.workspaceId},${event.orderId},${event.caseId},${event.insuranceId}::uuid,${event.revision},
      ${event.caseRevision},${event.claimRevision},${event.actorId},${event.operationId},${event.receiptKey},${new Date(event.recordedAt)},
      ${event.sourceKey},${event.rootKey},${event.previousHash},${event.fingerprint},${JSON.stringify(event.body)}::jsonb)
    ON CONFLICT DO NOTHING`);
  if (changed !== 1) throw new ConflictException("原分款修订或操作号已被使用，请核对原号");
  current();
  return stored(event);
}

export function rejectedClaimFundLink(scope: ClaimIdentity, actorId: string, input: ClaimFundLink, message: string): ClaimFundStored {
  const receipt: InsuranceClaimFundReceipt = { orderId: scope.orderId, caseId: scope.caseId, insuranceId: scope.insuranceId,
    operationId: input.operationId, status: "rejected", expectedRevision: input.expectedRevision, message };
  return { receipt, rejectionFingerprint: hash([target(scope), actorId, receipt, hash(claimFundRequest(scope, actorId, input))]) };
}

export async function readClaimFundOriginal(tx: Tx, scope: ClaimIdentity, actorId: string, operationId: string,
  saved: { orderId: string | null; response: unknown; requestHash: string; status?: string }): Promise<InsuranceClaimFundReceipt> {
  const current = claimFundAccess(tx, scope), value = z.object({ receipt: claimFundLinkReceipt,
    fingerprint: insuranceHash.optional(), rejectionFingerprint: insuranceHash.optional() }).strict().safeParse(saved.response).data;
  if (!value || saved.status !== "succeeded" || saved.orderId !== scope.orderId || actorId !== getRentalHumanRequestIdentity()?.userId
    || value.receipt.orderId !== scope.orderId || value.receipt.caseId !== scope.caseId || value.receipt.insuranceId !== scope.insuranceId
    || value.receipt.operationId !== operationId) throw broken();
  if (value.receipt.status === "rejected") {
    if (value.fingerprint || value.rejectionFingerprint !== hash([target(scope), actorId, value.receipt, saved.requestHash])) throw broken();
  } else {
    const originals = await rows(tx, scope.tenantId,
      sql`${selected(scope)} AND e."actorId"=${actorId} AND e."operationId"=${operationId}`, 1);
    if (originals.length !== 1 || !same(stored(originals[0]), value)) throw broken();
  }
  current();
  return value.receipt;
}
