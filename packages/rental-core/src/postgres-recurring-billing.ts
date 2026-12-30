/** 本单资金只作原账归集。认领本期前在原订单锁内核来源、先前分配及退款，不派发支付。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isRealFundingEvent } from "./funding-events";
import { roundMoney, sumMoney } from "./money";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { cycleConflict, type AgreementRow, type CycleStore } from "./postgres-recurring-rental";
import { type CycleActor } from "./recurring-rental-access";
import { cycleQuote, type CycleTx } from "./postgres-recurring-source";
import { cycleRenewals } from "./postgres-recurring-renewal";
import type { RentalCycleAgreement, RentalCycleAllocation, RentalCycleBill, RentalCycleCashSource } from "./recurring-rental";

type Source = RentalCycleCashSource;
interface Issued {
  id:string; revision:number; sequence:number; startAt:Date; endAt:Date; issuedAt:Date; dueAt:Date;
  amount:string; currency:string; valid:boolean;
}
interface Applied {
  id:string; billId:string; revision:number; sourceKind:string; sourceId:string; sourceHash:string; amount:string;
  allocatedAt:Date; valid:boolean;
}
function money(value: string | number) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 9999999999.99 || roundMoney(n)!==n || !String(value).trim()) throw cycleConflict();
  return n;
}
export async function cycleBilling(tx: CycleTx, store: CycleStore, actor: CycleActor, row: AgreementRow, writing: boolean) {
  const {tenantId,workspaceId} = actor, { orderId,plan } = row;
  if (row.status!=="active" || !orderId || !row.confirmedAt) throw cycleConflict();
  if (writing) {
    // 原收款、退款、改期和订单结算以同一订单行串行。等锁后再以当前读核整份来源。
    const [locked] = await tx.$queryRaw<{id:string}[]>(sql`SELECT id FROM rental_orders WHERE "tenantId"=${tenantId}
      AND "workspaceId"=${workspaceId} AND id=${orderId} AND "customerId"=${row.customerId} FOR UPDATE`);
    if (!locked) throw cycleConflict();
  }
  const order = await store.access.order(tx,actor,orderId,row.customerId);
  const original = await cycleQuote(store.access.sources,tx,actor,plan.terms,false);
  if (original.customerId!==row.customerId || original.quoteHash!==row.quoteHash || original.plan.planHash!==row.planHash
    || original.consumedOrderId!==orderId || order.quoteId!==row.quoteId || !await store.orderBound(tx,actor,row)) throw cycleConflict();
  const { renewals,periods,payable,endAt }=await cycleRenewals(tx,actor,row);
  const cancelled = !!order.cancelledAt || order.status==="CANCELLED" || order.status==="NO_SHOW";
  const changed = order.startAt.toISOString()!==plan.startAt || order.endAt.toISOString()!==plan.endAt
    || (order.effectiveEndAt ?? order.endAt).toISOString()!==endAt || order.fulfillmentLocationId!==plan.locationId
    || order.finalPayableAmount == null || Number(order.finalPayableAmount)!==payable
    || !!await tx.rentalOrderChange.findFirst({ where:{tenantId,workspaceId,orderId,status:"applied"}, select:{id:true} });
  const proof = sql`v."requestHash"=r."requestHash" AND r.status='succeeded' AND r.response=v.evidence->'receipt'
    AND r.response->>'orderId'=${orderId} AND r.response->>'agreementId'=${row.id} AND r.response->>'planHash'=${row.planHash}
    AND r.response->>'action'=v.action AND r.response->>'revision'=v.revision::text`;
  const issued = await tx.$queryRaw<Issued[]>(sql`SELECT b.id,b.revision,b.sequence,b."startAt",b."endAt",b."issuedAt",b."dueAt",
      b.amount::text AS amount,b.currency,(${proof} AND v.action='issue' AND r.response->>'billId'=b.id
      AND r.response->>'sequence'=b.sequence::text AND b."orderId"=${orderId} AND v."occurredAt"=b."issuedAt") AS valid
    FROM rental_cycle_bills b LEFT JOIN rental_cycle_revisions v ON v."tenantId"=b."tenantId" AND v."workspaceId"=b."workspaceId"
      AND v."agreementId"=b."agreementId" AND v.revision=b.revision
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=b."tenantId" AND r."workspaceId"=b."workspaceId"
      AND r."orderId"=b."orderId" AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE b."tenantId"=${tenantId} AND b."workspaceId"=${workspaceId} AND b."agreementId"=${row.id} ORDER BY b.sequence LIMIT 367`);
  for (const [index,b] of issued.entries()) {
    const p=periods[index];
    if (!b.valid || !p || b.sequence!==p.sequence || b.revision>row.revision || b.revision<=(issued[index-1]?.revision ?? 2)
      || b.startAt.toISOString()!==p.startAt || b.endAt.toISOString()!==p.endAt || b.dueAt.toISOString()!==p.dueAt
      || b.issuedAt<row.confirmedAt || b.issuedAt.getTime()<Date.parse(p.issueAt) || money(b.amount)!==p.amount
      || b.currency!==plan.currency) throw cycleConflict();
  }
  const balance=await store.access.sources.foundation.funding.listEvents(tenantId,workspaceId,orderId,tx,{realOnly:true});
  if (balance.orderId!==orderId || balance.balanceBasis!=="real" || balance.rental.payable!==Number(order.finalPayableAmount)) throw cycleConflict();
  const [pending] = await tx.$queryRaw<{pending:boolean}[]>(sql`SELECT EXISTS (
      SELECT 1 FROM rental_payment_intents i WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
        AND i."orderId"=${orderId} AND i.instrument='rental' AND i.status NOT IN ('closed','failed','expired','cancelled')
        AND (i.status<>'paid' OR NOT EXISTS (SELECT 1 FROM rental_funding_events e WHERE e."tenantId"=i."tenantId"
          AND e."workspaceId"=i."workspaceId" AND e."orderId"=i."orderId" AND e.instrument=i.instrument AND e.provider=i.provider
          AND e.amount=i.amount AND e.action IN ('initiate','append') AND e."idempotencyKey"='payment:'||i.id))
      UNION ALL SELECT 1 FROM rental_offline_payment_registrations d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
        AND d."orderId"=${orderId} AND d.instrument='rental' AND (d.status='pending' OR d.status='confirmed' AND NOT EXISTS (
          SELECT 1 FROM rental_funding_events e WHERE e."tenantId"=d."tenantId" AND e."workspaceId"=d."workspaceId"
            AND e."orderId"=d."orderId" AND e.id=d."fundingEventId" AND e.instrument=d.instrument AND e.amount=d.amount))
      UNION ALL SELECT 1 FROM rental_payment_refunds f WHERE f."tenantId"=${tenantId} AND f."workspaceId"=${workspaceId}
        AND f."orderId"=${orderId} AND f.status NOT IN ('closed','failed') AND (f.status<>'succeeded' OR f."fundedAt" IS NULL OR NOT EXISTS (
          SELECT 1 FROM rental_funding_events e WHERE e."tenantId"=f."tenantId" AND e."workspaceId"=f."workspaceId"
            AND e."orderId"=f."orderId" AND e.action='refund' AND e.provider=f.provider AND e.amount=f.amount
            AND e."idempotencyKey"='payment-refund:'||f.id))) AS pending`);
  const sources=new Map<string,Source>();
  let uncertain=pending?.pending!==false;
  for (const e of balance.events) {
    if (e.instrument!=="rental" || e.action==="fail") continue;
    if (!isRealFundingEvent(e)) { uncertain=true; continue; }
    if (e.tenantId!==tenantId || e.workspaceId!==workspaceId || e.orderId!==orderId || !e.id || sources.has(e.id)
      || !["initiate","append","refund"].includes(e.action) || money(e.amount)<=0 || !Number.isFinite(Date.parse(e.at))) throw cycleConflict();
    sources.set(e.id,{sourceId:e.id,sourceHash:hash({tenantId,workspaceId,orderId,id:e.id,action:e.action,provider:e.provider,
      key:e.idempotencyKey,amount:e.amount,at:e.at,currency:plan.currency}),kind:e.action==="refund"?"refund":"payment",
      occurredAt:e.at,amount:e.amount,remaining:e.amount});
  }
  const total=(kind:Source["kind"],key:"remaining"|"amount")=>sumMoney([...sources.values()].filter(s=>s.kind===kind).map(s=>s[key]));
  if (total("payment","amount")!==balance.rental.collected || total("refund","amount")!==balance.rental.refunded) throw cycleConflict();
  const entries=await tx.$queryRaw<Applied[]>(sql`SELECT a.id,a."billId",a.revision,a."sourceKind",a."sourceId",a."sourceHash",
      a.amount::text AS amount,a."allocatedAt",(${proof} AND v.action='allocate' AND r.response->>'allocationId'=a.id
        AND r.response->>'billId'=a."billId" AND v."occurredAt"=a."allocatedAt" AND v.evidence->>'sourceHash'=a."sourceHash"
        AND v.evidence->>'sourceId'=a."sourceId" AND (v.evidence->'amount')=to_jsonb(a.amount)) AS valid
    FROM rental_cycle_allocations a LEFT JOIN rental_cycle_revisions v ON v."tenantId"=a."tenantId" AND v."workspaceId"=a."workspaceId"
      AND v."agreementId"=a."agreementId" AND v.revision=a.revision
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=a."tenantId" AND r."workspaceId"=a."workspaceId"
      AND r."orderId"=${orderId} AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."agreementId"=${row.id} ORDER BY a.revision`);
  const allocations = new Map<string,RentalCycleAllocation[]>();
  const billsById = new Map(issued.map(b=>[b.id,b]));
  for (const a of entries) {
    const source=sources.get(a.sourceId), b=billsById.get(a.billId), amount=money(a.amount);
    if (!a.valid || !source || source.sourceHash!==a.sourceHash || source.kind!==a.sourceKind || source.remaining<amount
      || !b || b.issuedAt>a.allocatedAt || b.revision>=a.revision || a.revision>row.revision || amount<=0) throw cycleConflict();
    source.remaining=sumMoney([source.remaining,-amount]);
    const set=allocations.get(b.id) ?? [];
    set.push({allocationId:a.id,sourceId:a.sourceId,kind:source.kind,allocatedAt:a.allocatedAt.toISOString(),amount});
    allocations.set(b.id,set);
  }
  const funding={collected:balance.rental.collected,refunded:balance.rental.refunded,due:balance.rental.due,
    depositHeld:balance.deposit.balance,preauthorizationHeld:balance.preauthorization.balance,pending:uncertain,
    unallocated:total("payment","remaining"),unallocatedRefund:total("refund","remaining")};
  const review:RentalCycleAgreement["review"]=cancelled?"original_cancelled":changed?"original_changed":uncertain?"funding_pending":
    funding.unallocated>0 || funding.unallocatedRefund>0 || balance.rental.securityCaptured>0 || balance.rental.corporatePaid ? "allocation_pending" : undefined;
  return {orderStatus:order.status.toLowerCase(),review,funding,sources,issued,allocations,orderId,renewals,periods,endAt};
}

export type CycleBilling = Awaited<ReturnType<typeof cycleBilling>>;
export function cycleBillView(state: CycleBilling, bill: Issued, at:Date): RentalCycleBill {
  const allocations=state.allocations.get(bill.id) ?? [];
  const collected=sumMoney(allocations.filter(a=>a.kind==="payment").map(a=>a.amount));
  const refunded=sumMoney(allocations.filter(a=>a.kind==="refund").map(a=>a.amount));
  if (refunded>collected) throw cycleConflict();
  const amount=money(bill.amount), delta=sumMoney([amount,-collected,refunded]);
  const settled=delta===0 && !state.funding.unallocatedRefund && state.review==="allocation_pending";
  const known=state.review===undefined || settled;
  return {billId:bill.id,sequence:bill.sequence,issuedAt:bill.issuedAt.toISOString(),dueAt:bill.dueAt.toISOString(),amount,
    allocations,collected,refunded,unpaid:known?Math.max(0,delta):null,overdue:known?delta>0 && at>bill.dueAt:null,
    collection:!known?"unknown":delta<0?"excess":delta===0?"settled":delta<amount?"partial":"unpaid"};
}
