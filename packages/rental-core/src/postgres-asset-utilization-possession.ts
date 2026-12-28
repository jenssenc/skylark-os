/** 仅取原分配、实物交接和换货凭据。分批归还按原领取数量守恒，缺少交接时点不采用计划归还时间。 */
import { ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { assetProfileId } from "./asset-operating-profile";
import { assetPossession, type CarrierPossessionEvent } from "./asset-possession";
import { bufferedRentalPeriod } from "./occupancy";
import type { RentalRuleConfig } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetSiteChange, UtilizationHistory } from "./asset-utilization-history";

export interface UtilizationPool { itemGroupId: string; locationId: string }
export interface UtilizationSourceScope {
  tenantId: string; workspaceId: string;
  orders: Prisma.RentalOrderWhereInput;
  locations?: readonly string[];
}
const sourceLimit = 10000;
const proof = z.object({
  pickupReceipt: allocationPickupReceiptSchema,
  returnReceipt: z.object({ batchId: z.string().min(1).max(191), returnedAt: z.string().datetime({ offset: true }),
    quantity: z.number().int().positive(), sourceAllocationId: assetProfileId, orderLineId: assetProfileId }).optional(),
  exchangeId: assetProfileId.optional(), reservationId: assetProfileId.optional(), locationId: assetProfileId.optional()
});
interface AllocationRow {
  id: string; orderId: string; orderLineId: string; assetId: string | null; quantity: number; status: string; metadata: unknown;
  itemGroupId: string | null; fulfillmentMode: string; actualRentalStartAt: Date | null; startAt: Date; endAt: Date;
  locationId: string; reservationId: string | null; receivedAt: Date | null; arrival: string | null;
  dispositionId: string | null; bufferUntil: Date | null; rule: RentalRuleConfig;
}

function bounded<T>(rows: T[]) {
  if (rows.length > sourceLimit) throw new ServiceUnavailableException("履约来源超过读取上限，请缩小经营范围");
  return rows;
}

/** 按订单一次取得原交寄证据，避免为同一订单的每个分配分别查询。 */
async function carrierEvidence(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope, rows: AllocationRow[]) {
  const ids = [...new Set(rows.filter(row => row.fulfillmentMode === "carrier_shipping").map(row => row.orderId))];
  const byOrder = new Map<string, CarrierPossessionEvent[]>();
  if (!ids.length) return byOrder;
  const events = await tx.$queryRaw<Array<{ id: string; orderId: string; type: CarrierPossessionEvent["type"]; at: Date; proof: unknown }>>(sql`
    SELECT id,"orderId",type,"occurredAt" AS at,
      CASE WHEN octet_length("evidenceFileAssetIds"::text) <= 16384 THEN "evidenceFileAssetIds" END AS proof
    FROM rental_carrier_shipment_events WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND "orderId" IN (${join(ids)}) AND type IN ('customer_signed','customer_handoff')
    ORDER BY "occurredAt", id LIMIT ${sourceLimit + 1}`);
  const evidence = z.array(assetProfileId).min(1).max(50);
  for (const event of bounded(events)) {
    const list = byOrder.get(event.orderId) ?? [];
    list.push({ id: event.id, type: event.type, at: event.at.toISOString(), verified: evidence.safeParse(event.proof).success });
    byOrder.set(event.orderId, list);
  }
  return byOrder;
}

