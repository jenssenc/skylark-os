/** 原单变更和交接只作协议履约依据。原核减不代替实际退款，账期走完也不是实物交回。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { orderHandovers } from "./postgres-waitlist-progress";
import { cycleUsage } from "./postgres-recurring-usage";
import { cycleConflict } from "./postgres-recurring-source";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { z } from "zod";
import { sumMoney } from "./money";
import { serviceCancellationAmounts } from "./service-cancellation";
import { exchangeRentAdjustment } from "./exchange-rent-adjustment";
import type { RentalCycleProgress } from "./recurring-rental";
import type { WaitlistOrderProgress } from "./waitlist";
import type { CycleScope, CycleTx } from "./postgres-recurring-source";
import type { CycleBilling } from "./postgres-recurring-billing";
import type { AgreementRow } from "./postgres-recurring-rental";

type Change=RentalCycleProgress["changes"][number];
const quantity=z.number().int().positive().safe();
const money=z.number().finite().nonnegative().multipleOf(0.01);
const selection=z.object({occurrenceId:z.string().min(1),quantity});
const occurrence=selection.extend({origin:z.literal("order"),serviceId:z.string().min(1),amount:money,
  discountAllocatedAmount:money.optional(),couponAllocatedAmount:money.optional(),executionStatus:z.string()});
const serviceChange=z.object({items:z.array(selection).min(1).max(50),before:z.array(occurrence).max(50),after:z.array(occurrence).max(50),
  details:z.array(selection.extend({refundAmount:money,remainingQuantity:z.number().int().nonnegative()})).max(50)});

// 只抵原订单中单列的服务净额。用原发生项的数量和分摊规则核前后像，不把整单费用核减再分摊为租金退款。
function serviceReduction(input:unknown,facts:WaitlistOrderProgress,sequence:number,appliedAt:string,refund:number) {
  const data=serviceChange.safeParse(input).data, service=facts.originalServices;
  if (!data || !service?.evidenceComplete) return false;
  const {items,before,after,details}=data;
  if ([before,after,details,items].some(rows=>rows.length!==items.length || new Set(rows.map(r=>r.occurrenceId)).size!==items.length)) return false;
  for (const {occurrenceId,quantity} of items) {
    const prior=before.find(r=>r.occurrenceId===occurrenceId), next=after.find(r=>r.occurrenceId===occurrenceId);
    const diff=details.find(r=>r.occurrenceId===occurrenceId), actual=service.items.find(r=>r.occurrenceId===occurrenceId);
    if (!prior || !next || !diff || !actual || prior.executionStatus!=="not_started" || prior.serviceId!==next.serviceId
      || prior.serviceId!==actual.serviceId || prior.quantity!==actual.quotedQuantity || quantity>prior.quantity
      || diff.quantity!==quantity || diff.remainingQuantity!==prior.quantity-quantity) return false;
    const net=serviceCancellationAmounts(prior,quantity);
    if (net.refundAmount!==diff.refundAmount) return false;
    if (!diff.remainingQuantity) {
      if (actual.executionStatus!=="cancelled" || next.executionStatus!=="cancelled" || next.quantity!==prior.quantity) return false;
    } else if (next.quantity!==diff.remainingQuantity || next.amount!==net.remainingGross || next.executionStatus!=="not_started"
      || next.discountAllocatedAmount!==net.remainingDiscount || next.couponAllocatedAmount!==net.remainingCoupon
      || !actual.reductions.some(r=>r.sequence===sequence && r.appliedAt===appliedAt && r.quantity===quantity)) return false;
  }
  return sumMoney(details.map(r=>r.refundAmount))===refund;
}
/** 交接和周期更正必须共同追溯同一份已确认的原变更及收据。调用查询负责限定 c/r 的原租户、空间和订单。 */
export function cycleChangeReceipt(agreement:AgreementRow) {
  return sql`c.request->'customerConfirmed'='true'::jsonb AND c.request->>'type'=c.type AND c."appliedAt">=c."requestedAt"
      AND r.status='succeeded' AND r.response#>>'{order,id}'=c."orderId" AND r.response#>>'{order,tenantId}'=c."tenantId"
      AND r.response#>>'{order,quoteId}'=${agreement.quoteId} AND r.response#>>'{order,customerId}'=${agreement.customerId}
      AND r.response#>>'{change,id}'=c.id AND r.response#>>'{change,type}'=c.type AND r.response#>>'{change,status}'='applied'
      AND r.response#>>'{change,orderId}'=c."orderId" AND r.response#>>'{change,tenantId}'=c."tenantId"
      AND r.response#>>'{change,workspaceId}'=c."workspaceId" AND r.response#>>'{change,idempotencyKey}'=c."idempotencyKey"
      AND r.response#>'{change,sequence}'=to_jsonb(c.sequence) AND r.response#>'{change,request}'=c.request
      AND r.response#>'{change,beforeSnapshot}'=c."beforeSnapshot" AND r.response#>'{change,afterSnapshot}'=c."afterSnapshot"
      AND r.response#>'{change,diff}'=c.diff AND r.response#>>'{change,appliedAt}'=to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND r.response#>'{change,additionalAmount}'=to_jsonb(c."additionalAmount") AND r.response#>'{change,refundAmount}'=to_jsonb(c."refundAmount")
      AND r.response#>'{change,depositDelta}'=to_jsonb(c."depositDelta") AND r.response#>'{change,preAuthDelta}'=to_jsonb(c."preAuthDelta")`;
}
interface ExchangeSource {
  lineId:string|null; removed:string|null; replacement:string|null; returnedItem:string|null; replacementItem:string|null;
  quantity:string|null;
}
type ExchangeLedger=Pick<Parameters<typeof exchangeRentAdjustment>[0],"chargeLines"|"feeReviews"> & {
  exchangeDiff:unknown;originalFees:boolean|null;
};
function exchangePosting(orderId:string,row:ExchangeLedger & Pick<Change,"changeId"|"appliedAt">,
  orderLineId:string,at:Date):NonNullable<Change["exchangeAdjustment"]> {
  if (!row.originalFees || !Array.isArray(row.chargeLines) || !Array.isArray(row.feeReviews)) return {status:"unresolved"};
  const result=exchangeRentAdjustment({id:orderId,chargeLines:row.chargeLines,feeReviews:row.feeReviews},
    {id:row.changeId,orderLineId,appliedAt:row.appliedAt,diff:row.exchangeDiff});
  if (result.status!=="posted") return {status:result.status};
  const {rentalDelta,serviceDelta,totalDelta,recordedAt}=result;
  if (!(Date.parse(recordedAt)<=at.getTime())) return {status:"unresolved"};
  return {status:"posted",rentalDelta,serviceDelta,totalDelta,recordedAt};
}
// 同一行可多次换出，甚至新旧型号相同。只用变更当时的原分配和批号找两侧交接，实收另取仓库时点。
function exchangeHandover(row:ExchangeSource & Pick<Change,"changeId"|"appliedAt">, facts:WaitlistOrderProgress):Change["exchange"] {
  const {lineId,removed,replacement,returnedItem,replacementItem,changeId,appliedAt}=row;
  const quantity=Number(row.quantity);
  if (!lineId || !removed || !replacement || replacement===removed || !returnedItem || !replacementItem
    || !Number.isSafeInteger(quantity) || quantity<=0) return;
  const returned=facts.returns.filter(r=>r.batchId==="exchange:"+changeId && r.orderLineId===lineId);
  const picked=facts.pickups.filter(p=>p.batchId===changeId && p.orderLineId===lineId);
  const received=facts.warehouseReceipts.filter(r=>r.allocation?.allocationId===removed && r.allocation.orderLineId===lineId);
  if (returned.length!==1 || picked.length!==1 || received.length!==1
    || returned[0].allocationId!==removed || returned[0].sourceAllocationId!==removed || returned[0].returnedAt!==appliedAt
    || returned[0].itemGroupId!==returnedItem || returned[0].quantity!==quantity
    || picked[0].sourceAllocationId!==replacement || picked[0].pickedUpAt!==appliedAt
    || picked[0].itemGroupId!==replacementItem || picked[0].quantity!==quantity
    || received[0].itemGroupId!==returnedItem || received[0].quantity!==quantity) return;
  return {orderLineId:lineId,returnedItemGroupId:returnedItem,replacementItemGroupId:replacementItem,quantity,receivedAt:received[0].receivedAt};
}
/** 原履约已关闭时，只能补开已经进入的期次。其余保留原计划交由核对，不冲销原债权或已出账单。 */
export function cycleIssueState(state:CycleBilling,period:CycleBilling["periods"][number],at:Date) {
  if (state.issued[period.sequence-1]) return "issued";
  if (state.review==="original_changed" || state.review==="original_cancelled"
    || state.ending && (!state.closing || state.feeReviewPending!==false || state.closing.cutoff>at
      || Date.parse(period.startAt)>=state.closing.cutoff.getTime()))
    return "review";
  return Date.parse(period.issueAt)<=at.getTime() ? "due" : "scheduled";
}

