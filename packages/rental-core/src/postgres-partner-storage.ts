/** 协议主档为最新投影，修订与原操作收据同事务提交。占用索引只定位实物，不形成库存账。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity, getRequestLocationIds, type RequestIdentity } from "@rental-os/platform-server/request-identity";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { paymentState } from "./partner-payments";
import { partnerCommand, partnerTermsSchema, PARTNER_WRITE_CODES, PARTNER_VIEW, PARTNER_MANAGE, PARTNER_ACCOUNT,
  PARTNER_PAY, PARTNER_SETTLE, PARTNER_RECEIVE, type PartnerAction, type PartnerAgreement, type PartnerAgreementSummary,
  type PartnerTerms, type PartnerCommand, type PartnerOperation, type PartnerAccount, type PartnerSettlement } from "./partner-assets";

export type PartnerTx = Pick<RentalCoreFactTransaction, "$queryRaw" | "$executeRaw">;
export interface PartnerScope { tenantId: string; workspaceId: string }
export interface PartnerRecord extends Omit<PartnerAgreement,
  "terms" | "settlements" | "accounts" | "history" | "conflicts" | "versions" | "handovers" | "terminatedAt"> {
  createdBy: string; activatedAt: string | null; terms: PartnerTerms; accounts: PartnerAccount[]; settlements: PartnerSettlement[];
}
export type PartnerActor = ReturnType<typeof partnerActor>;
export type PartnerSuccess = Extract<PartnerOperation, {status: "committed"}>;
export const partnerNamespace = "partner_agreement.command";
export const invalidPartner = () => new ServiceUnavailableException("合作协议、来源修订与原办理收据不一致");
export const partnerConflict = () => new ConflictException("协议修订或供给依据已变化，请重读原件");
export function partnerActor(tenantId: string, action?: PartnerAction) {
  const identity = structuredClone(getRequestIdentity()) as Partial<RequestIdentity> | undefined;
  const locations = structuredClone(getRequestLocationIds());
  const locationScope = identity?.locationScope ?? (identity?.staffApi ? identity.staffLocationScope : undefined);
  const has = (code: string) => !!identity?.permissions?.some(item => item === "*" || item === code);
  const operator = identity?.audience === "operator" && !identity.staffApi;
  const financial = operator && (has("rental-os:finance:view") || has("rental-os:finance:reconcile"));
  const seeSettlement = financial && (has(PARTNER_SETTLE) || has(PARTNER_PAY));
  const seeAccount = financial && has(PARTNER_ACCOUNT);
  const permission = action && PARTNER_WRITE_CODES[action];
  if (!identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || !identity.workspaceId
    || !["operator", "staff"].includes(identity.audience ?? "") || !identity.dataScope || !locationScope
    || identity.dataScope === "organization" && locationScope.mode !== "selected"
    || locationScope.mode !== "all" && !locations?.length || !has(PARTNER_VIEW)
    || permission && (!has(permission) || !operator && permission !== PARTNER_RECEIVE)
    || permission === PARTNER_RECEIVE && !has("rental-core:asset:manage")
    || permission === PARTNER_SETTLE && (!seeSettlement || !has("rental-os:finance:reconcile"))
    || permission === PARTNER_ACCOUNT && (!seeAccount || !has("rental-os:finance:manage"))
    || permission === PARTNER_PAY && (!seeAccount || !seeSettlement || !has("rental-os:finance:reconcile")))
    throw new ForbiddenException("缺少合作供给或相应原业务授权");
  const { userId, workspaceId, audience } = identity;
  const own = identity.dataScope === "own";
  const current = () => {
    if (!isDeepStrictEqual(identity, getRequestIdentity()) || !isDeepStrictEqual(locations, getRequestLocationIds()))
      throw new ForbiddenException("合作办理期间当前身份或地点范围已变化");
  };
  const visible = (terms: PartnerTerms, creator: string) => {
    if (own && userId !== creator || locations && [terms.locationId, ...terms.returnLocationIds].some(id => !locations.includes(id)))
      throw new NotFoundException("合作协议不在当前范围");
  };
  return { tenantId, workspaceId, userId, audience, locations, own, has, current, visible, seeSettlement, seeAccount,
    seeTerms: seeSettlement || operator && has(PARTNER_MANAGE) };
}

export function partnerOperationKey(actor: PartnerActor, operationId: string) {
  return requestFingerprint([actor.workspaceId, actor.audience, actor.userId, operationId]);
}
export function partnerIntent(actor: PartnerActor, id: string, input: PartnerCommand) {
  const { tenantId, workspaceId, audience, userId } = actor;
  return { tenantId, workspaceId, audience, userId, id, input };
}
export function partnerSummary(record: PartnerRecord): PartnerAgreementSummary {
  const { id, revision, status, agreementNo, operatorId, partnerName, ownerName, locationId, itemGroupId, startAt, endAt,
    plannedQuantity, receivedQuantity, returnedQuantity, recalledAt } = record;
  return { id, revision, status, agreementNo, operatorId, partnerName, ownerName, locationId, itemGroupId, startAt, endAt,
    plannedQuantity, receivedQuantity, returnedQuantity, recalledAt };
}

export interface AgreementRow extends PartnerScope {
  id: string; operatorId: string; agreementNo: string; locationId: string; itemGroupId: string; createdBy: string;
  revision: number; status: string; endsAt: Date; body: PartnerRecord; fingerprint: string;
}
function digest({ tenantId, workspaceId }: PartnerScope, body: PartnerRecord) {
  return requestFingerprint({ tenantId, workspaceId, body });
}
export function decodePartner(scope: PartnerScope, row: AgreementRow) {
  const record = row.body;
  if (row.tenantId !== scope.tenantId || row.workspaceId !== scope.workspaceId || !record || row.fingerprint !== digest(scope, record)
    || row.id !== record.id || row.revision !== record.revision || row.status !== record.status || row.createdBy !== record.createdBy
    || row.operatorId !== record.operatorId || row.agreementNo !== record.agreementNo || row.locationId !== record.locationId
    || row.itemGroupId !== record.itemGroupId || row.endsAt.getTime() !== Date.parse(record.endAt)
    || !partnerTermsSchema.safeParse(record.terms).success || record.terms.operatorId !== record.operatorId
    || record.terms.agreementNo !== record.agreementNo || record.terms.locationId !== record.locationId
    || record.terms.itemGroupId !== record.itemGroupId || record.terms.ownerName !== record.ownerName
    || record.terms.startAt !== record.startAt || record.terms.endAt !== record.endAt || record.plannedQuantity !== record.terms.plannedQuantity
    || record.receivedQuantity !== record.receipts.reduce((sum, row) => sum + row.quantity, 0)
    || record.returnedQuantity !== record.receipts.flatMap(row => row.returns).reduce((sum, row) => sum + row.quantity, 0)
    || record.receipts.some(receipt => receipt.quantity !== receipt.receiptReferences.reduce((n, ref) => n + ref.quantity, 0)
      || receipt.quantity < receipt.returns.reduce((n, item) => n + item.quantity, 0))) throw invalidPartner();
  return record;
}
export async function readPartner(tx: PartnerTx, actor: PartnerActor, id: string, lock: boolean) {
  const [row] = await tx.$queryRaw<AgreementRow[]>(sql`SELECT * FROM rental_partner_agreements
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`);
  if (!row) return null;
  const record = decodePartner(actor, row);
  actor.visible(record.terms, record.createdBy);
  return record;
}

type StoredEvent = { id: string; agreementId: string; revision: number; actorId: string; action: PartnerAction; recordedAt: Date;
  operationKey: string; requestHash: string; fingerprint: string; body: { input: PartnerCommand; audience: string };
  targetId: string | null; kind: string | null;
  paymentLine: string | null; exitId: string | null; response: PartnerOperation | null; receiptHash: string | null };
export async function partnerHistory(tx: PartnerTx, actor: PartnerActor, record: PartnerRecord) {
  return (await partnerHistories(tx, actor, [record])).get(record.id)!;
}

/** 经营批读与协议详情共用原事件、接收索引和正式收据核验。 */
export async function partnerHistories(tx: PartnerTx, actor: PartnerActor, records: PartnerRecord[]) {
  const { tenantId, workspaceId } = actor;
  const grouped = new Map<string, StoredEvent[]>(records.map(record => [record.id, []]));
  const result = new Map<string, ReturnType<typeof verifiedHistory>>();
  if (!records.length) return result;
  if (grouped.size !== records.length) throw invalidPartner();
  const events = await tx.$queryRaw<StoredEvent[]>(sql`SELECT e.*, i.response, i."requestHash" AS "receiptHash", r."targetId", r.kind
    FROM rental_partner_events e LEFT JOIN rental_order_idempotency_records i ON i."tenantId"=e."tenantId"
      AND i."workspaceId"=e."workspaceId" AND i.action=${partnerNamespace} AND i."idempotencyKey"=e."operationKey"
      AND i.status='succeeded' AND i."orderId" IS NULL
    LEFT JOIN rental_partner_receipts r ON r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId" AND r."receiptId"=e.id
      AND r."agreementId"=e."agreementId" AND r.revision=e.revision
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId}
      AND e."agreementId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...grouped.keys()])} AS JSONB)))
    ORDER BY e."agreementId", e.revision`);
  for (const event of events) grouped.get(event.agreementId)!.push(event);
  for (const record of records) result.set(record.id, verifiedHistory(actor, record, grouped.get(record.id)!));
  actor.current();
  return result;
}

