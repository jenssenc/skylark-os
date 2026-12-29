/** 退出与原取得行通过单件登记或批次根份额双向核对。只读已核权的原接收，不据标签或金额推算份额。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { AssetExitOrigin, AssetExitRecord } from "./asset-exit";
import { AssetAcquisitionSchema } from "./asset-acquisitions";
import { exitInvalid } from "./asset-exit-policy";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetAcquisitionRepository } from "./postgres-asset-acquisitions";
import type { AssetExitSubject } from "./postgres-asset-exit-facts";
import { checkCustody } from "./postgres-purchase-handover";
import { requestFingerprint } from "./postgres-idempotency";

export async function readExitClaim<Tx extends RentalCoreFactTransaction>(tx: Tx, acquisitions: RentalAssetAcquisitionRepository<Tx>,
  tenantId: string, workspaceId: string, claimId: string, observedAt: string) {
  const document = await acquisitions.receiptCostDocument(tx, tenantId, claimId, false);
  const { record, claim } = document;
  if (record.workspaceId !== workspaceId || record.tenantId !== tenantId || record.status !== "confirmed" || claim.id !== claimId)
    throw exitInvalid();
  const at = Date.parse(observedAt);
  if (Date.parse(claim.recordedAt) > at || claim.voidedAt && Date.parse(claim.voidedAt) <= at) return null;
  const revisions = await tx.$queryRaw<Array<{ revision: number }>>(sql`SELECT revision FROM rental_asset_acquisition_events
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "acquisitionId"=${record.id}
      AND body->>'action'='link' AND body#>>'{after,links,-1,id}'=${claimId} LIMIT 2`);
  if (revisions.length !== 1) throw exitInvalid();
  const { revision } = revisions[0];
  const { action, before, after, operationId, reason } = await document.revisionEvent(revision);
  const line = after.fields.lines.find(item => item.id === claim.lineId);
  const actorId = claim.recordedBy, id = record.id;
  const original = { ...claim, status: "active", voidedAt: null, voidedBy: null };
  if (!line || action !== "link" || !before || !AssetAcquisitionSchema.safeParse(before).success
    || before.tenantId !== tenantId || before.workspaceId !== workspaceId || before.id !== id || before.revision !== revision - 1
    || before.status !== "confirmed" || after.status !== "confirmed" || after.updatedBy !== actorId || after.updatedAt !== claim.recordedAt
    || before.confirmedAt !== record.confirmedAt || after.confirmedAt !== record.confirmedAt
    || before.confirmedBy !== record.confirmedBy || after.confirmedBy !== record.confirmedBy
    || !isDeepStrictEqual(before.fields, after.fields) || !isDeepStrictEqual(after.links, [...before.links, original])) throw exitInvalid();
  const input = { operationId, expectedRevision: revision - 1, confirmed: true, reason, lineId: line.id,
    sourceType: claim.source.type, sourceId: claim.source.id, quantity: claim.quantity };
  const result = { tenantId, workspaceId, actorId, id, receipt: { status: "committed", operationId, action, id, revision } };
  const receipts = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_order_idempotency_records
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND action='asset_acquisition.link' AND status='succeeded'
      AND "orderId" IS NULL AND "idempotencyKey"=${requestFingerprint([workspaceId, actorId, operationId])}
      AND "requestHash"=${requestFingerprint({ tenantId, workspaceId, actorId, id, action, input })}
      AND response=CAST(${JSON.stringify(result)} AS JSONB)`);
  if (receipts.length !== 1) throw exitInvalid();
  await acquisitions.verifyCostReceipt(tx, after, claim, false);
  await document.assertCurrent();
  return { claim, id, revision, line, assertRevisionVisible: document.assertRevisionVisible };
}

type Claim = NonNullable<Awaited<ReturnType<typeof readExitClaim>>>;
export function exitClaimFilter(origin: Claim) {
  const { claim } = origin;
  if (claim.source.type === "asset_onboarding") return sql`e.kind='asset' AND e."targetId"=${claim.source.assetId}`;
  return sql`e.kind='lot' AND EXISTS (SELECT 1 FROM rental_operating_lot_portions p
    JOIN rental_operating_lot_roots r ON r.id=p."rootId" AND r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
    WHERE p."tenantId"=e."tenantId" AND p."workspaceId"=e."workspaceId" AND p."lotId"=e."targetId"
      AND r."acquisitionId"=${origin.id} AND r."claimId"=${claim.id})`;
}

export async function exitOrigins<Tx extends RentalCoreFactTransaction>(tx: Tx, acquisitions: RentalAssetAcquisitionRepository<Tx>,
  record: AssetExitRecord, subject: AssetExitSubject, observedAt: string, locations: readonly string[] | undefined, required?: Claim) {
  const { tenantId, workspaceId, fields: { target }, disposition } = record;
  const origins: AssetExitOrigin[] = [];
  const portions = subject.portions ?? [];
  const claimIds = new Set(portions.map(part => part.source.claimId));
  if (target.kind === "asset" && subject.registrationId) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_asset_acquisition_claims
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "sourceType"='asset_onboarding'
        AND "sourceId"=${subject.registrationId} ORDER BY id`);
    for (const row of rows) claimIds.add(row.id);
  }
  if (required && !claimIds.has(required.claim.id)) throw new NotFoundException("退出单未关联该接收份额");
  for (const claimId of required ? [required.claim.id] : claimIds) {
    try {
      const origin = required ?? await readExitClaim(tx, acquisitions, tenantId, workspaceId, claimId, observedAt);
      if (!origin) continue;
      const { claim, line, id, revision } = origin;
      let quantity = 0;
      if (target.kind === "asset") {
        if (claim.source.assetId !== target.id || claim.source.id !== subject.registrationId || claim.quantity !== 1
          || origins.length) throw exitInvalid();
        if (disposition && Date.parse(claim.recordedAt) <= Date.parse(disposition.handedOverAt))
          await checkCustody(tx, origin, record, locations);
        quantity = 1;
      } else {
        for (const portion of portions.filter(part => part.source.claimId === claim.id)) {
          const source = portion.source;
          if (source.acquisitionId !== id || source.lineId !== line.id || source.receiptId !== claim.source.id
            || source.receiptOperationId !== claim.source.operationId || source.receiptRecordedAt !== claim.source.recordedAt
            || source.claimQuantity !== claim.quantity || source.receivedQuantity !== claim.source.quantity
            || source.locationId !== line.locationId || source.itemGroupId !== line.itemGroupId || revision > source.acquisitionRevision)
            throw exitInvalid();
          await origin.assertRevisionVisible(source.acquisitionRevision);
          quantity += portion.quantity;
        }
      }
      if (!quantity || quantity > claim.quantity || record.source.itemGroupId !== line.itemGroupId) throw exitInvalid();
      // 部分合批没有逐根出库依据。只能显示来源构成，绝不能把整笔处置款或交接量复制给每个来源。
      const attributable = disposition && Date.parse(claim.recordedAt) <= Date.parse(disposition.handedOverAt);
      const disposedQuantity = !attributable ? null : quantity === record.source.quantity ? disposition.quantity
        : disposition.quantity === record.source.quantity ? quantity : null;
      origins.push({ acquisitionId: id, acquisitionRevision: revision, lineId: line.id, claimId,
        receiptType: claim.source.type, receiptId: claim.source.id, locationId: line.locationId,
        linkedAt: claim.recordedAt, quantityInTarget: quantity, disposedQuantity });
    } catch (error) {
      if (!required && (error instanceof ForbiddenException || error instanceof NotFoundException)) return null;
      throw error;
    }
  }
  return origins;
}
