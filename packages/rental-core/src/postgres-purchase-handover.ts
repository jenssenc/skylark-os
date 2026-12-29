/** 只关联已实际交回供应方的原件。批次按本次交接、后继批次根份额及原接收三重限量。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetExitRepository } from "./postgres-asset-exit";
import type { AssetExitRecord } from "./asset-exit";
import type { PurchaseHandover, PurchaseReturnClaim, PurchaseReturnCommand } from "./asset-purchase-returns";
import type { PurchaseSource } from "./postgres-purchase-return-source";
import { OperatingLotRootSchema } from "./operating-lots";
import { invalidReturn } from "./purchase-return-policy";
import { returnHistory, verifyReturnFact } from "./postgres-purchase-return-storage";
import { linkedExitOrders, uncoveredLotPickups } from "./postgres-asset-exit-orders";
import { readAssetTransfers } from "./postgres-asset-transfer-read";
import { postgresUtc } from "./postgres-utc";

type Tx = RentalCoreFactTransaction;

export async function exitClaimIds(tx: Tx, exit: AssetExitRecord) {
  const { tenantId, workspaceId, fields: { target } } = exit;
  const rows = await tx.$queryRaw<{ claimId: string }[]>(sql`SELECT DISTINCT c.id AS "claimId" FROM rental_asset_acquisition_claims c
    JOIN rental_asset_acquisitions a ON a.id=c."acquisitionId" AND a."tenantId"=c."tenantId" AND a."workspaceId"=c."workspaceId"
    WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c.status='active' AND a.status='confirmed'
      AND a.body#>>'{fields,source}'='purchased' AND a.body#>>'{fields,supplierName}'=${exit.fields.recipient}
      AND ${target.kind === "asset" ? sql`c."sourceType"='asset_onboarding' AND EXISTS (
        SELECT 1 FROM rental_asset_status_history h WHERE h.id=c."sourceId" AND h.source='onboarding'
          AND h."tenantId"=c."tenantId" AND h."workspaceId"=c."workspaceId" AND h."assetId"=${target.id})`
        : sql`c."sourceType"='stock_receive' AND EXISTS (
        SELECT 1 FROM rental_operating_lot_roots r JOIN rental_operating_lot_portions p ON p."rootId"=r.id
          AND p."tenantId"=r."tenantId" AND p."workspaceId"=r."workspaceId"
        WHERE r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId" AND r."claimId"=c.id AND p."lotId"=${target.id})`}
    ORDER BY c.id`);
  return rows.map(row => row.claimId);
}

/** 原登记不存历史地点，跨店须有原调拨签收或异店归还验收。只核对该单件，禁止借同款别件证明。 */
export async function checkCustody(tx: Tx, source: { claim: { recordedAt: string }; line: { locationId: string; itemGroupId: string } },
  exit: AssetExitRecord, locations: readonly string[] | undefined) {
  const { tenantId, workspaceId, fields: { target } } = exit;
  const since = new Date(source.claim.recordedAt), until = new Date(exit.disposition!.handedOverAt);
  const changes = await tx.$queryRaw<{ fromId: string; toId: string; valid: boolean }[]>(sql`
    SELECT moves.* FROM (
      SELECT t.body->>'fromLocationId' AS "fromId", t.body->>'toLocationId' AS "toId", t."endedAt" AS at,
        (t.revision=2 AND t.body->>'id'=t.id AND t.body->>'assetId'=t."assetId" AND t.body->>'status'='received'
          AND t.body->>'itemGroupId'=${source.line.itemGroupId} AND s.body->>'action'='dispatch' AND e.body->>'action'='receive'
          AND s.body->>'transferId'=t.id AND e.body->>'transferId'=t.id AND s.body->>'id'=s.id AND e.body->>'id'=e.id
          AND s.body#>>'{after,fromLocationId}'=t.body->>'fromLocationId' AND s.body#>>'{after,toLocationId}'=t.body->>'toLocationId'
          AND s.body->'after'=e.body->'before' AND e.body->'after'=t.body AND e."createdAt"=t."endedAt"
          AND s."createdAt"=t."dispatchedAt" AND t."endedAt">=t."dispatchedAt") AS valid
      FROM rental_asset_transfers t LEFT JOIN rental_asset_transfer_events s ON s."transferId"=t.id AND s.revision=1
        AND s."tenantId"=t."tenantId" AND s."workspaceId"=t."workspaceId"
      LEFT JOIN rental_asset_transfer_events e ON e."transferId"=t.id AND e.revision=2
        AND e."tenantId"=t."tenantId" AND e."workspaceId"=t."workspaceId"
      WHERE t."tenantId"=${tenantId} AND t."workspaceId"=${workspaceId} AND t."assetId"=${target.id} AND t.status='received'
      UNION ALL
      SELECT r."locationId", d."locationId", d."receivedAt", d.quantity=1 AND d.status='restored' AND d."restoredQuantity"=1
        AND d."restoredAt" BETWEEN d."receivedAt" AND ${postgresUtc(until)} AND d."itemGroupId"=${source.line.itemGroupId}
        AND a.quantity=1 AND a.status IN ('returned','released') AND r."releasedQuantity">=1
        AND d."locationId"=COALESCE(o."returnLocationId",o."fulfillmentLocationId")
      FROM rental_stock_dispositions d JOIN rental_orders o ON o.id=d."orderId" AND o."tenantId"=d."tenantId" AND o."workspaceId"=d."workspaceId"
      JOIN rental_allocations a ON a."orderId"=o.id AND a."assetId"=d."assetId" AND a."itemGroupId"=d."itemGroupId"
      JOIN rental_reservations r ON r."tenantId"=d."tenantId" AND r."workspaceId"=d."workspaceId" AND r."orderId"=o.id
        AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=d."itemGroupId"
        AND d."dedupeKey"=(d."returnBatchKey" || ':' || r.id || ':' || a.id)
      WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."assetId"=${target.id}
        AND d."locationId"<>r."locationId"
    ) moves WHERE moves.at>=${postgresUtc(since)} AND moves.at<=${postgresUtc(until)} ORDER BY moves.at`);
  let location = source.line.locationId;
  for (const change of changes) {
    if (locations && (!locations.includes(change.fromId) || !locations.includes(change.toId)))
      throw new ForbiddenException("原交接途经地点不在当前范围");
    if (!change.valid || change.fromId !== location || !change.toId || change.toId === location)
      throw new ConflictException("采购退回的跨店交接依据不连续");
    location = change.toId;
  }
  if (target.locationId !== location) throw new ConflictException("采购原接收与实际退出地点之间缺少签收依据");
}

