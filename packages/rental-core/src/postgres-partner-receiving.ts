/** PART 只确认协议与已核接收/退出原件的关系。部分到货按实际登记件或经营批次逐笔挂接。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetAcquisitionRepository } from "./postgres-asset-acquisitions";
import type { RentalOperatingLotRepository } from "./postgres-operating-lots";
import type { RentalAssetOperatingProfileRepository } from "./postgres-asset-operating-profile";
import { readExitClaim } from "./postgres-asset-exit-origins";
import { ASSET_EXIT_READ_CODES } from "./asset-exit";
import { readPhysicalExitHandovers } from "./postgres-asset-exit-storage";
import { exitHandoverTotals } from "./postgres-asset-exit-facts";
import { readAssetTransfers } from "./postgres-asset-transfer-read";
import { readAssetControls } from "./postgres-asset-control-read";
import type { ActiveReservationRow } from "./postgres-core-facts";
import type { PartnerAgreement, PartnerHandover, PartnerInput, PartnerReceipt, PartnerTerms } from "./partner-assets";
import { invalidPartner, partnerConflict, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";

export interface PartnerSources<Tx extends RentalCoreFactTransaction> {
  acquisitions: RentalAssetAcquisitionRepository<Tx>;
  lots: RentalOperatingLotRepository<Tx>;
  profiles: RentalAssetOperatingProfileRepository<Tx>;
  reservations(tenantId: string, tx: Tx): Promise<ActiveReservationRow[]>;
}
export async function partnerIdentity(tx: RentalCoreFactTransaction, actor: PartnerActor, terms: PartnerTerms) {
  actor.visible(terms, actor.userId);
  if (!actor.has("rental-os:station:view") || !actor.has("rental-core:catalog:view") && !actor.has("rental-core:catalog:manage"))
    throw new ForbiddenException("合作协议需要原履约主体、地点与型号读取权限");
  const { tenantId, workspaceId } = actor;
  const [operator] = await tx.$queryRaw<{ name: string }[]>(sql`SELECT o.name FROM rental_fulfillment_operators o
    JOIN rental_item_groups g ON g."tenantId"=o."tenantId" AND g."workspaceId"=o."workspaceId"
      AND g.id=${terms.itemGroupId} AND g.status='enabled' AND g."inventoryMode" IN ('serialized','quantity')
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${terms.operatorId}
      AND o.type='partner' AND o.status='enabled' FOR SHARE OF o,g`);
  const places = new Set([terms.locationId, ...terms.returnLocationIds]);
  const locations = await tx.rentalFulfillmentLocation.findMany({ where: { tenantId, workspaceId, status: "enabled",
    id: { in: [...places] } }, select: { id: true } });
  if (!operator?.name || locations.length !== places.size) throw new ConflictException("原合作主体、经营地点或实物型号不可用");
  return operator.name;
}

export function partnerReceipt(record: PartnerRecord, receiptId: string) {
  const receipt = record.receipts.find(row => row.id === receiptId);
  if (!receipt) throw new NotFoundException("协议内未找到原接收");
  return receipt;
}
export function releasedQuantity(handovers: readonly PartnerHandover[]) {
  return handovers.reduce((total, row) => total + (row.awaitingAcknowledgement ? 0 : row.quantity), 0);
}

/** 已交回但尚未核签的数量同样已从库存扣除，不再出租；释放协议接收额度还须合作方签收。 */
async function partnerHandovers(tx: RentalCoreFactTransaction, actor: PartnerActor, record: PartnerRecord) {
  const handovers: PartnerHandover[] = [];
  const { tenantId, workspaceId, own, locations, userId } = actor;
  for (const kind of ["asset", "lot"] as const) {
    const receipts = record.receipts.filter(row => row.target.kind === kind);
    if (!receipts.length) continue;
    const ids = receipts.map(row => row.target.id);
    if (!ASSET_EXIT_READ_CODES.some(actor.has)) {
      const totals = await exitHandoverTotals(tx, tenantId, workspaceId, kind, ids);
      if (totals.size || receipts.some(row => row.returns.length)) throw new ForbiddenException("合作交接需要原退出单读取权限");
      continue;
    }
    const exits = await readPhysicalExitHandovers(tx, { tenantId, workspaceId, actor: userId, own, locations }, kind, ids);
    for (const receipt of receipts) {
      const linked = new Map(receipt.returns.map(row => [row.exitId, row]));
      if (linked.size !== receipt.returns.length) throw invalidPartner();
      for (const exit of exits.get(receipt.target.id)!) {
        const original = linked.get(exit.exitId);
        if (exit.ownerName !== record.ownerName || exit.locationId !== record.locationId || exit.originalQuantity !== receipt.quantity
          || !record.terms.exitTypes.includes(exit.type) || Date.parse(exit.handedOverAt) < Date.parse(receipt.receivedAt)
          || exit.type === "return_to_owner" && exit.recipient !== record.ownerName
          || original && (exit.type !== "return_to_owner" || original.exitRevision !== exit.revision || original.quantity !== exit.quantity
            || original.handedOverAt !== exit.handedOverAt || original.locationId !== exit.locationId)) throw invalidPartner();
        linked.delete(exit.exitId);
        handovers.push({ receiptId: receipt.id, exitId: exit.exitId, exitRevision: exit.revision, type: exit.type,
          quantity: exit.quantity, remainingQuantity: exit.remainingQuantity, handedOverAt: exit.handedOverAt,
          recordedAt: exit.recordedAt, locationId: exit.locationId, awaitingAcknowledgement: exit.type === "return_to_owner" && !original });
      }
      if (linked.size) throw invalidPartner();
    }
  }
  if (record.receivedQuantity - releasedQuantity(handovers) > record.plannedQuantity) throw invalidPartner();
  return handovers;
}

