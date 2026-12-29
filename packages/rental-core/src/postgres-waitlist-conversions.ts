/** 在统计同一快照内只展开当前页的原交易。原报价一行，部分取消和整单撤销不是另一笔转化。 */
import { ConflictException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { RENTAL_PENDING_PAYMENT_TIMEOUT_REASON } from "./postgres-core-runtime";
import { requestFingerprint } from "./postgres-idempotency";
import { postgresUtc } from "./postgres-utc";
import { assertQuoteReadAccess } from "./server-quote-access";
import type { WaitActor, WaitTx } from "./waitlist-authority";
import type { WaitlistConversion, WaitlistConversionPage, WaitlistConversionQuery } from "./waitlist";
import { waitId } from "./waitlist-validation";

interface Link { intentId: string | null; quoteId: string; orderId: string | null; cancelled: boolean }
const changed = () => new ConflictException("转单、原报价或后续变更依据不完整，请核对原单");
const reductions = z.array(z.object({ lineId: waitId, quantity: z.number().int().positive().safe() }).strict()).min(1).max(200);

/** 只取已生效的原变更及幂等收据，不能用今日订单行的累计取消量倒推旧截止。 */
async function reducedLines(tx: WaitTx, { tenantId, workspaceId }: WaitActor, ids: string[], cutoff: Date) {
  const grouped = new Map<string, WaitlistConversion["reductions"]>();
  if (!ids.length) return grouped;
  const changes = await tx.$queryRaw<Array<{ orderId: string; sequence: number; appliedAt: Date | null;
    originalAt: string | null; items: unknown; verified: boolean | null }>>(sql`
    SELECT c."orderId",c.sequence,c."appliedAt",r.response#>>'{change,appliedAt}' AS "originalAt",c.diff->'items' AS items,
      r.response#>>'{change,id}'=c.id AND r.response#>>'{order,id}'=c."orderId"
        AND r.response#>>'{change,tenantId}'=c."tenantId" AND r.response#>>'{change,workspaceId}'=c."workspaceId"
        AND r.response#>>'{change,orderId}'=c."orderId" AND r.response#>>'{change,idempotencyKey}'=c."idempotencyKey"
        AND r.response#>'{change,sequence}'=to_jsonb(c.sequence)
        AND r.response#>>'{change,type}'=c.type AND r.response#>>'{change,status}'=c.status
        AND r.response#>'{change,diff,items}'=c.diff->'items' AS verified
    FROM rental_order_changes c LEFT JOIN rental_order_idempotency_records r
      ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId" AND r."orderId"=c."orderId"
      AND r.action='order.change.partial-cancel' AND r."idempotencyKey"=c."idempotencyKey" AND r.status='succeeded'
    WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId" IN (${join(ids)})
      AND c.type='partial_line_cancel' AND c.status='applied'
      AND (c."appliedAt" IS NULL OR c."appliedAt"<=${postgresUtc(cutoff)} OR r.response#>>'{change,appliedAt}'<=${cutoff.toISOString()})
    ORDER BY c."orderId",c.sequence LIMIT 1001`);
  if (changes.length > 1000) throw new ConflictException("本页原订单变更过多，请缩小每页条数或查看原订单");
  for (const row of changes) {
    const items = reductions.safeParse(row.items);
    // 原动作在同一事务把同一 UTC 毫秒写入变更和收据。两方任一落在截止前，都须核到一致的生效时点。
    if (!row.verified || !row.appliedAt || row.appliedAt > cutoff || row.originalAt !== row.appliedAt.toISOString()
      || !items.success || !Number.isSafeInteger(row.sequence) || row.sequence < 1
      || new Set(items.data.map(item => item.lineId)).size !== items.data.length) throw changed();
    const list = grouped.get(row.orderId) ?? [];
    list.push({ sequence: row.sequence, appliedAt: row.appliedAt.toISOString(), items: items.data });
    grouped.set(row.orderId, list);
  }
  return grouped;
}

function stage(link: Link) {
  return link.cancelled ? "cancelled" : link.orderId ? "converted" : "quoted";
}
type Entry = Parameters<typeof assertQuoteReadAccess>[0] & {
  quoteId: string; customerId: string; revision: number | null; kind: WaitlistConversion["kind"];
  quoteExpiresAt: Date; consumedOrderId: string | null;
  observedAt: Date; quotedAt: Date; convertedAt: Date | null; orderId: string | null;
  cancelledAt: Date | null; timeout: boolean; timeoutHash: string | null; timeoutAt: string | null;
}

export async function readWaitConversions(tx: WaitTx, actor: WaitActor, query: WaitlistConversionQuery,
  verified: readonly Link[]): Promise<WaitlistConversionPage> {
  const { tenantId, workspaceId } = actor, { period, page = 1, pageSize = 20 } = query;
  const selected = verified.filter(link => (!query.intentId || link.intentId === query.intentId)
    && (!query.source || query.source === (link.intentId ? "intent" : "instant")) && (!query.stage || query.stage === stage(link)));
  const data: WaitlistConversionPage = { period, page, pageSize, total: selected.length, items: [] };
  const slice = selected.slice((page - 1) * pageSize, page * pageSize);
  if (!slice.length) return data;
  const cutoff = new Date(period.asOf);
  // 作业、手动单笔与批量超时共用动作，但手动操作键可能不同。不能用自由文本或猜测键判定超时。
  const rows = await tx.$queryRaw<Entry[]>(sql`SELECT s."quoteId",s."customerId",s.revision,s.candidate->>'kind' AS kind,
      q."tenantId",q."sourceSnapshot",q.request,q."serviceSnapshots",q."expiresAt" AS "quoteExpiresAt",q."consumedOrderId",
      v."observedAt",s."createdAt" AS "quotedAt",o.id AS "orderId",s."convertedAt",o."cancelledAt",
      o."cancellationReason"=${RENTAL_PENDING_PAYMENT_TIMEOUT_REASON} AS timeout,
      r."requestHash" AS "timeoutHash",r.response->>'cancelledAt' AS "timeoutAt"
    FROM rental_waitlist_selections s JOIN rental_waitlist_observations v ON v."tenantId"=s."tenantId"
      AND v."workspaceId"=s."workspaceId" AND v.id=s."observationId"
    JOIN rental_quotes q ON q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId" AND q.id=s."quoteId"
      AND q."createdAt"=s."createdAt" AND jsonb_typeof(q."serviceSnapshots")='array'
    LEFT JOIN rental_orders o ON o."tenantId"=s."tenantId" AND o."workspaceId"=s."workspaceId"
      AND o.id=s."orderId" AND s."convertedAt"<=${postgresUtc(cutoff)}
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderId"=o.id AND r.action='order.expire_pending' AND r.status='succeeded' AND r.response->>'id'=o.id
      AND o."cancelledAt"<=${postgresUtc(cutoff)}
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."quoteId" IN (${join(slice.map(row => row.quoteId))})`);
  const byQuote = new Map(rows.map(row => [row.quoteId, row]));
  if (rows.length !== slice.length || byQuote.size !== rows.length) throw changed();
  const changes = await reducedLines(tx, actor, slice.flatMap(link => link.orderId ? [link.orderId] : []), cutoff);
  for (const link of slice) {
    const row = byQuote.get(link.quoteId);
    if (!row || row.orderId !== link.orderId || row.observedAt > row.quotedAt || row.quotedAt > cutoff
      || !["original", "reschedule", "location", "substitute"].includes(row.kind)) throw changed();
    if (!row.sourceSnapshot || row.request.customerId !== row.customerId || row.quoteExpiresAt <= row.quotedAt) throw changed();
    assertQuoteReadAccess(row);
    const item: WaitlistConversion = { source: link.intentId ? "intent" : "instant", kind: row.kind,
      observedAt: row.observedAt.toISOString(), quoteId: row.quoteId, quotedAt: row.quotedAt.toISOString(),
      quoteExpiresAt: row.quoteExpiresAt.toISOString(), stage: stage(link), reductions: [] };
    if (link.intentId) {
      if (!row.revision) throw changed();
      item.intentId = link.intentId;
      item.revision = row.revision;
    }
    if (row.orderId) {
      if (!row.convertedAt || row.convertedAt < row.quotedAt || row.convertedAt > cutoff || row.consumedOrderId !== row.orderId) throw changed();
      item.orderId = row.orderId;
      const convertedAt = row.convertedAt.toISOString(), until = (link.cancelled ? row.cancelledAt : cutoff)?.toISOString();
      item.convertedAt = convertedAt;
      item.reductions = changes.get(row.orderId) ?? [];
      if (!until || item.reductions.some(change => change.appliedAt < convertedAt || change.appliedAt > until)) throw changed();
      if (link.cancelled) {
        if (!row.cancelledAt || row.cancelledAt < row.convertedAt || row.cancelledAt > cutoff) throw changed();
        item.cancelledAt = row.cancelledAt.toISOString();
        const timeout = row.timeout && row.timeoutAt === item.cancelledAt && row.timeoutHash === requestFingerprint({
          orderId: row.orderId, reason: RENTAL_PENDING_PAYMENT_TIMEOUT_REASON });
        item.cancellation = timeout ? "payment_timeout" : row.timeout || row.timeoutHash ? "unknown" : "cancelled";
      }
    }
    data.items.push(item);
  }
  return data;
}
