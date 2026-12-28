/** 候补在原库存事务内逐件核对连续租期。只返回各型号可连续交付的上限，原预占峰值仍须独立满足。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { ACTIVE_ASSIGNMENTS, allocationConflict, type AssignmentOccupancy } from "./allocation-policy";
import { RentalAssetStatus, type RentalAsset, type RentalOrder, type RentalRuleConfig } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { reservedRentalPeriod } from "./occupancy";
import type { readAssetControlReservations } from "./postgres-asset-control-read";

export type WaitlistWindow = Pick<RentalOrder, "startAt" | "endAt" | "ruleSnapshot" | "fulfillmentLocationId" | "returnLocationId">;
type Asset = Pick<RentalAsset, "id" | "itemGroupId" | "locationId" | "status">;
type Assignment = {
  id: string; assetId: string; orderId: string; status: string; locationId: string | null; returnLocationId: string;
  startAt: Date | null; endAt: Date | null; fulfilled: boolean; rule: RentalRuleConfig;
};

export async function readWaitlistCapacity(tx: Pick<RentalCoreFactTransaction, "$queryRaw">, tenantId: string, workspaceId: string,
  window: WaitlistWindow, assets: Asset[], controls: Awaited<ReturnType<typeof readAssetControlReservations>>, now: Date, limit: number) {
  const confirmed = new Map<string, number>(), planned = new Map<string, number>();
  if (!assets.length) return { confirmed, planned };
  // 同一件可能跨店归还后再借，须看这件的前后单，不能只读本店的订单。只取分配及原预占时窗，不投影客户资料。
  const assignments = await tx.$queryRaw<Assignment[]>(sql`
    SELECT a.id,a."assetId",a."orderId",a.status,r."locationId",coalesce(o."returnLocationId",o."fulfillmentLocationId") AS "returnLocationId",
      r."startAt",r."endAt",r.status='fulfilled' AS fulfilled,jsonb_build_object('fulfillment',o."ruleSnapshot"->'fulfillment') AS rule
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    LEFT JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderId"=o.id AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=a."itemGroupId"
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
      AND r.status IN ('soft','confirmed','fulfilled') AND r.quantity>r."releasedQuantity" AND a.quantity=1
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      AND a."assetId" IN (${join(assets.map(asset => asset.id))}) AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})
    ORDER BY a.id LIMIT ${limit + 1}`);
  if (assignments.length > limit) throw new ServiceUnavailableException("候补单件配货超过读取上限");
  const occupancy = new Map<string, AssignmentOccupancy[]>();
  function add(row: AssignmentOccupancy) {
    const rows = occupancy.get(row.assetId);
    if (rows) rows.push(row);
    else occupancy.set(row.assetId, [row]);
  }
  for (const [index, row] of assignments.entries()) {
    if (!row.locationId || !row.returnLocationId || !row.startAt || !row.endAt || row.startAt >= row.endAt
      || row.status === "picked_up" && !row.fulfilled || assignments[index - 1]?.id === row.id)
      throw new ServiceUnavailableException("候补单件分配缺少唯一有效的原预占");
    // 存量换入件仍可能留作 locked。原预占已履约时，同样须等待实物归还。
    const period = reservedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(),
      row.fulfilled ? "FULFILLED" : "CONFIRMED", row.rule, now);
    add({ ...period, assetId: row.assetId, orderId: row.orderId, status: row.fulfilled ? "picked_up" : row.status,
      locationId: row.locationId, returnLocationId: row.returnLocationId });
  }
  for (const control of controls) {
    const assetId = control.assetIds[0];
    add({ assetId, orderId: "control:" + assetId, status: "asset_control", startAt: control.startAt, endAt: control.endAt });
  }
  const request = { ...window, allocations: [] };
  for (const asset of assets) {
    const rows = occupancy.get(asset.id) ?? [];
    if (allocationConflict(request, asset, rows, now.getTime())) continue;
    planned.set(asset.itemGroupId, (planned.get(asset.itemGroupId) ?? 0) + 1);
    if (asset.status !== RentalAssetStatus.Rented && !rows.some(row => row.status === "picked_up"))
      confirmed.set(asset.itemGroupId, (confirmed.get(asset.itemGroupId) ?? 0) + 1);
  }
  return { confirmed, planned };
}
