/** 经营协议原号和修订账。只有原幂等事务能提交修订；查原号只观察与之匹配的不可变记录。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { type CycleActor, CycleAccess, cyclePermit } from "./recurring-rental-access";
import { cycleId, cycleHash, cycleOperation, cycleInputs } from "./recurring-rental-validation";
import { CYCLE_BILL, CYCLE_MANAGE, CYCLE_RECONCILE, type RentalCycleSummary, type RentalCycleVersion,
  type RentalCyclePlan, type RentalCycleReceipt, type RentalCycleOriginal, type RentalCycleStatus } from "./recurring-rental";
import type { CycleTx } from "./postgres-recurring-source";
import { cycleRenewals } from "./postgres-recurring-renewal";

export interface AgreementRow {
  id: string; revision: number; status: RentalCycleStatus; customerId: string; locationId: string; quoteId: string;
  places: string[]; createdAt: Date; updatedAt: Date; confirmedAt: Date | null;
  plan: RentalCyclePlan; quoteHash: string; planHash: string; orderId: string | null; orderKey: string | null; orderHash: string | null;
}
export const cycleConflict = () => new ConflictException("协议原件、修订或原交易依据已变化，请按原操作号核对");
export function cycleKey(actor: CycleActor, operationId: string) {
  return "cycle:" + hash([actor.tenantId,actor.workspaceId,actor.audience,actor.userId,operationId]);
}
export function cycleSummary(row: AgreementRow): RentalCycleSummary {
  const { startAt,endAt,currency,rent } = row.plan;
  return { agreementId: row.id, revision: row.revision, status: row.status, createdAt: row.createdAt.toISOString(),
    quoteId: row.quoteId, planHash: row.planHash, locationId: row.locationId, startAt,endAt,currency,rent,
    ...(row.orderId ? {orderId: row.orderId} : {}) };
}
export function checkCyclePlan(actor: CycleActor, row: AgreementRow) {
  const { planHash, ...snapshot } = row.plan;
  const { customerId, places, quoteHash } = row;
  if (!cycleInputs.terms.safeParse(snapshot.terms).success || snapshot.terms.quoteId !== row.quoteId || snapshot.locationId !== row.locationId
    || !Array.isArray(places) || !places.includes(row.locationId) || !cycleHash.safeParse(quoteHash).success
    || row.planHash !== planHash || planHash !== hash({ tenantId: actor.tenantId, workspaceId: actor.workspaceId, customerId,places,quoteHash,snapshot }))
    throw cycleConflict();
}
const receiptSchema = z.object({ action: z.enum(["draft","withdraw","confirm","issue","allocate","renew"]), operationId: cycleOperation,
  state: z.literal("committed"), agreementId: cycleId, revision: z.number().int().positive(), planHash: cycleHash,
  occurredAt: z.string().datetime(), orderId: cycleId.optional(), sequence: z.number().int().positive().optional(),
  billId: cycleId.optional(), allocationId: cycleId.optional(), extensionId:cycleId.optional(),
  extensionState:z.enum(["pending_payment","effective"]).optional() }).strict().refine(r=>r.action==="renew"
    ? !!r.extensionId && !!r.extensionState && !!r.orderId && !r.billId && !r.allocationId && !r.sequence
    : !r.extensionId && !r.extensionState);
const command = "recurring.agreement";
export class CycleStore {
  constructor(readonly access: CycleAccess) {}
  async get(tx: CycleTx, actor: CycleActor, id: string, version?: RentalCycleVersion) {
    const [row] = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_cycle_agreements a
      WHERE ${this.access.scope(actor)} AND a.id=${id} ${version ? sql`FOR UPDATE OF a` : sql``}`);
    if (!row) throw new NotFoundException("周期协议不存在或不可见");
    checkCyclePlan(actor,row);
    if (version && (version.agreementId !== id || version.revision !== row.revision || version.planHash !== row.planHash)) throw cycleConflict();
    await this.access.customer(tx, actor,row.customerId);
    if (row.orderId) await this.access.order(tx,actor,row.orderId,row.customerId);
    return row;
  }
  async original(tx: CycleTx, actor: CycleActor, operationId: string, request?: object): Promise<RentalCycleOriginal | undefined> {
    const unknown = (): RentalCycleOriginal => ({ state: "unknown", operationId, retryable: false });
    const { tenantId,workspaceId } = actor, key = cycleKey(actor,operationId);
    const [record] = await tx.$queryRaw<{ status: string; orderId: string | null; requestHash: string;
      agreementId: string; action: string; revision: number; occurredAt: Date; evidence: {receipt?: unknown}; valid: boolean }[]>(sql`
      SELECT r.status,r."orderId",r."requestHash",v."agreementId",v.action,v.revision,v."occurredAt",v.evidence,
        v."actorId"=${actor.userId} AND v.audience=${actor.audience} AND r."requestHash"=v."requestHash"
        AND r.response=v.evidence->'receipt' AS valid
      FROM rental_order_idempotency_records r FULL JOIN rental_cycle_revisions v ON r."tenantId"=v."tenantId"
        AND r."workspaceId"=v."workspaceId" AND r."idempotencyKey"=v."operationKey" AND r.action=${command}
      WHERE COALESCE(v."tenantId",r."tenantId")=${tenantId} AND COALESCE(v."workspaceId",r."workspaceId")=${workspaceId}
        AND (v."operationKey"=${key} OR (r."idempotencyKey"=${key} AND r.action=${command}))`);
    if (!record) return;
    if (request && record.requestHash !== hash(request)) throw cycleConflict();
    if (!record.valid || record.status !== "succeeded") return unknown();
    const verified = await this.access.sources.foundation.idempotent.readReceipt({ tenantId, action: command, key, orderId: record.orderId,
      replay: async value => receiptSchema.safeParse(value).data ?? null },tx);
    if (!verified || verified.operationId !== operationId || verified.agreementId !== record.agreementId || verified.action !== record.action
      || verified.revision !== record.revision || verified.occurredAt !== record.occurredAt.toISOString()
      || (verified.orderId ?? null) !== record.orderId) return unknown();
    if (verified.action === "confirm" || verified.action === "renew") {
      if (!actor.client) throw new ForbiddenException("客户确认结果仅供本人核对");
    } else cyclePermit(actor, verified.action === "issue" ? CYCLE_BILL : verified.action === "allocate" ? CYCLE_RECONCILE : CYCLE_MANAGE);
    const row = await this.get(tx,actor,verified.agreementId);
    if (verified.revision > row.revision || verified.planHash !== row.planHash || verified.orderId && verified.orderId !== row.orderId) return unknown();
    if (verified.action === "confirm" || verified.action === "renew" || verified.action === "issue" || verified.action === "allocate") {
      if (!row.orderId || verified.orderId !== row.orderId || !await this.orderBound(tx,actor,row)) return unknown();
      if (verified.action === "renew") {
        // 原申请的受理状态不可由当前补款状态替换。缺任一侧原件时不许可重发。
        try {
          const { renewals }=await cycleRenewals(tx,actor,row,verified.revision);
          const original=renewals.at(-1);
          if (!original || original.revision+1!==verified.revision || original.extensionId!==verified.extensionId
            || original.paymentRequired!==(verified.extensionState==="pending_payment")) return unknown();
        } catch (error) {
          if (error instanceof ConflictException) return unknown();
          throw error;
        }
      } else if (verified.action !== "confirm") {
        const [bill] = await tx.$queryRaw<{ revision: number }[]>(sql`SELECT revision FROM rental_cycle_bills
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "agreementId"=${row.id} AND "orderId"=${row.orderId}
            AND id=${verified.billId ?? null} AND sequence=${verified.sequence ?? null}`);
        if (!bill || verified.action === "issue" && bill.revision !== verified.revision) return unknown();
        if (verified.action === "allocate") {
          const [allocated] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_cycle_allocations
            WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "agreementId"=${row.id} AND revision=${verified.revision}
              AND id=${verified.allocationId ?? null} AND "billId"=${verified.billId ?? null}`);
          if (!allocated) return unknown();
        }
      }
    }
    return verified;
  }
  async orderBound(tx: CycleTx, actor: CycleActor, row: AgreementRow) {
    const [bound] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT o.id FROM rental_orders o
      JOIN rental_quotes q ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId" AND q.id=o."quoteId"
        AND q."consumedOrderId"=o.id AND q."consumedAt" BETWEEN q."createdAt" AND o."createdAt" AND o."createdAt"<q."expiresAt"
      JOIN rental_order_idempotency_records r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id
        AND r.action='rental.order.create' AND r."idempotencyKey"=${row.orderKey} AND r."requestHash"=${row.orderHash}
        AND r.status='succeeded' AND r.response->>'orderId'=o.id
      WHERE o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId} AND o.id=${row.orderId}
        AND o."customerId"=${row.customerId} AND o."quoteId"=${row.quoteId} AND o.currency=${row.plan.currency}
        AND NOT EXISTS (SELECT 1 FROM rental_orders other WHERE other."tenantId"=o."tenantId"
          AND other."workspaceId"=o."workspaceId" AND other."quoteId"=o."quoteId" AND other.id<>o.id)`);
    return !!bound;
  }
  async record(tx: CycleTx, actor: CycleActor, request: object, receipt: RentalCycleReceipt, evidence: object,
    apply: () => Promise<void>): Promise<RentalCycleReceipt> {
    const key = cycleKey(actor,receipt.operationId), { tenantId, workspaceId } = actor;
    const result = await this.access.sources.foundation.idempotent.executeInTransaction<RentalCycleReceipt>({
      tenantId, key, fallbackKey:key, action:command, orderId:receipt.orderId ?? null, request,
      replay: async () => {
        const replay = await this.original(tx,actor,receipt.operationId,request);
        return replay?.state === "committed" ? replay : undefined;
      },
      run: async () => {
        // 首版协议由调用方在同一事务插入。后续修订只推进版本号，出账不能覆盖原计划或历史期。
        const at = postgresUtc(new Date(receipt.occurredAt));
        if (receipt.revision > 1 && await tx.$executeRaw(sql`UPDATE rental_cycle_agreements SET revision=${receipt.revision},"updatedAt"=${at}
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${receipt.agreementId}
          AND revision=${receipt.revision-1} AND "planHash"=${receipt.planHash} AND "updatedAt"<=${at}`) !== 1) throw cycleConflict();
        await tx.$executeRaw(sql`INSERT INTO rental_cycle_revisions ("tenantId","workspaceId","agreementId",revision,"actorId",audience,
          "operationKey","occurredAt",action,"requestHash",evidence) VALUES (${tenantId},${workspaceId},${receipt.agreementId},${receipt.revision},
          ${actor.userId},${actor.audience},${key},${at},${receipt.action},${hash(request)},CAST(${JSON.stringify({ ...evidence,receipt })} AS JSONB))`);
        await apply(); return receipt;
      }
    },tx);
    return result.result;
  }
}