/** 退出原事务已按当时容量重核预约。关联不再从今天的数量池虚扣一次，仍拦下原单件在用及缺少预占的实领。 */
async function checkFulfillment(tx: Tx, exit: AssetExitRecord) {
  const { tenantId, workspaceId, fields: { target } } = exit;
  if (target.kind === "asset") {
    const scope = { tenantId, workspaceId }, assetId = target.id;
    const asset = await tx.rentalAsset.findFirst({ where: { ...scope, id: assetId, status: "DISABLED",
      locationId: target.locationId, itemGroupId: exit.source.itemGroupId }, select: { id: true } });
    if (!asset || (await readAssetTransfers(tx, tenantId, workspaceId, [assetId], true)).length
      || await tx.rentalAllocation.findFirst({ where: { assetId, order: scope, status: { in: ["pre_assigned", "locked", "allocated", "picked_up"] } } })
      || await tx.rentalWorkOrder.findFirst({ where: { ...scope, assetId, status: { notIn: ["completed", "cancelled", "rejected"] } } })
      || await tx.rentalStockDisposition.findFirst({ where: { ...scope, assetId, status: { notIn: ["restored", "written_off"] } } }))
      throw new ConflictException("单件存在履约、在途或未完成的实物处置，请先核对原业务");
  } else if ((await uncoveredLotPickups(tx, exit)).length) throw new ConflictException("数量库存仍有缺少有效预占的实领");
  const orders = await linkedExitOrders(tx, exit, new Date(exit.disposition!.handedOverAt), true);
  if (orders.some(row => row.handover || row.deposit)) throw new ConflictException("原交接或保证金仍待核对");
}

