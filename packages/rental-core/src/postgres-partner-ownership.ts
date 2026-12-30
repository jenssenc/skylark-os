/** 权属接续沿原退回签收和新取得或新协议。只登记双方已核的关系，不创建实物或结算。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { PartnerAgreement, PartnerCommand, PartnerHandover, PartnerOwnershipChange, PartnerReceipt } from "./partner-assets";
import { partnerReceiptReferences, type PartnerSources } from "./postgres-partner-receiving";
import { invalidPartner, partnerConflict, partnerHistory, readPartner, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";

type Timeline = Awaited<ReturnType<typeof partnerHistory>>["timeline"];
type Changes = NonNullable<PartnerAgreement["ownershipChanges"]>;

export function ownershipChanges(input: PartnerCommand) {
  return input.action === "return" || input.action === "terminate" ? input.ownershipChanges ?? [] : [];
}

/** 同一空间写锁内检查原交接和后继身份。已经承接整批的父批不能再把子批挂接给另一笔退回。 */
async function ensureUnused(tx: RentalCoreFactTransaction, actor: PartnerActor, changes: PartnerOwnershipChange[]) {
  const { tenantId, workspaceId } = actor;
  const prior = await tx.$queryRaw<{ id: string }[]>(sql`WITH RECURSIVE requested AS (
      SELECT item->>'exitId' AS exit_id, item#>>'{target,kind}' AS kind, item#>>'{target,id}' AS id
      FROM jsonb_array_elements(CAST(${JSON.stringify(changes)} AS jsonb)) item
    ), targets AS (
      SELECT kind,id FROM requested
      UNION
      SELECT 'lot', parent.id FROM targets t JOIN rental_operating_lots l ON t.kind='lot' AND l.id=t.id
        AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'parentIds') parent(id)
    )
    SELECT e.id FROM rental_partner_events e
      CROSS JOIN LATERAL jsonb_array_elements(e.body#>'{input,ownershipChanges}') item
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.action IN ('return','terminate')
      AND (item->>'exitId' IN (SELECT exit_id FROM requested)
        OR (item#>>'{target,kind}', item#>>'{target,id}') IN (SELECT kind,id FROM targets)) LIMIT 1`);
  if (prior.length) throw new ConflictException("原交回或后继实物已登记权属接续");
}

async function successorReceipt(tx: RentalCoreFactTransaction, actor: PartnerActor, record: PartnerRecord,
  change: PartnerOwnershipChange, writing: boolean) {
  const { basis, target } = change;
  if (basis.type === "purchase") return { acquisition: "purchased" as const, claims: basis.claims,
    ownerName: null, suppliers: [record.ownerName, record.partnerName] };
  const next = await readPartner(tx, actor, basis.agreementId, false);
  if (!next) throw new NotFoundException("后继协议不在当前范围");
  const history = await partnerHistory(tx, actor, next);
  const receipt = next.receipts.find(item => item.id === basis.receiptId);
  const revision = history.timeline[basis.agreementRevision - 1];
  if (next.id === record.id || !receipt || !revision || next.itemGroupId !== record.itemGroupId
    || next.operatorId === record.operatorId && next.ownerName === record.ownerName
    || receipt.target.id !== target.id || receipt.target.kind !== target.kind || receipt.target.revision !== target.revision
    || receipt.quantity !== change.quantity || Date.parse(receipt.receivedAt) < Date.parse(change.effectiveAt)
    || !receipt.acceptedAt || (history.accepted.get(receipt.id) ?? Infinity) > Date.parse(revision.recordedAt)
    || writing && (next.revision !== basis.agreementRevision || next.status !== "active")) throw partnerConflict();
  return { acquisition: next.terms.source, claims: receipt.receiptReferences, ownerName: next.ownerName, suppliers: [next.partnerName] };
}

function sameClaims(successor: Awaited<ReturnType<typeof successorReceipt>>, verified: PartnerReceipt["receiptReferences"]) {
  if (successor.acquisition === "purchased") {
    const claimed = new Map(successor.claims.map(ref => [ref.claimId, ref.revision]));
    return verified.every(row => claimed.get(row.claimId) === row.revision);
  }
  // 后继协议已冻结原接收。此后同一凭证的其他行可继续到货，须核原行、原份额及其历史修订。
  const received = new Map(successor.claims.map(ref => [ref.claimId, ref]));
  return verified.every(row => {
    const ref = received.get(row.claimId);
    return ref && ref.acquisitionId === row.acquisitionId && ref.lineId === row.lineId && ref.receiptId === row.receiptId
      && ref.quantity === row.quantity && ref.revision <= row.revision;
  });
}

