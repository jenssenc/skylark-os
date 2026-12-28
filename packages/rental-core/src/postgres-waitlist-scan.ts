/** 登记作业只定位需复核的行、兑现已到期的状态；库存变化不是可售证明，更不是发信许可。 */
import { ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { expireWait, saveRevision, waitRow, type WaitRow } from "./postgres-waitlist";
import { waitOrderProof } from "./postgres-waitlist-order";
import type { WaitAuthority, WaitScope, WaitTx } from "./waitlist-authority";

/** 正常交易与转化同提交。只修有完整旧来源、订单消费和原交易收据的投影；不从最新订单认领来源。 */
async function reconcileWaitOrders(tx: WaitTx, scope: WaitScope) {
  const { tenantId, workspaceId } = scope;
  const pending = await tx.$queryRaw<Array<{ customerId: string; operationId: string }>>(sql`SELECT s."customerId",s."orderOperationId" AS "operationId"
    FROM rental_waitlist_selections s LEFT JOIN rental_waitlist_intents i ON i."tenantId"=s."tenantId" AND i."workspaceId"=s."workspaceId" AND i.id=s."intentId"
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderKey" IS NOT NULL AND s."orderOperationId" IS NOT NULL
      AND (s."orderId" IS NULL OR (i."orderId" IS NULL AND i.status='active' AND i.revision=s.revision))
    ORDER BY s."createdAt",s."quoteId" LIMIT 20 FOR UPDATE OF s SKIP LOCKED`);
  for (const { customerId, operationId } of pending) {
    const proof = await waitOrderProof(tx, scope, customerId, operationId);
    if (!proof) continue;
    const { quoteId, intentId, revision, key, orderId, createdAt } = proof;
    const row = intentId && await waitRow(tx, scope, intentId, true);
    if (row && (row.customerId !== customerId || (row.orderId !== orderId && (row.revision !== revision || row.status !== "active"
      || row.expiresAt <= createdAt || row.updatedAt > createdAt)))) continue;
    await tx.$executeRaw(sql`UPDATE rental_waitlist_selections SET "orderId"=${orderId},"convertedAt"=${createdAt},"convertedIntent"="intentId"
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "quoteId"=${quoteId} AND "orderKey"=${key} AND "orderId" IS NULL`);
    if (row && !row.orderId) {
      const [converted] = await tx.$queryRaw<WaitRow[]>(sql`UPDATE rental_waitlist_intents SET "orderId"=${orderId},"activeKey"=NULL,
        status='converted',revision=revision+1,"updatedAt"=${createdAt} WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND id=${intentId} AND revision=${revision} AND status='active' RETURNING *`);
      await saveRevision(tx, converted, { actorId: customerId, source: "system", operationId, action: "order" });
    }
  }
}

export async function scanWaitlist(access: WaitAuthority, tenantId: string, workspaceId: string) {
  if (!hasRentalBusinessTenantFence()) throw new ForbiddenException("缺少当前作业准入");
  try {
    await access.db.$transaction(async tx => {
      await lockRentalBusinessTenant(tx, tenantId);
      await access.entitlement(tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.waitlist);
      await reconcileWaitOrders(tx, { tenantId, workspaceId });
      const expired = await tx.$queryRaw<WaitRow[]>(sql`SELECT * FROM rental_waitlist_intents WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND status IN ('paused','active') AND "expiresAt"<=(clock_timestamp() AT TIME ZONE 'UTC')
        ORDER BY "expiresAt",id LIMIT 50 FOR UPDATE SKIP LOCKED`);
      for (const row of expired) await expireWait(tx, row);
      // 分段轮转，有限窗口内按组件、地点和租期读取原变动，未观察到恢复仍按固定间隔复查。
      await tx.$executeRaw(sql`WITH due AS MATERIALIZED (
        SELECT id,items,places,"startAt","endAt","checkedAt" FROM rental_waitlist_intents
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND status='active'
          AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND "checkedAt" IS NOT NULL
          AND ("sweptAt" IS NULL OR "sweptAt"<(clock_timestamp() AT TIME ZONE 'UTC')-INTERVAL '1 minute')
        ORDER BY "sweptAt" NULLS FIRST,id LIMIT 50 FOR UPDATE SKIP LOCKED),
      pools AS (SELECT d.id, jsonb_array_elements_text(d.items) AS item FROM due d),
      related AS (SELECT * FROM pools UNION SELECT p.id,b."componentItemGroupId" FROM pools p
        JOIN rental_bundle_components b ON b."bundleItemGroupId"=p.item WHERE NOT b.optional),
      changed AS (SELECT DISTINCT d.id FROM due d JOIN related g ON d.id=g.id WHERE
        EXISTS (SELECT 1 FROM rental_reservations r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
          AND r."itemGroupId"=g.item AND d.places ? r."locationId" AND r."startAt"<d."endAt" AND r."endAt">d."startAt" AND r."updatedAt">d."checkedAt")
        OR EXISTS (SELECT 1 FROM rental_stock_balances s WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
          AND s."itemGroupId"=g.item AND d.places ? s."locationId" AND s."updatedAt">d."checkedAt")
        OR EXISTS (SELECT 1 FROM rental_assets a WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId}
          AND a."itemGroupId"=g.item AND d.places ? a."locationId" AND a."updatedAt">d."checkedAt"))
      UPDATE rental_waitlist_intents i SET "sweptAt"=(clock_timestamp() AT TIME ZONE 'UTC'),
        "checkedAt"=CASE WHEN d.id IN (SELECT id FROM changed) OR d."checkedAt"<(clock_timestamp() AT TIME ZONE 'UTC')-INTERVAL '15 minutes'
          THEN NULL ELSE i."checkedAt" END FROM due d WHERE i.id=d.id AND i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}`);
      await lockRentalBusinessTenant(tx, tenantId);
    }, { isolationLevel: "ReadCommitted", timeout: 15000 });
  } catch (error) {
    // 未选装空间没有待触发业务，其他准入或数据异常仍由原调度器记录。
    if (!(error instanceof ForbiddenException) || (error.getResponse() as { code?: string }).code !== "RENTAL_INDUSTRY_NOT_ENABLED") throw error;
  }
}