async function candidates(tx: Tx, source: PurchaseSource) {
  const { record: { tenantId, workspaceId, fields }, claim } = source;
  return tx.$queryRaw<{ id: string; targetId: string; rootId: string | null; quantity: number; root: unknown; taken: bigint }[]>(sql`
    SELECT e.id, e."targetId", p."rootId", COALESCE(p.quantity,1) AS quantity, r.body AS root,
      (SELECT COALESCE(SUM(h.quantity),0) FROM rental_asset_purchase_returns h WHERE h."tenantId"=e."tenantId"
        AND h."workspaceId"=e."workspaceId" AND h."exitId"=e.id AND h.action='handover') AS taken
    FROM rental_asset_exits e
    LEFT JOIN rental_operating_lot_portions p ON e.kind='lot' AND p."lotId"=e."targetId"
      AND p."tenantId"=e."tenantId" AND p."workspaceId"=e."workspaceId"
    LEFT JOIN rental_operating_lot_roots r ON r.id=p."rootId" AND r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId"
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.status='disposed'
      AND e.type IN ('retire','return_to_owner') AND e.body#>>'{fields,recipient}'=${fields.supplierName}
      AND ${claim.source.assetId ? sql`e.kind='asset' AND e."targetId"=${claim.source.assetId}`
        : sql`e.kind='lot' AND r."acquisitionId"=${source.record.id} AND r."claimId"=${claim.id}`}
    ORDER BY e.id,p."rootId"`);
}

