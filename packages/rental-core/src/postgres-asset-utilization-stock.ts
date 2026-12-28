/** 数量库存只沿原地点流水积分。经营批次在册从原接收、拆并与交接取证，不能以同名批号分配订单。 */
import { ConflictException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { CompositionMemberSource } from "./fixed-compositions";
import { bufferedRentalPeriod } from "./occupancy";
import type { RentalRuleConfig } from "./contracts";
import { readStockTimeline, type UtilizationHistory } from "./asset-utilization-history";
import { readUtilizationPossession, type UtilizationPool, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";

const maxRows = 10000;
function bounded<T>(rows: T[]) {
  if (rows.length > maxRows) throw new ServiceUnavailableException("数量库存的原始来源超过读取上限");
  return rows;
}

export async function readLotUtilization(tx: Tx, { tenantId, workspaceId }: UtilizationSourceScope,
  lot: CompositionMemberSource, history: UtilizationHistory) {
  const [index] = await tx.$queryRaw<{ effectiveTo: Date | null }[]>(sql`SELECT "effectiveTo" FROM rental_operating_lots
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${lot.id} AND revision=${lot.revision}
    AND "locationId"=${lot.locationId} AND "itemGroupId"=${lot.itemGroupId} AND quantity=${lot.quantity}`);
  if (!index || Date.parse(lot.sourceRecordedAt) > history.asOf) throw new ConflictException("经营批次依据已变化");
  const end = Math.min(history.end, index.effectiveTo?.getTime() ?? history.end);
  const activated = Date.parse(lot.effectiveFrom);
  if (activated >= end) return;
  const exits = await tx.$queryRaw<Array<{ id: string; at: Date; quantity: number; verified: boolean }>>(sql`
    SELECT d."stockLedgerEntryId" AS id,d."handedOverAt" AS at,d.quantity,
      (l.id IS NOT NULL AND l."quantityDelta"=-d.quantity AND l."batchNo"=d."lotId" AND l."sourceDocumentNo"=d."exitId"
        AND l."operationType" IN ('retire','scrap') AND l."entryKind"='single' AND d."handedOverAt"<=d."recordedAt") AS verified
    FROM rental_asset_exit_dispositions d LEFT JOIN rental_stock_ledger_entries l ON l."tenantId"=d."tenantId"
      AND l."workspaceId"=d."workspaceId" AND l.id=d."stockLedgerEntryId" AND l."itemGroupId"=${lot.itemGroupId}
      AND l."locationId"=${lot.locationId}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."lotId"=${lot.id}
      AND d."recordedAt"<=${new Date(history.asOf)} AND d."handedOverAt"<${new Date(end)}
    ORDER BY d."handedOverAt",d."exitId" LIMIT ${maxRows + 1}`);
  let from = activated, quantity = lot.quantity, sourceId = lot.id;
  for (const exit of bounded(exits)) {
    const at = exit.at.getTime();
    if (!exit.verified || at < from || exit.quantity <= 0 || exit.quantity > quantity) {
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

export async function readStockUtilization(tx: Tx, scope: UtilizationSourceScope, pool: UtilizationPool, history: UtilizationHistory) {
  const { tenantId, workspaceId } = scope, { itemGroupId, locationId } = pool;
  const where = { tenantId, workspaceId, itemGroupId, locationId };
  const group = await tx.rentalItemGroup.findFirst({ where: { id: itemGroupId, tenantId, workspaceId, inventoryMode: "QUANTITY" },
    select: { unit: true } });
  if (!group || !await tx.rentalFulfillmentLocation.findFirst({ where: { id: locationId, tenantId, workspaceId }, select: { id: true } }))
    throw new NotFoundException("当前范围内没有此数量库存型号或地点");
  // 起点前最后一批流水提供期初，终点后的首批前像用来核对期末。无需扫描全部历史或拿今天余额作期初。
  const first = await tx.rentalStockLedgerEntry.findFirst({ where: { ...where, createdAt: { lt: new Date(history.start) } },
    orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  const next = await tx.rentalStockLedgerEntry.findFirst({ where: { ...where, createdAt: { gte: new Date(history.end), lte: new Date(history.asOf) } },
    orderBy: { createdAt: "asc" }, select: { createdAt: true } });
  const entries = await tx.rentalStockLedgerEntry.findMany({ where: { ...where,
    createdAt: { gte: first?.createdAt ?? new Date(history.start), ...(next ? { lte: next.createdAt } : { lt: new Date(history.end) }) } },
    select: { id: true, createdAt: true, onHandBefore: true, onHandAfter: true, quantityDelta: true, maintenanceQuantity: true, maintenanceDelta: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: maxRows + 1 });
  const balance = await tx.rentalStockBalance.findFirst({ where, select: { onHandQuantity: true, maintenanceQuantity: true, updatedAt: true } });
  readStockTimeline(history, locationId, bounded(entries), balance);
  const pickups = await readUtilizationPossession(tx, scope, pool, history, []);
  const reservations = await tx.rentalReservation.findMany({ where: { ...where, createdAt: { lt: new Date(history.end) },
    endAt: { gt: new Date(history.start) }, order: { tenantId, workspaceId, AND: [scope.orders] } }, select: {
    id: true, createdAt: true, startAt: true, endAt: true, expiresAt: true, quantity: true, releasedQuantity: true, status: true,
    order: { select: { cancelledAt: true, actualRentalStartAt: true, ruleSnapshot: true } } },
    orderBy: { id: "asc" }, take: maxRows + 1 });
  for (const row of bounded(reservations)) {
    const pickup = pickups.get(row.id), start = row.startAt.getTime(), created = row.createdAt.getTime();
    const end = Math.min(row.endAt.getTime(), row.order.cancelledAt?.getTime() ?? Infinity,
      row.status === "EXPIRED" || row.status === "SOFT" ? row.expiresAt?.getTime() ?? Infinity : Infinity);
    const rule = row.order.ruleSnapshot as unknown as RentalRuleConfig;
    const buffer = Date.parse(bufferedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(), rule).startAt);
    const until = Math.min(end, pickup?.start ?? history.end, history.end);
    if (row.quantity <= 0 || row.releasedQuantity > row.quantity || (pickup?.quantity ?? 0) > row.quantity) {
      history.gap("source_conflict", Math.max(created, buffer), end, row.id);
      continue;
    }
    if (!pickup && (row.status === "FULFILLED" || row.status === "RELEASED" && row.order.actualRentalStartAt)) {
      history.gap("pickup_missing", row.order.actualRentalStartAt?.getTime() ?? start, history.end, row.id);
      continue;
    }
    if (row.releasedQuantity > (pickup?.quantity ?? 0) && !row.order.cancelledAt || row.status === "EXPIRED" && !row.expiresAt) {
      history.gap("reservation_missing", Math.max(created, buffer), until, row.id);
      continue;
    }
    if (Math.max(buffer, created) < Math.min(start, until))
      history.add("buffer", row.id, locationId, Math.max(buffer, created), Math.min(start, until), row.quantity);
    if (Math.max(start, created) < until) history.add("reserved", row.id, locationId, Math.max(start, created), until, row.quantity);
  }
  const returns = await tx.rentalStockDisposition.findMany({ where: { ...where, assetId: null, receivedAt: { lt: new Date(history.end) },
    bufferUntil: { gt: new Date(history.start) }, order: { tenantId, workspaceId, AND: [scope.orders] } },
    select: { id: true, receivedAt: true, bufferUntil: true, quantity: true }, orderBy: { id: "asc" }, take: maxRows + 1 });
  for (const row of bounded(returns)) history.add("buffer", row.id, locationId, row.receivedAt.getTime(), row.bufferUntil.getTime(), row.quantity);
  return group.unit;
}
