/** 原实物终止事实。调用者提供已核权的租户、空间、对象与原事务，审批不产生终止。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetExitKind, AssetExitSource } from "./asset-exit";
import type { OperatingLotSource } from "./operating-lots";
import { utilizationExitSource } from "./postgres-asset-utilization-exit";
import { postgresUtc } from "./postgres-utc";

type Reader = Pick<RentalCoreFactTransaction, "$queryRaw">;
export interface AssetExitSubject {
  source: Omit<AssetExitSource, "timeZone">;
  ended: boolean;
  restructuredAt?: string | null;
  /** 仅供已获原取得权限的追溯读取使用，不能并入退出申请的公开权属快照。 */
  registrationId?: string;
  portions?: Array<{ source: OperatingLotSource; quantity: number }>;
  ownershipKnown: boolean;
}

/** 与经营在册时间共用审批、交接原件的行源（d、x）。余量和资金核对还须核实单件历史或原减量流水。 */
export function exitPhysicalEvidence(kind: AssetExitKind) {
  if (kind === "asset") return sql`EXISTS (
    SELECT 1 FROM rental_asset_status_history h WHERE h."tenantId"=d."tenantId" AND h."workspaceId"=d."workspaceId"
      AND h.id=d."assetHistoryId" AND h."assetId"=d."assetId" AND h.source='disposition' AND h."sourceId"=d."exitId"
      AND h.operator=d."recordedBy" AND h."fromStatus" IN ('available','disabled') AND h."toStatus"='disabled')`;
  return sql`EXISTS (
    SELECT 1 FROM rental_stock_ledger_entries l WHERE l."tenantId"=d."tenantId" AND l."workspaceId"=d."workspaceId"
      AND l.id=d."stockLedgerEntryId" AND l."batchNo"=d."lotId" AND l."sourceDocumentNo"=d."exitId" AND l."quantityDelta"=-d.quantity
      AND l."entryKind"='single' AND l.operator=d."recordedBy" AND l."idempotencyKey"=('asset-exit:' || d."exitId")
      AND l."onHandBefore"::bigint-l."onHandAfter"=d.quantity AND l."maintenanceDelta"=0
      AND l."maintenanceQuantity">=0 AND l."reservedQuantity">=0
      AND l."onHandAfter">=l."maintenanceQuantity"::bigint+l."reservedQuantity"
      AND l."locationId"=x."locationId" AND l."itemGroupId"=x."itemGroupId"
      AND l."operationType"=CASE x.type WHEN 'scrap' THEN 'scrap' ELSE 'retire' END)`;
}

export async function exitedQuantity(tx: Reader, tenantId: string, workspaceId: string, kind: AssetExitKind, id: string, asOf?: string) {
  // 两侧各自计数。交接行缺失会把已退出数量误算为可用，反向失配又会多扣实物。
  const cutoff = asOf && postgresUtc(new Date(asOf));
  const rows = await tx.$queryRaw<Array<{ total: bigint; physical: bigint; verified: bigint; declared: bigint }>>(sql`
    SELECT COALESCE(SUM(d.quantity),0) AS total, COUNT(*) AS physical,
      COUNT(*) FILTER (WHERE x.id IS NOT NULL AND ${exitPhysicalEvidence(kind)}) AS verified,
      (SELECT COUNT(*) FROM rental_asset_exits e WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId}
        AND e.kind=${kind} AND e."targetId"=${id} AND e.status='disposed'
        ${cutoff ? sql`AND EXISTS (SELECT 1 FROM rental_asset_exit_events v WHERE v."tenantId"=e."tenantId"
          AND v."workspaceId"=e."workspaceId" AND v."exitId"=e.id AND v.action='dispose' AND v."recordedAt"<=${cutoff})` : sql``}) AS declared
    ${utilizationExitSource}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
      ${cutoff ? sql`AND d."recordedAt"<=${cutoff}` : sql``}
      AND ${kind === "asset" ? sql`d."assetId"=${id}` : sql`d."lotId"=${id}`}`);
  const total = Number(rows[0]?.total);
  if (rows.length !== 1 || rows[0].physical !== rows[0].verified || rows[0].physical !== rows[0].declared
    || !Number.isSafeInteger(total) || total < 0 || total > (kind === "asset" ? 1 : 10_000_000))
    throw new ServiceUnavailableException("实际处置数量依据不完整");
  return total;
}

/** 在取得原资产锁后检查。完成的订单仍能按原单读取和结算，禁止新占用或改写实物。 */
export async function assertAssetsNotExited(tx: Reader, tenantId: string, workspaceId: string, ids: string[]) {
  if (!ids.length) return;
  // 明细与退出单一侧缺失也不能把已终止资产重新放回可租池。
  const requested = join([...new Set(ids)]);
  const rows = await tx.$queryRaw<Array<{ assetId: string }>>(sql`SELECT "assetId" FROM rental_asset_exit_dispositions
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId" IN (${requested})
    UNION ALL SELECT "targetId" FROM rental_asset_exits WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND kind='asset' AND status='disposed' AND "targetId" IN (${requested}) LIMIT 1`);
  if (rows.length) throw new ConflictException("资产已完成实际交接，不能重新占用、恢复或改写原实物");
}