async function receiveSource<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>, actor: PartnerActor,
  record: PartnerRecord, target: PartnerReceipt["target"], quantity: number, claimIds: readonly string[], receivedAt: string, now: Date) {
  const { tenantId, workspaceId } = actor;
  const subject = target.kind === "asset" ? await reads.profiles.exitSource(tx, tenantId, target.id, true)
    : await reads.lots.exitSource(tx, tenantId, target.id, true);
  const { source } = subject;
  if (!subject.ownershipKnown || subject.ended || source.exitedQuantity || source.quantity !== quantity || source.ownerKind !== "external"
    || source.ownerName !== record.ownerName || source.target.locationId !== record.locationId || source.target.revision !== target.revision
    || source.currency !== record.terms.currency || source.itemGroupId !== record.itemGroupId || source.acquisitionSources.length !== 1
    || source.acquisitionSources[0] !== record.terms.source || Date.parse(receivedAt) > now.getTime()
    || Date.parse(receivedAt) >= Date.parse(record.endAt) || Date.parse(source.effectiveFrom) > now.getTime()) throw partnerConflict();
  if (target.kind === "asset" && (claimIds.length !== 1 || !subject.registrationId
    || (await readAssetTransfers(tx, tenantId, workspaceId, [target.id], true)).length))
    throw new ConflictException("单件尚未签收或缺少唯一原登记");
  const references: PartnerReceipt["receiptReferences"] = [];
  for (const claimId of [...claimIds].sort()) {
    const original = await readExitClaim(tx, reads.acquisitions, tenantId, workspaceId, claimId, now.toISOString());
    if (!original) throw new ConflictException("原取得凭证尚未接收或已取消关联");
    const { claim, basis, line } = original;
    const portions = subject.portions?.filter(row => row.source.claimId === claimId) ?? [];
    const units = target.kind === "asset" ? 1 : portions.reduce((total, row) => total + row.quantity, 0);
    if (basis.fields.supplierName !== record.partnerName || basis.fields.source !== record.terms.source
      || basis.fields.currency !== source.currency || line.itemGroupId !== source.itemGroupId || line.locationId !== record.locationId
      || claim.source.locationId !== record.locationId || claim.source.itemGroupId !== source.itemGroupId
      || Date.parse(claim.source.recordedAt) < Date.parse(receivedAt) || units <= 0 || units > claim.quantity
      || (target.kind === "asset" ? claim.source.assetId !== target.id || claim.source.id !== subject.registrationId
        : portions.some(row => row.source.receiptId !== claim.source.id || row.source.acquisitionId !== basis.id
          || row.source.lineId !== line.id || row.source.receiptOperationId !== claim.source.operationId)))
      throw new ConflictException("接收的合作方、地点、品项、数量或原来源不相符");
    references.push({ acquisitionId: basis.id, revision: basis.revision, lineId: line.id, claimId, receiptId: claim.source.id, quantity: units });
  }
  if (references.reduce((n, row) => n + row.quantity, 0) !== quantity) throw new ConflictException("原接收未覆盖全部批次份额");
  return references;
}

