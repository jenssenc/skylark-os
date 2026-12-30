/** 只读原订单来源。来自普通建单的同号、同报价、甚至同一客户，均不能单独证明候补成交。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import { sumMoney } from "./money";
import { assertQuoteReadAccess } from "./server-quote-access";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { WaitActor, WaitScope, WaitTx } from "./waitlist-authority";
import type { WaitlistInsight, WaitlistQuote, WaitlistReceipt } from "./waitlist";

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
// 这里只作单向阻断。即便选择投影不完整，原报价消费或原订单也不允许同一意向/当次观察换号再成交。
// 不能用此条件认领成功，成功另查原始请求、报价、订单和收据。
export const waitSelectionBound = sql`(linked."orderKey" IS NOT NULL OR linked."orderOperationId" IS NOT NULL
  OR linked."orderRequest" IS NOT NULL OR linked."orderId" IS NOT NULL
  OR EXISTS (SELECT 1 FROM rental_quotes consumed WHERE consumed.id=linked."quoteId" AND consumed."tenantId"=linked."tenantId"
    AND consumed."workspaceId"=linked."workspaceId" AND (consumed."consumedAt" IS NOT NULL OR consumed."consumedOrderId" IS NOT NULL))
  OR EXISTS (SELECT 1 FROM rental_orders placed WHERE placed."tenantId"=linked."tenantId"
    AND placed."workspaceId"=linked."workspaceId" AND placed."quoteId"=linked."quoteId"))`;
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
export type WaitConversionSelection = Pick<WaitlistInsight["trades"][number], "quoteId" | "intentId" | "kind" | "currency" | "orderId" | "cancelled"> & {
  instant: boolean; customerId: string; observationId: string; quoteOperationId: string; orderOperationId: string | null;
  quoted: string; taxRate: string;
};
// 报价和建单共用同一来源链。当次找货也必须回到本人原观察，不能认领员工预览。
// JSONB 包含关系允许字段子集，且不区分数组顺序或重复项；来源核对必须整份候选相等。
function selectionSource(join: ReturnType<typeof sql>) {
  return sql`FROM rental_waitlist_selections s
  ${join} rental_waitlist_observations v ON v.id=s."observationId" AND v."tenantId"=s."tenantId" AND v."workspaceId"=s."workspaceId"
    AND v."intentId" IS NOT DISTINCT FROM s."intentId" AND v.revision IS NOT DISTINCT FROM s.revision
    AND v."customerId"=s."customerId" AND v."actorId"=s."customerId" AND v.source='personal'
    AND v.result->>'status'='available' AND v.result->>'observedAt'=s.candidate->>'observedAt'
    AND v.result->>'observedAt'=to_char(v."observedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AND v."observedAt"<=s."createdAt"
    AND (s."intentId" IS NULL OR EXISTS (SELECT 1 FROM rental_waitlist_revisions original
      WHERE original."tenantId"=s."tenantId" AND original."workspaceId"=s."workspaceId"
        AND original."intentId"=s."intentId" AND original.revision=s.revision AND original."occurredAt"<=v."observedAt"
        AND original.snapshot->>'status'='active' AND original.snapshot->'places'=v.places AND original.snapshot->'items'=v.items
        AND original.snapshot#>>'{fields,demand,fulfillmentLocationId}'=v."locationId"
        AND original.snapshot->>'expiresAt'>to_char(s."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    AND s.candidate->>'kind' IN ('original','substitute','location','reschedule')
    AND (SELECT count(*)=1 AND bool_and(choices.plan=s.candidate)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.result->'candidates')='array'
        THEN v.result->'candidates' ELSE '[]'::jsonb END) AS choices(plan)
      WHERE choices.plan->>'candidateId'=s.candidate->>'candidateId')
  ${join} rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
    AND q.request->>'customerId'=s."customerId" AND q.request->>'customerType'='personal'
    AND q."createdAt"=s."createdAt" AND q."expiresAt">s."createdAt"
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
// 报价号在订单上只有普通索引。按消费号正查和按报价反查必须一致，不能在补关联时替冲突订单选赢家。
// 历史汇总只核截至当时已出现的订单；提交和原号回读则核当前全部同源订单。
export function waitQuoteHasOtherOrder(cutoff?: ReturnType<typeof sql>) {
  return sql`EXISTS (SELECT 1 FROM rental_orders actual WHERE actual."tenantId"=s."tenantId" AND actual."workspaceId"=s."workspaceId"
    AND actual."quoteId"=s."quoteId" AND actual.id IS DISTINCT FROM o.id ${cutoff ? sql`AND actual."createdAt"<=${cutoff}` : sql``})`;
}
// 建单先固定报价消费时刻，再创建订单，最后登记候补关联。撤单在关联之后，不能倒推成未成交。
export const waitOrderTimeline = sql`q."consumedAt" BETWEEN s."createdAt" AND o."createdAt" AND o."createdAt"<q."expiresAt"
    AND o.currency=q.currency AND o."taxRate"=q."taxRate"
    AND (s."convertedAt" IS NULL OR (o."createdAt"<=s."convertedAt" AND s."convertedAt"<q."expiresAt"))
    AND (o.status IN ('cancelled','no_show'))=(o."cancelledAt" IS NOT NULL)
    AND (o."cancelledAt" IS NULL OR o."cancelledAt">=COALESCE(s."convertedAt",o."createdAt"))`;
const waitOrderSource = sql`${waitSelectionSource} ${orderEvidence}
    AND NOT ${waitQuoteHasOtherOrder()} AND ${waitOrderTimeline}`;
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
type TradeReference = Pick<WaitConversionSelection, "customerId" | "intentId" | "quoteId" | "quoteOperationId" | "orderId" | "orderOperationId">;
/** 原号、补关联与统计按同一条件验本人收据。仅核来源，读取报价仍须调用者另验当前读权。
 * 转单收据可在原事务中尚未写入，也可在断线时缺失。若存在，必须指向原消费号，不能以待修复的选择投影作证。 */
