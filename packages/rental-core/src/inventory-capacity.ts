/** 报价和库存共用必选组成、同池需求和峰值算法。快照、合作授权和占用锁由原调用方取得。 */
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { RentalAssetStatus, RentalInventoryMode, type RentalQuoteInventoryBasis } from "./contracts";
import { peakReservedQuantity } from "./occupancy";
import type { ActiveReservationRow, RentalAvailabilitySnapshot } from "./postgres-core-facts";

type InventoryGroup = RentalQuoteInventoryBasis["groups"][number];

export function inventoryPoolDemand(groups: readonly InventoryGroup[], lines: readonly { itemGroupId?: string; quantity: number }[]) {
  const byId = new Map(groups.map(group => [group.id, group]));
  const demand = new Map<string, { group: InventoryGroup; quantity: number; indexes: number[] }>();
  for (const [index, line] of lines.entries()) {
    const group = line.itemGroupId && byId.get(line.itemGroupId);
    if (!group) throw new NotFoundException("标的分组不存在");
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) throw new BadRequestException("租赁数量必须是正整数");
    const targets = group.inventoryMode === RentalInventoryMode.Bundle
      ? group.bundleComponents.filter(component => !component.optional)
      : [{ itemGroupId: group.id, quantity: 1 }];
    for (const target of targets) {
      const part = byId.get(target.itemGroupId);
      if (!part) throw new NotFoundException("标的分组不存在");
      const pool = demand.get(part.id) ?? { group: part, quantity: 0, indexes: [] };
      pool.quantity += target.quantity * line.quantity;
      if (!Number.isSafeInteger(pool.quantity) || target.quantity <= 0) throw new BadRequestException("库存合并数量无效");
      pool.indexes.push(index);
      demand.set(part.id, pool);
    }
  }
  return demand;
}

export function poolReservedQuantity(reservations: readonly ActiveReservationRow[], itemGroupId: string,
  locationId: string, startAt?: string, endAt?: string) {
  const rows = reservations.filter(row => row.itemGroupId === itemGroupId && row.locationId === locationId);
  return startAt && endAt ? peakReservedQuantity(rows, startAt, endAt) : rows.reduce((sum, row) => sum + row.quantity, 0);
}

export function poolAvailableQuantity(snapshot: RentalAvailabilitySnapshot, group: Pick<InventoryGroup, "id" | "status" | "inventoryMode">,
  locationId: string, startAt: string, endAt: string) {
  if (group.status !== "enabled") return 0;
  if (group.inventoryMode === RentalInventoryMode.Serialized) {
    const total = snapshot.assets.filter(row => row.itemGroupId === group.id && row.locationId === locationId
      && row.status !== RentalAssetStatus.Maintenance && row.status !== RentalAssetStatus.Disabled).length;
    return Math.max(0, total - poolReservedQuantity(snapshot.reservations, group.id, locationId, startAt, endAt));
  }
  if (group.inventoryMode === RentalInventoryMode.Bundle) throw new BadRequestException("套装必须按实际组成核对库存");
  const stock = snapshot.stocks.find(row => row.itemGroupId === group.id && row.locationId === locationId);
  const reserved = group.inventoryMode === RentalInventoryMode.Consumable
    ? poolReservedQuantity(snapshot.reservations, group.id, locationId)
    : poolReservedQuantity(snapshot.reservations, group.id, locationId, startAt, endAt);
  return Math.max(0, (stock?.onHandQuantity ?? 0) - (stock?.maintenanceQuantity ?? 0) - reserved);
}