export async function partnerReceive<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>, actor: PartnerActor,
  record: PartnerRecord, input: PartnerInput<"receive" | "inspect">, eventId: string, now: Date, handovers: PartnerHandover[]) {
  if (record.status !== "active" || record.recalledAt || now.getTime() >= Date.parse(record.endAt)
    || await partnerIdentity(tx, actor, record.terms) !== record.partnerName) throw partnerConflict();
  if (input.action === "inspect") {
    const receipt = partnerReceipt(record, input.receiptId);
    if (receipt.acceptedAt || receipt.recalledAt || receipt.returns.length || Date.parse(input.inspectedAt) > now.getTime()
      || Date.parse(input.inspectedAt) < Date.parse(receipt.receivedAt)) throw partnerConflict();
    await receiveSource(tx, reads, actor, record, receipt.target, receipt.quantity, receipt.receiptReferences.map(row => row.claimId), receipt.receivedAt, now);
    receipt.acceptedAt = new Date(input.inspectedAt).toISOString();
    return;
  }
  const { target, quantity, receivedAt, claimIds, replacesReceiptId } = input;
  if (replacesReceiptId) {
    const prior = partnerReceipt(record, replacesReceiptId);
    const previous = handovers.filter(row => row.receiptId === prior.id);
    if (releasedQuantity(previous) !== prior.quantity || prior.quantity !== quantity
      || record.receipts.some(row => row.replacesReceiptId === prior.id) || previous.some(row => Date.parse(row.handedOverAt) > Date.parse(receivedAt)))
      throw new ConflictException("替换须有同量且完整的原交回，不能重复替换或覆盖原接收");
  }
  if (record.receivedQuantity - releasedQuantity(handovers) + quantity > record.plannedQuantity)
    throw new ConflictException("本次接收超过协议确认数量");
  const receiptReferences = await receiveSource(tx, reads, actor, record, target, quantity, claimIds, receivedAt, now);
  record.receivedQuantity += quantity;
  record.receipts.push({ id: eventId, target, quantity, receivedAt: new Date(receivedAt).toISOString(), recordedAt: now.toISOString(), receiptReferences,
    acceptedAt: input.condition === "accepted" ? now.toISOString() : null, recalledAt: null, replacesReceiptId, returns: [] });
}

export function partnerReturn(record: PartnerRecord, input: PartnerInput<"return">, handovers: PartnerHandover[]) {
  const receipt = partnerReceipt(record, input.receiptId);
  const exit = handovers.find(row => row.receiptId === receipt.id && row.exitId === input.exitId);
  if (!exit?.awaitingAcknowledgement || exit.quantity !== input.quantity || exit.exitRevision !== input.exitRevision)
    throw new ConflictException("退回须与原所有权人、实物处置、签收数量及交接修订一致");
  record.returnedQuantity += input.quantity;
  receipt.returns.push({ exitId: exit.exitId, exitRevision: input.exitRevision, quantity: input.quantity, handedOverAt: exit.handedOverAt,
    locationId: exit.locationId, condition: input.condition, evidenceReference: input.evidenceReference, attachmentReferences: input.attachmentReferences });
}

