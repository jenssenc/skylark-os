/** 在调用方原事务内读取有效预占、实物分配和管控。周期复核只取原订单涉及的库存池。 */
import type { $Enums } from "@prisma/client";
import { ACTIVE_ASSIGNMENTS } from "./allocation-policy";
import type { RentalRuleConfig } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { reservedRentalPeriod } from "./occupancy";
import { isLocalDelivery, readDispatchLoads } from "./postgres-dispatch-occupancy";
import { readAssetControlReservations } from "./postgres-asset-control-read";
import type { ActiveReservationRow } from "./postgres-core-facts";

export const ACTIVE_RESERVATION_STATES: $Enums.RentalReservationState[] = ["SOFT", "CONFIRMED", "FULFILLED"];

export async function readInventoryReservations(client: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  now: Date, scope?: { itemGroupIds: string[]; locationIds: string[]; assetIds: string[] }): Promise<ActiveReservationRow[]> {
  const reservations = await readOrderReservations(client, tenantId, workspaceId, now, scope);
  const controls = await readAssetControlReservations(client, tenantId, workspaceId, scope?.assetIds);
  return [...reservations, ...controls];
}

/** 召回另核原件的管控和在途，不需要重复载入整个空间的限制。 */
export async function readOrderReservations(client: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  now: Date, scope?: { itemGroupIds: string[]; locationIds: string[] }): Promise<ActiveReservationRow[]> {
  const rows = await client.rentalReservation.findMany({
    where: {
      tenantId, workspaceId,
      ...(scope && { itemGroupId: { in: scope.itemGroupIds }, locationId: { in: scope.locationIds } }),
      status: { in: ACTIVE_RESERVATION_STATES },
      OR: [{ expiresAt: null }, { expiresAt: { gte: now } }]
    },
    select: {
      orderId: true, orderLineId: true, itemGroupId: true, locationId: true,
      quantity: true, releasedQuantity: true, startAt: true, endAt: true, status: true,
      order: { select: {
        ruleSnapshot: true, fulfillmentMode: true,
        allocations: { where: { status: { in: ACTIVE_ASSIGNMENTS } }, select: { orderLineId: true, itemGroupId: true, assetId: true } }
      } }
    }
  });
  const loads = await readDispatchLoads(client, tenantId, workspaceId, rows.flatMap(row =>
    row.status === "CONFIRMED" && isLocalDelivery(row.order.fulfillmentMode) ? [row.orderId] : []));
  return rows.map(row => ({
    orderId: row.orderId,
    assetIds: row.order.allocations
      .filter(allocation => allocation.orderLineId === row.orderLineId && (!allocation.itemGroupId || allocation.itemGroupId === row.itemGroupId))
      .map(allocation => allocation.assetId).filter((assetId): assetId is string => Boolean(assetId)),
    itemGroupId: row.itemGroupId,
    locationId: row.locationId,
    quantity: Math.max(0, row.quantity - row.releasedQuantity),
    ...reservedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(), row.status, row.order.ruleSnapshot as unknown as RentalRuleConfig,
      now, loads.get(row.orderId))
  }));
}
