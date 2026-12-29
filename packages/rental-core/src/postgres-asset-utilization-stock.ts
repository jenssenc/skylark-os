/** 数量库存只沿原地点流水积分。经营批次在册从原接收、拆并与交接取证，不能以同名批号分配订单。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { RentalRuleConfig } from "./contracts";
import { readReservationTimeline, readStockTimeline, type StockTimeAdjustment, type StockTimeEntry, type UtilizationHistory } from "./asset-utilization-history";
import { readLotPossessions, readStockPossession, type UtilizationPool, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { readLotMappings, type LotRead, type LotSourceReader } from "./postgres-asset-utilization-lot";
import { utilizationExitSource, type UtilizationExitAccess } from "./postgres-asset-utilization-exit";
import { listCleaningProgress } from "./postgres-work-order-cleaning";
import { cleaningNamespace } from "./work-order-cleaning";
import { postgresUtc } from "./postgres-utc";

const maxRows = 10000;
function bounded<T>(rows: T[]) {
  if (rows.length > maxRows) throw new ServiceUnavailableException("数量库存的原始来源超过读取上限");
  return rows;
}

/** 批次取全部实际交接。地点库存核期初和窗内的退出流水，并补查已交接但窗后才登记的减量。 */
async function stockHandovers(tx: Tx, { tenantId, workspaceId, assertExit }: UtilizationSourceScope,
  pool: UtilizationPool, history: UtilizationHistory, target: { ids: string[] } | { opening: number }) {
  const end = postgresUtc(new Date(history.end));
  const through = postgresUtc(new Date(history.asOf));
  const selected = "ids" in target ? sql`d."lotId" IN (${join(target.ids)}) AND d."handedOverAt"<${end}`
    : sql`l.id IS NOT NULL AND LEAST(d."handedOverAt",l."createdAt")<${end}
        AND GREATEST(d."handedOverAt",l."createdAt")>=${postgresUtc(new Date(target.opening))}`;
  type Handover = UtilizationExitAccess & { lotId: string; id: string; at: Date; postedAt: Date | null; quantity: number; verified: boolean };
  const rows = bounded(await tx.$queryRaw<Handover[]>(sql`
    SELECT d."lotId",d."stockLedgerEntryId" AS id,d."handedOverAt" AS at,l."createdAt" AS "postedAt",d.quantity,
      x."createdBy",x."locationId",x."targetLocationId",
      (x.id IS NOT NULL AND x."itemGroupId"=l."itemGroupId" AND x."locationId"=l."locationId"
        AND l."quantityDelta"=-d.quantity AND l."batchNo"=d."lotId" AND l."sourceDocumentNo"=d."exitId"
        AND l."operationType"=CASE x.type WHEN 'scrap' THEN 'scrap' ELSE 'retire' END
        AND l."entryKind"='single' AND d."handedOverAt"<=d."recordedAt"
        AND l."idempotencyKey"=('asset-exit:' || d."exitId") AND l.operator=d."recordedBy" AND l."maintenanceDelta"=0
        AND l."maintenanceQuantity">=0 AND l."reservedQuantity">=0
        AND l."onHandAfter">=l."maintenanceQuantity"::bigint+l."reservedQuantity"
        AND l."onHandBefore"::bigint-l."onHandAfter"=d.quantity AND l."createdAt"<=${through}) AS verified
    ${utilizationExitSource}
    LEFT JOIN rental_stock_ledger_entries l ON l."tenantId"=d."tenantId"
      AND l."workspaceId"=d."workspaceId" AND l.id=d."stockLedgerEntryId" AND l."itemGroupId"=${pool.itemGroupId}
      AND l."locationId"=${pool.locationId}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."recordedAt"<=${through}
      AND ${selected}
    ORDER BY d."handedOverAt",d."exitId" LIMIT ${maxRows + 1}`));
  for (const row of rows) if (row.verified) assertExit(row);
  return rows;
}

