/** 新业务在原库存快照中只扣除未获准的合作供给，不创建占用。已在租、原退回和实际出库沿原事务办理。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalFulfillmentMode, RentalRuleConfig } from "./contracts";
import { bufferedRentalPeriod } from "./occupancy";
import { exitHandoverTotals } from "./postgres-asset-exit-facts";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement, type RentalIndustryEntitlement } from "./industry-entitlements";
import { decodePartner, invalidPartner, type AgreementRow, type PartnerScope } from "./postgres-partner-storage";
import { requestFingerprint } from "./postgres-idempotency";

export interface PartnerPool { locationId: string; itemGroupId: string }
export interface PartnerWindow {
  /** 已含原租用规则的取还缓冲。合作运输、回收、周转在此基础上再核一次。 */
  startAt: string; endAt: string; returnLocationId?: string; fulfillmentMode?: RentalFulfillmentMode;
}
export const partnerPoolKey = ({ locationId, itemGroupId }: PartnerPool) => JSON.stringify([locationId, itemGroupId]);
interface Member extends PartnerPool {
  id: string; kind: "asset" | "lot" | "unassigned"; source: string | null; owner: string | null; external: boolean;
  claimIds: string[] | null; supplier: string | null;
  revision: number | null; quantity: number; effectiveFrom: string | null; inTransit: boolean; receiptId: string | null;
  agreementId: string | null; owned: boolean; onHand: number | null;
}
export interface PartnerAvailability {
  blockedAssets: ReadonlySet<string>; withheld: ReadonlyMap<string, number>; evidence: ReadonlyMap<string, string>;
}

/** 仅过滤本次投影，保护同一库存快照上的其他候补日期。原预约继续按原峰值核算。 */
export function partnerInventory<A extends PartnerPool & { id?: string }, S extends PartnerPool & { onHandQuantity: number },
  T extends { assets: A[]; stocks: S[] }>(snapshot: T, admission: PartnerAvailability): T {
  if (!admission.blockedAssets.size && !admission.withheld.size) return snapshot;
  return { ...snapshot, assets: snapshot.assets.filter(row => {
    if (!row.id && admission.blockedAssets.size) throw invalidPartner();
    return !row.id || !admission.blockedAssets.has(row.id);
  }), stocks: snapshot.stocks.map(row => ({ ...row,
    onHandQuantity: Math.max(0, row.onHandQuantity - (admission.withheld.get(partnerPoolKey(row)) ?? 0)) })) };
}