function verifiedHistory(actor: PartnerActor, record: PartnerRecord, events: StoredEvent[]) {
  const { tenantId, workspaceId } = actor;
  if (events.length !== record.revision || events.at(-1)?.fingerprint !== digest(actor, record)) throw invalidPartner();
  const receipts = new Map(record.receipts.map(row => [row.id, row]));
  let terms: PartnerTerms | undefined, termsRevision = 0;
  let activatedAt: string | null = null, terminatedAt: string | null = null;
  const versions: PartnerAgreement["versions"] = [];
  const timeline = events.map((row, index) => {
    const { input, audience } = row.body;
    const { action, revision, actorId, response } = row;
    const recordedAt = row.recordedAt.toISOString();
    if (revision !== index + 1 || !partnerCommand.safeParse(input).success || action !== input.action
      || input.expectedRevision !== index || row.receiptHash !== row.requestHash || index > 0 && row.recordedAt < events[index - 1].recordedAt
      || (row.targetId !== null) !== (input.action === "receive")
      || row.operationKey !== requestFingerprint([workspaceId, audience, actorId, input.operationId])
      || row.requestHash !== requestFingerprint({ tenantId, workspaceId, audience, userId: actorId, id: record.id, input })
      || row.paymentLine !== ("reference" in input ? input.reference : null) || row.exitId !== ("exitId" in input ? input.exitId : null)
      || !isDeepStrictEqual(response, { status: "committed", operationId: input.operationId, id: record.id,
        action, revision, eventId: row.id, recordedAt })) throw invalidPartner();
    if (input.action === "draft") {
      if (activatedAt || terminatedAt) throw invalidPartner();
      terms = input.terms;
      termsRevision = revision;
    } else if (input.action === "activate" || input.action === "extend") {
      if (!terms || terminatedAt || (input.action === "activate") === !!activatedAt) throw invalidPartner();
      if (input.action === "activate") activatedAt = recordedAt;
      else terms = { ...terms, endAt: input.endAt, qualification: input.qualification, qualifiedUntil: input.qualifiedUntil };
      termsRevision = revision;
      actor.visible(terms, record.createdBy);
      if (actor.seeTerms) versions.push({ revision, action: input.action, recordedAt, terms,
        counterpartyConfirmation: input.counterpartyConfirmation, evidenceReference: input.evidenceReference });
    } else if (input.action === "terminate") {
      if (terminatedAt) throw invalidPartner();
      terminatedAt = input.effectiveAt;
    } else if (input.action === "receive") {
      const receipt = receipts.get(row.id);
      if (!receipt || !activatedAt || terminatedAt || receipt.recordedAt !== recordedAt || input.target.kind !== row.kind || input.target.id !== row.targetId
        || !isDeepStrictEqual(input.target, receipt.target) || input.quantity !== receipt.quantity
        || Date.parse(input.receivedAt) !== Date.parse(receipt.receivedAt) || input.replacesReceiptId !== receipt.replacesReceiptId
        || !isDeepStrictEqual([...input.claimIds].sort(), receipt.receiptReferences.map(ref => ref.claimId).sort())) throw invalidPartner();
      receipts.delete(row.id);
    }
    return { revision, action, recordedAt, recordedBy: actorId, reason: input.reason, evidenceReference: input.evidenceReference,
      eventId: row.id, operationId: input.operationId, input };
  });
  if (receipts.size || termsRevision !== record.termsRevision || !isDeepStrictEqual(terms, record.terms)
    || activatedAt !== record.activatedAt || record.status !== (terminatedAt ? "terminated" : activatedAt ? "active" : "draft"))
    throw invalidPartner();
  verifyPartnerFinance(record, events);
  return { timeline, versions, terminatedAt };
}