/** 只传当前主体可读的原件。冲突只报告类别，禁止把同池未分配预约指为已确定的单件占用。 */
export async function partnerEvidence<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>, actor: PartnerActor,
  record: PartnerRecord) {
  const { tenantId, workspaceId } = actor;
  const conflicts: PartnerAgreement["conflicts"] = [];
  if (!record.receipts.length) return { conflicts, handovers: [] as PartnerHandover[] };
  const claims = record.receipts.flatMap(receipt => receipt.receiptReferences);
  const docs = await reads.acquisitions.receiptCostDocuments(tx, tenantId, claims);
  await reads.acquisitions.verifyCostReceipts(tx, tenantId, [...docs.values()].map(row => row.claim));
  const single = record.receipts.filter(row => row.target.kind === "asset").map(row => row.target.id);
  const lots = record.receipts.filter(row => row.target.kind === "lot").map(row => row.target.id);
  const changes = new Set<string>();
  for (let i = 0; i < single.length; i += 100) {
    const batch = await reads.profiles.accountingSources(tx, tenantId, single.slice(i, i + 100));
    for (const [id, { member, profile }] of batch) if (member.locationId !== record.locationId || member.itemGroupId !== record.itemGroupId
      || profile.ownerKind !== "external" || profile.source !== record.terms.source || profile.ownerName !== record.ownerName) changes.add(id);
  }
  for (let i = 0; i < lots.length; i += 100) {
    const batch = await reads.lots.timeSources(tx, tenantId, lots.slice(i, i + 100));
    for (const row of batch) if (row.effectiveTo || row.locationId !== record.locationId || row.itemGroupId !== record.itemGroupId
      || row.owner.name !== record.ownerName) changes.add(row.id);
  }
  const handovers = await partnerHandovers(tx, actor, record);
  const completed = new Set(handovers.filter(row => !row.remainingQuantity).map(row => row.receiptId));
  const controls = new Set((await readAssetControls(tx, tenantId, workspaceId, single, true)).map(row => row.assetId));
  const transfers = new Set((await readAssetTransfers(tx, tenantId, workspaceId, single, true)).map(row => row.assetId));
  const reservations = (await reads.reservations(tenantId, tx)).filter(row => row.quantity > 0 && row.itemGroupId === record.itemGroupId
    && row.locationId === record.locationId && !row.source && Date.parse(row.endAt) > Date.now());
  const works = await tx.rentalWorkOrder.findMany({ where: { tenantId, workspaceId, status: { in: ["pending", "in_progress", "pending_review"] },
    OR: [{ assetId: { in: single } }, { assetId: null, locationId: record.locationId, itemGroupId: record.itemGroupId }] }, select: { assetId: true } });
  const open = new Set(works.map(row => row.assetId));
  const picked = new Set((await tx.rentalAllocation.findMany({ where: { order: { tenantId, workspaceId }, assetId: { in: single },
    status: "picked_up" }, select: { assetId: true } })).map(row => row.assetId));
  for (const receipt of record.receipts) {
    const { target, id: receiptId } = receipt;
    const add = (code: PartnerAgreement["conflicts"][number]["code"]) => conflicts.push({ receiptId, code });
    if (changes.has(target.id) || receipt.receiptReferences.some(ref => {
      const link = docs.get(ref.claimId);
      if (!link) throw invalidPartner();
      return link.claim.status !== "active" || link.claim.source.id !== ref.receiptId || link.record.id !== ref.acquisitionId
        || link.claim.lineId !== ref.lineId || link.claim.quantity < ref.quantity || link.record.fields.currency !== record.terms.currency
        || link.record.fields.source !== record.terms.source || link.record.fields.supplierName !== record.partnerName;
    })) add("source_changed");
    if (completed.has(receipt.id)) continue;
    if (target.kind === "asset" && transfers.has(target.id)) add("in_transit");
    if (target.kind === "asset" && controls.has(target.id)) add("control");
    if (target.kind === "asset" && picked.has(target.id)) add("in_use");
    if (open.has(target.kind === "asset" ? target.id : null)) add("work_order");
    if (reservations.some(row => target.kind === "lot" || !row.assetIds?.length || row.assetIds.includes(target.id))) add("reservation");
  }
  return { conflicts, handovers };
}