export async function purchaseHandovers<T extends Tx>(tx: T, source: PurchaseSource, exits: RentalAssetExitRepository<T>,
  locations: readonly string[] | undefined, canLink: boolean, command?: PurchaseReturnCommand, receiptOnly = false) {
  const { record: { tenantId, fields }, claim, line } = source;
  const writing = command?.action === "handover" ? command.exitId : undefined;
  const history = await returnHistory(tx, source, "handover");
  const returnedQuantity = history.reduce((sum, row) => sum + row.input.quantity, 0);
  const remainingQuantity = claim.quantity - returnedQuantity;
  if (remainingQuantity < 0) throw invalidReturn();
  const handovers: PurchaseReturnClaim["handovers"] = { revision: history.length, canLink, entries: [], options: [] };
  const rows = await candidates(tx, source);
  const priorByExit = new Map(history.map(item => [JSON.stringify([item.input.exitId, item.input.rootId]), item]));
  const byPortion = new Map<string, number>();
  const byRoot = new Map<string, number>();
  // 退出单 ID 顺序与交接先后无关。先汇总同一后继批次的同根份额，避免遗漏排在候选之后的原件。
  for (const row of rows) {
    const prior = priorByExit.get(JSON.stringify([row.id, row.rootId]));
    const portion = JSON.stringify([row.targetId, row.rootId]);
    if (!prior) continue;
    byPortion.set(portion, (byPortion.get(portion) ?? 0) + prior.input.quantity);
    if (row.rootId) byRoot.set(row.rootId, (byRoot.get(row.rootId) ?? 0) + prior.input.quantity);
  }
  const seen = new Map<string, Awaited<ReturnType<typeof exits.purchaseExit>>>();
  for (const row of rows) {
    const prior = priorByExit.get(JSON.stringify([row.id, row.rootId]));
    if (!prior && (receiptOnly || command && writing !== row.id)) continue;
    const first = !seen.has(row.id);
    if (first) {
      try { seen.set(row.id, await exits.purchaseExit(tx, tenantId, row.id, writing === row.id, receiptOnly)); }
      catch (error) {
        if (prior || writing === row.id || !(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
        continue;
      }
    }
    const { record: exit, source: current } = seen.get(row.id)!;
    const { target, type, recipient, targetLocationId } = exit.fields;
    const { disposition, approval } = exit;
    if (!disposition || !approval || disposition.revision !== exit.revision || !recipient || recipient !== fields.supplierName
      || type !== "retire" && type !== "return_to_owner" || exit.fields.sale || exit.funds || exit.source.itemGroupId !== line.itemGroupId
      || exit.source.unit !== line.unit || exit.source.currency !== fields.currency || !exit.source.acquisitionSources.includes("purchased")
      || type === "retire" && exit.source.ownerKind !== "tenant" || Date.parse(disposition.handedOverAt) < Date.parse(claim.source.recordedAt)
      || fields.occurredAt && Date.parse(disposition.handedOverAt) < Date.parse(fields.occurredAt)) {
      if (prior) throw invalidReturn();
      continue;
    }
    let rootAvailable = remainingQuantity;
    if (target.kind === "asset") {
      if (row.rootId || target.id !== claim.source.assetId || disposition.quantity !== 1) throw invalidReturn();
      await checkCustody(tx, source, exit, locations);
    } else {
      const root = OperatingLotRootSchema.safeParse(row.root);
      if (!root.success || root.data.id !== row.rootId || root.data.source.claimId !== claim.id
        || root.data.source.acquisitionId !== source.record.id || root.data.source.lineId !== line.id
        || root.data.source.receiptId !== claim.source.id || root.data.source.receiptOperationId !== claim.source.operationId
        || root.data.source.receiptRecordedAt !== claim.source.recordedAt || root.data.source.receivedQuantity !== claim.source.quantity
        || root.data.source.claimQuantity !== claim.quantity || root.data.source.source !== "purchased"
        || target.locationId !== line.locationId || row.quantity > root.data.quantity || row.quantity < 1) throw invalidReturn();
      const acquired = await source.revision(root.data.source.acquisitionRevision);
      rootAvailable = root.data.quantity - (byRoot.get(root.data.id) ?? 0);
      if (rootAvailable < 0 || Date.parse(acquired) > Date.parse(root.data.recordedAt)
        || Date.parse(root.data.recordedAt) > Date.parse(disposition.recordedAt)) throw invalidReturn();
    }
    if (writing === row.id && first) {
      if (current.itemGroupId !== line.itemGroupId || current.target.locationId !== target.locationId
        || current.target.revision !== target.revision || current.unit !== line.unit) throw new ConflictException("实物地点、单位或修订已变化");
      await checkFulfillment(tx, exit);
    }
    const fact: PurchaseHandover = { exitId: row.id, exitRevision: disposition.revision, approvalRevision: approval.revision,
      kind: target.kind, targetId: target.id, locationId: target.locationId, targetLocationId, rootId: row.rootId,
      physicalId: disposition.sourceId, handedOverAt: disposition.handedOverAt, disposedQuantity: disposition.quantity, type, recipient };
    const left = disposition.quantity - Number(row.taken);
    const assigned = byPortion.get(JSON.stringify([target.id, row.rootId])) ?? 0;
    if (left < 0 || assigned > row.quantity) throw invalidReturn();
    if (prior) {
      if (prior.input.exitRevision !== fact.exitRevision || prior.entry.recordedAt < disposition.recordedAt) throw invalidReturn();
      verifyReturnFact(prior, fact);
      handovers.entries.push({ ...prior.entry, handover: fact, quantity: prior.input.quantity });
    } else {
      const availableQuantity = Math.min(remainingQuantity, left, rootAvailable, row.quantity - assigned);
      if (availableQuantity > 0) handovers.options.push({ ...fact, availableQuantity });
    }
  }
  if (handovers.entries.length !== history.length) throw invalidReturn();
  handovers.entries.sort((a, b) => a.revision - b.revision);
  return { handovers, returnedQuantity, remainingQuantity };
}
