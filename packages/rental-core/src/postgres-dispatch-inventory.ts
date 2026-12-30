/** 配送沿原库存锁和原余额复核从装车起的整段占用。原预占已经含套内件和散租行，
 * 同车多单只调整各自原行的起止，不能再把装车数量追加为一笔新需求。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { RentalInventoryMode } from "./contracts";
import { peakReservedQuantity } from "./occupancy";
import { readOrderReservations } from "./postgres-inventory-reservations";
import { partnerPoolKey, type PartnerWindow } from "./postgres-partner-supply";
import { readWaitlistBalances } from "./postgres-waitlist-matching";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchOrder } from "./postgres-dispatch-source";
import type { DispatchItem } from "./transport-dispatch";

export interface DispatchCargo {
  order: DispatchOrder;
  items: DispatchItem[];
  period: { startAt: string; endAt: string };
}

type Pool = { inventoryMode: RentalInventoryMode; orders: Map<string, number>; withheld: number };

export async function checkDispatchInventory(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  locationId: string, cargo: Map<string, DispatchCargo>, writing: boolean) {
  if (!cargo.size) return;
  const { tenantId, workspaceId } = actor;
  const pools = new Map<string, Pool>();
  for (const { order } of cargo.values()) {
    for (const row of order.reservations) {
      if (row.status !== "CONFIRMED" || row.releasedQuantity === row.quantity) continue;
      const inventoryMode = inventoryModeFor(row.itemGroup.inventoryMode);
      const pool = pools.get(row.itemGroupId) ?? { inventoryMode, orders: new Map<string, number>(), withheld: 0 };
      if (row.locationId !== locationId || pool.inventoryMode !== inventoryMode) throw new ConflictException("装车库存池来源不一致");
      pool.orders.set(order.id, (pool.orders.get(order.id) ?? 0) + row.quantity - row.releasedQuantity);
      pools.set(row.itemGroupId, pool);
    }
  }
  const targets = [...pools].map(([itemGroupId, pool]) => ({ itemGroupId, inventoryMode: pool.inventoryMode }));
  const facts = services.foundation.coreFacts;
  if (writing) await facts.lockInventoryTargets(tenantId, locationId, targets, tx);
  const project = await facts.partnerSupply(tenantId, workspaceId, targets.map(({ itemGroupId }) => ({ itemGroupId, locationId })), tx);
  for (const { order, items, period } of cargo.values()) {
    const mode = order.fulfillmentMode;
    if (mode !== "delivery" && mode !== "onsite_delivery") throw new ConflictException("须按原自营配送方式核对供给");
    const window: PartnerWindow = { ...period, fulfillmentMode: mode, returnLocationId: order.returnLocationId ?? locationId };
    const supply = project(window);
    for (const item of items) {
      if (item.assetId && supply.blockedAssets.has(item.assetId)) throw new ConflictException("本次装车和周转时段超出原实物经营授权");
      const pool = pools.get(item.itemGroupId);
      if (!pool) throw new ConflictException("原装车清单缺少有效预占");
      const withheld = supply.withheld.get(partnerPoolKey({ locationId, itemGroupId: item.itemGroupId })) ?? 0;
      pool.withheld = Math.max(pool.withheld, withheld);
    }
  }
  const ids = targets.filter(row => row.inventoryMode !== RentalInventoryMode.Serialized).map(row => row.itemGroupId);
  if (!ids.length) return;
  const now = new Date();
  const balances = await readWaitlistBalances(tx, tenantId, workspaceId, locationId, ids, now);
  const available = new Map(balances.map(row => [row.itemGroupId, row.onHandQuantity - row.maintenanceQuantity]));
  const reservations = await readOrderReservations(tx, tenantId, workspaceId, now, { itemGroupIds: ids, locationIds: [locationId] });
  const byGroup = new Map<string, typeof reservations>();
  for (const row of reservations) {
    const entry = row.orderId && cargo.get(row.orderId);
    if (entry && row.orderId) {
      const orders = pools.get(row.itemGroupId)!.orders;
      orders.set(row.orderId, (orders.get(row.orderId) ?? 0) - row.quantity);
      Object.assign(row, entry.period);
    }
    const rows = byGroup.get(row.itemGroupId) ?? [];
    rows.push(row);
    byGroup.set(row.itemGroupId, rows);
  }
  for (const id of ids) {
    const { inventoryMode, orders, withheld } = pools.get(id)!;
    const quantity = available.get(id), rows = byGroup.get(id);
    if (quantity === undefined || !rows || [...orders.values()].some(value => value !== 0))
      throw new ServiceUnavailableException("装车数量缺少对应的原余额或原预占");
    const periods = [...orders.keys()].map(key => cargo.get(key)!.period);
    const startAt = periods.reduce((first, row) => row.startAt < first ? row.startAt : first, periods[0].startAt);
    const endAt = periods.reduce((last, row) => row.endAt > last ? row.endAt : last, periods[0].endAt);
    const required = inventoryMode === RentalInventoryMode.Consumable ? rows.reduce((sum, row) => sum + row.quantity, 0)
      : peakReservedQuantity(rows, startAt, endAt);
    if (required > quantity - withheld) throw new ConflictException("从装车到归还周转的同池数量不足，请核对原预占、养护及在途份额");
  }
}

function inventoryModeFor(mode: string) {
  if (mode === "SERIALIZED") return RentalInventoryMode.Serialized;
  if (mode === "QUANTITY") return RentalInventoryMode.Quantity;
  if (mode === "CONSUMABLE") return RentalInventoryMode.Consumable;
  throw new ConflictException("套装须按原实际组成核对装车库存");
}