async function tradeEvidence(tx: WaitTx, scope: WaitScope, batch: readonly TradeReference[]) {
  type Proof = QuoteProof & Parameters<typeof assertQuoteReadAccess>[0] & {
    quoteId: string; candidateId: string; revision: number | null; observedAt: Date; demand: unknown;
    orderKey: string | null; quoteHash: string; orderHash: string | null; valid: boolean | null };
  const proofs = new Map<string, Proof>();
  if (!batch.length) return proofs;
  const keys = batch.map(source => ({ quoteId: source.quoteId, orderId: source.orderId,
    customerId: source.customerId, intentId: source.intentId,
    quoteKey: personalKey(scope, source.customerId, source.quoteOperationId),
    orderKey: source.orderOperationId ? personalKey(scope, source.customerId, source.orderOperationId) : null }));
  const rows = await tx.$queryRaw<Proof[]>(sql`SELECT s."quoteId",s.revision,s."orderKey",s.candidate->>'candidateId' AS "candidateId",
      v."observedAt",v.result->'demand' AS demand,q.request,q."originalOperationKey",q."originalInputHash",q."tenantId",
      q."sourceSnapshot",q."serviceSnapshots",a."requestHash" AS "quoteHash",b."requestHash" AS "orderHash",
      a.status='succeeded' AND a."orderId" IS NULL AND a.response->>'tenantId'=s."tenantId" AND a.response->>'workspaceId'=s."workspaceId"
        AND a.response->>'actorId'=s."customerId" AND a.response->>'customerId'=s."customerId" AND a.response->>'requestHash'=a."requestHash"
        AND a.response#>>'{receipt,state}'='committed' AND a.response#>>'{receipt,action}'='quote'
        AND a.response#>>'{receipt,operationId}'=s."quoteOperationId" AND a.response#>>'{receipt,quote,quoteId}'=q.id
        AND a.response#>>'{receipt,intentId}' IS NOT DISTINCT FROM s."intentId"
        AND a.response#>>'{receipt,revision}' IS NOT DISTINCT FROM s.revision::text
        AND a.response#>>'{receipt,quote,expiresAt}'=to_char(q."expiresAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND a.response#>>'{receipt,quote,currency}'=q.currency
        AND a.response#>'{receipt,quote,payableAmount}'=to_jsonb(q."payableAmount")
        AND a.response#>'{receipt,quote,receivableAmount}'=to_jsonb(q."receivableAmount")
        AND a.response#>'{receipt,quote,depositAmount}'=to_jsonb(q."depositAmount")
        AND a.response#>'{receipt,quote,preAuthAmount}'=to_jsonb(q."preAuthAmount")
        AND (b.id IS NULL OR (b.status='succeeded' AND b."orderId" IS NULL AND b.response->>'tenantId'=s."tenantId"
          AND b.response->>'workspaceId'=s."workspaceId" AND b.response->>'actorId'=s."customerId"
          AND b.response->>'customerId'=s."customerId" AND b.response->>'requestHash'=b."requestHash"
          AND b.response#>>'{receipt,operationId}'=s."orderOperationId" AND b.response#>>'{receipt,action}'='order'
          AND b.response#>>'{receipt,state}'='committed' AND b.response#>>'{receipt,orderId}'=k."orderId"
          AND b.response#>>'{receipt,intentId}' IS NOT DISTINCT FROM s."intentId"
          AND b.response#>>'{receipt,revision}' IS NOT DISTINCT FROM (s.revision+1)::text)) AS valid
      FROM jsonb_to_recordset(CAST(${JSON.stringify(keys)} AS JSONB))
        k("quoteId" text,"quoteKey" text,"orderKey" text,"orderId" text,"customerId" text,"intentId" text)
      JOIN rental_waitlist_selections s ON s."quoteId"=k."quoteId" AND s."tenantId"=${scope.tenantId} AND s."workspaceId"=${scope.workspaceId}
        AND s."customerId"=k."customerId" AND s."intentId" IS NOT DISTINCT FROM k."intentId"
        AND (k."orderId" IS NULL OR s."orderId" IS NULL OR s."orderId"=k."orderId")
      JOIN rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
        AND (k."orderId" IS NULL OR q."consumedOrderId"=k."orderId")
      JOIN rental_waitlist_observations v ON v."tenantId"=s."tenantId" AND v."workspaceId"=s."workspaceId" AND v.id=s."observationId"
      LEFT JOIN rental_order_idempotency_records a ON a."tenantId"=s."tenantId" AND a."workspaceId"=s."workspaceId"
        AND a.action='waitlist.command' AND a."idempotencyKey"=k."quoteKey"
      LEFT JOIN rental_order_idempotency_records b ON b."tenantId"=s."tenantId" AND b."workspaceId"=s."workspaceId"
        AND b.action='waitlist.command' AND b."idempotencyKey"=k."orderKey"`);
  const indexed = new Map(rows.map(row => [row.quoteId, row]));
  if (rows.length !== batch.length || indexed.size !== batch.length) return proofs;
  for (const { quoteId, customerId, intentId, quoteOperationId, orderId, orderOperationId } of batch) {
    const row = indexed.get(quoteId);
    if (!row?.valid || !row.sourceSnapshot || !Array.isArray(row.serviceSnapshots) || !row.candidateId || !quoteOperationId
      || (intentId ? !row.revision : !row.demand) || !originalQuote(row, scope, customerId, quoteOperationId)) continue;
    const source = intentId ? { intentId, expectedRevision: row.revision } : { demand: row.demand };
    if (row.quoteHash !== hash({ action: "quote", input: { operationId: quoteOperationId, source,
      candidateId: row.candidateId, observedAt: row.observedAt.toISOString(), confirmed: true } })) continue;
    if (orderId && (!orderOperationId || row.orderKey !== tradeKey(scope, customerId, orderOperationId)
      || row.orderHash !== null && row.orderHash !== hash({ action: "order", input: {
        operationId: orderOperationId, quoteId, quoteOperationId, confirmed: true } }))) continue;
    proofs.set(quoteId, row);
  }
  return proofs;
}
/** 已按 waitSelectionSource 核完候选后，单笔展示仍要有原操作收据和当前报价读权。 */
export async function readableWaitQuote(tx: WaitTx, scope: WaitScope,
  reference: Pick<TradeReference, "intentId" | "customerId" | "quoteId" | "quoteOperationId">) {
  const proofs = await tradeEvidence(tx, scope, [{ ...reference, orderId: null, orderOperationId: null }]);
  const evidence = proofs.get(reference.quoteId);
  if (!evidence) return false;
  assertQuoteReadAccess(evidence);
  return true;
}
/** 统计不得跳过缺证的行。原请求只在本批内核对，不随汇总结果保留。 */
export async function verifyWaitTradeKeys(tx: WaitTx, scope: WaitScope, sources: readonly WaitConversionSelection[]) {
  for (let start = 0; start < sources.length; start += 256) {
    const batch = sources.slice(start, start + 256);
    const proofs = await tradeEvidence(tx, scope, batch);
    if (proofs.size !== batch.length) throw new ConflictException("候补原报价或原建单操作依据不一致，暂不能汇总");
    for (const row of proofs.values()) assertQuoteReadAccess(row);
  }
}
/** 只比较同一修订（或同一次临时观察）的原样正式报价。回读时只核原比较号，不能改用后来的报价。 */
export async function waitQuoteComparison(tx: WaitTx, actor: WaitActor, quote: WaitlistQuote) {
  const [base] = await tx.$queryRaw<Array<{ quoteOperationId: string; amount: string; quoteId: string; intentId: string | null }>>(sql`
    SELECT s."quoteOperationId",s."intentId",q.id AS "quoteId",q."payableAmount"::text AS amount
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
  if (!base || !await readableWaitQuote(tx, actor, { ...base, customerId: actor.actorId })) return;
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
  if (!quote.quoteId || !quote.currency || !Number.isFinite(Date.parse(quote.expiresAt))
    || ![quote.payableAmount, quote.depositAmount, quote.receivableAmount, quote.preAuthAmount].every(Number.isFinite)) return false;
  const [row] = await tx.$queryRaw<{ quoteId: string }[]>(sql`SELECT s."quoteId"
    ${waitSelectionSource}
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${actor.actorId}
      AND s."intentId" IS NOT DISTINCT FROM ${receipt.intentId ?? null}::text AND s.revision IS NOT DISTINCT FROM ${receipt.revision ?? null}::int
      AND s."quoteOperationId"=${receipt.operationId} AND q.id=${quote.quoteId}
      AND q."expiresAt"=${postgresUtc(new Date(quote.expiresAt))} AND q.currency=${quote.currency}
      AND q."payableAmount"=${String(quote.payableAmount)}::numeric AND q."depositAmount"=${String(quote.depositAmount)}::numeric
      AND q."receivableAmount"=${String(quote.receivableAmount)}::numeric AND q."preAuthAmount"=${String(quote.preAuthAmount)}::numeric`);
  if (!row || !await readableWaitQuote(tx, actor, { quoteId: row.quoteId, quoteOperationId: receipt.operationId,
    customerId: actor.actorId, intentId: receipt.intentId ?? null })) return false;
  if (quote.comparedQuoteId === undefined) return quote.difference === undefined;
  const comparison = await waitQuoteComparison(tx, actor, quote);
  return comparison?.comparedQuoteId === quote.comparedQuoteId && comparison.difference === quote.difference;
}
interface OrderProof {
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
// 订单、选择和意向的唯一约束不能覆盖尚未写完的投影。当次选择没有意向，按原观察排除同源竞争。
const unambiguousOrder = sql`NOT EXISTS (SELECT 1 FROM rental_waitlist_selections linked
    WHERE linked."tenantId"=s."tenantId" AND linked."workspaceId"=s."workspaceId" AND linked."quoteId"<>s."quoteId"
      AND (linked."intentId"=s."intentId" OR linked."observationId"=s."observationId" OR linked."orderId"=o.id)
      AND ${waitSelectionBound})
  AND NOT EXISTS (SELECT 1 FROM rental_waitlist_intents claimed WHERE claimed."tenantId"=s."tenantId"
    AND claimed."workspaceId"=s."workspaceId" AND claimed."orderId"=o.id AND claimed.id IS DISTINCT FROM s."intentId")`;
/** 列表和详情同一口径。只查可见页，先取消费号核原订单读权，再核来源；不能用待补的意向字段猜测订单。 */
export async function listedWaitOrders(tx: WaitTx, scope: WaitScope, intentIds: readonly string[],
  authorized: (ids: string[]) => Promise<ReadonlySet<string>>) {
  const result = new Map<string, { orderId: string; associationPending?: true }>();
  if (!intentIds.length) return result;
  const page = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify(intentIds)} AS JSONB))`;
  const bound = await tx.$queryRaw<{ id: string; ambiguous: boolean }[]>(sql`SELECT q."consumedOrderId" AS id,
      count(*) OVER (PARTITION BY s."intentId")>1 AS ambiguous FROM rental_waitlist_selections s
    JOIN rental_quotes q ON q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId" AND q.id=s."quoteId"
    WHERE s."tenantId"=${scope.tenantId} AND s."workspaceId"=${scope.workspaceId} AND s."intentId" IN (${page})
      AND s."orderKey" IS NOT NULL AND q."consumedAt" IS NOT NULL AND q."consumedOrderId" IS NOT NULL
    ORDER BY s."intentId",s."quoteId" LIMIT ${intentIds.length + 1}`);
  // 每个可见意向只允许一笔原成交。越界时缺少选择赢家的依据，不能无界展开或截断后宣称无原单。
  if (bound.length > intentIds.length || bound.some(row => row.ambiguous !== false))
    throw new ConflictException("候补原单来源数量不一致，请沿原操作核对");
  const visible = await authorized(bound.map(row => row.id));
  if (!visible.size) return result;
  const rows = await tx.$queryRaw<Array<TradeReference & { intentId: string; orderId: string; linked: boolean }>>(sql`
    SELECT s."intentId",s."customerId",o.id AS "orderId",s."orderId" IS NOT NULL AND (${waitIntentConverted}) AS linked,
    s."quoteId",s."quoteOperationId",s."orderOperationId"
    ${waitOrderSource} ${waitIntentSource}
    WHERE s."tenantId"=${scope.tenantId} AND s."workspaceId"=${scope.workspaceId}
      AND s."intentId" IN (${page}) AND o.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...visible])} AS JSONB)))
      AND r."orderId"=o.id AND s."orderOperationId" IS NOT NULL
      AND ((i.status='active' AND i."orderId" IS NULL AND i.revision=s.revision)
        OR (i.status='converted' AND i."orderId"=o.id AND i.revision=s.revision+1))
      AND ${unambiguousOrder}`);
  const proofs = await tradeEvidence(tx, scope, rows);
  for (const row of rows) if (proofs.has(row.quoteId))
    result.set(row.intentId, { orderId: row.orderId, associationPending: row.linked ? undefined : true });
  return result;
}
/** 原号与到期作业共用一个读口。作业先锁不超过 20 条选择，再按整页核对消费、原订单及两边收据。 */
export async function waitOrderProofs(tx: WaitTx, scope: WaitScope,
  references: readonly { customerId: string; operationId: string }[]) {
  if (!references.length) return [];
  const { tenantId, workspaceId } = scope;
  const keys = references.map(({ customerId, operationId }) => ({ customerId, operationId, key: tradeKey(scope, customerId, operationId) }));
  // 订单显式保存原建单时刻；幂等收据的 createdAt 则可能取决于写入会话时区，只用来核键、状态和原结果。
  const rows = await tx.$queryRaw<Array<OrderProof & { customerId: string; orderOperationId: string; key: string }>>(sql`
    SELECT s."customerId",s."orderOperationId",s."orderKey" AS key,s."quoteId",s."quoteOperationId",s."intentId",s.revision,
    r."orderId",o."createdAt",s."convertedAt",
    s."orderId" IS NOT NULL AND (s."intentId" IS NULL OR (${waitIntentConverted})) AS linked
    ${waitOrderSource}
    ${waitIntentSource}
    JOIN jsonb_to_recordset(CAST(${JSON.stringify(keys)} AS JSONB)) k("customerId" text,"operationId" text,key text)
      ON s."customerId"=k."customerId" AND s."orderOperationId"=k."operationId" AND s."orderKey"=k.key
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND r."orderId" IS NOT NULL
      AND (s."intentId" IS NULL OR i.id IS NOT NULL AND (i."orderId" IS NULL OR i."orderId"=o.id))
      AND ${unambiguousOrder}`);
  const evidence = await tradeEvidence(tx, scope, rows);
  return rows.filter(row => evidence.has(row.quoteId));
}
export async function waitOrderProof(tx: WaitTx, scope: WaitScope, customerId: string, operationId: string, request?: unknown) {
  const [proof] = await waitOrderProofs(tx, scope, [{ customerId, operationId }]);
  if (!proof) return;
  const { quoteId, quoteOperationId, intentId, revision, orderId, createdAt, key } = proof;
  const expected = { action: "order", input: { operationId, quoteId, quoteOperationId, confirmed: true } };
  if (request !== undefined && hash(request) !== hash(expected)) throw new ConflictException("原建单或原报价依据不符");
  const receipt: WaitlistReceipt = { state: "committed", action: "order", operationId, orderId,
    ...(intentId && revision ? { intentId, revision: revision + 1, status: "converted" } : {}) };
  // 参加者在同一事务内先核原单、后写关联与收据。独立回读只报告已提交事实，不能预报下一修订。
  const observedReceipt: WaitlistReceipt = proof.linked ? receipt : { state: "committed", action: "order", operationId, orderId,
    ...(intentId ? { intentId } : {}), associationPending: true };
  return { receipt, observedReceipt, orderId, quoteId, createdAt, convertedAt: proof.convertedAt, intentId, revision, key };
}
