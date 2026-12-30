import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import type { CarrierPossessionEvent } from "./asset-possession";
import type { RentalCoreFactTransaction } from "./core-fact-storage";

const carrierEvent = z.object({ id: assetProfileId, type: z.enum(["customer_signed", "customer_handoff"]), at: z.date(),
  evidence: z.unknown() });
const carrierProof = z.array(assetProfileId).min(1).max(50);
// 归还批号允许业务原文，实物身份由原预占、分配与处置键共同核对。
export const returnBatchKey = z.string().min(1).max(191);
const stockReturn = z.object({ id: assetProfileId, allocationId: assetProfileId, receivedAt: z.date(), recordedAt: z.date(),
  returnBatchKey, locationId: assetProfileId, inspectionId: assetProfileId.nullable() });

/** 分次归还原收据可以早于入库处置。旧数据只有一侧依据时仍保留这一侧。 */
export function conflictingReturn(original: z.infer<typeof stockReturn> | null | undefined,
  receipt: { batchId: string; returnedAt: string } | null | undefined) {
  if (original === undefined) return false;
  if (original === null || original.receivedAt > original.recordedAt) return true;
  return !!receipt && (original.returnBatchKey !== receipt.batchId || original.receivedAt.getTime() < Date.parse(receipt.returnedAt));
}

/** 逐件核对原处置。换货另需原分配的换出收据，避免用旧物下架时间补普通归还。 */
export async function readAssetReturnDispositions(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  orderIds: string[], allocationIds: string[], limit: number) {
  const byAllocation = new Map<string, z.infer<typeof stockReturn> | null>();
  if (!orderIds.length || !allocationIds.length) return byAllocation;
  const rows = await tx.$queryRaw<unknown[]>(sql`
    SELECT d.id,a.id AS "allocationId",d."receivedAt",d."createdAt" AS "recordedAt",d."returnBatchKey",d."locationId",d."inspectionId"
    FROM rental_stock_dispositions d JOIN rental_allocations a ON a."orderId"=d."orderId" AND a."assetId"=d."assetId"
    JOIN rental_reservations r ON r."orderId"=a."orderId" AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=d."itemGroupId"
      AND r."tenantId"=d."tenantId" AND r."workspaceId"=d."workspaceId"
      AND (a.metadata->>'reservationId' IS NULL OR a.metadata->>'reservationId'=r.id)
      AND d."dedupeKey"=CONCAT(d."returnBatchKey",':',r.id,':',a.id)
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."orderId" IN (${join(orderIds)})
      AND a.id IN (${join(allocationIds)}) AND a."itemGroupId"=d."itemGroupId" AND a.quantity=1 AND a.status='returned'
      AND d.quantity=1 AND (d."returnBatchKey" NOT LIKE 'exchange:%' OR
        d."returnBatchKey"=('exchange:' || (a.metadata->>'exchangeId')) AND d."returnBatchKey"=a.metadata#>>'{returnReceipt,batchId}')
    ORDER BY d.id LIMIT ${limit + 1}`);
  const parsed = z.array(stockReturn).max(limit).safeParse(rows);
  if (!parsed.success) return null;
  for (const row of parsed.data) byAllocation.set(row.allocationId, byAllocation.has(row.allocationId) ? null : row);
  return byAllocation;
}

export function decodePossessionJson(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try { return JSON.parse(input); } catch { return null; }
}
export async function readCarrierPossessionEvents(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string, orderId: string):
  Promise<CarrierPossessionEvent[] | null> {
  const rows = await tx.$queryRaw<unknown[]>(sql`
    SELECT id,type,"occurredAt" AS at,
      CASE WHEN OCTET_LENGTH(CAST("evidenceFileAssetIds" AS TEXT))<=16384 THEN "evidenceFileAssetIds" ELSE NULL END AS evidence
    FROM rental_carrier_shipment_events
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
      AND type IN ('customer_signed','customer_handoff') ORDER BY "occurredAt",id LIMIT 3`);
  const parsed = z.array(carrierEvent).max(3).safeParse(rows);
  return parsed.success ? parsed.data.map(row => ({
    id: row.id, type: row.type, at: row.at.toISOString(), verified: carrierProof.safeParse(decodePossessionJson(row.evidence)).success
  })) : null;
}