export async function readUtilizationPossession(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope,
  subject: { assetId: string } | UtilizationPool, history: UtilizationHistory, sites: AssetSiteChange[]) {
  const { tenantId, workspaceId } = scope;
  const serialized = "assetId" in subject;
  const all = await tx.$queryRaw<AllocationRow[]>(sql`
    SELECT a.id,a."orderId",a."orderLineId",a."assetId",a.quantity,a.status,a."itemGroupId",
      CASE WHEN octet_length(a.metadata::text)<=16384 THEN a.metadata END AS metadata,
      o."fulfillmentMode",o."actualRentalStartAt",o."startAt",coalesce(o."effectiveEndAt",o."endAt") AS "endAt",
      jsonb_build_object('fulfillment',o."ruleSnapshot"->'fulfillment') AS rule,
      coalesce(r."locationId",o."fulfillmentLocationId") AS "locationId",r.id AS "reservationId",
      d.id AS "dispositionId",d."receivedAt",d."locationId" AS arrival,d."bufferUntil"
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    JOIN rental_order_lines l ON l.id=a."orderLineId" AND l."orderId"=o.id
    LEFT JOIN rental_reservations r ON r."orderId"=o.id AND r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=a."itemGroupId"
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
    LEFT JOIN rental_stock_dispositions d ON d."orderId"=o.id AND d."tenantId"=o."tenantId" AND d."workspaceId"=o."workspaceId"
      AND d."itemGroupId"=a."itemGroupId" AND d."assetId" IS NOT DISTINCT FROM a."assetId" AND d.quantity=a.quantity
      AND d."dedupeKey"=concat(d."returnBatchKey",':',r.id,':',a.id)
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      AND ${serialized ? sql`a."assetId"=${subject.assetId}` : sql`a."assetId" IS NULL AND a."itemGroupId"=${subject.itemGroupId}
        AND coalesce(r."locationId",o."fulfillmentLocationId")=${subject.locationId}`}
      AND (a.status IN ('returned','picked_up') OR a.metadata->'pickupReceipt' IS NOT NULL)
      AND o."createdAt" < ${new Date(history.end)}
    ORDER BY a.id LIMIT ${sourceLimit + 1}`);
  const orderIds = [...new Set(bounded(all).map(row => row.orderId))];
  const visible = new Set(orderIds.length ? (await tx.rentalOrder.findMany({ where: { tenantId, workspaceId,
    id: { in: orderIds }, AND: [scope.orders] }, select: { id: true }, take: sourceLimit })).map(row => row.id) : []);
  const rows = all.filter(row => visible.has(row.orderId) && (!scope.locations || scope.locations.includes(row.locationId)
    && (!row.arrival || scope.locations.includes(row.arrival))));
  if (rows.length !== all.length) history.gap("scope_limited");
  const carrier = await carrierEvidence(tx, scope, rows);
  const byId = new Map(rows.map(row => [row.id, row]));
  const totals = new Map<string, number>();
  const parsed = new Map(rows.map(row => [row.id, proof.safeParse(row.metadata).data]));
  const byReservation = new Map<string, { quantity: number; start: number }>();
  if (byId.size !== rows.length) {
    history.gap("source_conflict");
    return byReservation;
  }
  for (const row of rows) {
    const source = parsed.get(row.id)?.pickupReceipt.sourceAllocationId;
    if (source) totals.set(source, (totals.get(source) ?? 0) + row.quantity);
  }
  for (const row of rows) {
    const meta = parsed.get(row.id), pickup = meta?.pickupReceipt;
    const earliest = row.startAt.getTime();
    if (!pickup || !meta) {
      const until = row.receivedAt?.getTime() ?? history.end;
      history.gap("pickup_missing", earliest < until ? earliest : history.start, until, row.id);
      continue;
    }
    const start = Date.parse(pickup.pickedUpAt), source = byId.get(pickup.sourceAllocationId);
    if (start >= history.end) continue;
    const origin = source && parsed.get(source.id)?.pickupReceipt;
    const receipt = meta.returnReceipt;
    if (!origin || !source || origin.sourceAllocationId !== source.id || !row.reservationId
      || source.orderId !== row.orderId || source.orderLineId !== row.orderLineId
      || source.itemGroupId !== row.itemGroupId || source.reservationId !== row.reservationId
      || origin.quantity !== pickup.quantity || origin.batchId !== pickup.batchId || origin.basis !== pickup.basis
      || origin.pickedUpAt !== pickup.pickedUpAt || origin.recordedAt !== pickup.recordedAt
      || pickup.orderLineId !== row.orderLineId || totals.get(source.id) !== pickup.quantity
      || row.quantity < 1 || (serialized && (row.quantity !== 1 || source.id !== row.id))
      || meta.locationId && meta.locationId !== row.locationId || source.id !== row.id && !receipt
      || receipt && (row.status !== "returned" || receipt.sourceAllocationId !== source.id
        || receipt.quantity !== row.quantity || receipt.orderLineId !== row.orderLineId)) {
      history.gap("source_conflict", start, history.end, row.id);
      continue;
    }
    if (Date.parse(pickup.recordedAt) > history.asOf) {
      history.gap("history_missing", start, history.end, row.id);
      continue;
    }
    // 原分配拆成数份归还，先核守恒，再沿同一次实际领取判断每份的终点。整单归还须精确绑定处置键。
    const returned = receipt ?? (row.dispositionId && row.receivedAt && row.status === "returned"
      ? { returnedAt: row.receivedAt.toISOString(), batchId: row.dispositionId } : null);
    const carrierOrder = row.fulfillmentMode === "carrier_shipping";
    const possession = assetPossession({ id: source.id, orderLineId: row.orderLineId, itemGroupId: row.itemGroupId,
      assetNo: null, quantity: 1, status: row.status, current: true, assignedAt: null,
      exchangeId: meta.exchangeId ?? null, pickupReceipt: pickup,
      returnReceipt: returned && { sourceAllocationId: source.id, orderLineId: row.orderLineId, quantity: 1,
        batchId: returned.batchId, returnedAt: returned.returnedAt } }, carrierOrder ? {
      orderStartAt: row.actualRentalStartAt?.toISOString() ?? null, events: carrier.get(row.orderId) ?? []
    } : undefined);
    if (possession.status !== "closed" && possession.status !== "open") {
      history.gap(possession.status === "missing" ? "return_missing" : "source_conflict", start, history.end, row.id);
      continue;
    }
    const until = possession.endAt ? Date.parse(possession.endAt) : history.end;
    history.add("rented", row.id, row.locationId, start, until, row.quantity);
    const previous = byReservation.get(row.reservationId);
    byReservation.set(row.reservationId, { quantity: (previous?.quantity ?? 0) + row.quantity,
      start: Math.min(start, previous?.start ?? start) });
    if (serialized) {
      sites.push({ sourceId: row.id, locationId: row.locationId, at: start });
      if (row.receivedAt && row.arrival) sites.push({ sourceId: row.id, locationId: row.arrival, at: row.receivedAt.getTime() });
    }
    if (serialized && row.dispositionId && row.receivedAt && row.bufferUntil && row.arrival) {
      history.add("buffer", row.dispositionId, row.arrival,
        row.receivedAt.getTime(), row.bufferUntil.getTime(), row.quantity);
    }
    if (serialized && row.reservationId) {
      const period = bufferedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(), row.rule);
      history.add("buffer", row.reservationId, row.locationId, Date.parse(period.startAt), earliest);
    }
  }
  return byReservation;
}
