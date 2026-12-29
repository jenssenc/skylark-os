/** 只读原订单来源。来自普通建单的同号、同报价、甚至同一客户，均不能单独证明候补成交。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import { sumMoney } from "./money";
import { assertQuoteReadAccess } from "./server-quote-access";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { WaitActor, WaitScope, WaitTx } from "./waitlist-authority";
import type { WaitlistQuote, WaitlistReceipt } from "./waitlist";

function personalKey(scope: WaitScope, customerId: string, operationId: string) {
  return hash([scope.tenantId, scope.workspaceId, "client", customerId, operationId]);
}
function tradeKey(scope: WaitScope, customerId: string, operationId: string) {
  return "waitlist:" + personalKey(scope, customerId, operationId);
}
export function waitKey(actor: WaitActor, operationId: string) {
  return actor.client ? personalKey(actor, actor.actorId, operationId)
    : hash([actor.tenantId, actor.workspaceId, "employee", actor.actorId, operationId]);
}
// 原消费只接受本次建单参加者绑定的事务；先前留下的来源字段不是其他渠道的下单许可。
const binding = new WeakMap<object, { key: string; quoteId: string }>();
export function bindWaitConsumption(tx: WaitTx, key: string, quoteId: string) {
  if (binding.has(tx)) throw new ConflictException("原事务已有候补选择");
  binding.set(tx, { key, quoteId });
}
export function verifyWaitConsumption(tx: object, key: string | null, quoteId: string) {
  const original = binding.get(tx);
  if (!original || original.key !== key || original.quoteId !== quoteId) throw new ConflictException("候补方案请从原选择确认下单");
  binding.delete(tx);
}
interface QuoteProof { request: unknown; originalInputHash: string; originalOperationKey: string }
// 报价和建单共用同一来源链。当次找货也必须回到本人原观察，不能认领员工预览。
// JSONB 包含关系允许字段子集，且不区分数组顺序或重复项；来源核对必须整份候选相等。
function selectionSource(join: ReturnType<typeof sql>) {
  return sql`FROM rental_waitlist_selections s
  ${join} rental_waitlist_observations v ON v.id=s."observationId" AND v."tenantId"=s."tenantId" AND v."workspaceId"=s."workspaceId"
    AND v."intentId" IS NOT DISTINCT FROM s."intentId" AND v.revision IS NOT DISTINCT FROM s.revision
    AND v."customerId"=s."customerId" AND v."actorId"=s."customerId" AND v.source='personal'
    AND v.result->>'status'='available' AND v.result->>'observedAt'=s.candidate->>'observedAt'
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.result->'candidates')='array'
      THEN v.result->'candidates' ELSE '[]'::jsonb END) AS choices(plan) WHERE choices.plan=s.candidate)
  ${join} rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
    AND q.request->>'customerId'=s."customerId" AND q.request->>'customerType'='personal'
    AND q."sourceSnapshot"->>'version'='rental-quote-source-1'
    AND q."sourceSnapshot"->>'audience'='client' AND q."sourceSnapshot"->'actor'->>'kind'='customer'
    AND q."sourceSnapshot"->'actor'->>'id'=s."customerId" AND q."sourceSnapshot"->>'workspaceId'=s."workspaceId"
    AND q."sourceSnapshot"->>'tenantId'=s."tenantId"`;
}
export const waitSelectionSource = selectionSource(sql`JOIN`);
const orderEvidence = sql`
  LEFT JOIN rental_orders o ON o.id=q."consumedOrderId" AND o."quoteId"=s."quoteId" AND o."tenantId"=s."tenantId"
    AND o."workspaceId"=s."workspaceId" AND o."customerId"=s."customerId" AND q."consumedAt" IS NOT NULL
    AND (s."orderId" IS NULL OR s."orderId"=o.id)
  LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=s."tenantId" AND r."workspaceId"=s."workspaceId" AND r."orderId"=o.id
    AND r.action='rental.order.create' AND r."idempotencyKey"=s."orderKey" AND r.status='succeeded'
    AND r."requestHash"=s."orderRequest"->>'fingerprint' AND r.response->>'orderId'=o.id`;
const waitOrderSource = sql`${waitSelectionSource} ${orderEvidence}`;
// 汇总不能让缺少有效报价或观察的选择在内连接中消失。逐单回读和补关联仍要求完整来源。
export const waitConversionSource = sql`${selectionSource(sql`LEFT JOIN`)} ${orderEvidence}`;
function quoteKey(scope: WaitScope, customerId: string, operationId: string) {
  const reference = tradeKey(scope, customerId, operationId);
  return hash({ version: "client-quote-original-1", tenantId: scope.tenantId,
    workspaceId: scope.workspaceId, customerId, customerType: "personal", reference });
}
export function originalQuote(proof: QuoteProof, scope: WaitScope, customerId: string, operationId: string) {
  return proof.originalOperationKey === quoteKey(scope, customerId, operationId) && proof.originalInputHash === hash(proof.request);
}
/** 在统计的同一快照内按已获权的报价号分批复核。请求只在服务端算摘要，不随整份统计清单常驻或返回。 */
export async function verifyWaitTradeKeys(tx: WaitTx, scope: WaitScope, sources: readonly { quoteId: string; orderId: string | null }[],
  projection: "counts" | "quotes") {
  for (let start = 0; start < sources.length; start += 256) {
    const batch = sources.slice(start, start + 256);
    const orders = new Map(batch.map(s => [s.quoteId, s.orderId]));
    const rows = await tx.$queryRaw<Array<QuoteProof & Parameters<typeof assertQuoteReadAccess>[0] & {
      quoteId: string; customerId: string; quoteOperationId: string;
      orderKey: string | null; orderOperationId: string | null }>>(sql`SELECT s."quoteId",s."customerId",s."quoteOperationId",
      s."orderKey",s."orderOperationId",q.request,q."originalOperationKey",q."originalInputHash",q."tenantId"
      ${projection === "quotes" ? sql`,q."sourceSnapshot",q."serviceSnapshots"` : sql``}
      FROM rental_waitlist_selections s JOIN rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
      WHERE s."tenantId"=${scope.tenantId} AND s."workspaceId"=${scope.workspaceId}
        AND s."quoteId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...orders.keys()])} AS JSONB)))`);
    if (rows.length !== batch.length || rows.some(row => !originalQuote(row, scope, row.customerId, row.quoteOperationId)
      || (orders.get(row.quoteId) !== null && (!row.orderOperationId || row.orderKey !== tradeKey(scope, row.customerId, row.orderOperationId)))))
      throw new ConflictException("候补原报价或原建单操作依据不一致，暂不能汇总");
    // 能看到原清单不等于能看报价。服务落点也可能来自正式报价快照；详情总数和跨页筛选必须先核完整集合。
    if (projection === "quotes") for (const row of rows) {
      if (!row.sourceSnapshot || !Array.isArray(row.serviceSnapshots)) throw new ConflictException("候补原报价范围不完整，请核对原单");
      assertQuoteReadAccess(row);
    }
  }
}
/** 只比较同一修订（或同一次临时观察）的原样正式报价。回读时只核原比较号，不能改用后来的报价。 */
export async function waitQuoteComparison(tx: WaitTx, actor: WaitActor, quote: WaitlistQuote) {
  const [base] = await tx.$queryRaw<Array<QuoteProof & { quoteOperationId: string; amount: string; quoteId: string }>>(sql`
    SELECT s."quoteOperationId",q.id AS "quoteId",q."payableAmount"::text AS amount,q.request,q."originalInputHash",q."originalOperationKey"
    ${waitSelectionSource}
    JOIN rental_waitlist_selections picked ON picked."tenantId"=s."tenantId" AND picked."workspaceId"=s."workspaceId"
      AND picked."customerId"=s."customerId" AND picked."quoteId"=${quote.quoteId} AND picked."createdAt">=s."createdAt"
      AND picked."intentId" IS NOT DISTINCT FROM s."intentId" AND picked.revision IS NOT DISTINCT FROM s.revision
      AND (s."intentId" IS NOT NULL OR picked."observationId"=s."observationId")
    JOIN rental_quotes target ON target.id=picked."quoteId" AND target."tenantId"=q."tenantId" AND target."workspaceId"=q."workspaceId"
      AND target.currency=q.currency AND target."taxRate"=q."taxRate"
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${actor.actorId}
      AND s.candidate->>'kind'='original' AND picked.candidate->>'kind'<>'original'
      ${quote.comparedQuoteId !== undefined ? sql`AND q.id=${quote.comparedQuoteId}` : sql``}
    ORDER BY s."createdAt" DESC,s."quoteId" LIMIT 1`);
  if (!base || !originalQuote(base, actor, actor.actorId, base.quoteOperationId)) return;
  return { difference: sumMoney([quote.payableAmount, -Number(base.amount)]), comparedQuoteId: base.quoteId };
}
/** 只在已持本人原提交锁时排除残留来源；任何一项存在都不能用业务拒绝覆盖未核定的结果。 */
export async function waitTradeStarted(tx: WaitTx, actor: WaitActor, operationId: string) {
  const { tenantId, workspaceId, actorId } = actor;
  const [row] = await tx.$queryRaw<{ started: boolean }[]>(sql`SELECT EXISTS (
    SELECT 1 FROM rental_waitlist_selections WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "customerId"=${actorId} AND ("quoteOperationId"=${operationId} OR "orderOperationId"=${operationId})
    UNION ALL SELECT 1 FROM rental_quotes WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "originalOperationKey"=${quoteKey(actor, actorId, operationId)}
    UNION ALL SELECT 1 FROM rental_order_idempotency_records WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND action='rental.order.create' AND "idempotencyKey"=${tradeKey(actor, actorId, operationId)}
  ) AS started`);
  return row?.started !== false;
}
// 只比原持久化交易字段。后续过期、消费、取消均不重定价，也不让本人丢失历史报价收据。
export async function waitQuoteProof(tx: WaitTx, actor: WaitActor, receipt: WaitlistReceipt, quote: WaitlistQuote) {
  const [row] = await tx.$queryRaw<QuoteProof[]>(sql`SELECT q.request,q."originalInputHash",q."originalOperationKey"
    ${waitSelectionSource}
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${actor.actorId}
      AND s."intentId" IS NOT DISTINCT FROM ${receipt.intentId ?? null}::text AND s.revision IS NOT DISTINCT FROM ${receipt.revision ?? null}::int
      AND s."quoteOperationId"=${receipt.operationId} AND q.id=${quote.quoteId}
      AND q."expiresAt"=${postgresUtc(new Date(quote.expiresAt))} AND q.currency=${quote.currency}
      AND q."payableAmount"=${String(quote.payableAmount)}::numeric AND q."depositAmount"=${String(quote.depositAmount)}::numeric
      AND q."receivableAmount"=${String(quote.receivableAmount)}::numeric AND q."preAuthAmount"=${String(quote.preAuthAmount)}::numeric`);
  if (!row || !originalQuote(row, actor, actor.actorId, receipt.operationId)) return false;
  if (quote.comparedQuoteId === undefined) return quote.difference === undefined;
  const comparison = await waitQuoteComparison(tx, actor, quote);
  return comparison?.comparedQuoteId === quote.comparedQuoteId && comparison.difference === quote.difference;
}
interface OrderProof extends QuoteProof {
  quoteId: string; quoteOperationId: string; intentId: string | null; revision: number | null;
  orderId: string; createdAt: Date; convertedAt: Date | null; linked: boolean;
}
// 原号和汇总共用关联判定。不能只凭成交历史把尚待修复的当前意向算成已关联。
export const waitIntentSource = sql`LEFT JOIN rental_waitlist_intents i ON i."tenantId"=s."tenantId" AND i."workspaceId"=s."workspaceId"
  AND i.id=s."intentId" AND i."customerId"=s."customerId"`;
