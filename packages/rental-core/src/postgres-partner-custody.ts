/** ALC 在原租户和空间锁内校验已确认的合作关系。只给调用方准入结论，避免向仓库披露协议、账户或结算。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { AssetAcquisition } from "./asset-acquisitions";
import type { AssetExitRecord } from "./asset-exit";
import type { RentalAssetOperatingProfile } from "./asset-operating-profile";
import { decodePartner, invalidPartner, partnerNamespace, type AgreementRow, type PartnerScope, type PartnerTx } from "./postgres-partner-storage";

type Read = Pick<PartnerTx, "$queryRaw">;

export async function retainPartnerLots(tx: Read, scope: PartnerScope, ids: string[]) {
  const linked = await tx.$queryRaw<{ receiptId: string }[]>(sql`SELECT "receiptId" FROM rental_partner_receipts
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND kind='lot'
      AND "targetId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB))) LIMIT 1`);
  if (linked.length) throw new ConflictException("原经营批次已有合作接收，不能把出租与结算权限平移至拆并后的批次");
}

export async function retainPartnerProfile(tx: Read, before: RentalAssetOperatingProfile, after: RentalAssetOperatingProfile) {
  if (before.ownerKind === after.ownerKind && before.ownerName === after.ownerName && before.source === after.source
    && before.sourceReference === after.sourceReference && before.currency === after.currency
    && Date.parse(before.effectiveFrom) === Date.parse(after.effectiveFrom)) return;
  const linked = await tx.$queryRaw<{ receiptId: string }[]>(sql`SELECT "receiptId" FROM rental_partner_receipts
    WHERE "tenantId"=${before.tenantId} AND "workspaceId"=${before.workspaceId} AND kind='asset' AND "targetId"=${before.assetId}`);
  if (linked.length) throw new ConflictException("已接收合作实物的权属、币种与来源须保留原依据，不能直接改写");
}

/** 原库存接收只索引一次。纠正无关备注或另一行不应被同单的合作关系阻断。 */
export async function retainPartnerClaims(tx: Read, before: AssetAcquisition, after: AssetAcquisition) {
  const changed = before.links.filter(link => {
    if (link.status !== "active" || !link.source.assetId) return false;
    const next = after.links.find(row => row.id === link.id);
    return !next || next.status !== "active" || next.lineId !== link.lineId || next.quantity !== link.quantity
      || before.fields.source !== after.fields.source || before.fields.sourceReference !== after.fields.sourceReference
      || before.fields.currency !== after.fields.currency || before.fields.supplierName !== after.fields.supplierName;
  });
  if (!changed.length) return;
  const linked = await tx.$queryRaw<{ receiptId: string }[]>(sql`SELECT r."receiptId" FROM rental_partner_receipts r
    JOIN rental_partner_events e ON e."tenantId"=r."tenantId" AND e."workspaceId"=r."workspaceId" AND e.id=r."receiptId"
    WHERE r."tenantId"=${before.tenantId} AND r."workspaceId"=${before.workspaceId} AND r.kind='asset'
      AND r."targetId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(changed.map(row => row.source.assetId))} AS JSONB)))
      AND e.body#>'{input,claimIds}' ?| ARRAY(SELECT jsonb_array_elements_text(CAST(${JSON.stringify(changed.map(row => row.id))} AS JSONB))) LIMIT 1`);
  if (linked.length) throw new ConflictException("原接收已用于合作经营，不能撤销或转移该来源份额");
}

/** 到期或召回仍可按原签收人交回，其他处置必须同时具备原批准、协议授权及有效期间。 */
export async function partnerExitPermitted(tx: Read, exit: AssetExitRecord, at: string) {
  const { tenantId, workspaceId, fields: { target, type, recipient } } = exit;
  const [row] = await tx.$queryRaw<Array<AgreementRow & { receiptId: string; verified: boolean }>>(sql`
    SELECT a.*,r."receiptId",i.id IS NOT NULL AS verified FROM rental_partner_receipts r
    JOIN rental_partner_agreements a ON a."tenantId"=r."tenantId" AND a."workspaceId"=r."workspaceId" AND a.id=r."agreementId"
    LEFT JOIN rental_partner_events e ON e."tenantId"=a."tenantId" AND e."workspaceId"=a."workspaceId"
      AND e."agreementId"=a.id AND e.revision=a.revision AND e.fingerprint=a.fingerprint
    LEFT JOIN rental_order_idempotency_records i ON i."tenantId"=e."tenantId" AND i."workspaceId"=e."workspaceId"
      AND i.action=${partnerNamespace} AND i."idempotencyKey"=e."operationKey" AND i.status='succeeded'
      AND i."requestHash"=e."requestHash" AND i.response->>'eventId'=e.id
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.kind=${target.kind} AND r."targetId"=${target.id}`);
  if (!row) return true;
  const agreement = decodePartner(exit, row);
  const receipt = agreement.receipts.find(item => item.id === row.receiptId);
  if (!row.verified || !receipt || receipt.target.id !== target.id || receipt.target.kind !== target.kind) throw invalidPartner();
  const { terms } = agreement;
  const time = Date.parse(at);
  if (agreement.status !== "active" || !terms.exitTypes.includes(type) || terms.ownerName !== exit.source.ownerName
    || terms.itemGroupId !== exit.source.itemGroupId || target.locationId !== terms.locationId
    || !exit.source.acquisitionSources.includes(terms.source) || time < Date.parse(receipt.receivedAt)) return false;
  if (type === "return_to_owner") return recipient === terms.ownerName;
  return !!receipt.acceptedAt && time >= Math.max(Date.parse(terms.startAt), Date.parse(receipt.acceptedAt))
    && Math.max(time, Date.now()) < Math.min(Date.parse(terms.endAt), Date.parse(agreement.recalledAt ?? terms.endAt),
      Date.parse(receipt.recalledAt ?? terms.endAt));
}