/** 变更对账和交接投影共用一份订单快照。未经实际交接核对的换货，不能仅凭差额为零继续出账。 */
export async function cycleChangeFacts(tx:CycleTx,scope:CycleScope,agreement:AgreementRow,unlinked:boolean,at:Date) {
  const {tenantId,workspaceId}=scope, {orderId}=agreement;
  if (!agreement.orderKey || !orderId) throw cycleConflict();
  const facts=await orderHandovers(tx,scope,agreement.customerId,orderId,agreement.orderKey,at);
  const changes:Change[]=[];
  const replacements=new Map<string,{allocationId:string;category:string|null;templates:unknown}>();
  const rows=await tx.$queryRaw<Array<Omit<Change,"type"> & ExchangeSource & ExchangeLedger & {type:Change["type"]|"resume_pickup";
    valid:boolean;additional:string;refund:string;deposit:string;preauth:string;requestHash:string;request:object;
    service:unknown;unaffected:boolean|null;category:string|null;templates:unknown}>>(sql`
    SELECT c.id AS "changeId",c.sequence,c.type,to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "appliedAt",
      c."additionalAmount"::text AS additional,c."refundAmount"::text AS refund,
      c."depositDelta"::text AS deposit,c."preAuthDelta"::text AS preauth,
      c.request->>'orderLineId' AS "lineId",c.request->>'allocationId' AS removed,
      c."beforeSnapshot"#>>'{allocation,itemGroupId}' AS "returnedItem",c.request->>'replacementItemGroupId' AS "replacementItem",
      incoming.replacement,incoming.quantity,
      CASE WHEN c.type='post_pickup_exchange' AND octet_length(c.diff::text)<=262144 THEN c.diff END AS "exchangeDiff",
      price.lines AS "chargeLines",price.reviews AS "feeReviews",
      CASE WHEN c.type='post_pickup_exchange' THEN
        c.diff->'additionalAmount'=to_jsonb(c."additionalAmount") AND c.diff->'refundAmount'=to_jsonb(c."refundAmount")
        AND c.diff->'differenceAmount'=to_jsonb(c."additionalAmount"-c."refundAmount")
        AND r.response#>>'{order,currency}'=${agreement.plan.currency} AND
        CASE WHEN c."refundAmount"=0 THEN price.lines=price.saved AND price.reviews='[]'::jsonb
        ELSE price.saved='[]'::jsonb AND jsonb_array_length(price.reviews)=1 AND jsonb_array_length(price.pending)=1
          AND price.pending#>>'{0,status}'='pending' AND (price.pending->0)-'status'=
            (price.reviews->0)-ARRAY['status','reviewedBy','reviewedAt','reason','decidedAmount']
          AND CASE WHEN price.reviews#>>'{0,status}'='pending' THEN price.pending=price.reviews
            ELSE EXISTS (SELECT 1 FROM rental_order_idempotency_records p WHERE p."tenantId"=c."tenantId"
              AND p."workspaceId"=c."workspaceId" AND p."orderId"=c."orderId" AND p.action='order.fee-review'
              AND p.status='succeeded' AND p.response->>'id'=c."orderId" AND p.response->>'tenantId'=c."tenantId"
              AND p.response->>'customerId'=${agreement.customerId} AND p.response->>'quoteId'=${agreement.quoteId}
              AND p.response->>'updatedAt'=price.reviews#>>'{0,reviewedAt}'
              AND jsonb_path_query_array(p.response->'feeReviews',paths.review,paths.vars)=price.reviews
              AND jsonb_path_query_array(p.response->'chargeLines',paths.charge,paths.vars)=price.lines) END END
      END AS "originalFees",
      c.diff#>>'{exchange,executionBasis,categoryCode}' AS category,
      CASE WHEN c.type='post_pickup_exchange' THEN c.diff#>'{exchange,executionBasis,inspectionTemplateSnapshots}' END AS templates,
      r."requestHash",CASE WHEN c.type='post_pickup_exchange' THEN c.request END AS request,
      CASE WHEN c.type='service_cancel' AND c.diff->>'scope'='services' AND c."additionalAmount"=0
        AND c."depositDelta"=0 AND c."preAuthDelta"=0 AND c.diff->'differenceAmount'=to_jsonb(-c."refundAmount")
        AND c."beforeSnapshot"->'finalPayableAmount'=to_jsonb(${agreement.plan.payable}::numeric)
        AND c."afterSnapshot"->'finalPayableAmount'=to_jsonb(${agreement.plan.payable}::numeric-c."refundAmount")
        AND c."beforeSnapshot"->'adjustmentAmount'='0'::jsonb AND c."afterSnapshot"->'adjustmentAmount'=to_jsonb(-c."refundAmount")
        AND r.response#>'{order,finalPayableAmount}'=c."afterSnapshot"->'finalPayableAmount' AND r.response#>>'{order,currency}'=${agreement.plan.currency}
        AND fees.lines=fees.saved AND CASE WHEN c."refundAmount"=0 THEN fees.saved='[]'::jsonb ELSE
          jsonb_array_length(fees.saved)=1 AND fees.saved#>>'{0,type}'='order_change' AND fees.saved#>'{0,amount}'=to_jsonb(-c."refundAmount") END
        THEN jsonb_build_object('items',c.request->'serviceItems','details',c.diff->'services',
          'before',c."beforeSnapshot"->'serviceSnapshots','after',c."afterSnapshot"->'serviceSnapshots') END AS service,
      CASE WHEN c.type='resume_pickup' THEN c.request->>'type'=c.type AND c.request->'customerConfirmed'='true'::jsonb
        AND c."idempotencyKey"='resume_pickup:'||c."orderId"||':'||c.sequence::text AND c."requestedAt"=c."appliedAt"
        AND c."beforeSnapshot"->>'status'='pickup_overdue' AND c."beforeSnapshot"->'updatedAt'=c.request->'expectedUpdatedAt'
        AND c."afterSnapshot"->>'status'='ready_for_pickup' AND c.diff#>>'{status,from}'='pickup_overdue'
        AND c.diff#>>'{status,to}'='ready_for_pickup' AND c."afterSnapshot"->>'updatedAt'=to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND r.status='succeeded' AND r.response->>'id'=c."orderId" AND r.response->>'tenantId'=c."tenantId"
        AND r.response->>'customerId'=${agreement.customerId} AND r.response->>'quoteId'=${agreement.quoteId}
        AND r.response->>'status'='ready_for_pickup' AND c."additionalAmount"=0 AND c."refundAmount"=0 AND c."depositDelta"=0 AND c."preAuthDelta"=0
      ELSE ${cycleChangeReceipt(agreement)} END AS valid,
      c.type='post_pickup_exchange' AND c.diff->'differenceAmount'='0'::jsonb
        AND c.diff->'addedServices'='[]'::jsonb AND c.diff->'cancelledServices'='[]'::jsonb
        AND c."beforeSnapshot"->'finalPayableAmount'=c."afterSnapshot"->'finalPayableAmount'
        AND c."beforeSnapshot"->'adjustmentAmount'=c."afterSnapshot"->'adjustmentAmount'
        AND c."afterSnapshot"->'finalPayableAmount'=r.response#>'{order,finalPayableAmount}'
        AND r.response#>>'{order,currency}'=${agreement.plan.currency} AS unaffected
    FROM rental_order_changes c LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
      AND r."orderId"=c."orderId" AND CASE WHEN c.type='resume_pickup' THEN r.action='order.resume_pickup'
        AND r.response->>'updatedAt'=c."afterSnapshot"->>'updatedAt'
        ELSE r."idempotencyKey"=c."idempotencyKey" AND r.action=CASE WHEN c.type='post_pickup_exchange'
          THEN 'order.change.post-pickup-exchange' ELSE 'order.change.partial-cancel' END END
    LEFT JOIN LATERAL (SELECT '$[*] ? (@.type == "early_return_refund" && @.sourceId == $change)'::jsonpath AS review,
        '$[*] ? (@.code == $increase || @.code == $decrease)'::jsonpath AS charge,
        jsonb_build_object('change',c.id,'increase','exchange:'||c.id,'decrease','early_return_refund:'||c."orderId"||':'||c.id) AS vars
      ) paths ON c.type='post_pickup_exchange'
    LEFT JOIN LATERAL (SELECT
        jsonb_path_query_array(o."chargeLines",paths.charge,paths.vars) AS lines,
        jsonb_path_query_array(r.response#>'{order,chargeLines}',paths.charge,paths.vars) AS saved,
        jsonb_path_query_array(COALESCE(o."feeReviews",'[]'::jsonb),paths.review,paths.vars) AS reviews,
        jsonb_path_query_array(COALESCE(r.response#>'{order,feeReviews}','[]'::jsonb),paths.review,paths.vars) AS pending
      FROM rental_orders o WHERE o."tenantId"=c."tenantId" AND o."workspaceId"=c."workspaceId" AND o.id=c."orderId"
        AND o."customerId"=${agreement.customerId} AND o."quoteId"=${agreement.quoteId} AND o.currency=${agreement.plan.currency}
        AND jsonb_typeof(o."chargeLines")='array' AND jsonb_typeof(r.response#>'{order,chargeLines}')='array'
        AND COALESCE(jsonb_typeof(o."feeReviews"),'null') IN ('array','null')
        AND COALESCE(jsonb_typeof(r.response#>'{order,feeReviews}'),'null') IN ('array','null')) price ON c.type='post_pickup_exchange'
    LEFT JOIN LATERAL (SELECT
      jsonb_path_query_array(o."chargeLines",'$[*] ? (@.code == $key)',jsonb_build_object('key','order-change:'||c.sequence::text)) AS lines,
      jsonb_path_query_array(r.response#>'{order,chargeLines}','$[*] ? (@.code == $key)',jsonb_build_object('key','order-change:'||c.sequence::text)) AS saved
      FROM rental_orders o WHERE o."tenantId"=c."tenantId" AND o."workspaceId"=c."workspaceId" AND o.id=c."orderId"
        AND jsonb_typeof(o."chargeLines")='array' AND jsonb_typeof(r.response#>'{order,chargeLines}')='array') fees ON c.type='service_cancel'
    LEFT JOIN LATERAL (
      SELECT min(part->>'id') AS replacement,min(part->>'quantity') AS quantity
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c."afterSnapshot"->'allocations')='array'
        THEN c."afterSnapshot"->'allocations' ELSE '[]'::jsonb END) part
      WHERE c.type='post_pickup_exchange' AND part#>>'{metadata,pickupReceipt,basis}'='exchange'
        AND part#>>'{metadata,pickupReceipt,batchId}'=c.id AND part#>>'{metadata,pickupReceipt,sourceAllocationId}'=part->>'id'
        AND part->>'orderId'=c."orderId" AND part->>'status'='picked_up'
        AND part->>'orderLineId'=c.request->>'orderLineId' AND part->>'itemGroupId'=c.request->>'replacementItemGroupId'
        AND c."beforeSnapshot"#>>'{allocation,orderId}'=c."orderId" AND c."beforeSnapshot"#>>'{allocation,status}'='picked_up'
        AND c."beforeSnapshot"#>>'{allocation,id}'=c.request->>'allocationId'
        AND c."beforeSnapshot"#>>'{allocation,orderLineId}'=c.request->>'orderLineId'
        AND part->'quantity'=c."beforeSnapshot"#>'{allocation,quantity}' AND jsonb_typeof(part->'quantity')='number'
      HAVING count(*)=1
    ) incoming ON true
    WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${orderId}
      AND c.status='applied' ORDER BY c.sequence LIMIT 51`);
  let changesComplete=!unlinked && rows.length<=50;
  const resumedAt:string[]=[], neutral=new Set<string>();
  let serviceCredit=0;
  for (const row of rows.slice(0,50)) {
    const {changeId,sequence,type,appliedAt}=row;
    if (!row.valid || sequence!==changes.length+resumedAt.length+1
      || !["partial_line_cancel","service_cancel","post_pickup_exchange","resume_pickup"].includes(type)
      || !agreement.confirmedAt || !(Date.parse(appliedAt)>=agreement.confirmedAt.getTime() && Date.parse(appliedAt)<=at.getTime())) {
      changesComplete=false; continue;
    }
    if (type==="resume_pickup") { resumedAt.push(appliedAt); continue; }
    const amounts={additional:Number(row.additional),refund:Number(row.refund),depositDelta:Number(row.deposit),preauthorizationDelta:Number(row.preauth)};
    if (!Object.values(amounts).every(Number.isFinite) || amounts.additional<0 || amounts.refund<0) { changesComplete=false;continue; }
    const exchange=type==="post_pickup_exchange" ? exchangeHandover(row,facts) : undefined;
    if (type==="post_pickup_exchange" && (!exchange || row.requestHash!==hash({orderId,...row.request}))) changesComplete=false;
    const exchangeAdjustment=exchange ? exchangePosting(orderId,row,exchange.orderLineId,at) : undefined;
    if (exchange && row.unaffected && amounts.additional===0 && amounts.refund===0 && exchangeAdjustment?.status==="posted"
      && exchangeAdjustment.rentalDelta===0 && exchangeAdjustment.serviceDelta===0) neutral.add(changeId);
    if (type==="service_cancel" && serviceReduction(row.service,facts,sequence,appliedAt,amounts.refund)) {
      serviceCredit=sumMoney([serviceCredit,amounts.refund]);
      if (agreement.plan.pricingBasis && serviceCredit<=agreement.plan.pricingBasis.nonRentPayable) neutral.add(changeId);
    }
    if (exchange && row.replacement) replacements.set(changeId,{allocationId:row.replacement,category:row.category,templates:row.templates});
    changes.push({changeId,sequence,type,appliedAt,amounts,...(exchange?{exchange,exchangeAdjustment}:{})});
  }
  return {facts,changes,changesComplete,replacements,resumedAt,neutral,serviceCredit};
}

