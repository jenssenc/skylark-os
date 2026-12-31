/** 自营送货只扩展原预占的时间。按当前派单关联原订单，不生成第二份数量或实物占用。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { DispatchLoading } from "./occupancy";

type Reader = Pick<RentalCoreFactTransaction, "$queryRaw">;
export const isLocalDelivery = (mode: string) => mode === "delivery" || mode === "onsite_delivery";

// 改派后只取新的计划。拒单、取消和已回仓不占装车时段，预计结束不能代替真实交接。
const activeStops = sql`FROM rental_dispatch_stops s JOIN rental_dispatch_routes d
    ON d."tenantId"=s."tenantId" AND d."workspaceId"=s."workspaceId" AND d."routeId"=s."routeId"
      AND d."planRevision"=s."planRevision" AND d."isCurrent"`;
export const activeDispatchStates = sql`('assigned','accepted','en_route','in_review','returning','incident')`;
const occupied = sql`${activeStops} WHERE d.state IN ${activeDispatchStates}`;
const loads = sql`${occupied} AND s.direction='outbound'`;

/** 候补先筛时间窗，装车早于原取货缓冲或出发后延误的原预占也必须入选。 */
export const outgoingDispatchForOrder = sql`EXISTS (SELECT 1 ${loads}
  AND s."tenantId"=o."tenantId" AND s."workspaceId"=o."workspaceId" AND s."orderId"=o.id)`;
export const collectionDispatchForOrder = sql`EXISTS (SELECT 1 ${occupied} AND s.direction='collection'
  AND s."tenantId"=o."tenantId" AND s."workspaceId"=o."workspaceId" AND s."orderId"=o.id)`;

export async function readDispatchLoads(tx: Reader, tenantId: string, workspaceId: string, orderIds: string[]) {
  const byOrder = new Map<string, DispatchLoading>();
  if (!orderIds.length) return byOrder;
  const ids = [...new Set(orderIds)];
  // 异常中止时，未交付的货仍在车上。前站已交接的货继续沿原订单，不随其余站延长占用。
  const rows = await tx.$queryRaw<Array<{ orderId: string; startsAt: Date; departed: boolean; awaitingIntake: boolean }>>(sql`
    SELECT s."orderId",(SELECT p."startsAt" FROM rental_dispatch_routes p
      WHERE p."tenantId"=d."tenantId" AND p."workspaceId"=d."workspaceId" AND p."routeId"=d."routeId"
        AND p.revision=d."planRevision") AS "startsAt",d.state NOT IN ('assigned','accepted') AS departed,
      d.state IN ('incident','returning') AND s.stop >= (d.body->>'stop')::integer AS "awaitingIntake" ${loads}
      AND s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      AND s."orderId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) LIMIT ${ids.length + 1}`);
  for (const row of rows) {
    if (byOrder.has(row.orderId) || !Number.isFinite(row.startsAt.getTime()) || typeof row.awaitingIntake !== "boolean")
      throw new ServiceUnavailableException("同一订单的装车安排或在途依据待核");
    byOrder.set(row.orderId, { startAt: row.startsAt.toISOString(), departed: row.departed, awaitingIntake: row.awaitingIntake });
  }
  return byOrder;
}

/** 原订单写事务已持有订单行锁。预约或已接单仍可变更，出发后须先按原路线完成交接或退回。 */
export async function assertDispatchResourcesMutable(tx: Reader, tenantId: string, workspaceId: string, orderId: string,
  occurrenceId?: string) {
  const scope = occurrenceId === undefined ? sql`s.direction='outbound'` : sql`EXISTS (
    SELECT 1 FROM rental_dispatch_routes p WHERE p."tenantId"=s."tenantId" AND p."workspaceId"=s."workspaceId"
      AND p."routeId"=s."routeId" AND p.revision=s."planRevision"
      AND (p.body#>'{command,plan,stops}')->(s.stop-1)#>>'{source,occurrenceId}'=${occurrenceId})`;
  // 出发与取消在订单锁上串行。到场会轮换当前修订，按同一语句快照读，避免等待旧修订后漏掉新行。
  const [active] = await tx.$queryRaw<{ stop: number }[]>(sql`SELECT s.stop ${activeStops}
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderId"=${orderId}
      AND d.state IN ('en_route','in_review','returning','incident') AND ${scope} LIMIT 1`);
  if (active) throw new ConflictException("已装车出发，须先核对原交接或完成实物退回，不能取消、爽约、改配或释放本次服务容量");
}
