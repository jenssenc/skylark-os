/** 选择只引用本人观察。原报价保存、原建单及其收据分别在原交易内写入来源，不在此重算交易或补建订单。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { ClientApiService } from "./postgres-client-application";
import { sumMoney } from "./money";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { WaitActor, WaitTx, WaitScope } from "./waitlist-authority";
import { waitDemandKey, waitItems, waitLocations } from "./waitlist-validation";
import { WaitStore, waitRow, requireActive, saveRevision, type WaitRow } from "./postgres-waitlist";
import { bindWaitConsumption, waitKey, waitOrderProof } from "./postgres-waitlist-order";
import { waitlistQuoteTerms, type WaitlistMatchInput } from "./waitlist-matching";
import type { WaitlistCandidate, WaitlistDelegated, WaitlistMatch, WaitlistOrderInput, WaitlistQuote,
  WaitlistQuoteInput, WaitlistReceipt, WaitlistSearch } from "./waitlist";

export type WaitMatcher = (input: WaitlistMatchInput) => Promise<WaitlistMatch>;
export async function recordObservation(tx: WaitTx, input: WaitlistMatchInput, result: WaitlistMatch,
  actorId: string, source: "personal" | "delegated" | "preview", delegationId?: string) {
  const { tenantId, workspaceId, customerId, intentId, revision, demand } = input, id = randomUUID();
  // 有意向可沿修订回读；当次找货则保存原清单，不能从替代后的候选反推原需求。凭据不随匹配响应返回。
  const evidence = { ...result, ...(!intentId ? { demand } : {}), ...(delegationId ? { delegationId } : {}) };
  await tx.$executeRaw(sql`INSERT INTO rental_waitlist_observations
    (id,"tenantId","workspaceId","customerId","intentId",revision,"locationId","observedAt","actorId",source,"demandKey",items,places,result)
    VALUES (${id},${tenantId},${workspaceId},${customerId},${intentId ?? null},${revision ?? null},${demand.fulfillmentLocationId},
      ${postgresUtc(new Date(result.observedAt))},${actorId},${source},${waitDemandKey(demand)},CAST(${JSON.stringify(waitItems(demand))} AS JSONB),
      CAST(${JSON.stringify(waitLocations(demand))} AS JSONB),CAST(${JSON.stringify(evidence)} AS JSONB))`);
  if (intentId) {
    const { observedAt, status, shortages, reasons } = result;
    // 本人主动查货只记原观察；明确整单缺货使旧提醒失效，独立出现的再次有货仍须先预览。
    const lost = status === "shortage" && result.complete;
    const changed = await tx.$executeRaw(sql`UPDATE rental_waitlist_intents SET observation=CAST(${JSON.stringify({ observedAt, status, shortages, reasons })} AS JSONB),
      available=CASE WHEN ${lost} THEN FALSE ELSE available END
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${intentId} AND revision=${revision}
        AND (observation IS NULL OR observation->>'observedAt' <= ${observedAt})`);
    if (changed !== 1) throw new ConflictException("候补已存在较新观察，请重新查询");
    if (lost) await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET reason='supply_lost',"previewKey"=NULL
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "intentId"=${intentId} AND revision=${revision}
        AND reason IS NULL AND "dispatchedAt" IS NULL`);
  }
  return id;
}
export function matchInput(row: WaitRow): WaitlistMatchInput {
  return { tenantId: row.tenantId, workspaceId: row.workspaceId, customerId: row.customerId,
    intentId: row.id, revision: row.revision, demand: row.fields.demand, expiresAt: row.expiresAt.toISOString() };
}
interface Selection extends WaitScope {
  intentId: string | null; revision: number | null; orderId: string | null; quoteId: string; customerId: string;
  orderOperationId: string | null; orderKey: string | null; orderRequest: { fingerprint: string } | null;
}
const conflict = () => new ConflictException("原候选或报价依据已变化，请回原清单重新选择");
function samePlan(a: WaitlistCandidate, b: WaitlistCandidate) {
  return a.candidateId === b.candidateId && a.kind === b.kind && hash(a.request) === hash(b.request)
    && hash(a.differences) === hash(b.differences) && hash(a.basis) === hash(b.basis);
}
export class WaitTrade {
  constructor(private readonly store: WaitStore, private readonly api: ClientApiService, readonly match: WaitMatcher) {}
  private async source(tx: WaitTx, actor: WaitActor, source: WaitlistSearch, grant?: WaitlistDelegated, lock = false) {
    const { tenantId, workspaceId } = actor, customerId = actor.client ? actor.actorId : grant?.customerId;
    if (!customerId) throw new ForbiddenException("缺少受托客户");
    let input: WaitlistMatchInput;
    if ("intentId" in source) {
      const row = await waitRow(tx, actor, source.intentId, lock);
      if (row.customerId !== customerId) throw new NotFoundException("候补不存在");
      if (row.orderBound && !row.orderId) throw new ConflictException("原建单关联待核对，请查看原操作结果");
      requireActive(row, source.expectedRevision); input = matchInput(row);
    } else input = { tenantId, workspaceId, customerId, demand: source.demand };
    await this.store.access.demand(tx, actor, customerId, input.demand, grant);
    return input;
  }
  async search(actor: WaitActor, source: WaitlistSearch, grant?: WaitlistDelegated) {
    const input = await this.store.access.run(actor, tx => this.source(tx, actor, source, grant));
    // 原整单观察自持库存读事务，不持有客户或队列行锁跨越查货。
    const result = await this.match(input);
    return this.store.access.run(actor, async tx => {
      const current = await this.source(tx, actor, source, grant, true);
      if (hash(current) !== hash(input)) throw conflict();
      await recordObservation(tx, current, result, actor.actorId, actor.client ? "personal" : "delegated", grant?.delegationId);
      return result;
    });
  }
  async quote(actor: WaitActor, input: WaitlistQuoteInput): Promise<WaitlistReceipt> {
    if (!actor.client) throw new ForbiddenException();
    const request = { action: "quote", input } as const;
    const prior = await this.store.access.run(actor, tx => this.store.original(tx, actor, input.operationId, request));
    if (prior.state === "committed") return prior;
    return this.createQuote(actor, request).catch(error => this.store.tradeRejected(actor, request, error));
  }
  private async createQuote(actor: WaitActor, request: { action: "quote"; input: WaitlistQuoteInput }): Promise<WaitlistReceipt> {
    if (!actor.client) throw new ForbiddenException();
    const { input } = request;
    const { tenantId, workspaceId, actorId: customerId } = actor, { operationId, source } = input;
    const { original, candidate, observationId } = await this.store.access.run(actor, async tx => {
      const original = await this.source(tx, actor, source);
      const rows = await tx.$queryRaw<{ id: string; result: WaitlistMatch }[]>(sql`SELECT id,result FROM rental_waitlist_observations
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "customerId"=${customerId} AND "actorId"=${customerId}
          AND source='personal' AND "observedAt"=${postgresUtc(new Date(input.observedAt))} AND "demandKey"=${waitDemandKey(original.demand)}
          AND "intentId" IS NOT DISTINCT FROM ${original.intentId ?? null} AND revision IS NOT DISTINCT FROM ${original.revision ?? null}::int
          ${original.intentId ? sql`` : sql`AND result->'demand'=CAST(${JSON.stringify(original.demand)} AS JSONB)`}
          AND result->'candidates' @> CAST(${JSON.stringify([{ candidateId: input.candidateId }])} AS JSONB) LIMIT 2`);
      const candidate = rows[0]?.result.candidates.find(c => c.candidateId === input.candidateId);
      if (rows.length !== 1 || !candidate || candidate.observedAt !== input.observedAt || !(Date.parse(candidate.expiresAt) > Date.now())) throw conflict();
      return { original, candidate, observationId: rows[0].id };
    });
    const current = await this.match(original);
    if (!current.candidates.some(row => samePlan(candidate, row))) {
      // 报价尚未发起。把复核实况留给本人和下一批次；只有查全且明确缺货才能关闭旧供给。
      // 当次查询不再登记一笔：它没有持续意向，重复计数会抬高找货次数。
      if (original.intentId) await this.store.access.run(actor, async tx => {
        const active = await this.source(tx, actor, source, undefined, true);
        if (hash(active) !== hash(original)) throw conflict();
        await recordObservation(tx, active, current, customerId, "personal");
      });
      throw conflict();
    }
    const preparation = await this.api.prepareQuoteForOriginalOperation(actor.client, candidate.request);
    const reference = "waitlist:" + waitKey(actor, operationId);
    const saved = await this.api.createQuoteForOriginalOperation(actor.client, candidate.request, reference, preparation, undefined,
      async (tx, save) => {
        const check = await this.store.access.enter(tx, actor);
        const active = await this.source(tx, actor, source, undefined, true);
        if (hash(active) !== hash(original)) throw conflict();
        const quote = await save();
        if (candidate.candidateId !== hash({ input: original, kind: candidate.kind, request: candidate.request, terms: waitlistQuoteTerms(quote) })
          || !quote.currency || quote.request.customerId !== customerId || !(Date.parse(candidate.expiresAt) > Date.now())
          || !(Date.parse(quote.expiresAt) > Date.now()) || quote.sourceSnapshot?.actor.id !== customerId) throw conflict();
        const { id, expiresAt, currency, payableAmount, depositAmount, receivableAmount, preAuthAmount } = quote;
        const projection: WaitlistQuote = { quoteId: id, expiresAt, currency, payableAmount, depositAmount, receivableAmount, preAuthAmount };
        await this.store.command(tx, actor, operationId, request, async () => {
          // 只和同一需求原样方案的正式报价相比，不能把试算、预算或另一笔当次找货当成原价。
          if (candidate.kind !== "original" && quote.taxRate !== undefined) {
            const [baseline] = await tx.$queryRaw<{ amount: string; quoteId: string }[]>(sql`SELECT q."payableAmount"::text AS amount,q.id AS "quoteId"
              FROM rental_waitlist_selections s JOIN rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
              WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."customerId"=${customerId}
                AND q.request->>'customerId'=s."customerId" AND s.candidate->>'kind'='original'
                AND q.currency=${currency} AND q."taxRate"=CAST(${String(quote.taxRate)} AS NUMERIC)
                AND ${active.intentId ? sql`s."intentId"=${active.intentId} AND s.revision=${active.revision}` : sql`s."observationId"=${observationId} AND s."intentId" IS NULL`}
              ORDER BY s."createdAt" DESC,s."quoteId" LIMIT 1`);
            if (baseline) {
              projection.difference = sumMoney([payableAmount, -Number(baseline.amount)]);
              projection.comparedQuoteId = baseline.quoteId;
            }
          }
          await tx.$executeRaw(sql`INSERT INTO rental_waitlist_selections
            ("tenantId","workspaceId","customerId","quoteId","quoteOperationId","observationId",candidate,"intentId",revision,"createdAt")
            VALUES (${tenantId},${workspaceId},${customerId},${id},${operationId},${observationId},CAST(${JSON.stringify(candidate)} AS JSONB),
              ${original.intentId ?? null},${original.revision ?? null},${postgresUtc(new Date(quote.createdAt))})`);
          return { customerId, locations: waitLocations(active.demand), receipt: { state: "committed", action: "quote", operationId, quote: projection,
            ...(active.intentId ? { intentId: active.intentId, revision: active.revision } : {}) } };
        });
        await check(); return quote;
      });
    const receipt = await this.store.access.run(actor, tx => this.store.original(tx, actor, operationId, request));
    if (receipt.state !== "committed" || receipt.quote?.quoteId !== saved.id) throw conflict();
    return receipt;
  }
  async order(actor: WaitActor, input: WaitlistOrderInput): Promise<WaitlistReceipt> {
    if (!actor.client) throw new ForbiddenException();
    const { tenantId, workspaceId, actorId: customerId } = actor, { quoteId, quoteOperationId, operationId } = input;
    const request = { action: "order", input } as const, key = "waitlist:" + waitKey(actor, operationId);
    const previous = await this.store.access.run(actor, async tx => {
      const receipt = await this.store.original(tx, actor, operationId, request);
      if (receipt.state === "committed") return receipt;
      const selection = await this.store.original(tx, actor, quoteOperationId);
      if (selection.state !== "committed" || selection.quote?.quoteId !== quoteId) throw conflict();
    });
    if (previous) return previous;
    const submitted = await this.api.createOrder(actor.client, { quoteId }, { headers: { "idempotency-key": key } }, undefined, {
      begin: async (tx, binding) => {
        if (binding.tenantId !== tenantId || binding.workspaceId !== workspaceId || binding.idempotencyKey !== key
          || binding.request.quoteId !== quoteId || binding.request.customerType !== "personal" || binding.request.customerId !== customerId) throw conflict();
        const check = await this.store.access.enter(tx, actor);
        // 已持原客户锁。同一持续意向或同一当次观察只可成交一次；未补齐的原建单也占用这次选择。
        const [selection] = await tx.$queryRaw<Selection[]>(sql`UPDATE rental_waitlist_selections s SET "orderKey"=${key},
          "orderOperationId"=${operationId},"orderRequest"=CAST(${JSON.stringify({ fingerprint: binding.requestFingerprint })} AS JSONB)
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "customerId"=${customerId} AND "quoteId"=${quoteId}
          AND "quoteOperationId"=${quoteOperationId} AND "orderKey" IS NULL AND "orderId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM rental_waitlist_selections linked WHERE linked."tenantId"=s."tenantId"
            AND linked."workspaceId"=s."workspaceId" AND linked."customerId"=s."customerId"
            AND (linked."intentId"=s."intentId" OR linked."observationId"=s."observationId")
            AND (linked."orderKey" IS NOT NULL OR linked."orderId" IS NOT NULL)) RETURNING s.*`);
        if (!selection) throw conflict();
        bindWaitConsumption(tx, key, quoteId);
        const row = selection.intentId ? await waitRow(tx, actor, selection.intentId, true) : undefined;
        if (row) { if (row.customerId !== customerId) throw conflict(); requireActive(row, selection.revision!); }
        return { revalidate: async () => {
          const proof = await waitOrderProof(tx, actor, customerId, operationId, request);
          if (!proof || proof.quoteId !== quoteId || proof.key !== key || proof.intentId !== selection.intentId
            || proof.revision !== selection.revision || selection.orderRequest?.fingerprint !== binding.requestFingerprint) throw conflict();
          const { orderId } = proof;
          await this.store.command(tx, actor, operationId, request, async () => {
            const now = new Date();
            if (await tx.$executeRaw(sql`UPDATE rental_waitlist_selections SET "orderId"=${orderId},"convertedAt"=${postgresUtc(now)},"convertedIntent"="intentId"
              WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "quoteId"=${quoteId} AND "orderKey"=${key} AND "orderId" IS NULL`) !== 1) throw conflict();
            if (row) {
              const [after] = await tx.$queryRaw<WaitRow[]>(sql`UPDATE rental_waitlist_intents SET status='converted',"activeKey"=NULL,
                "updatedAt"=${postgresUtc(now)},"orderId"=${orderId},revision=revision+1 WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
                AND id=${row.id} AND revision=${row.revision} AND status='active' AND "expiresAt">${postgresUtc(now)} RETURNING *`);
              if (!after) throw conflict();
              await saveRevision(tx, after, { actorId: customerId, source: "personal", operationId, action: "order" });
            }
            return { customerId, locations: row ? waitLocations(row.fields.demand) : [binding.request.fulfillmentLocationId],
              receipt: proof.receipt };
          });
          await check();
        } };
      }
    }).catch(error => this.store.tradeRejected(actor, request, error));
    if ("state" in submitted) return submitted;
    const result = await this.store.access.run(actor, tx => this.store.original(tx, actor, operationId, request));
    if (result.state !== "committed" || result.orderId !== submitted.order.id) throw conflict();
    return result;
  }
}
