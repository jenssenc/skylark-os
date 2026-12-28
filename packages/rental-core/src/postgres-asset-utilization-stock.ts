/** 数量库存只沿原地点流水积分。经营批次在册从原接收、拆并与交接取证，不能以同名批号分配订单。 */
import { ConflictException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { CompositionMemberSource } from "./fixed-compositions";
import type { RentalRuleConfig } from "./contracts";
import { readReservationTimeline, readStockTimeline, type StockTimeAdjustment, type StockTimeEntry, type UtilizationHistory } from "./asset-utilization-history";
import { readUtilizationPossession, type UtilizationPool, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { utilizationExitSource, type UtilizationExitAccess } from "./postgres-asset-utilization-exit";
import { postgresUtc } from "./postgres-utc";

const maxRows = 10000;
function bounded<T>(rows: T[]) {
  if (rows.length > maxRows) throw new ServiceUnavailableException("数量库存的原始来源超过读取上限");
  return rows;
}

/** 批次取全部实际交接；地点库存只需交接与原流水入账之间覆盖本窗的差额。 */
async function stockHandovers(tx: Tx, { tenantId, workspaceId, assertExit }: UtilizationSourceScope,
  pool: UtilizationPool, history: UtilizationHistory, lotId?: string) {
  const start = postgresUtc(new Date(history.start)), end = postgresUtc(new Date(history.end));
  const through = postgresUtc(new Date(history.asOf));
  type Handover = UtilizationExitAccess & { id: string; at: Date; postedAt: Date | null; quantity: number; verified: boolean };
  const rows = bounded(await tx.$queryRaw<Handover[]>(sql`
    SELECT d."stockLedgerEntryId" AS id,d."handedOverAt" AS at,l."createdAt" AS "postedAt",d.quantity,
      x."createdBy",x."locationId",x."targetLocationId",
      (x.id IS NOT NULL AND x."itemGroupId"=l."itemGroupId" AND x."locationId"=l."locationId"
        AND l."quantityDelta"=-d.quantity AND l."batchNo"=d."lotId" AND l."sourceDocumentNo"=d."exitId"
        AND l."operationType"=CASE x.type WHEN 'scrap' THEN 'scrap' ELSE 'retire' END
        AND l."entryKind"='single' AND d."handedOverAt"<=d."recordedAt"
        AND l."idempotencyKey"=('asset-exit:' || d."exitId") AND l.operator=d."recordedBy" AND l."maintenanceDelta"=0
        AND l."onHandAfter">=l."maintenanceQuantity"::bigint+l."reservedQuantity"
        AND l."onHandBefore"-l."onHandAfter"=d.quantity AND l."createdAt"<=${through}) AS verified
    ${utilizationExitSource}
    LEFT JOIN rental_stock_ledger_entries l ON l."tenantId"=d."tenantId"
      AND l."workspaceId"=d."workspaceId" AND l.id=d."stockLedgerEntryId" AND l."itemGroupId"=${pool.itemGroupId}
      AND l."locationId"=${pool.locationId}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."recordedAt"<=${through}
      AND ${lotId ? sql`d."lotId"=${lotId} AND d."handedOverAt"<${end}` : sql`l.id IS NOT NULL
        AND d."handedOverAt"<>l."createdAt" AND LEAST(d."handedOverAt",l."createdAt")<${end}
        AND GREATEST(d."handedOverAt",l."createdAt")>${start}`}
    ORDER BY d."handedOverAt",d."exitId" LIMIT ${maxRows + 1}`));
  for (const row of rows) if (row.verified) assertExit(row);
  return rows;
}

export async function readLotUtilization(tx: Tx, scope: UtilizationSourceScope,
  lot: CompositionMemberSource, history: UtilizationHistory) {
  const { tenantId, workspaceId } = scope;
  // 拆并只能终止原批次。由登记原件和拆并前后像核实数量、起止，防止按当前投影倒推历史份额。
  const [index] = await tx.$queryRaw<{ effectiveTo: Date | null }[]>(sql`
    SELECT l."effectiveTo" FROM rental_operating_lots l
    JOIN rental_operating_lot_events e ON e."tenantId"=l."tenantId" AND e."workspaceId"=l."workspaceId"
      AND e."lotId"=l.id AND e.revision=l.revision AND e.body->'after'=l.body
    JOIN rental_operating_lot_events original ON original."tenantId"=l."tenantId" AND original."workspaceId"=l."workspaceId"
      AND original."lotId"=l.id AND original.revision=1
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l.id=${lot.id} AND l.revision=${lot.revision}
      AND l."locationId"=${lot.locationId} AND l."itemGroupId"=${lot.itemGroupId} AND l.quantity=${lot.quantity}
      AND original.body->'before'='null'::jsonb AND original.body->>'recordedAt'=l.body->>'recordedAt'
      AND original.body->>'recordedBy'=l."createdBy" AND (l.revision=1 OR (e.body->>'action'='restructure'
        AND e.body->'before'=original.body->'after' AND e.body->>'recordedAt'=l.body->>'effectiveTo'
        AND (l.body - '{revision,childIds,effectiveTo,updatedAt}'::text[])=
          ((original.body->'after') - '{revision,childIds,effectiveTo,updatedAt}'::text[])))`);
  if (!index || Date.parse(lot.sourceRecordedAt) > history.asOf) throw new ConflictException("经营批次依据已变化");
  const end = Math.min(history.end, index.effectiveTo?.getTime() ?? history.end);
  const activated = Date.parse(lot.effectiveFrom);
  if (activated >= end) return;
  const exits = await stockHandovers(tx, scope, lot, history, lot.id);
  let from = activated, quantity = lot.quantity, sourceId = lot.id;
  for (const exit of exits) {
    const at = exit.at.getTime();
    if (!exit.verified || at < from || at >= end || exit.quantity <= 0 || exit.quantity > quantity) {
      history.gap("ledger_conflict", from, end);
      return;
    }
    history.add("registered", sourceId, lot.locationId, from, at, quantity);
    quantity -= exit.quantity;
    from = at;
    sourceId = exit.id;
  }
  history.add("registered", sourceId, lot.locationId, from, end, quantity);
  // 原领取行只有型号/地点，没有经营批次份额。即使一个地点只登记了一个批次，也不能把料池的出租量全分给它。
  history.gap("lot_untraced", activated, quantity ? end : from, lot.id);
}

/** 流水默认时间可能早于同事务中的验收。沿 returnStockTransfers / quarantinedReturnQuantities 的原预占键区分同批共享件。 */
async function returnTimings(tx: Tx, { tenantId, workspaceId }: UtilizationSourceScope, ids: string[]) {
  if (!ids.length) return [];
  const rows = await tx.$queryRaw<StockTimeAdjustment[]>(sql`
    SELECT l.id,l."createdAt" AS "postedAt",l."quantityDelta",l."maintenanceDelta",
      CASE WHEN l."operationType"='maintenance_release' THEN d.restored ELSE d.received END AS at,
      (d.received=d.latest AND CASE l."operationType"
        WHEN 'return_transfer' THEN peer.id IS NOT NULL AND peer."locationId"<>l."locationId"
          AND peer."quantityDelta"=-l."quantityDelta"::bigint AND l."maintenanceDelta"=0 AND peer."maintenanceDelta"=0
          AND peer."onHandAfter"::bigint-peer."onHandBefore"=peer."quantityDelta" AND peer."requestFingerprint"=l."requestFingerprint"
          AND d.quantity=abs(l."quantityDelta"::bigint) AND d.quantity>0 AND (l."entryKind"='out')=(l."quantityDelta"<0)
        WHEN 'maintenance_quarantine' THEN l."entryKind"='single' AND l."quantityDelta"=0 AND l."maintenanceDelta" BETWEEN 1 AND d.quantity
        WHEN 'maintenance_release' THEN l."entryKind"='single' AND l."quantityDelta"=0 AND -l."maintenanceDelta"::bigint BETWEEN 1 AND d.quantity
          AND l."idempotencyKey"='disposition:' || l."sourceDispositionId" || ':maintenance-release'
          AND d.restored>=d.received ELSE false END) AS verified
    FROM rental_stock_ledger_entries l LEFT JOIN rental_stock_ledger_entries peer ON l."operationType"='return_transfer'
      AND peer."workspaceId"=l."workspaceId" AND peer."tenantId"=l."tenantId" AND peer."idempotencyKey"=l."idempotencyKey"
      AND peer."entryKind"=CASE l."entryKind" WHEN 'out' THEN 'in' WHEN 'in' THEN 'out' END
      AND peer."operationType"=l."operationType" AND peer."operationId"=l."operationId" AND peer."itemGroupId"=l."itemGroupId"
      AND peer."sourceOrderId"=l."sourceOrderId" AND peer."batchNo"=l."batchNo"
      AND peer."sourceInspectionId" IS NOT DISTINCT FROM l."sourceInspectionId"
    LEFT JOIN rental_reservations r ON l."operationType" IN ('return_transfer','maintenance_quarantine')
      AND r."tenantId"=l."tenantId" AND r."workspaceId"=l."workspaceId" AND r."orderId"=l."sourceOrderId"
      AND r."itemGroupId"=l."itemGroupId" AND (l."operationType"<>'return_transfer'
        OR r."locationId"=CASE WHEN l."entryKind"='out' THEN l."locationId" ELSE peer."locationId" END)
      AND l."idempotencyKey"=(CASE l."operationType" WHEN 'return_transfer' THEN 'return-transfer:' ELSE 'return-quarantine:' END
        || encode(sha256(convert_to(r."orderId" || ':' || l."batchNo" || ':' || r.id,'UTF8')), 'hex'))
    CROSS JOIN LATERAL (
      SELECT min("receivedAt") AS received,max("receivedAt") AS latest,max("restoredAt") AS restored,sum(quantity) AS quantity
      FROM rental_stock_dispositions WHERE "tenantId"=l."tenantId" AND "workspaceId"=l."workspaceId"
        AND "orderId"=l."sourceOrderId" AND "itemGroupId"=l."itemGroupId" AND "returnBatchKey"=l."batchNo" AND "assetId" IS NULL
        AND "locationId"=CASE WHEN l."entryKind"='out' THEN peer."locationId" ELSE l."locationId" END
        AND "inspectionId" IS NOT DISTINCT FROM l."sourceInspectionId"
        AND CASE WHEN l."operationType"='maintenance_release' THEN id=l."sourceDispositionId" AND status='restored'
          ELSE starts_with("dedupeKey",l."batchNo" || ':' || r.id || ':') END
    ) d WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l.id IN (${join(ids)})`);
  if (rows.length !== ids.length) throw new ConflictException("归还与库存流水来源无法逐项对应");
  return rows;
}

/** 一次部分取消可释放套装中的多种组件。按原预占键取前后像，不能用父行的套数抵组件件数。 */
async function stockCancellations(tx: Tx, { tenantId, workspaceId }: UtilizationSourceScope, ids: string[]) {
  type Cancellation = { id: string; reservationId: string; at: Date | null; quantity: unknown; verified: boolean };
  const result = new Map<string, Cancellation>();
  if (!ids.length) return result;
  const rows = await tx.$queryRaw<Cancellation[]>(sql`
    SELECT c.id,r.id AS "reservationId",c."appliedAt" AS at,post->'releasedQuantity' AS quantity,
      (prior->'quantity'=to_jsonb(r.quantity) AND post->'quantity'=to_jsonb(r.quantity)
        AND prior->'releasedQuantity'='0'::jsonb AND c."appliedAt">=r."createdAt") AS verified
    FROM rental_reservations r JOIN rental_order_changes c ON c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId"
      AND c."orderId"=r."orderId" AND c.type='partial_line_cancel' AND c.status='applied'
      AND c.request->'lineIds' @> jsonb_build_array(r."orderLineId")
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."beforeSnapshot"->'reservations')='array'
      THEN c."beforeSnapshot"->'reservations' END) prior ON prior->>'id'=r.id
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."afterSnapshot"->'reservations')='array'
      THEN c."afterSnapshot"->'reservations' END) post ON post->>'id'=r.id
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.id IN (${join(ids)}) LIMIT ${maxRows + 1}`);
  for (const row of bounded(rows)) {
    // 正式变更只允许一次。重复修订或重复预占键都不能择一采用。
    if (result.has(row.reservationId)) row.verified = false;
    result.set(row.reservationId, row);
  }
  return result;
}

export async function readStockUtilization(tx: Tx, scope: UtilizationSourceScope, pool: UtilizationPool, history: UtilizationHistory) {
  const { tenantId, workspaceId } = scope, { itemGroupId, locationId } = pool;
  const where = { tenantId, workspaceId, itemGroupId, locationId };
  const group = await tx.rentalItemGroup.findFirst({ where: { id: itemGroupId, tenantId, workspaceId, inventoryMode: "QUANTITY" },
    select: { unit: true } });
  if (!group || !await tx.rentalFulfillmentLocation.findFirst({ where: { id: locationId, tenantId, workspaceId }, select: { id: true } }))
    throw new NotFoundException("当前范围内没有此数量库存型号或地点");
  // 同一条查询按地点流水索引取期初、窗内和期末后首批。保留边界毫秒的所有行，以便核对连续的前后像。
  const start = postgresUtc(new Date(history.start)), end = postgresUtc(new Date(history.end)), asOf = postgresUtc(new Date(history.asOf));
  const entries = bounded(await tx.$queryRaw<Array<StockTimeEntry & { operationType: string }>>(sql`
    WITH ledger AS NOT MATERIALIZED (
      SELECT id,"operationType","createdAt","onHandBefore","onHandAfter","quantityDelta","maintenanceQuantity","maintenanceDelta"
      FROM rental_stock_ledger_entries
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "itemGroupId"=${itemGroupId}
        AND "locationId"=${locationId} AND "createdAt"<=${asOf}
    )
    SELECT * FROM ledger
    WHERE "createdAt">=coalesce((SELECT max("createdAt") FROM ledger WHERE "createdAt"<${start}),${start})
      AND "createdAt"<=coalesce((SELECT min("createdAt") FROM ledger WHERE "createdAt">=${end}),${asOf})
    ORDER BY "createdAt",id LIMIT ${maxRows + 1}`));
  const last = entries.at(-1);
  const balance = last && last.createdAt.getTime() < history.end ? await tx.rentalStockBalance.findFirst({ where,
    select: { onHandQuantity: true, maintenanceQuantity: true, updatedAt: true } }) : null;
  const exits = await stockHandovers(tx, scope, pool, history);
  const timings = await returnTimings(tx, scope, entries.filter(row =>
    ["return_transfer", "maintenance_quarantine", "maintenance_release"].includes(row.operationType)).map(row => row.id));
  for (const exit of exits) timings.push({ ...exit, quantityDelta: -exit.quantity, maintenanceDelta: 0 });
  readStockTimeline(history, locationId, entries, balance, timings);
  const { byReservation } = await readUtilizationPossession(tx, scope, pool, history, []);
  // 实际逾期可跨过整个查询窗。即使计划到期在窗前，也要核对未释放份额和窗内才释放的原领取凭据。
  const from = new Date(history.start);
  const reservations = await tx.rentalReservation.findMany({ where: { ...where, createdAt: { lt: new Date(history.end) },
    OR: [{ endAt: { gt: from } }, { status: "FULFILLED" }, { status: "RELEASED", updatedAt: { gte: from } }],
    order: { tenantId, workspaceId, AND: [scope.orders] } }, select: {
    id: true, createdAt: true, startAt: true, endAt: true, expiresAt: true, quantity: true, releasedQuantity: true, status: true,
    orderLine: { select: { cancelledQuantity: true, orderId: true } }, orderId: true,
    order: { select: { cancelledAt: true, actualRentalStartAt: true, ruleSnapshot: true } } },
    orderBy: { id: "asc" }, take: maxRows + 1 });
  // 换入预占从实物交接时创建。稳定订单行上的早期取消量已经从换入件数扣除，只追到原预占。
  const cancellations = await stockCancellations(tx, scope, bounded(reservations)
    .filter(row => row.orderLine.cancelledQuantity > 0 && !byReservation.get(row.id)?.exchange).map(row => row.id));
  for (const row of reservations) {
    const pickup = byReservation.get(row.id), created = row.createdAt.getTime();
    const start = pickup?.reservedStart ?? row.startAt.getTime();
    // 超时任务最终写入 CANCELLED。原软预占在 expiresAt 已失效，扫描延迟不能延长占用。
    const end = Math.min(row.endAt.getTime(), row.order.cancelledAt?.getTime() ?? Infinity, row.expiresAt?.getTime() ?? Infinity);
    const until = Math.min(end, pickup?.start ?? history.end, history.end);
    const change = cancellations.get(row.id), cancelled = change ? change.quantity : 0;
    if (row.orderLine.orderId !== row.orderId || row.quantity <= 0 || row.releasedQuantity < 0 || row.releasedQuantity > row.quantity
      || typeof cancelled !== "number" || !Number.isSafeInteger(cancelled) || cancelled < 0 || cancelled > row.releasedQuantity
      || change && (!change.verified || !change.at || change.at.getTime() > Math.min(history.asOf, pickup?.start ?? Infinity))
      || (pickup?.quantity ?? 0) + cancelled > row.quantity) {
      history.gap("source_conflict", created, history.end, row.id);
      continue;
    }
    if (row.orderLine.cancelledQuantity && !pickup?.exchange && !change || (row.status === "EXPIRED" || row.status === "SOFT") && !row.expiresAt
      || row.status === "CANCELLED" && !row.order.cancelledAt) {
      history.gap("reservation_missing", created, end, row.id);
      continue;
    }
    const rule = row.order.ruleSnapshot as unknown as RentalRuleConfig;
    if (cancelled && change?.at) readReservationTimeline(history, change.id, locationId, cancelled, start, row.endAt.getTime(),
      created, Math.min(until, change.at.getTime()), rule);
    const kept = row.quantity - cancelled;
    if (!kept) continue;
    // 释放数同时包含起租前取消和各次真实归还。两种来源分别核对，不能用已释放量反推一次整单交接。
    if (pickup && (pickup.returned + cancelled !== row.releasedQuantity
      || row.status !== (pickup.returned === kept ? "RELEASED" : "FULFILLED"))) {
      history.gap("source_conflict", pickup.start, history.end, row.id);
      continue;
    }
    if ((row.status === "FULFILLED" || row.status === "RELEASED") && pickup?.quantity !== kept) {
      history.gap("pickup_missing", row.order.actualRentalStartAt?.getTime() ?? Math.max(start, created), history.end, row.id);
      continue;
    }
    if (!pickup && row.releasedQuantity > cancelled) history.gap("reservation_missing", created, until, row.id);
    else readReservationTimeline(history, row.id, locationId, kept, start, row.endAt.getTime(), created, until, rule);
  }
  const returns = await tx.rentalStockDisposition.findMany({ where: { ...where, assetId: null, receivedAt: { lt: new Date(history.end) },
    bufferUntil: { gt: new Date(history.start) }, order: { tenantId, workspaceId, AND: [scope.orders] } },
    select: { id: true, receivedAt: true, bufferUntil: true, quantity: true }, orderBy: { id: "asc" }, take: maxRows + 1 });
  for (const row of bounded(returns)) history.add("buffer", row.id, locationId, row.receivedAt.getTime(), row.bufferUntil.getTime(), row.quantity);
  return group.unit;
}
