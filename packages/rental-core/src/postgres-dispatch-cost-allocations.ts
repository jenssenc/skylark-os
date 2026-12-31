/** 运输原分配沿本趟仓库收据追到部分归还拆行。缺原回仓时保留原号，不能以同单其他归还猜本批。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { dispatchReturnCargo, dispatchWarehouseChecks, loadDispatchManifest } from "./postgres-dispatch-execution";
import { verifyDispatchHandover, type DispatchReturnAllocation } from "./postgres-dispatch-handover";
import { backhaulIncident, dispatchHandovers, readDispatchRoute } from "./postgres-dispatch-storage";
import type { DispatchActor, DispatchTx } from "./transport-dispatch-access";
import type { DispatchCostBasis } from "./transport-dispatch-costs";

export async function dispatchCostReturnAllocations(tx: DispatchTx, actor: DispatchActor, source: DispatchCostBasis) {
  const result = new Map<string, DispatchReturnAllocation>();
  if (source.task.kind !== "route" || !source.goods.some(row => !row.assetId)) return result;
  // 费用可以先于仓库验收登记。只找同一派单修订已经形成的原回仓，后续重新派单不构成本趟依据。
  const [ended] = await tx.$queryRaw<{ revision: number }[]>(sql`SELECT r.revision FROM rental_dispatch_routes p
    JOIN rental_dispatch_routes r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
      AND r."routeId"=p."routeId" AND r."planRevision"=p."planRevision" AND r.revision>=p.revision
    WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId}
      AND p."routeId"=${source.task.routeId} AND p.revision=${source.task.revision}
      AND EXISTS (SELECT 1 FROM rental_dispatch_stops s WHERE s."tenantId"=p."tenantId" AND s."workspaceId"=p."workspaceId"
        AND s."routeId"=p."routeId" AND s."planRevision"=p."planRevision" AND s.direction='collection')
      AND r.body#>>'{command,action}' IN ('warehouse','receive_return')
    ORDER BY r.revision DESC LIMIT 1`);
  if (!ended) return result;
  const route = await readDispatchRoute(tx, actor, source.task.routeId, ended.revision);
  if (!route || !["completed", "cancelled"].includes(route.state)
    || route.command.action !== "warehouse" && route.command.action !== "receive_return")
    throw new ConflictException("原运输回仓修订或当前读取范围已变化");
  const command = route.command, manifest = loadDispatchManifest(route);
  const requested = new Set(source.goods.filter(row => !row.assetId).map(row => JSON.stringify([row.orderId, row.allocationId])));
  if (!manifest.some((entry, index) => route.plan.stops[index].source.direction === "collection"
    && entry.items.some(row => requested.has(JSON.stringify([entry.orderId, row.allocationId]))))) return result;
  const handovers = await dispatchHandovers(tx, actor, route);
  const affected = command.action === "receive_return"
    ? dispatchReturnCargo(route, manifest, await backhaulIncident(tx, actor, route)).affected : undefined;
  const returns: DispatchReturnAllocation[] = [];
  const receipts = await verifyDispatchHandover(tx, actor, "return", route.plan.locationId,
    dispatchWarehouseChecks(route, manifest, command, handovers, affected), returns);
  if (!isDeepStrictEqual(receipts, route.originReceipts)) throw new ConflictException("运输回仓原收据与实际归还依据不一致");
  for (const row of returns) {
    if (row.sourceAllocationId === row.allocationId && row.quantity === row.pickupQuantity) continue;
    const key = JSON.stringify([row.orderId, row.sourceAllocationId]);
    if (result.has(key)) throw new ConflictException("同一运输原分配有多份冲突的回仓份额");
    result.set(key, row);
  }
  return result;
}