/** 同池数量供给没有单件身份。只允许已证实的原批次余量，拆并和部分退回同用退出原件。 */
export async function readPartnerSupply<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: PartnerScope,
  pools: readonly PartnerPool[], entitlement: RentalIndustryEntitlement<Tx> | undefined, strict = false) {
  const { tenantId, workspaceId } = scope;
  const selected = new Map(pools.map(row => [partnerPoolKey(row), { locationId: row.locationId, itemGroupId: row.itemGroupId }]));
  if (!selected.size || selected.size > 10000) throw new ConflictException("供给核对范围无效");
  const rows = await tx.$queryRaw<Member[]>(sql`WITH pools AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(CAST(${JSON.stringify([...selected.values()])} AS jsonb)) p("locationId" text,"itemGroupId" text)
  ), members AS (
    SELECT a.id,'asset'::text AS kind,a."itemGroupId",a."locationId",p.revision,1 AS quantity,p.body->>'effectiveFrom' AS "effectiveFrom",
      p.body->>'source' AS source,p.body->>'ownerName' AS owner,NULL::integer AS "onHand",
      (p.body->>'ownerKind'='tenant' AND p.body->>'source'='purchased' AND p.body->>'assetId'=a.id
        AND (claim.n=0 OR claim.n=1 AND claim.source='purchased')) IS TRUE AS owned,
      (p.body->>'ownerKind'='external' OR p.body->>'source' IN ('entrusted','leased') OR claim.external) IS TRUE AS external,
      CASE WHEN claim.n=1 AND claim.source=p.body->>'source' AND p.body->>'ownerKind'='external'
        AND p.body->>'assetId'=a.id THEN ARRAY[claim.id] END AS "claimIds",claim.supplier,
      EXISTS (SELECT 1 FROM rental_asset_transfers x WHERE x."tenantId"=a."tenantId" AND x."workspaceId"=a."workspaceId"
        AND x."activeAssetId"=a.id) AS "inTransit"
    FROM pools s JOIN rental_assets a USING ("itemGroupId","locationId") LEFT JOIN rental_asset_operating_profiles p
      ON p."tenantId"=a."tenantId" AND p."workspaceId"=a."workspaceId" AND p."assetId"=a.id
    CROSS JOIN LATERAL (SELECT count(*) AS n, min(c.id) AS id, min(d.body#>>'{fields,supplierName}') AS supplier,
        min(d.body#>>'{fields,source}') FILTER (WHERE c.quantity=1 AND d.status='confirmed') AS source,
        bool_or(d.body#>>'{fields,source}' IN ('entrusted','leased')) AS external
      FROM rental_asset_status_history h JOIN rental_asset_acquisition_claims c
        ON c."tenantId"=h."tenantId" AND c."workspaceId"=h."workspaceId" AND c."sourceType"='asset_onboarding'
          AND c."sourceId"=h.id AND c.status='active'
      JOIN rental_asset_acquisitions d ON d."tenantId"=c."tenantId" AND d."workspaceId"=c."workspaceId" AND d.id=c."acquisitionId"
      WHERE h."tenantId"=a."tenantId" AND h."workspaceId"=a."workspaceId" AND h."assetId"=a.id AND h.source='onboarding') claim
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a.status<>'disabled'
    UNION ALL
    SELECT l.id,'lot',l."itemGroupId",l."locationId",l.revision,l.quantity,l.body->>'effectiveFrom',roots.source,
      l.body#>>'{owner,name}',b."onHandQuantity", (l.body#>>'{owner,kind}'='tenant' AND roots.source='purchased') IS TRUE,
      (l.body#>>'{owner,kind}'='external' OR roots.external) IS TRUE,
      CASE WHEN l.body#>>'{owner,kind}'='external' THEN roots.claims END,roots.supplier,false
    FROM pools s JOIN rental_operating_lots l USING ("itemGroupId","locationId")
    LEFT JOIN rental_stock_balances b ON b."tenantId"=l."tenantId" AND b."workspaceId"=l."workspaceId"
      AND b."itemGroupId"=l."itemGroupId" AND b."locationId"=l."locationId"
    CROSS JOIN LATERAL (SELECT CASE WHEN sum(part.quantity)=l.quantity AND count(DISTINCT root.body#>>'{source,source}')=1
        AND bool_and((root.body#>>'{source,itemGroupId}'=l."itemGroupId" AND root.body#>>'{source,locationId}'=l."locationId"
          AND c.status='active' AND d.status='confirmed' AND d.body#>>'{fields,source}'=root.body#>>'{source,source}') IS TRUE)
        THEN min(root.body#>>'{source,source}') END AS source,
        array_agg(DISTINCT c.id ORDER BY c.id) AS claims,
        CASE WHEN count(DISTINCT d.body#>>'{fields,supplierName}')=1 THEN min(d.body#>>'{fields,supplierName}') END AS supplier,
        bool_or(root.body#>>'{source,source}' IN ('entrusted','leased') OR d.body#>>'{fields,source}' IN ('entrusted','leased')) AS external
      FROM rental_operating_lot_portions part JOIN rental_operating_lot_roots root ON root."tenantId"=part."tenantId"
        AND root."workspaceId"=part."workspaceId" AND root.id=part."rootId"
      LEFT JOIN rental_asset_acquisition_claims c ON c."tenantId"=root."tenantId" AND c."workspaceId"=root."workspaceId"
        AND c.id=root."claimId" AND c."acquisitionId"=root."acquisitionId"
      LEFT JOIN rental_asset_acquisitions d ON d."tenantId"=c."tenantId" AND d."workspaceId"=c."workspaceId" AND d.id=c."acquisitionId"
      WHERE part."tenantId"=l."tenantId" AND part."workspaceId"=l."workspaceId" AND part."lotId"=l.id) roots
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l."effectiveTo" IS NULL
    UNION ALL
    -- 数量入库已生效而经营批次尚未全部登记，未登记的差额不能随自有库存一起出租。
    -- 仅扣原接收减去最初登记的根份额。后继拆并和实际退出已由当前批次与原库存反映。
    SELECT c.id,'unassigned',s."itemGroupId",s."locationId",NULL,(c.quantity-roots.used)::integer,NULL,NULL,NULL,NULL,
      false,true,NULL,NULL,false
    FROM pools s JOIN rental_stock_ledger_entries l USING ("itemGroupId","locationId")
    JOIN rental_asset_acquisition_claims c ON c."tenantId"=l."tenantId" AND c."workspaceId"=l."workspaceId"
      AND c."sourceType"='stock_receive' AND c."sourceId"=l.id AND c.status='active'
    JOIN rental_asset_acquisitions d ON d."tenantId"=c."tenantId" AND d."workspaceId"=c."workspaceId" AND d.id=c."acquisitionId"
    CROSS JOIN LATERAL (SELECT coalesce(sum(r.quantity),0) AS used FROM rental_operating_lot_roots r
      WHERE r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId" AND r."claimId"=c.id) roots
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
      AND d.body#>>'{fields,source}' IN ('entrusted','leased') AND roots.used<>c.quantity
  ) SELECT m.*,r."receiptId",r."agreementId" FROM members m LEFT JOIN rental_partner_receipts r ON r."tenantId"=${tenantId}
    AND r."workspaceId"=${workspaceId} AND r.kind=m.kind AND r."targetId"=m.id
    WHERE ${strict} OR m.external OR r."receiptId" IS NOT NULL ORDER BY m.kind,m.id LIMIT 10001`);
  if (rows.length > 10000) throw new ServiceUnavailableException("合作供给超出单次完整核对范围");
  const agreements = new Map<string, ReturnType<typeof decodePartner>>();
  const ids = [...new Set(rows.flatMap(row => row.agreementId ? [row.agreementId] : []))];
  if (ids.length) {
    let licensed = true;
    try { await requireRentalIndustryEntitlement(entitlement, tx, scope, RENTAL_INDUSTRY_FEATURES.partnerAssets); }
    catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      licensed = false;
    }
    if (licensed) {
      const headers = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_partner_agreements a
        JOIN rental_fulfillment_operators o ON o."tenantId"=a."tenantId" AND o."workspaceId"=a."workspaceId"
          AND o.id=a."operatorId" AND o.type='partner' AND o.status='enabled'
        JOIN rental_partner_events e ON e."tenantId"=a."tenantId" AND e."workspaceId"=a."workspaceId"
          AND e."agreementId"=a.id AND e.revision=a.revision AND e.fingerprint=a.fingerprint
        JOIN rental_order_idempotency_records i ON i."tenantId"=e."tenantId" AND i."workspaceId"=e."workspaceId"
          AND i.action='partner_agreement.command' AND i."idempotencyKey"=e."operationKey" AND i.status='succeeded'
          AND i."requestHash"=e."requestHash" AND i.response->>'eventId'=e.id
        WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a.status='active'
          AND a.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB)))`);
      for (const row of headers) agreements.set(row.id, decodePartner(scope, row));
    }
  }
  const lots = rows.filter(row => row.kind === "lot");
  const exits = await exitHandoverTotals(tx, tenantId, workspaceId, "lot", lots.map(row => row.id));
  const quantities = new Map<string, number>();
  for (const lot of lots) {
    const key = partnerPoolKey(lot);
    lot.quantity -= exits.get(lot.id)?.quantity ?? 0;
    if (lot.quantity < 0) throw invalidPartner();
    quantities.set(key, (quantities.get(key) ?? 0) + lot.quantity);
  }
  return (window: PartnerWindow): PartnerAvailability => {
    const start = Date.parse(window.startAt), end = Date.parse(window.endAt);
    if (!(start < end)) throw new ConflictException("合作供给期间无效");
    const blockedAssets = new Set<string>(), withheld = new Map<string, number>();
    const evidence = new Map<string, unknown[]>();
    for (const row of rows) {
      if (row.quantity < 0) throw invalidPartner();
      const key = partnerPoolKey(row), record = row.agreementId && agreements.get(row.agreementId);
      const usable = row.effectiveFrom && Date.parse(row.effectiveFrom) <= start && !row.inTransit;
      let allowed = !!usable && row.owned && !row.receiptId;
      if (record && usable) {
        const terms = record.terms, receipt = record.receipts.find(item => item.id === row.receiptId);
        const from = start - terms.outboundMinutes * 60000;
        const until = end + (terms.recoveryMinutes + terms.turnaroundMinutes) * 60000;
        allowed = !!receipt?.acceptedAt && receipt.target.kind === row.kind && receipt.target.id === row.id
          && receipt.target.revision <= (row.revision ?? 0) && terms.itemGroupId === row.itemGroupId && terms.locationId === row.locationId
          && record.partnerName === row.supplier && row.claimIds?.length === receipt.receiptReferences.length
          && receipt.receiptReferences.every(ref => row.claimIds!.includes(ref.claimId))
          && terms.source === row.source && terms.ownerName === row.owner && terms.rentalAuthorized && !!record.activatedAt
          && terms.returnLocationIds.includes(window.returnLocationId ?? row.locationId)
          && (!window.fulfillmentMode || terms.modes.includes(window.fulfillmentMode))
          && from >= Math.max(Date.parse(terms.startAt), Date.parse(record.activatedAt), Date.parse(receipt.acceptedAt), Date.parse(row.effectiveFrom!))
          && until <= Date.parse(terms.endAt) && (!record.recalledAt || until <= Date.parse(record.recalledAt))
          && (!receipt.recalledAt || until <= Date.parse(receipt.recalledAt));
      }
      if (strict && row.kind === "lot" && row.onHand !== quantities.get(key))
        throw new ConflictException("原在册批次数量与库存余额不一致，无法承诺整段供给");
      if (!row.quantity) continue;
      if (!allowed) {
        if (strict) throw new ConflictException("上游经营授权未覆盖完整租期、地区、运送及回收周转");
        if (row.kind === "asset") blockedAssets.add(row.id);
        else withheld.set(key, (withheld.get(key) ?? 0) + row.quantity);
      }
      const items = evidence.get(key) ?? [];
      items.push([row.kind, row.id, row.revision, row.quantity, row.agreementId, record ? record.termsRevision : null, row.receiptId, allowed]);
      evidence.set(key, items);
    }
    if (strict && selected.size !== evidence.size) throw new ConflictException("缺少原预占对应的供给依据");
    return { blockedAssets, withheld, evidence: new Map([...evidence].map(([key, value]) => [key, requestFingerprint(value)])) };
  };
}

/** 周期建单、续约均须在调用方原预占锁内使用。只返回整池可复核摘要，客户侧不能取得伙伴和账户资料。 */
export async function partnerCycleSupply<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: PartnerScope,
  orderId: string, start: Date, end: Date, entitlement: RentalIndustryEntitlement<Tx>) {
  const { tenantId, workspaceId } = scope;
  const rows = await tx.$queryRaw<Array<PartnerPool & { mode: string; rule: RentalRuleConfig; fulfillmentMode: RentalFulfillmentMode;
    returnLocationId: string | null }>>(sql`SELECT DISTINCT r."itemGroupId",r."locationId",g."inventoryMode"::text AS mode,
      o."ruleSnapshot" AS rule,o."fulfillmentMode",o."returnLocationId" FROM rental_reservations r
    JOIN rental_orders o ON o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId" AND o.id=r."orderId"
    JOIN rental_item_groups g ON g."tenantId"=r."tenantId" AND g."workspaceId"=r."workspaceId" AND g.id=r."itemGroupId"
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."orderId"=${orderId}
      AND r.quantity>r."releasedQuantity" ORDER BY r."itemGroupId",r."locationId"`);
  if (!rows.length || !rows[0].rule || rows.some(row => !["serialized", "quantity"].includes(row.mode)))
    throw new ConflictException("缺少可核的原预占与取还规则");
  const eligible = await readPartnerSupply(tx, scope, rows, entitlement, true);
  const { evidence } = eligible({ ...bufferedRentalPeriod(start.toISOString(), end.toISOString(), rows[0].rule),
    returnLocationId: rows[0].returnLocationId ?? undefined, fulfillmentMode: rows[0].fulfillmentMode });
  return { startAt: start.toISOString(), endAt: end.toISOString(), pools: rows.map(row => ({ item: row.itemGroupId,
    location: row.locationId, mode: row.mode, sourceHash: evidence.get(partnerPoolKey(row))! })) };
}
