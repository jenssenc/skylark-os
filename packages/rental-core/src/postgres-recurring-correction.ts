/** 取货前部分取消只能由原订单办理。本处只归集可完整核实的纯租金变更，不签收退款或动原债权。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { cycleConflict, type CycleScope, type CycleTx } from "./postgres-recurring-source";
import { cycleChangeReceipt } from "./postgres-recurring-progress";
import { cycleHash, cycleId, cycleInputs } from "./recurring-rental-validation";
import { rentalCyclePeriods } from "./recurring-rental-periods";
import { roundMoney, sumMoney } from "./money";
import type { AgreementRow } from "./postgres-recurring-rental";
import type { RentalCycleCorrection } from "./recurring-rental";

/** 原动作仅允许一次取货前部分取消。混有其他变更时仍可读已登记的更正，但不将它解释为后续差额。 */
export async function cycleCorrection(tx:CycleTx,{tenantId,workspaceId}:CycleScope,row:AgreementRow,through:number) {
  const {plan,orderId}=row, basis=plan.pricingBasis;
  const decisions=await tx.$queryRaw<Array<{operationKey:string; actorId:string; audience:string; revision:number;
    occurredAt:Date; requestHash:string; evidence:{input?:unknown}; valid:boolean}>>(sql`
    SELECT v."operationKey",v."actorId",v.audience,v.revision,v."occurredAt",v."requestHash",v.evidence,
      r.status='succeeded' AND r.response=v.evidence->'receipt' AND r."requestHash"=v."requestHash" AS valid
    FROM rental_cycle_revisions v LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId"
      AND r."workspaceId"=v."workspaceId" AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
      AND r."orderId"=${orderId} WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId}
      AND v."agreementId"=${row.id} AND v.action='correct' AND v.revision<=${through} LIMIT 2`);
  const [decision]=decisions;
  if (decisions.length>1) throw cycleConflict();
  if (!decision && through!==row.revision) return;
  const required=()=>{if (decision) throw cycleConflict();};
  if (!orderId || !row.confirmedAt || !basis || plan.rent!==plan.payable || basis.service!==0 || basis.fulfillment!==0) return required();
  const rows=await tx.$queryRaw<Array<{changeId:string;appliedAt:Date;requestHash:string;original:unknown;after:string;
    reduction:string;valid:boolean;single:boolean}>>(sql`
    SELECT c.id AS "changeId",c."appliedAt",r."requestHash",r.response->'change' AS original,
      c."afterSnapshot"->>'finalPayableAmount' AS after,c."refundAmount"::text AS reduction,
      NOT EXISTS (SELECT 1 FROM rental_order_changes x WHERE x."tenantId"=c."tenantId" AND x."workspaceId"=c."workspaceId"
        AND x."orderId"=c."orderId" AND x.status='applied' AND x.id<>c.id) AS single,
      (${cycleChangeReceipt(row)} AND c."refundAmount">0 AND c."additionalAmount"=0
        AND c."beforeSnapshot"->'adjustmentAmount'='0'::jsonb
        AND c."beforeSnapshot"->'finalPayableAmount'=to_jsonb(${plan.payable}::numeric)
        AND c."afterSnapshot"->'adjustmentAmount'=to_jsonb(-c."refundAmount")
        AND c."afterSnapshot"->'finalPayableAmount'=to_jsonb(${plan.payable}::numeric-c."refundAmount")
        AND c.diff#>>'{pricingSnapshot,method}'='original_version_difference'
        AND c.diff#>'{pricingSnapshot,previousPayableAmount}'=c."beforeSnapshot"->'finalPayableAmount'
        AND c.diff#>'{pricingSnapshot,recalculatedPayableAmount}'=c."afterSnapshot"->'finalPayableAmount'
        AND c.diff#>'{pricingSnapshot,recalculatedServiceAmount}'='0'::jsonb
        AND c.diff#>'{pricingSnapshot,differenceAmount}'=to_jsonb(-c."refundAmount")
        AND r.response#>'{order,finalPayableAmount}'=c."afterSnapshot"->'finalPayableAmount'
        AND r.response#>>'{order,currency}'=${plan.currency}
        AND 1=(SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o."chargeLines")='array' THEN o."chargeLines" ELSE '[]'::jsonb END) line
          WHERE line->>'code'='order-change:'||c.sequence::text AND line->>'type'='order_change'
            AND line->'amount'=to_jsonb(-c."refundAmount") AND r.response#>'{order,chargeLines}' @> jsonb_build_array(line))) AS valid
    FROM rental_order_changes c JOIN rental_orders o ON o."tenantId"=c."tenantId" AND o."workspaceId"=c."workspaceId" AND o.id=c."orderId"
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
      AND r."orderId"=c."orderId" AND r."idempotencyKey"=c."idempotencyKey" AND r.action='order.change.partial-cancel'
    WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${orderId}
      AND c.type='partial_line_cancel' AND c.status='applied' LIMIT 2`);
  const [source]=rows;
  if (rows.length!==1 || !source.valid || !cycleHash.safeParse(source.requestHash).success || !cycleId.safeParse(source.changeId).success
    || source.appliedAt<row.confirmedAt || !source.after || !source.reduction) return required();
  const {changeId}=source, appliedAt=source.appliedAt.toISOString(), revisedRent=Number(source.after);
  if (!Number.isFinite(revisedRent) || revisedRent<0 || roundMoney(revisedRent)!==revisedRent
    || sumMoney([revisedRent,Number(source.reduction)])!==plan.rent) return required();
  const revised=rentalCyclePeriods(plan.terms,plan.startAt,plan.endAt,plan.timeZone,revisedRent,plan.startAt,basis.rates);
  if (revised.length!==plan.periods.length) throw cycleConflict();
  const change:RentalCycleCorrection={changeId,appliedAt,originalRent:plan.rent,revisedRent,
    periods:revised.map(({amount,roundingCent,...term},i)=>{
      const {amount:originalAmount,roundingCent:_,...original}=plan.periods[i];
      if (hash(term)!==hash(original)) throw cycleConflict();
      return {sequence:term.sequence,originalAmount,amount,delta:sumMoney([amount,-originalAmount])};
    })};
  const sourceHash=hash({tenantId,workspaceId,orderId,planHash:row.planHash,change,original:source.original,requestHash:source.requestHash});
  if (!decision) return {pending:{...change,sourceHash},single:source.single};
  const {revision,occurredAt,actorId,audience}=decision;
  const input=cycleInputs.correct.safeParse(decision.evidence.input).data;
  if (!decision.valid || !input || input.changeId!==changeId || input.sourceHash!==sourceHash || input.agreementId!==row.id
    || input.planHash!==row.planHash || input.revision+1!==revision || source.appliedAt>occurredAt || !actorId
    || !["operator","staff"].includes(audience) || decision.operationKey!=="cycle:"+hash([tenantId,workspaceId,audience,actorId,input.operationId])
    || decision.requestHash!==hash({action:"correct",input})) throw cycleConflict();
  const receipt={state:"committed",action:"correct",agreementId:row.id,revision,operationId:input.operationId,
    planHash:row.planHash,orderId,changeId,occurredAt:occurredAt.toISOString()};
  if (hash(decision.evidence)!==hash({input,change,receipt})) throw cycleConflict();
  return {correction:{...change,revision,recordedAt:receipt.occurredAt},single:source.single,revised};
}
