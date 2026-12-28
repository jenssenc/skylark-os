/** 原实物终止事实。调用者提供已核权的租户、空间、对象与原事务，审批不产生终止。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetExitKind, AssetExitSource } from "./asset-exit";

type Reader = Pick<RentalCoreFactTransaction, "$queryRaw">;
export interface AssetExitSubject {
  source: Omit<AssetExitSource, "timeZone">;
  ended: boolean;
  ownershipKnown: boolean;
}

export async function exitedQuantity(tx: Reader, tenantId: string, workspaceId: string, kind: AssetExitKind, id: string) {
  const rows = await tx.$queryRaw<Array<{ total: bigint }>>(sql`SELECT COALESCE(SUM(quantity),0) AS total
    FROM rental_asset_exit_dispositions WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND ${kind === "asset" ? sql`"assetId"=${id}` : sql`"lotId"=${id}`}`);
  const total = Number(rows[0]?.total);
  if (rows.length !== 1 || !Number.isSafeInteger(total) || total < 0 || total > (kind === "asset" ? 1 : 10_000_000))
    throw new ServiceUnavailableException("实际处置数量依据不完整");
  return total;
}

/** 在取得原资产锁后检查。完成的订单仍能按原单读取和结算，禁止新占用或改写实物。 */
export async function assertAssetsNotExited(tx: Reader, tenantId: string, workspaceId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx.$queryRaw<Array<{ assetId: string }>>(sql`SELECT "assetId" FROM rental_asset_exit_dispositions
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId" IN (${join([...new Set(ids)])}) LIMIT 1`);
  if (rows.length) throw new ConflictException("资产已完成实际交接，不能重新占用、恢复或改写原实物");
}
