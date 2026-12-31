/** 原单变更和交接只作协议履约依据。原核减不代替实际退款，账期走完也不是实物交回。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { orderHandovers } from "./postgres-waitlist-progress";
import { cycleUsage } from "./postgres-recurring-usage";
import { cycleConflict } from "./postgres-recurring-source";
import type { RentalCycleProgress } from "./recurring-rental";
import type { WaitlistOrderProgress } from "./waitlist";
import type { CycleScope, CycleTx } from "./postgres-recurring-source";
import type { CycleBilling } from "./postgres-recurring-billing";
import type { AgreementRow } from "./postgres-recurring-rental";

type Change=RentalCycleProgress["changes"][number];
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
    || state.terminal && (!state.completedAt || state.completedAt>at || Date.parse(period.startAt)>=state.completedAt.getTime()))
    return "review";
  return Date.parse(period.issueAt)<=at.getTime() ? "due" : "scheduled";
}

/** 调用方已在同一快照核原协议、报价、订单和本人/岗位范围。只读变更类型与差额，绝不外传请求与检查原文。 */
export async function cycleProgress(tx:CycleTx,scope:CycleScope,agreement:AgreementRow,state:CycleBilling,
  at:Date,financial:boolean):Promise<RentalCycleProgress> {
  const {tenantId,workspaceId}=scope, {orderId}=state;
  if (!agreement.orderKey) throw cycleConflict();
  const facts=await orderHandovers(tx,scope,agreement.customerId,orderId,agreement.orderKey,at);
  const changes:Change[]=[];
  const replacements=new Map<string,{allocationId:string;category:string|null;templates:unknown}>();
  const rows=await tx.$queryRaw<Array<Change & ExchangeSource & {valid:boolean;additional:string;refund:string;deposit:string;preauth:string;
    category:string|null;templates:unknown}>>(sql`
    SELECT c.id AS "changeId",c.sequence,c.type,to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "appliedAt",
      c."additionalAmount"::text AS additional,c."refundAmount"::text AS refund,
      c."depositDelta"::text AS deposit,c."preAuthDelta"::text AS preauth,
      c.request->>'orderLineId' AS "lineId",c.request->>'allocationId' AS removed,
      c."beforeSnapshot"#>>'{allocation,itemGroupId}' AS "returnedItem",c.request->>'replacementItemGroupId' AS "replacementItem",
      incoming.replacement,incoming.quantity,
      c.diff#>>'{exchange,executionBasis,categoryCode}' AS category,
      CASE WHEN c.type='post_pickup_exchange' THEN c.diff#>'{exchange,executionBasis,inspectionTemplateSnapshots}' END AS templates,
      ${cycleChangeReceipt(agreement)} AS valid
    FROM rental_order_changes c LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
      AND r."orderId"=c."orderId" AND r."idempotencyKey"=c."idempotencyKey" AND r.action=CASE WHEN c.type='post_pickup_exchange'
        THEN 'order.change.post-pickup-exchange' ELSE 'order.change.partial-cancel' END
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
      AND c.status='applied' AND c.type<>'resume_pickup' ORDER BY c.sequence LIMIT 51`);
  let changesComplete=!state.unlinkedChange && rows.length<=50;
  for (const row of rows.slice(0,50)) {
    const {changeId,sequence,type,appliedAt}=row;
    if (!row.valid || !["partial_line_cancel","service_cancel","post_pickup_exchange"].includes(type)
      || !agreement.confirmedAt || !(Date.parse(appliedAt)>=agreement.confirmedAt.getTime() && Date.parse(appliedAt)<=at.getTime())) {
      changesComplete=false; continue;
    }
    const amounts={additional:Number(row.additional),refund:Number(row.refund),depositDelta:Number(row.deposit),preauthorizationDelta:Number(row.preauth)};
    if (!Object.values(amounts).every(Number.isFinite) || amounts.additional<0 || amounts.refund<0) { changesComplete=false;continue; }
    const exchange=type==="post_pickup_exchange" ? exchangeHandover(row,facts) : undefined;
    if (type==="post_pickup_exchange" && !exchange) changesComplete=false;
    if (exchange && row.replacement) replacements.set(changeId,{allocationId:row.replacement,category:row.category,templates:row.templates});
    changes.push({changeId,sequence,type,appliedAt,...(financial?{amounts}:{}),...(exchange?{exchange}:{})});
  }
  const now=at.toISOString();
  return {effectiveEndAt:state.endAt,changes,changesComplete,originalServices:facts.originalServices,
    usage:await cycleUsage(tx,scope,agreement,facts,state.periods,replacements,changesComplete),
    periods:state.periods.map(period=>{
    const {sequence,startAt,endAt}=period;
    const bill=state.issued[sequence-1];
    return {sequence,startAt,endAt,phase:now<startAt?"future":now<endAt?"current":"elapsed",
      issue:cycleIssueState(state,period,at),...(bill?{billId:bill.id}:{})};
  }),handovers:{evidenceComplete:facts.evidenceComplete,
    consumptions:facts.consumptions?.map(({orderLineId,itemGroupId,quantity})=>({orderLineId,itemGroupId,quantity})),
    pickups:facts.pickups.map(({orderLineId,itemGroupId,quantity,pendingReturnQuantity,pickedUpAt})=>
      ({orderLineId,itemGroupId,quantity,pickedUpAt,...(changesComplete && pendingReturnQuantity!==undefined?{pendingReturnQuantity}:{})})),
    returns:facts.returns.map(({orderLineId,itemGroupId,quantity,returnedAt})=>({orderLineId,itemGroupId,quantity,returnedAt})),
    warehouseReceipts:facts.warehouseReceipts.map(({itemGroupId,quantity,receivedAt})=>({itemGroupId,quantity,receivedAt}))}};
}