/** 只有可核的状态恢复、已登记更正、服务核减或不改变租金的换货才沿用原分期。 */
export function keepsCycleRent(source:Awaited<ReturnType<typeof cycleChangeFacts>>,correctedId?:string) {
  return source.changesComplete && (source.resumedAt.length>0 || source.changes.length>0)
    && source.changes.every(c=>c.type==="partial_line_cancel" ? c.changeId===correctedId
      : (c.type==="service_cancel" || source.facts.evidenceComplete) && source.neutral.has(c.changeId));
}

/** 按原领取拆出每份实物的一段。换货两侧沿各自领取和换出回执，数量拆分沿原分配找回；
 * 只标实际相交的首末账期，跨期不重复实物数量，也不将占用时长折算成租金。 */
function possession(source:Awaited<ReturnType<typeof cycleChangeFacts>>,state:CycleBilling,now:string) {
  const {facts,changesComplete,changes}=source;
  if (!facts.evidenceComplete || !changesComplete) return;
  const returned=new Map(facts.returns.map(item=>[item.allocationId,item]));
  const exchanges=new Set(changes.filter(c=>c.exchange).map(c=>"exchange:"+c.changeId));
  const picked=new Map(facts.pickups.map(item=>[item.sourceAllocationId,item]));
  if (picked.size!==facts.pickups.length || returned.size!==facts.returns.length) return;
  const left=new Map(facts.pickups.map(item=>[item.sourceAllocationId,item.quantity]));
  const spans:NonNullable<RentalCycleProgress["possession"]>=[];
  const add=(sourceId:string,quantity:number,outcome:typeof spans[number]["outcome"],until?:string,receivedAt?:string)=>{
    const p=picked.get(sourceId), remaining=left.get(sourceId);
    if (!p?.itemGroupId || remaining===undefined || quantity>remaining || quantity<=0 || p.pickedUpAt>now
      || outcome!=="in_use" && (!until || until<p.pickedUpAt || until>now || !receivedAt || receivedAt<p.pickedUpAt || receivedAt>now)) return false;
    left.set(sourceId,remaining-quantity);
    const end=until ?? now;
    const covered=end>p.pickedUpAt ? state.periods.filter(t=>t.startAt<end && t.endAt>p.pickedUpAt) : [];
    spans.push({orderLineId:p.orderLineId,itemGroupId:p.itemGroupId,quantity,from:p.pickedUpAt,outcome,until,receivedAt,
      firstPeriod:covered[0]?.sequence,lastPeriod:covered.at(-1)?.sequence});
    return true;
  };
  for (const receipt of facts.warehouseReceipts) {
    const id=receipt.allocation?.allocationId;
    if (!id) return;
    const part=returned.get(id);
    if (part) {
      returned.delete(id);
      if (!add(part.sourceAllocationId,part.quantity,exchanges.has(part.batchId)?"exchanged":"partial_return",part.returnedAt,receipt.receivedAt)) return;
    } else if (!add(id,receipt.quantity,"return_recorded",state.closing?.returnRecordedAt?.toISOString(),receipt.receivedAt)) return;
  }
  if (returned.size) return;
  for (const [id,p] of picked) {
    if (p.pendingReturnQuantity===undefined || p.pendingReturnQuantity!==left.get(id)) return;
    if (p.pendingReturnQuantity && (state.ending || !add(id,p.pendingReturnQuantity,"in_use"))) return;
  }
  return spans.sort((a,b)=>a.from.localeCompare(b.from));
}