/** 结算确认、原账户和每笔核款均有独立操作号。不能只凭最新投影的已付总数支撑经营现金。 */
function verifyPartnerFinance(record: PartnerRecord, events: StoredEvent[]) {
  const byId = new Map(events.map(event => [event.id, event]));
  const confirmations = new Map<string, StoredEvent>();
  let accountCount = 0, paymentCount = 0, billCount = 0;
  for (const event of events) {
    const { input } = event.body;
    if (input.action === "account") {
      const account = record.accounts[accountCount++];
      if (!account || account.revision !== event.revision || account.accountReference !== input.accountReference
        || account.accountLastFour !== input.accountLastFour || account.beneficiary !== input.beneficiary
        || account.verifiedAt !== input.verifiedAt || account.evidenceReference !== input.evidenceReference) throw invalidPartner();
    }
    if (input.action === "confirm") {
      if (confirmations.has(input.settlementId)) throw invalidPartner();
      confirmations.set(input.settlementId, event);
    }
    if (input.action === "reconcile") billCount++;
    if (input.action === "pay" || input.action === "reverse_payment") paymentCount++;
  }
  if (record.accounts.length !== accountCount || record.settlements.length !== billCount) throw invalidPartner();
  const confirmed = new Map<string, number>();
  for (const bill of record.settlements) {
    const first = byId.get(bill.id), original = first?.body.input;
    if (!first || original?.action !== "reconcile" || original.month !== bill.month || original.previewToken !== bill.previewToken
      || bill.termsRevision >= first.revision || bill.currency !== record.terms.currency
      || !["activate", "extend"].includes(events[bill.termsRevision - 1]?.action)) throw invalidPartner();
    byId.delete(bill.id);
    const confirmation = confirmations.get(bill.id);
    if (!confirmation) {
      if (bill.status === "confirmed" || bill.confirmedAt || bill.paymentStatus || bill.payments.length
        || bill.lines.some(line => line.confirmed)) throw invalidPartner();
      continue;
    }
    confirmations.delete(bill.id);
    if (bill.status !== "confirmed" || confirmation.revision <= first.revision || bill.confirmedAt !== confirmation.recordedAt.toISOString())
      throw invalidPartner();
    const payable = new Map<string, number>();
    for (const line of bill.lines) if (line.confirmed) {
      const key = JSON.stringify([bill.month, line.receiptId]);
      if (line.difference === null || line.payable === null || line.gaps.length || payable.has(line.id)
        || line.previouslyConfirmed !== (confirmed.get(key) ?? 0) || sumMoney([line.previouslyConfirmed, line.difference]) !== line.payable)
        throw invalidPartner();
      confirmed.set(key, line.payable);
      payable.set(line.id, line.difference);
    }
    const due = sumMoney(payable.values());
    const paid = bill.payments.length ? sumMoney(bill.payments.map(row => row.action === "pay" ? row.amount : -row.amount)) : null;
    if (!payable.size || bill.difference !== due || bill.paid !== paid || bill.paymentStatus !== paymentState(due, paid)
      || bill.outstanding !== sumMoney([due, -(paid ?? 0)])) throw invalidPartner();
    const account = record.accounts.find(row => row.revision === bill.accountRevision);
    const remaining = new Map<string, Map<string, number>>();
    for (const payment of bill.payments) {
      const event = byId.get(payment.id), input = event?.body.input;
      if (!event || !input || input.action !== "pay" && input.action !== "reverse_payment" || input.action !== payment.action
        || input.settlementId !== bill.id || event.revision <= confirmation.revision || input.reference !== payment.reference
        || !account || account.revision >= event.revision || account.revision !== payment.accountRevision
        || payment.beneficiary !== account.beneficiary || input.evidenceReference !== payment.evidenceReference
        || input.amount !== payment.amount || input.currency !== bill.currency || payment.currency !== bill.currency
        || event.recordedAt.toISOString() !== payment.recordedAt || Date.parse(input.occurredAt) !== Date.parse(payment.occurredAt)
        || Date.parse(payment.occurredAt) > event.recordedAt.getTime() || Date.parse(payment.occurredAt) < confirmation.recordedAt.getTime()
        || input.allocations && !isDeepStrictEqual(input.allocations, payment.allocations)
        || sumMoney(payment.allocations.map(row => row.amount)) !== payment.amount) throw invalidPartner();
      if (input.action === "pay") {
        if (payment.paymentId || input.channel !== payment.channel || input.accountRevision !== account.revision
          || input.beneficiary !== account.beneficiary) throw invalidPartner();
        remaining.set(payment.id, new Map());
      } else if (payment.paymentId !== input.paymentId) throw invalidPartner();
      const shares = remaining.get(payment.paymentId ?? payment.id);
      if (!shares) throw invalidPartner();
      for (const { lineId, amount } of payment.allocations) {
        if (!(amount > 0) || (payable.get(lineId) ?? 0) <= 0) throw invalidPartner();
        const next = sumMoney([shares.get(lineId) ?? 0, payment.paymentId ? -amount : amount]);
        if (next < 0) throw invalidPartner();
        shares.set(lineId, next);
      }
      byId.delete(payment.id);
      paymentCount--;
    }
  }
  if (confirmations.size || paymentCount) throw invalidPartner();
}