export const waitIntentConverted = sql`i."orderId"=s."orderId" AND i.status='converted'
  AND i.revision=s.revision+1 AND i."updatedAt"=s."convertedAt" AND EXISTS (SELECT 1 FROM rental_waitlist_revisions h
  WHERE h."tenantId"=s."tenantId" AND h."workspaceId"=s."workspaceId" AND h."intentId"=s."intentId"
    AND h.revision=s.revision+1 AND h.action='order' AND h."operationId"=s."orderOperationId" AND h."actorId"=s."customerId"
    AND h.source IN ('personal','system') AND h."delegationId" IS NULL
    AND h."occurredAt"=s."convertedAt" AND h.snapshot->>'status'='converted' AND h.snapshot->>'orderId'=s."orderId")`;
/** 列表和详情同一口径。只查可见页，先取消费号核原订单读权，再核来源；不能用待补的意向字段猜测订单。 */
export async function listedWaitOrders(tx: WaitTx, scope: WaitScope, intentIds: readonly string[],
  authorized: (ids: string[]) => Promise<ReadonlySet<string>>) {
  const result = new Map<string, { orderId: string; associationPending?: true }>();
  if (!intentIds.length) return result;
  const page = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify(intentIds)} AS JSONB))`;
  const bound = await tx.$queryRaw<{ id: string }[]>(sql`SELECT q."consumedOrderId" AS id FROM rental_waitlist_selections s
    JOIN rental_quotes q ON q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId" AND q.id=s."quoteId"
    WHERE s."tenantId"=${scope.tenantId} AND s."workspaceId"=${scope.workspaceId} AND s."intentId" IN (${page})
      AND s."orderKey" IS NOT NULL AND q."consumedAt" IS NOT NULL AND q."consumedOrderId" IS NOT NULL`);
  const visible = await authorized(bound.map(row => row.id));
  if (!visible.size) return result;
  const rows = await tx.$queryRaw<Array<QuoteProof & { intentId: string; customerId: string; orderId: string;
    linked: boolean; quoteOperationId: string; orderKey: string; orderOperationId: string }>>(sql`
    SELECT s."intentId",s."customerId",o.id AS "orderId",s."orderId" IS NOT NULL AND (${waitIntentConverted}) AS linked,
    s."quoteOperationId",s."orderKey",s."orderOperationId",q.request,q."originalInputHash",q."originalOperationKey"
    ${waitOrderSource} ${waitIntentSource}
    WHERE s."tenantId"=${scope.tenantId} AND s."workspaceId"=${scope.workspaceId}
      AND s."intentId" IN (${page}) AND o.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...visible])} AS JSONB)))
      AND r."orderId"=o.id AND s."orderOperationId" IS NOT NULL
      AND ((i.status='active' AND i."orderId" IS NULL AND i.revision=s.revision)
        OR (i.status='converted' AND i."orderId"=o.id AND i.revision=s.revision+1))
      AND NOT EXISTS (SELECT 1 FROM rental_waitlist_selections other WHERE other."tenantId"=s."tenantId"
        AND other."workspaceId"=s."workspaceId" AND other."intentId"=s."intentId" AND other."quoteId"<>s."quoteId"
        AND (other."orderKey" IS NOT NULL OR other."orderId" IS NOT NULL))`);
  for (const row of rows) {
    if (originalQuote(row, scope, row.customerId, row.quoteOperationId)
      && row.orderKey === tradeKey(scope, row.customerId, row.orderOperationId))
      result.set(row.intentId, { orderId: row.orderId, associationPending: row.linked ? undefined : true });
  }
  return result;
}
export async function waitOrderProof(tx: WaitTx, scope: WaitScope, customerId: string, operationId: string, request?: unknown) {
  const { tenantId, workspaceId } = scope;
  const key = tradeKey(scope, customerId, operationId);
  // 订单显式保存原建单时刻；幂等收据的 createdAt 则可能取决于写入会话时区，只用来核键、状态和原结果。
  const [proof] = await tx.$queryRaw<OrderProof[]>(sql`SELECT s."quoteId",s."quoteOperationId",s."intentId",s.revision,
    r."orderId",o."createdAt",s."convertedAt",q.request,q."originalInputHash",q."originalOperationKey",
    s."orderId" IS NOT NULL AND (s."intentId" IS NULL OR (${waitIntentConverted})) AS linked
    ${waitOrderSource}
    ${waitIntentSource}
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."customerId"=${customerId} AND s."orderOperationId"=${operationId}
      AND (s."intentId" IS NULL OR (i.id IS NOT NULL AND (i."orderId" IS NULL OR i."orderId"=o.id)))
      AND s."orderKey"=${key} AND r."orderId" IS NOT NULL`);
  if (!proof) return;
  const { quoteId, quoteOperationId, intentId, revision, orderId, createdAt } = proof;
  const expected = { action: "order", input: { operationId, quoteId, quoteOperationId, confirmed: true } };
  // 查证缺失只表示不能认领这笔成交；同轮补扫仍可核别的原单。提交和同键重放仍须明确拒绝。
  const verified = originalQuote(proof, scope, customerId, quoteOperationId);
  if (request !== undefined && (!verified || hash(request) !== hash(expected))) throw new ConflictException("原建单或原报价依据不符");
  if (!verified) return;
  const receipt: WaitlistReceipt = { state: "committed", action: "order", operationId, orderId,
    ...(intentId && revision ? { intentId, revision: revision + 1, status: "converted" } : {}) };
  // 参加者在同一事务内先核原单、后写关联与收据。独立回读只报告已提交事实，不能预报下一修订。
  const observedReceipt: WaitlistReceipt = proof.linked ? receipt : { state: "committed", action: "order", operationId, orderId,
    ...(intentId ? { intentId } : {}), associationPending: true };
  return { receipt, observedReceipt, orderId, quoteId, createdAt, convertedAt: proof.convertedAt, intentId, revision, key };
}