/** 同一期间、型号和地点共用退出、订单行和分配查询。退出用交接时点永久减量，不能按今日余额倒扣整个历史。 */
export async function readLotUtilization(tx: Tx, scope: UtilizationSourceScope, reads: LotRead[], readRentLot?: LotSourceReader) {
  const { lot: pool, history: window } = reads[0];
  const ids = reads.map(read => read.lot.id);
  const exits = await stockHandovers(tx, scope, pool, window, { ids });
  const byLot = new Map<string, typeof exits>();
  for (const row of exits) {
    const rows = byLot.get(row.lotId) ?? [];
    rows.push(row);
    byLot.set(row.lotId, rows);
  }
  // 退出单标为已处置但交接行丢失，同样不能把完整批次算作仍在册。仅返回本次有权核对的批次键。
  const missing = await tx.$queryRaw<{ id: string }[]>(sql`SELECT DISTINCT x."targetId" AS id FROM rental_asset_exits x
    WHERE x."tenantId"=${scope.tenantId} AND x."workspaceId"=${scope.workspaceId} AND x.kind='lot'
      AND x.status='disposed' AND x."targetId" IN (${join(ids)})
      AND NOT EXISTS (SELECT 1 FROM rental_asset_exit_dispositions d WHERE d."tenantId"=x."tenantId"
        AND d."workspaceId"=x."workspaceId" AND d."lotId"=x."targetId" AND d."exitId"=x.id)`);
  const unlinked = new Set(missing.map(row => row.id));
  for (const { lot, history, until } of reads) {
    const activated = Date.parse(lot.effectiveFrom);
    let from = activated, quantity = lot.quantity, sourceId = lot.id;
    if (unlinked.has(lot.id)) {
      history.gap("ledger_conflict", activated, until, lot.id);
      continue;
    }
    for (const exit of byLot.get(lot.id) ?? []) {
      const at = exit.at.getTime();
      if (!exit.verified || at < from || at >= until || exit.quantity <= 0 || exit.quantity > quantity) {
        history.gap("ledger_conflict", from, until, lot.id);
        quantity = 0;
        break;
      }
      history.add("registered", sourceId, lot.locationId, from, at, quantity);
      quantity -= exit.quantity;
      from = at;
      sourceId = exit.id;
    }
    history.add("registered", sourceId, lot.locationId, from, until, quantity);
    if (!readRentLot) history.gap("scope_limited", activated, quantity ? until : from);
  }
  if (readRentLot) {
    const mappings = await readLotMappings(tx, scope, reads, readRentLot);
    await readLotPossessions(tx, scope, pool, [...mappings.values()]);
  }
}