export async function persistPartner(tx: PartnerTx, actor: PartnerActor, record: PartnerRecord, input: PartnerCommand,
  eventId: string, at: Date): Promise<PartnerSuccess> {
  const { tenantId, workspaceId, userId, audience } = actor;
  const { id, agreementNo, operatorId, locationId, itemGroupId, createdBy, revision, status, endAt } = record;
  const fingerprint = digest(actor, record), body = JSON.stringify(record);
  const count = revision === 1 ? await tx.$executeRaw(sql`INSERT INTO rental_partner_agreements
    ("tenantId","workspaceId",id,"operatorId","agreementNo","locationId","itemGroupId","createdBy",revision,status,"endsAt",body,fingerprint)
    VALUES (${tenantId},${workspaceId},${id},${operatorId},${agreementNo},${locationId},${itemGroupId},${createdBy},${revision},${status},
      ${new Date(endAt)},CAST(${body} AS JSONB),${fingerprint}) ON CONFLICT DO NOTHING`)
    : await tx.$executeRaw(sql`UPDATE rental_partner_agreements SET revision=${revision}, status=${status}, "endsAt"=${new Date(endAt)},
      body=CAST(${body} AS JSONB),fingerprint=${fingerprint} WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND id=${id} AND revision=${input.expectedRevision} AND "operatorId"=${operatorId} AND "agreementNo"=${agreementNo}
      AND "itemGroupId"=${itemGroupId} AND "locationId"=${locationId}`);
  if (count !== 1) throw partnerConflict();
  const { action, operationId } = input;
  if (await tx.$executeRaw(sql`INSERT INTO rental_partner_events ("tenantId","workspaceId",id,"agreementId",revision,"actorId",action,
    "operationKey","recordedAt","requestHash",fingerprint,"paymentLine","exitId",body) VALUES
    (${tenantId},${workspaceId},${eventId},${id},${revision},${userId},${action},${partnerOperationKey(actor, operationId)},${at},
     ${requestFingerprint(partnerIntent(actor, id, input))},${fingerprint},${"reference" in input ? input.reference : null},
     ${"exitId" in input ? input.exitId : null},CAST(${JSON.stringify({ input, audience })} AS JSONB)) ON CONFLICT DO NOTHING`) !== 1)
    throw new ConflictException("原操作、交接或付款凭据已关联，请按原号核对");
  if (input.action === "receive" && await tx.$executeRaw(sql`INSERT INTO rental_partner_receipts
    ("tenantId","workspaceId","agreementId",revision,kind,"targetId","receiptId") VALUES
    (${tenantId},${workspaceId},${id},${revision},${input.target.kind},${input.target.id},${eventId}) ON CONFLICT DO NOTHING`) !== 1)
    throw new ConflictException("该实物已有来源关系，请核对原接收");
  return { status: "committed", operationId, id, action, revision, eventId, recordedAt: at.toISOString() };
}