export async function verifyNewPartnerOwnership<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>,
  actor: PartnerActor, record: PartnerRecord, input: PartnerCommand, handovers: PartnerHandover[], now: Date) {
  const changes = ownershipChanges(input);
  if (!changes.length) return;
  if (!actor.canManage) throw new ForbiddenException("权属接续需要合作协议管理权限");
  const exits = new Map(handovers.map(exit => [exit.exitId, exit]));
  for (const change of changes) {
    const exit = exits.get(change.exitId), { target, basis, quantity, effectiveAt } = change;
    const signedHere = input.action === "return" && input.exitId === change.exitId;
    if (!exit || exit.type !== "return_to_owner" || exit.awaitingAcknowledgement && !signedHere
      || exit.exitRevision !== change.exitRevision || exit.quantity !== quantity
      || Date.parse(effectiveAt) < Date.parse(exit.handedOverAt) || Date.parse(effectiveAt) > now.getTime())
      throw new ConflictException("权属接续须对应已核签收的原交接、数量及生效时点");
    const original = record.receipts.find(row => row.id === exit.receiptId);
    if (!original || original.target.kind !== target.kind || original.target.id === target.id) throw partnerConflict();
    const subject = target.kind === "asset" ? await reads.profiles.exitSource(tx, actor.tenantId, target.id, true)
      : await reads.lots.exitSource(tx, actor.tenantId, target.id, true);
    const { source } = subject;
    if (!subject.ownershipKnown || subject.ended || source.exitedQuantity || source.quantity !== quantity
      || source.target.revision !== target.revision || source.itemGroupId !== record.itemGroupId
      || Date.parse(source.effectiveFrom) < Date.parse(exit.handedOverAt) || Date.parse(source.effectiveFrom) > now.getTime())
      throw partnerConflict();
    const successor = await successorReceipt(tx, actor, record, change, true);
    const { acquisition, claims, ownerName, suppliers } = successor;
    if (source.acquisitionSources.length !== 1 || source.acquisitionSources[0] !== acquisition || source.ownerName !== ownerName
      || source.ownerKind !== (basis.type === "purchase" ? "tenant" : "external")) throw partnerConflict();
    const verified = await partnerReceiptReferences(tx, reads, actor, subject, acquisition, suppliers,
      claims.map(row => row.claimId), effectiveAt, now);
    if (!sameClaims(successor, verified)) throw new ConflictException("后继取得凭证修订已变化");
    if (basis.type === "transfer") await reads.acquisitions.receiptCostDocuments(tx, actor.tenantId, claims);
  }
  await ensureUnused(tx, actor, changes);
  actor.current();
}

/** 旧履约与结算仍归原协议。后继资料独立核权，不能借原签收回执穿透另一份协议。 */
export async function visiblePartnerOwnership<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>,
  actor: PartnerActor, record: PartnerRecord, timeline: Timeline): Promise<Changes | null> {
  if (!actor.canManage) return null;
  const changes = timeline.flatMap(({ input, revision, recordedAt }) => ownershipChanges(input).map(change =>
    ({ ...change, revision, recordedAt })));
  if (!changes.length) return changes;
  const returns = new Map(record.receipts.flatMap(receipt => receipt.returns.map(row => [row.exitId, row] as const)));
  try {
    for (let i = 0; i < changes.length; i += 100) {
      const group = changes.slice(i, i + 100);
      const assets: string[] = [], lots: string[] = [];
      const claims: Array<{ claimId: string; revision: number }> = [];
      for (const change of group) {
        const item = returns.get(change.exitId);
        if (!item || item.exitRevision !== change.exitRevision || item.quantity !== change.quantity
          || Date.parse(item.handedOverAt) > Date.parse(change.effectiveAt) || Date.parse(change.effectiveAt) > Date.parse(change.recordedAt))
          throw invalidPartner();
        returns.delete(change.exitId);
        (change.target.kind === "asset" ? assets : lots).push(change.target.id);
        const successor = await successorReceipt(tx, actor, record, change, false);
        claims.push(...successor.claims);
      }
      if (assets.length) await reads.profiles.accountingSources(tx, actor.tenantId, assets);
      if (lots.length) await reads.lots.timeSources(tx, actor.tenantId, lots);
      const docs = await reads.acquisitions.receiptCostDocuments(tx, actor.tenantId, claims);
      await reads.acquisitions.verifyCostReceipts(tx, actor.tenantId, [...docs.values()].map(row => row.claim));
    }
  } catch (error) {
    if (error instanceof ForbiddenException || error instanceof NotFoundException) return null;
    throw error;
  }
  actor.current();
  return changes;
}