/** 旧整批恢复按处置时点修正流水默认时间。清洁分次恢复的流水时间即本次交接时间，不能套用最后一次恢复时点。 */
async function stockTimings(tx: Tx, { tenantId, workspaceId, orders, locations }: UtilizationSourceScope,
  { itemGroupId, locationId }: UtilizationPool, ids: string[]): Promise<StockTimeAdjustment[]> {
  if (!ids.length) return [];
  type Adjustment = StockTimeAdjustment & { cleaningId: string | null; peerLocation: string | null };
  const rows = await tx.$queryRaw<Adjustment[]>(sql`
    WITH requested AS (
      SELECT l.id,l."tenantId",l."workspaceId",l."itemGroupId",l."locationId",l."operationType",l."operationId",l."entryKind",l."createdAt",
        l."sourceDispositionId",l."sourceOrderId",l."sourceInspectionId",l."batchNo",l."idempotencyKey",l."requestFingerprint",
        l."quantityDelta",l."maintenanceDelta",l."sourceDocumentNo",l.operator,
        (o.id IS NOT NULL AND (l."sourceInspectionId" IS NULL OR i.id IS NOT NULL)) AS "verifiedOrder"
      FROM rental_stock_ledger_entries l
      LEFT JOIN rental_orders o ON o.id=l."sourceOrderId" AND o."tenantId"=l."tenantId" AND o."workspaceId"=l."workspaceId"
        AND o."orderNo"=l."sourceDocumentNo"
      LEFT JOIN rental_inspection_records i ON i.id=l."sourceInspectionId" AND i."orderId"=o.id AND i.stage='return'
        AND i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId"
      WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
        AND l."itemGroupId"=${itemGroupId} AND l."locationId"=${locationId} AND l.id IN (${join(ids)})
    )
    SELECT l.id,l."createdAt" AS "postedAt",l."quantityDelta",l."maintenanceDelta",
      CASE WHEN l."operationType"='maintenance_release' AND c.id IS NULL THEN d."restoredAt" ELSE l."createdAt" END AS at,
      (l."verifiedOrder" AND l."entryKind"='single' AND l."maintenanceDelta"<0 AND d."bufferUntil">=d."receivedAt"
        AND d."restoredQuantity" BETWEEN 0 AND d.quantity AND CASE
          WHEN l."operationType"='maintenance_write_off' THEN d.status='written_off'
            AND l."idempotencyKey"='disposition:' || d.id || ':maintenance-write-off'
            AND l."quantityDelta"=l."maintenanceDelta" AND -l."quantityDelta"::bigint=d.quantity-d."restoredQuantity"::bigint
          WHEN c.id IS NULL THEN l."quantityDelta"=0 AND l."idempotencyKey"='disposition:' || d.id || ':maintenance-release'
            AND d.status='restored' AND d."restoredQuantity"=d.quantity AND -l."maintenanceDelta"::bigint=d.quantity
            AND d."restoredBy"=l.operator AND d."restoredAt">=d."bufferUntil"
          ELSE l."quantityDelta"=0 AND c.response#>>'{request,source,workOrderId}' IS NOT NULL
            AND l."createdAt">=d."bufferUntil" AND -l."maintenanceDelta"::bigint<=d."restoredQuantity" END) AS verified,
      c.response#>>'{request,source,workOrderId}' AS "cleaningId",NULL::text AS "peerLocation"
    FROM requested l LEFT JOIN rental_stock_dispositions d ON d.id=l."sourceDispositionId"
      AND d."tenantId"=l."tenantId" AND d."workspaceId"=l."workspaceId" AND d."assetId" IS NULL
      AND d."orderId"=l."sourceOrderId" AND d."itemGroupId"=l."itemGroupId" AND d."locationId"=l."locationId"
      AND d."returnBatchKey"=l."batchNo" AND d."inspectionId" IS NOT DISTINCT FROM l."sourceInspectionId"
    LEFT JOIN rental_order_idempotency_records c ON l."operationType"='maintenance_release'
      AND c."tenantId"=d."tenantId" AND c."workspaceId"=d."workspaceId"
      AND c."orderId"=d."orderId" AND c.action=${cleaningNamespace} AND c."idempotencyKey"=l."operationId" AND c.status='succeeded'
      AND c.response#>>'{receipt,status}'='committed' AND c.response#>>'{receipt,action}'='restore'
      AND c.response#>>'{receipt,stockLedgerEntryId}'=l.id AND c.response#>>'{request,source,dispositionId}'=d.id
    WHERE l."operationType" IN ('maintenance_release','maintenance_write_off')
    UNION ALL
    SELECT l.id,l."createdAt",l."quantityDelta",l."maintenanceDelta",
      CASE WHEN l."operationType"='transfer' THEN l."createdAt" ELSE d.received END,
      CASE WHEN l."operationType"='maintenance_quarantine' THEN l."verifiedOrder" AND d.received=d.latest AND l."entryKind"='single'
        AND d.quantity BETWEEN 1 AND r."releasedQuantity" AND r."releasedQuantity"<=r.quantity
        AND l."quantityDelta"=0 AND l."maintenanceDelta">0 AND l."maintenanceDelta"=d.held
      ELSE peer.id IS NOT NULL AND peer."locationId"<>l."locationId" AND peer."quantityDelta"=-l."quantityDelta"::bigint
        AND l."quantityDelta"<>0 AND (l."entryKind"='out')=(l."quantityDelta"<0) AND l."maintenanceDelta"=0 AND peer."maintenanceDelta"=0
        AND peer."onHandAfter"::bigint-peer."onHandBefore"=peer."quantityDelta" AND peer."requestFingerprint"=l."requestFingerprint"
        AND CASE WHEN l."operationType"='transfer' THEN l."sourceOrderId" IS NULL AND peer."createdAt"=l."createdAt"
          ELSE l."verifiedOrder" AND d.received=d.latest AND d.quantity=abs(l."quantityDelta"::bigint)
            AND d.quantity<=r."releasedQuantity" AND r."releasedQuantity"<=r.quantity END
      END,NULL::text,peer."locationId"
    FROM requested l LEFT JOIN rental_stock_ledger_entries peer ON l."operationType" IN ('transfer','return_transfer')
      AND peer."workspaceId"=l."workspaceId" AND peer."tenantId"=l."tenantId" AND peer."idempotencyKey"=l."idempotencyKey"
      AND peer."entryKind"=CASE l."entryKind" WHEN 'out' THEN 'in' WHEN 'in' THEN 'out' END
      AND peer."operationType"=l."operationType" AND peer."operationId"=l."operationId" AND peer."itemGroupId"=l."itemGroupId"
      AND peer."sourceOrderId" IS NOT DISTINCT FROM l."sourceOrderId" AND peer."batchNo" IS NOT DISTINCT FROM l."batchNo"
      AND peer."sourceDocumentNo" IS NOT DISTINCT FROM l."sourceDocumentNo"
      AND peer."sourceInspectionId" IS NOT DISTINCT FROM l."sourceInspectionId"
    LEFT JOIN rental_reservations r ON r."tenantId"=l."tenantId" AND r."workspaceId"=l."workspaceId" AND r."orderId"=l."sourceOrderId"
      AND r."itemGroupId"=l."itemGroupId" AND (l."operationType"<>'return_transfer'
        OR r."locationId"=CASE WHEN l."entryKind"='out' THEN l."locationId" ELSE peer."locationId" END)
      AND l."idempotencyKey"=(CASE l."operationType" WHEN 'return_transfer' THEN 'return-transfer:' ELSE 'return-quarantine:' END
        || encode(sha256(convert_to(r."orderId" || ':' || l."batchNo" || ':' || r.id,'UTF8')), 'hex'))
    CROSS JOIN LATERAL (
      SELECT min("receivedAt") AS received,max("receivedAt") AS latest,sum(quantity) AS quantity,
        -- 同一预占内可同时有实收即恢复和隔离的份额。后续恢复必须仍计入当时的隔离量。
        sum(quantity) FILTER (WHERE l."operationType"='maintenance_quarantine' AND (s.status<>'restored'
          OR s."restoredAt"<>s."receivedAt" OR EXISTS (SELECT 1 FROM rental_stock_ledger_entries h
            WHERE h."tenantId"=s."tenantId" AND h."workspaceId"=s."workspaceId" AND h."sourceDispositionId"=s.id
              AND h."operationType"='maintenance_release'))) AS held
      FROM rental_stock_dispositions s WHERE "tenantId"=l."tenantId" AND "workspaceId"=l."workspaceId"
        AND "orderId"=l."sourceOrderId" AND "itemGroupId"=l."itemGroupId" AND "returnBatchKey"=l."batchNo" AND "assetId" IS NULL
        AND "locationId"=CASE WHEN l."entryKind"='out' THEN peer."locationId" ELSE l."locationId" END
        AND "inspectionId" IS NOT DISTINCT FROM l."sourceInspectionId"
        AND starts_with("dedupeKey",l."batchNo" || ':' || r.id || ':')
    ) d WHERE l."operationType" IN ('transfer','return_transfer','maintenance_quarantine')`);
  if (rows.length !== ids.length || new Set(rows.map(row => row.id)).size !== ids.length)
    throw new ConflictException("调拨、归还或处置与库存流水无法逐项对应");
  if (locations && rows.some(row => row.peerLocation !== null && !locations.includes(row.peerLocation)))
    throw new ForbiddenException("库存调拨涉及当前授权以外的地点");
  // 多次恢复只核一次原工单修订链。复用原校验核操作指纹、每次验收余量、释放键及对应流水的数量和时间。
  const cleaningIds = [...new Set(rows.flatMap(row => row.cleaningId === null ? [] : [row.cleaningId]))];
  if (cleaningIds.length) {
    const scope = { tenantId, workspaceId };
    const where = { itemGroupId, locationId, assetId: null, order: { is: { ...scope, AND: [orders] } } };
    const works = await tx.rentalWorkOrder.findMany({ where: { ...scope, ...where, type: "cleaning", id: { in: cleaningIds } } });
    const progress = await listCleaningProgress(tx, scope, works, where);
    for (const row of rows) {
      if (row.cleaningId !== null && !progress.get(row.cleaningId)?.restoredQuantity) row.verified = false;
    }
  }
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
  const entries = bounded(await tx.$queryRaw<Array<StockTimeEntry & { operationType: string; assetExit: boolean }>>(sql`
    WITH ledger AS NOT MATERIALIZED (
      SELECT id,"operationType","createdAt","onHandBefore","onHandAfter","quantityDelta","maintenanceQuantity","maintenanceDelta",
        starts_with("idempotencyKey",'asset-exit:') AS "assetExit"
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
  const opening = Math.min(history.start, entries[0]?.createdAt.getTime() ?? history.start);
  const exits = await stockHandovers(tx, scope, pool, history, { opening });
  const linked = new Set(exits.map(row => row.id));
  for (const row of entries) {
    if (row.assetExit && row.createdAt.getTime() < history.end && !linked.has(row.id))
      history.gap("ledger_conflict", history.start, history.end, row.id);
  }
  const timings = await stockTimings(tx, scope, pool, entries.filter(row =>
    ["transfer", "return_transfer", "maintenance_quarantine", "maintenance_release", "maintenance_write_off"]
      .includes(row.operationType)).map(row => row.id));
  for (const exit of exits) timings.push({ ...exit, quantityDelta: -exit.quantity, maintenanceDelta: 0 });
  readStockTimeline(history, locationId, entries, balance, timings);
  const { byReservation } = await readStockPossession(tx, scope, pool, history);
  // 实际逾期可跨过整个查询窗。即使计划到期在窗前，也要核对未释放份额和窗内才释放的原领取凭据。
  const from = new Date(history.start);
  const reservationWindow: Prisma.RentalReservationWhereInput = { ...where, createdAt: { lt: new Date(history.end) },
    OR: [{ endAt: { gt: from } }, { status: "FULFILLED" }, { status: "RELEASED", updatedAt: { gte: from } }] };
  const returnWindow = { ...where, assetId: null, receivedAt: { lt: new Date(history.end) }, bufferUntil: { gt: from } };
  const visible = { tenantId, workspaceId, AND: [scope.orders] };
  if (Object.keys(scope.orders).length) {
    // 未分配的预占或异地归还可能没有本池的分配行。只核获权池是否有缺口，不返回受限订单或交接时间。
    const hidden = await tx.rentalOrder.findFirst({ where: { tenantId, workspaceId, NOT: scope.orders,
      OR: [{ reservations: { some: reservationWindow } }, { stockDispositions: { some: returnWindow } }] },
      select: { workspaceId: true } });
    if (hidden) history.gap("scope_limited");
  }
  const reservations = bounded(await tx.rentalReservation.findMany({ where: { ...reservationWindow, order: visible }, select: {
    id: true, createdAt: true, startAt: true, endAt: true, expiresAt: true, quantity: true, releasedQuantity: true, status: true,
    orderLine: { select: { cancelledQuantity: true, orderId: true } }, orderId: true },
    orderBy: { id: "asc" }, take: maxRows + 1 }));
  // 仅在原事务内补获权订单的交接与两项冻结缓冲，不为每个型号带回整份规则正文。
  const ids = [...new Set(reservations.map(row => row.orderId))];
  type Booking = { id: string; cancelledAt: Date | null; actualRentalStartAt: Date | null; rule: RentalRuleConfig };
  const bookings = ids.length ? await tx.$queryRaw<Booking[]>(sql`
    SELECT id,"cancelledAt","actualRentalStartAt",jsonb_build_object('fulfillment',jsonb_build_object(
      'pickupBufferMinutes',"ruleSnapshot"#>'{fulfillment,pickupBufferMinutes}',
      'returnBufferMinutes',"ruleSnapshot"#>'{fulfillment,returnBufferMinutes}')) AS rule
    FROM rental_orders WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id IN (${join(ids)})`) : [];
  const orders = new Map(bookings.map(row => [row.id, row]));
  // 换入预占从实物交接时创建。稳定订单行上的早期取消量已经从换入件数扣除，只追到原预占。
  const cancellations = await stockCancellations(tx, scope, reservations
    .filter(row => row.orderLine.cancelledQuantity > 0 && !byReservation.get(row.id)?.exchange).map(row => row.id));
  for (const row of reservations) {
    const pickup = byReservation.get(row.id), created = row.createdAt.getTime();
    const order = orders.get(row.orderId);
    if (!order) {
      history.gap("reservation_missing", created, history.end, row.id);
      continue;
    }
    const start = pickup?.reservedStart ?? row.startAt.getTime();
    // 超时任务最终写入 CANCELLED。原软预占在 expiresAt 已失效，扫描延迟不能延长占用。
    const end = Math.min(row.endAt.getTime(), order.cancelledAt?.getTime() ?? Infinity, row.expiresAt?.getTime() ?? Infinity);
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
      || row.status === "CANCELLED" && !order.cancelledAt) {
      history.gap("reservation_missing", created, end, row.id);
      continue;
    }
    const { rule } = order;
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
      history.gap("pickup_missing", order.actualRentalStartAt?.getTime() ?? Math.max(start, created), history.end, row.id);
      continue;
    }
    if (!pickup && row.releasedQuantity > cancelled) history.gap("reservation_missing", created, until, row.id);
    else readReservationTimeline(history, row.id, locationId, kept, start, row.endAt.getTime(), created, until, rule);
  }
  const returns = await tx.rentalStockDisposition.findMany({ where: { ...returnWindow, order: visible },
    select: { id: true, receivedAt: true, bufferUntil: true, quantity: true }, orderBy: { id: "asc" }, take: maxRows + 1 });
  for (const row of bounded(returns)) history.add("buffer", row.id, locationId, row.receivedAt.getTime(), row.bufferUntil.getTime(), row.quantity);
  return group.unit;
}
