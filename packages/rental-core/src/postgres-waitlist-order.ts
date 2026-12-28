/** 只读原订单来源。来自普通建单的同号、同报价、甚至同一客户，均不能单独证明候补成交。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { WaitActor, WaitScope, WaitTx } from "./waitlist-authority";
import type { WaitlistQuote, WaitlistReceipt } from "./waitlist";

function personalKey(scope: WaitScope, customerId: string, operationId: string) {
  return hash([scope.tenantId, scope.workspaceId, "client", customerId, operationId]);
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
export const waitSelectionSource = sql`FROM rental_waitlist_selections s
  JOIN rental_waitlist_observations v ON v.id=s."observationId" AND v."tenantId"=s."tenantId" AND v."workspaceId"=s."workspaceId"
    AND v."intentId" IS NOT DISTINCT FROM s."intentId" AND v.revision IS NOT DISTINCT FROM s.revision
    AND v."customerId"=s."customerId" AND v."actorId"=s."customerId" AND v.source='personal'
    AND v.result->>'status'='available' AND v.result->'candidates' @> jsonb_build_array(s.candidate)
  JOIN rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
    AND q.request->>'customerId'=s."customerId" AND q.request->>'customerType'='personal'
    AND q."sourceSnapshot"->>'audience'='client' AND q."sourceSnapshot"->'actor'->>'kind'='customer'
    AND q."sourceSnapshot"->'actor'->>'id'=s."customerId" AND q."sourceSnapshot"->>'workspaceId'=s."workspaceId"
    AND q."sourceSnapshot"->>'tenantId'=s."tenantId"`;
// 统计保留未建单的报价，只有可核对的原消费、订单和原操作三者相符才可计入成交。
export const waitOrderSource = sql`${waitSelectionSource}
  LEFT JOIN rental_orders o ON o.id=q."consumedOrderId" AND o."quoteId"=s."quoteId" AND o."tenantId"=s."tenantId"
    AND o."workspaceId"=s."workspaceId" AND o."customerId"=s."customerId" AND q."consumedAt" IS NOT NULL
    AND (s."orderId" IS NULL OR s."orderId"=o.id)
  LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=s."tenantId" AND r."workspaceId"=s."workspaceId" AND r."orderId"=o.id
    AND r.action='rental.order.create' AND r."idempotencyKey"=s."orderKey" AND r.status='succeeded'
    AND r."requestHash"=s."orderRequest"->>'fingerprint' AND r.response->>'orderId'=o.id`;
function quoteKey(scope: WaitScope, customerId: string, operationId: string) {
  const reference = "waitlist:" + personalKey(scope, customerId, operationId);
  return hash({ version: "client-quote-original-1", tenantId: scope.tenantId,
    workspaceId: scope.workspaceId, customerId, customerType: "personal", reference });
}
function originalQuote(proof: QuoteProof, scope: WaitScope, customerId: string, operationId: string) {
  return proof.originalOperationKey === quoteKey(scope, customerId, operationId) && proof.originalInputHash === hash(proof.request);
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
      AND action='rental.order.create' AND "idempotencyKey"=${"waitlist:" + waitKey(actor, operationId)}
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
  return row && originalQuote(row, actor, actor.actorId, receipt.operationId);
}
interface OrderProof extends QuoteProof {
  quoteId: string; quoteOperationId: string; intentId: string | null; revision: number | null;
  orderId: string; createdAt: Date;
}
export async function waitOrderProof(tx: WaitTx, scope: WaitScope, customerId: string, operationId: string, request?: unknown) {
  const { tenantId, workspaceId } = scope;
  const key = "waitlist:" + personalKey(scope, customerId, operationId);
  // 订单显式保存原建单时刻；幂等收据的 createdAt 则可能取决于写入会话时区，只用来核键、状态和原结果。
  const [proof] = await tx.$queryRaw<OrderProof[]>(sql`SELECT s."quoteId",s."quoteOperationId",s."intentId",s.revision,
    r."orderId",o."createdAt",q.request,q."originalInputHash",q."originalOperationKey"
    ${waitOrderSource}
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."customerId"=${customerId} AND s."orderOperationId"=${operationId}
      AND s."orderKey"=${key} AND r."orderId" IS NOT NULL`);
  if (!proof) return;
  const { quoteId, quoteOperationId, intentId, revision, orderId, createdAt } = proof;
  const expected = { action: "order", input: { operationId, quoteId, quoteOperationId, confirmed: true } };
  if (!originalQuote(proof, scope, customerId, quoteOperationId) || request !== undefined && hash(request) !== hash(expected))
    throw new ConflictException("原建单或原报价依据不符");
  const receipt: WaitlistReceipt = { state: "committed", action: "order", operationId, orderId,
    ...(intentId && revision ? { intentId, revision: revision + 1, status: "converted" } : {}) };
  return { receipt, orderId, quoteId, createdAt, intentId, revision, key };
}