/** 只投影获权范围，不外传请求、内部操作键和检查原文。 */
export async function cycleProgress(tx:CycleTx,scope:CycleScope,agreement:AgreementRow,state:CycleBilling,
  at:Date,financial:boolean):Promise<RentalCycleProgress> {
  const source=state.changeFacts ?? await cycleChangeFacts(tx,scope,agreement,state.unlinkedChange,at);
  const {facts,changesComplete,replacements,resumedAt}=source;
  const changes=financial?source.changes:source.changes.map(({amounts,exchangeAdjustment,...change})=>change);
  const now=at.toISOString();
  const cutoff=state.closing && state.closing.cutoff<=at ? state.closing.cutoff.toISOString() : undefined;
  return {effectiveEndAt:state.endAt,changes,changesComplete,originalServices:facts.originalServices,
    possession:possession(source,state,now),
    ...(resumedAt.length ? {pickupResumedAt:resumedAt} : {}),
    orderRenewalPending:state.awaitingRenewal && !state.pendingApplication,
    usage:await cycleUsage(tx,scope,agreement,facts,state.periods,replacements,changesComplete),
    periods:state.periods.map(period=>{
    const {sequence,startAt,endAt}=period;
    const bill=state.issued[sequence-1];
    return {sequence,startAt,endAt,phase:now<startAt?"future":now<endAt?"current":"elapsed",
      termination:cutoff && cutoff<endAt ? cutoff<=startAt?"stopped":"cut_short" : undefined,
      issue:cycleIssueState(state,period,at),...(bill?{billId:bill.id}:{})};
  }),handovers:{evidenceComplete:facts.evidenceComplete,
    consumptions:facts.consumptions?.map(({orderLineId,itemGroupId,quantity})=>({orderLineId,itemGroupId,quantity})),
    pickups:facts.pickups.map(({orderLineId,itemGroupId,quantity,pendingReturnQuantity,pickedUpAt})=>
      ({orderLineId,itemGroupId,quantity,pickedUpAt,...(changesComplete && pendingReturnQuantity!==undefined?{pendingReturnQuantity}:{})})),
    returns:facts.returns.map(({orderLineId,itemGroupId,quantity,returnedAt})=>({orderLineId,itemGroupId,quantity,returnedAt})),
    warehouseReceipts:facts.warehouseReceipts.map(({itemGroupId,quantity,receivedAt})=>({itemGroupId,quantity,receivedAt}))}};
}
