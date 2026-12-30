/** 经营协议原号和修订账。只有原幂等事务能提交修订；查原号只观察与之匹配的不可变记录。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { type CycleActor, CycleAccess, cyclePermit } from "./recurring-rental-access";
import { cycleId, cycleHash, cycleOperation, cycleInputs } from "./recurring-rental-validation";
import { CYCLE_BILL, CYCLE_CONTACT, CYCLE_MANAGE, CYCLE_RECONCILE, type RentalCycleSummary, type RentalCycleVersion,
  type RentalCyclePlan, type RentalCycleReceipt, type RentalCycleOriginal, type RentalCycleStatus } from "./recurring-rental";
import { cycleConflict, type CycleTx } from "./postgres-recurring-source";
import { cycleLedger } from "./postgres-recurring-billing";
import { cycleRenewals } from "./postgres-recurring-renewal";

export interface AgreementRow {
  id: string; revision: number; status: RentalCycleStatus; customerId: string; locationId: string; quoteId: string;
  places: string[]; createdAt: Date; updatedAt: Date; confirmedAt: Date | null;
  plan: RentalCyclePlan; quoteHash: string; planHash: string; orderId: string | null; orderKey: string | null; orderHash: string | null;
}
export { cycleConflict };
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
  if (row.status==="draft" && row.revision!==1 || row.status==="withdrawn" && row.revision!==2 || row.status==="active" && row.revision<2
    || !cycleInputs.terms.safeParse(snapshot.terms).success || snapshot.terms.quoteId !== row.quoteId || snapshot.locationId !== row.locationId
    || !Array.isArray(places) || !places.includes(row.locationId) || !cycleHash.safeParse(quoteHash).success
    || row.planHash !== planHash || planHash !== hash({ tenantId: actor.tenantId, workspaceId: actor.workspaceId, customerId,places,quoteHash,snapshot }))
    throw cycleConflict();
}
const receiptSchema = z.object({ action: z.enum(["draft","withdraw","confirm","issue","allocate","renew","contact"]), operationId: cycleOperation,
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
    // 所有后续动作都沿首次拟约时的原计划。当前行和摘要自洽仍不能代替最初的经营端操作和收据。
    const [row] = await tx.$queryRaw<(AgreementRow & { createdBy:string; draftAudience:string; draftKey:string;
      draftHash:string; draftReceipt:unknown; draftValid:boolean })[]>(sql`
      SELECT a.*,v.audience AS "draftAudience",v."operationKey" AS "draftKey",v."requestHash" AS "draftHash",
        r.response AS "draftReceipt",v.action='draft' AND v.audience IN ('operator','staff') AND v."actorId"=a."createdBy"
        AND v."occurredAt"=a."createdAt" AND v.evidence->'plan'=a.plan AND v.evidence->>'quoteHash'=a."quoteHash"
        AND v.evidence->'receipt'=r.response AND v."requestHash"=r."requestHash" AS "draftValid"
      FROM rental_cycle_agreements a LEFT JOIN rental_cycle_revisions v ON v."tenantId"=a."tenantId"
        AND v."workspaceId"=a."workspaceId" AND v."agreementId"=a.id AND v.revision=1
      LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId" AND r."workspaceId"=v."workspaceId"
        AND r."idempotencyKey"=v."operationKey" AND r.action=${command} AND r.status='succeeded' AND r."orderId" IS NULL
      WHERE ${this.access.scope(actor)} AND a.id=${id} ${version ? sql`FOR UPDATE OF a` : sql``}`);
    if (!row) throw new NotFoundException("周期协议不存在或不可见");
    checkCyclePlan(actor,row);
    const draft=receiptSchema.safeParse(row.draftReceipt).data;
    if (!row.draftValid || !draft || row.draftKey!=="cycle:"+hash([actor.tenantId,actor.workspaceId,row.draftAudience,row.createdBy,draft.operationId])
      || row.draftHash!==hash({action:"draft",input:{operationId:draft.operationId,terms:row.plan.terms,planHash:row.planHash}})
      || hash(draft)!==hash({state:"committed",action:"draft",agreementId:id,revision:1,operationId:draft.operationId,
        planHash:row.planHash,occurredAt:row.createdAt.toISOString()})) throw cycleConflict();
    if (version && (version.agreementId !== id || version.revision !== row.revision || version.planHash !== row.planHash)) throw cycleConflict();
    await this.access.customer(tx, actor,row.customerId);
    if (row.orderId) await this.access.order(tx,actor,row.orderId,row.customerId);
    return row;
  }
  async original(tx: CycleTx, actor: CycleActor, operationId: string, request?: object): Promise<RentalCycleOriginal | undefined> {
    const unknown = (): RentalCycleOriginal => ({ state: "unknown", operationId, retryable: false });
    const { tenantId,workspaceId } = actor, key = cycleKey(actor,operationId);
    const [record] = await tx.$queryRaw<{ status: string; orderId: string | null; requestHash: string;
      agreementId: string; action: string; revision: number; occurredAt: Date; evidence: {receipt?: unknown; reason?: unknown}; valid: boolean }[]>(sql`
      SELECT r.status,r."orderId",r."requestHash",v."agreementId",v.action,v.revision,v."occurredAt",v.evidence,
        v."actorId"=${actor.userId} AND v.audience=${actor.audience} AND r."requestHash"=v."requestHash"
        AND r.response=v.evidence->'receipt' AS valid
      FROM (SELECT "idempotencyKey",status,"orderId","requestHash",response FROM rental_order_idempotency_records
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND action=${command} AND "idempotencyKey"=${key}) r
      FULL JOIN (SELECT * FROM rental_cycle_revisions WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "operationKey"=${key}) v ON r."idempotencyKey"=v."operationKey"`);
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
    } else cyclePermit(actor, verified.action === "issue" ? CYCLE_BILL : verified.action === "allocate" ? CYCLE_RECONCILE
      : verified.action === "contact" ? CYCLE_CONTACT : CYCLE_MANAGE);
    let row: AgreementRow;
    try { row = await this.get(tx,actor,verified.agreementId); }
    catch (error) {
      if (error instanceof ConflictException) return unknown();
      throw error;
    }
    if (verified.revision > row.revision || verified.planHash !== row.planHash || verified.orderId && verified.orderId !== row.orderId) return unknown();
    if (verified.action==="draft" && verified.revision!==1) return unknown();
    if (verified.action==="withdraw" && (verified.revision!==2 || row.status!=="withdrawn"
      || verified.occurredAt!==row.updatedAt.toISOString() || record.requestHash!==hash({ action:"withdraw", input:{
        agreementId:row.id,revision:1,planHash:row.planHash,operationId,reason:record.evidence.reason} }))) return unknown();
    if (verified.action==="confirm" && (verified.revision!==2 || key!==row.orderKey)) return unknown();
    if (verified.action !== "draft" && verified.action !== "withdraw") {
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
        // 只核到本次修订。之后的退款、冲正或下一期出账不改写这次办理的原结果。
        try {
          const ledger = await cycleLedger(tx,this,actor,row,verified.revision);
          const bill = ledger.issued.find(b=>b.id===verified.billId && b.sequence===verified.sequence);
          if (!bill || (verified.action==="issue" ? bill.revision!==verified.revision
            : verified.action==="contact" ? ledger.contacts.get(bill.id)?.revision!==verified.revision
            : !ledger.allocations.get(bill.id)?.some(a=>a.allocationId===verified.allocationId))) return unknown();
        } catch (error) {
          if (error instanceof ConflictException) return unknown();
          throw error;
        }
      }
    }
    return verified;
  }
  async orderBound(tx: CycleTx, actor: CycleActor, row: AgreementRow) {
    if (!row.orderKey || !row.orderId || !cycleHash.safeParse(row.orderHash).success) return false;
    const [bound] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT o.id FROM rental_orders o
      JOIN rental_quotes q ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId" AND q.id=o."quoteId"
        AND q."consumedOrderId"=o.id AND q."consumedAt" BETWEEN q."createdAt" AND o."createdAt" AND o."createdAt"<q."expiresAt"
      JOIN rental_order_idempotency_records r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id
        AND r.action='rental.order.create' AND r."idempotencyKey"=${row.orderKey} AND r."requestHash"=${row.orderHash}
        AND r.status='succeeded' AND r.response->>'orderId'=o.id
      WHERE o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId} AND o.id=${row.orderId}
        AND o."customerId"=${row.customerId} AND o."quoteId"=${row.quoteId} AND o.currency=${row.plan.currency}
        AND o."customerType"='personal' AND o."createdBy"=${row.customerId}
        AND COALESCE(o."contractSubjectCustomerId",o."customerId")=o."customerId"
        AND COALESCE(o."payerSubjectCustomerId",o."customerId")=o."customerId"
        AND COALESCE(o."userSubjectCustomerId",o."customerId")=o."customerId" AND o."agentId" IS NULL
        AND (o."membershipSnapshot" IS NULL OR o."membershipSnapshot"='null'::jsonb OR (
          o."membershipSnapshot"->>'personalCustomerId'=o."customerId"
          AND o."membershipSnapshot"->'enterpriseContractAndPayer'='false'::jsonb))
        AND q.request->>'customerId'=o."customerId" AND q.request->>'customerType'='personal'
        AND COALESCE(q.request#>'{bookingIdentity,enterpriseContractAndPayer}','false'::jsonb)='false'::jsonb
        AND (q."membershipSnapshot" IS NULL OR q."membershipSnapshot"='null'::jsonb OR (
          q."membershipSnapshot"->>'personalCustomerId'=o."customerId"
          AND q."membershipSnapshot"->'enterpriseContractAndPayer'='false'::jsonb))
        AND NOT EXISTS (SELECT 1 FROM rental_waitlist_selections s WHERE s."tenantId"=o."tenantId"
          AND s."workspaceId"=o."workspaceId" AND s."quoteId"=q.id)
        AND NOT q."legacyDepositUnverified" AND q.currency=o.currency AND q."quoteNo"=${row.plan.quoteNo}
        AND q."rentalAmount"=${row.plan.gross} AND q."payableAmount"=${row.plan.payable}
        AND q."depositAmount"=${row.plan.deposit} AND q."preAuthAmount"=${row.plan.preauthorization}
        AND q."consumedAt">=${postgresUtc(row.createdAt)} AND o."createdAt"<${postgresUtc(new Date(row.plan.startAt))}
        ${row.status==="draft" ? sql`AND NOT o."legacyDepositUnverified" AND o."adjustmentAmount"=0
          AND (o."rentalAmount",o."discountAmount",o."couponAmount",o."serviceAmount",o."fulfillmentAmount",
            o."payableAmount",o."depositAmount",o."preAuthAmount",o."taxRate",o."taxAmount")=
            (q."rentalAmount",q."discountAmount",q."couponAmount",q."serviceAmount",q."fulfillmentAmount",
            q."payableAmount",q."depositAmount",q."preAuthAmount",q."taxRate",q."taxAmount")` : sql``}
        AND NOT EXISTS (SELECT 1 FROM rental_orders other WHERE other."tenantId"=o."tenantId"
          AND other."workspaceId"=o."workspaceId" AND other."quoteId"=o."quoteId" AND other.id<>o.id)`);
    if (!bound) return false;
    // 初次建单先核原交易，再同事务写确认修订。历史读取不能以订单存在替代本人明确确认，
    // 也不能用后续续期、部分归还或退款后的实时金额覆盖首期原件。
    if (row.status==="draft") return true;
    if (row.status!=="active" || !row.confirmedAt || row.revision<2) return false;
    const [confirmed]=await tx.$queryRaw<{input:unknown; requestHash:string; response:unknown}[]>(sql`
      SELECT v.evidence->'input' AS input,v."requestHash",r.response
      FROM rental_cycle_revisions v JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId"
        AND r."workspaceId"=v."workspaceId" AND r."idempotencyKey"=v."operationKey" AND r.action=${command}
        AND r.status='succeeded' AND r."orderId"=${row.orderId} AND r."requestHash"=v."requestHash" AND r.response=v.evidence->'receipt'
      WHERE v."tenantId"=${actor.tenantId} AND v."workspaceId"=${actor.workspaceId} AND v."agreementId"=${row.id}
        AND v.action='confirm' AND v.revision=2 AND v.audience='client' AND v."actorId"=${row.customerId}
        AND v."occurredAt"=${postgresUtc(row.confirmedAt)} AND v."operationKey"=${row.orderKey}
        AND v.evidence->>'orderKey'=v."operationKey" AND v.evidence->>'orderHash'=${row.orderHash}`);
    const input=cycleInputs.confirm.safeParse(confirmed?.input).data;
    if (!input || input.agreementId!==row.id || input.revision!==1 || input.planHash!==row.planHash
      || (row.plan.terms.proration==="whole_period")!==(input.acceptWholePeriod===true)
      || row.orderKey!=="cycle:"+hash([actor.tenantId,actor.workspaceId,"client",row.customerId,input.operationId])
      || confirmed.requestHash!==hash({action:"confirm",input})) return false;
    return hash(confirmed.response)===hash({state:"committed",action:"confirm",agreementId:row.id,revision:2,
      planHash:row.planHash,operationId:input.operationId,orderId:row.orderId,occurredAt:row.confirmedAt.toISOString()});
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
