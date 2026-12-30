/** 本单资金只作原账归集。认领本期前在原订单锁内核来源、先前分配及退款，不派发支付。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isRealFundingEvent } from "./funding-events";
import { roundMoney, sumMoney } from "./money";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { AgreementRow, CycleStore } from "./postgres-recurring-rental";
import { cycleInputs, cycleOperation } from "./recurring-rental-validation";
import { type CycleActor } from "./recurring-rental-access";
import { cycleConflict, cycleQuote, type CycleTx } from "./postgres-recurring-source";
import { cycleRenewals } from "./postgres-recurring-renewal";
import type { RentalCycleAgreement, RentalCycleAllocation, RentalCycleBill, RentalCycleCashSource, RentalCycleContact, RentalCycleReminder, RentalCycleSettlement } from "./recurring-rental";

type Source = RentalCycleCashSource;
interface EntryProof {
  revision:number; audience:string; actorId:string; operationKey:string; operationId:string;
  requestHash:string; evidence:Record<string,unknown>; valid:boolean;
}
interface Issued extends EntryProof {
  id:string; sequence:number; startAt:Date; endAt:Date; issuedAt:Date; dueAt:Date;
  amount:string; currency:string;
}
interface Applied extends EntryProof {
  id:string; billId:string; sourceKind:string; sourceId:string; sourceHash:string; amount:string;
  allocatedAt:Date;
}
function money(value: string | number) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 9999999999.99 || roundMoney(n)!==n || !String(value).trim()) throw cycleConflict();
  return n;
}
/** 只读原处置关系。线上沿退款的支付单，线下沿原处置凭证；不能拿同订单同金额的另一笔实收抵销。 */
async function refundLinks(tx:CycleTx,{tenantId,workspaceId}:CycleActor,orderId:string,currency:string) {
  const links=await tx.$queryRaw<Array<{refund:string;payment:string}>>(sql`
    SELECT e.id AS refund,p.id AS payment FROM rental_payment_refunds f
    JOIN rental_payment_intents i ON i."tenantId"=f."tenantId" AND i."workspaceId"=f."workspaceId"
      AND i."orderId"=f."orderId" AND i.id=f."paymentIntentId" AND i.provider=f.provider AND i.currency=f.currency
      AND i.instrument='rental' AND i.status='paid' AND i."paidAt" IS NOT NULL
    JOIN rental_funding_events e ON e."tenantId"=f."tenantId" AND e."workspaceId"=f."workspaceId" AND e."orderId"=f."orderId"
      AND e.provider=f.provider AND e.instrument='rental' AND e.action='refund' AND e."idempotencyKey"='payment-refund:'||f.id AND e.amount=f.amount
    JOIN rental_funding_events p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId" AND p."orderId"=i."orderId"
      AND p.provider=i.provider AND p.instrument='rental' AND p.action='initiate' AND p."idempotencyKey"='payment:'||i.id AND p.amount=i.amount
    WHERE f."tenantId"=${tenantId} AND f."workspaceId"=${workspaceId} AND f."orderId"=${orderId} AND f.currency=${currency}
      AND f.status='succeeded' AND f."succeededAt" IS NOT NULL AND f."fundedAt" IS NOT NULL
    UNION ALL
    SELECT e.id AS refund,p.id AS payment FROM "OperationLog" l
    JOIN rental_funding_events e ON e."tenantId"=l."tenantId" AND e."workspaceId"=l."workspaceId" AND e."orderId"=l."rentalOrderId"
      AND e.id=l.detail->>'fundingEventId' AND e.action='refund' AND e.instrument='rental' AND e.provider='offline'
      AND e."idempotencyKey"=l.detail#>>'{request,idempotencyKey}' AND e."paymentMethod"=l.detail#>>'{request,paymentMethod}'
      AND to_jsonb(e.amount)=l.detail#>'{request,amount}'
    JOIN rental_funding_events p ON p."tenantId"=e."tenantId" AND p."workspaceId"=e."workspaceId" AND p."orderId"=e."orderId"
      AND p.id=l.detail#>>'{request,sourceEventId}' AND p.instrument=e.instrument AND p.action IN ('initiate','append')
      AND p."paymentMethod"=e."paymentMethod" AND p.provider IN ('offline','mock')
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l."rentalOrderId"=${orderId}
      AND l.action='rental.offline.refund' AND l.detail#>>'{request,action}'='refund'
      AND NULLIF(l.detail#>>'{request,evidenceFileAssetId}','') IS NOT NULL`);
  const result=new Map<string,string>();
  for (const {refund,payment} of links) {
    if (result.has(refund)) throw cycleConflict();
    result.set(refund,payment);
  }
  return result;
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
  const original = await cycleQuote(store.access.sources,tx,actor,plan.terms,false,plan);
  if (original.customerId!==row.customerId || original.quoteHash!==row.quoteHash || original.plan.planHash!==row.planHash
    || original.consumedOrderId!==orderId || order.quoteId!==row.quoteId || !await store.orderBound(tx,actor,row)) throw cycleConflict();
  const ledger=await cycleLedger(tx,store,actor,row,row.revision);
  const { payable,endAt,balance,uncertain,funding }=ledger;
  if (balance.rental.payable!==Number(order.finalPayableAmount)) throw cycleConflict();
  const cancelled = !!order.cancelledAt || order.status==="CANCELLED" || order.status==="NO_SHOW";
  // 变更有原成功收据但缺变更行时，金额不变也可能已换货。不能继续以旧承诺出账、催收或续约。
  const [changes]=await tx.$queryRaw<Array<{applied:boolean;unlinked:boolean}>>(sql`
    SELECT EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId}
      AND c."orderId"=${orderId} AND c.status='applied') AS applied,
    EXISTS (SELECT 1 FROM rental_order_idempotency_records r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r."orderId"=${orderId} AND r.status='succeeded' AND r.action IN ('order.change.post-pickup-exchange','order.change.partial-cancel')
      AND NOT EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId"
        AND c."orderId"=r."orderId" AND c.status='applied' AND c.id=r.response#>>'{change,id}'
        AND c."idempotencyKey"=r."idempotencyKey" AND c.type=r.response#>>'{change,type}'
        AND r.action=CASE WHEN c.type='post_pickup_exchange' THEN 'order.change.post-pickup-exchange' ELSE 'order.change.partial-cancel' END)) AS unlinked`);
  if (!changes) throw cycleConflict();
  const changed = order.startAt.toISOString()!==plan.startAt || order.endAt.toISOString()!==plan.endAt
    || (order.effectiveEndAt ?? order.endAt).toISOString()!==endAt || order.fulfillmentLocationId!==plan.locationId
    || order.finalPayableAmount == null || Number(order.finalPayableAmount)!==payable
    || changes.applied || changes.unlinked;
  const review:RentalCycleAgreement["review"]=cancelled?"original_cancelled":changed?"original_changed":uncertain?"funding_pending":
    funding.unallocated>0 || funding.unallocatedRefund>0 || balance.rental.securityCaptured>0 || balance.rental.corporatePaid ? "allocation_pending" : undefined;
  const {sources,issued,allocations,appliedPayments,renewals,periods,contacts}=ledger;
  return {orderStatus:order.status.toLowerCase(),review,funding,sources,issued,allocations,appliedPayments,orderId,renewals,periods,endAt,contacts,
    unlinkedChange:changes.unlinked, pendingRenewal:balance.rental.pendingExtensionAmount, creditSettlement:balance.rental.creditSettlement};
}

/** 按协议修订核对原出账和分配，不用当前余额解释既有收据。所有时期共用一次账单、一次分配读取。 */
export async function cycleLedger(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,through:number) {
  const {tenantId,workspaceId}=actor,{orderId,plan}=row;
  if (!orderId || !row.confirmedAt || through<2 || through>row.revision) throw cycleConflict();
  const {renewals,periods,payable,endAt}=await cycleRenewals(tx,actor,row,through);
  const timeline=new Map<number,number>();
  for (const renewal of renewals) timeline.set(renewal.revision+1,Date.parse(renewal.confirmedAt));
  const checkEntry=(entry:EntryProof, bill:Issued, at:Date, allocation?:Applied)=>{
    const {audience,actorId,operationKey,operationId,revision,evidence}=entry;
    if (!entry.valid || !actorId || (audience!=="operator" && audience!=="staff") || !cycleOperation.safeParse(operationId).success
      || operationKey!=="cycle:"+hash([tenantId,workspaceId,audience,actorId,operationId]) || timeline.has(revision)) throw cycleConflict();
    const action=allocation?"allocate":"issue";
    const version={agreementId:row.id,revision:revision-1,planHash:row.planHash,operationId};
    const input=allocation ? {...version,billId:bill.id,sourceId:allocation.sourceId,sourceHash:allocation.sourceHash,amount:money(allocation.amount)}
      : {...version,sequence:bill.sequence};
    const receipt={...version,state:"committed",action,revision,orderId,sequence:bill.sequence,billId:bill.id,occurredAt:at.toISOString(),
      ...(allocation?{allocationId:allocation.id}:{})};
    if (entry.requestHash!==hash({action,input}) || hash(evidence)!==hash(allocation ? {...input,receipt}
      : {period:periods[bill.sequence-1],quoteHash:row.quoteHash,receipt})) throw cycleConflict();
    timeline.set(revision,at.getTime());
  };
  const fields=sql`v.audience,v."actorId",v."operationKey",v."requestHash",v.evidence,r.response->>'operationId' AS "operationId"`;
  const proof = sql`v."requestHash"=r."requestHash" AND r.status='succeeded' AND r.response=v.evidence->'receipt'
    AND r.response->>'orderId'=${orderId} AND r.response->>'agreementId'=${row.id} AND r.response->>'planHash'=${row.planHash}
    AND r.response->>'action'=v.action AND r.response->>'revision'=v.revision::text`;
  const issued = await tx.$queryRaw<Issued[]>(sql`SELECT ${fields},b.id,b.revision,b.sequence,b."startAt",b."endAt",b."issuedAt",b."dueAt",
      b.amount::text AS amount,b.currency,(${proof} AND v.action='issue' AND r.response->>'billId'=b.id
      AND r.response->>'sequence'=b.sequence::text AND b."orderId"=${orderId} AND v."occurredAt"=b."issuedAt") AS valid
    FROM rental_cycle_bills b LEFT JOIN rental_cycle_revisions v ON v."tenantId"=b."tenantId" AND v."workspaceId"=b."workspaceId"
      AND v."agreementId"=b."agreementId" AND v.revision=b.revision
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=b."tenantId" AND r."workspaceId"=b."workspaceId"
      AND r."orderId"=b."orderId" AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE b."tenantId"=${tenantId} AND b."workspaceId"=${workspaceId} AND b."agreementId"=${row.id}
      AND b.revision<=${through} ORDER BY b.sequence LIMIT 367`);
  for (const [index,b] of issued.entries()) {
    const p=periods[index];
    if (!b.valid || !p || b.sequence!==p.sequence || b.revision>row.revision || b.revision<=(issued[index-1]?.revision ?? 2)
      || b.startAt.toISOString()!==p.startAt || b.endAt.toISOString()!==p.endAt || b.dueAt.toISOString()!==p.dueAt
      || b.issuedAt<row.confirmedAt || b.issuedAt.getTime()<Date.parse(p.issueAt) || money(b.amount)!==p.amount
      || b.currency!==plan.currency) throw cycleConflict();
    checkEntry(b,b,b.issuedAt);
  }
  const balance=await store.access.sources.foundation.funding.listEvents(tenantId,workspaceId,orderId,tx,{realOnly:true});
  if (balance.orderId!==orderId || balance.balanceBasis!=="real") throw cycleConflict();
  const [pending] = await tx.$queryRaw<{pending:boolean}[]>(sql`SELECT EXISTS (
      SELECT 1 FROM rental_payment_intents i WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
        AND i."orderId"=${orderId} AND i.instrument='rental' AND i.status<>'closed'
        AND (i.status<>'paid' OR i."paidAt" IS NULL OR i.currency<>${plan.currency}
          OR 1<>(SELECT count(*) FROM rental_funding_events e WHERE e."tenantId"=i."tenantId"
          AND e."workspaceId"=i."workspaceId" AND e."orderId"=i."orderId" AND e.instrument=i.instrument AND e.provider=i.provider
          AND e.amount=i.amount AND e.action IN ('initiate','append') AND e."idempotencyKey"='payment:'||i.id))
      UNION ALL SELECT 1 FROM rental_offline_payment_registrations d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
        AND d."orderId"=${orderId} AND d.instrument='rental' AND (d.status<>'confirmed' OR d."confirmedAt" IS NULL
          OR NULLIF(d."confirmedBy",'') IS NULL OR NOT EXISTS (
          SELECT 1 FROM rental_funding_events e WHERE e."tenantId"=d."tenantId" AND e."workspaceId"=d."workspaceId"
            AND e."orderId"=d."orderId" AND e.id=d."fundingEventId" AND e.instrument=d.instrument AND e.amount=d.amount
            AND e.provider IN ('offline','mock') AND e.action IN ('initiate','append') AND e."paymentMethod"=d."paymentMethod"
            AND e."idempotencyKey"='staff-offline:'||d.id))
      UNION ALL SELECT 1 FROM rental_payment_refunds f WHERE f."tenantId"=${tenantId} AND f."workspaceId"=${workspaceId}
        AND f."orderId"=${orderId} AND f.status NOT IN ('closed','failed') AND (f.status<>'succeeded' OR f."fundedAt" IS NULL
          OR f."succeededAt" IS NULL OR f.currency<>${plan.currency} OR NOT EXISTS (
          SELECT 1 FROM rental_payment_intents i WHERE i."tenantId"=f."tenantId" AND i."workspaceId"=f."workspaceId"
            AND i."orderId"=f."orderId" AND i.id=f."paymentIntentId" AND i.provider=f.provider AND i.currency=f.currency
            AND i.instrument='rental' AND i.status='paid' AND i.amount>=f.amount) OR NOT EXISTS (
          SELECT 1 FROM rental_funding_events e WHERE e."tenantId"=f."tenantId" AND e."workspaceId"=f."workspaceId"
            AND e."orderId"=f."orderId" AND e.instrument='rental' AND e.action='refund' AND e.provider=f.provider AND e.amount=f.amount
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
  const refunds=[...sources.values()].filter(s=>s.kind==="refund");
  if (refunds.length) {
    const links=await refundLinks(tx,actor,orderId,plan.currency), refunded=new Map<string,number>();
    for (const refund of refunds) {
      const payment=sources.get(links.get(refund.sourceId) ?? "");
      if (!payment || payment.kind!=="payment" || Date.parse(payment.occurredAt)>Date.parse(refund.occurredAt)) {
        uncertain=true;
        continue;
      }
      const amount=sumMoney([refunded.get(payment.sourceId) ?? 0,refund.amount]);
      if (amount>payment.amount) throw cycleConflict();
      refunded.set(payment.sourceId,amount);
      refund.paymentSourceId=payment.sourceId;
    }
  }
  const entries=await tx.$queryRaw<Applied[]>(sql`SELECT ${fields},a.id,a."billId",a.revision,a."sourceKind",a."sourceId",a."sourceHash",
      a.amount::text AS amount,a."allocatedAt",(${proof} AND v.action='allocate' AND r.response->>'allocationId'=a.id
        AND r.response->>'billId'=a."billId" AND v."occurredAt"=a."allocatedAt" AND v.evidence->>'sourceHash'=a."sourceHash"
        AND v.evidence->>'sourceId'=a."sourceId" AND (v.evidence->'amount')=to_jsonb(a.amount)) AS valid
    FROM rental_cycle_allocations a LEFT JOIN rental_cycle_revisions v ON v."tenantId"=a."tenantId" AND v."workspaceId"=a."workspaceId"
      AND v."agreementId"=a."agreementId" AND v.revision=a.revision
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=a."tenantId" AND r."workspaceId"=a."workspaceId"
      AND r."orderId"=${orderId} AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."agreementId"=${row.id}
      AND a.revision<=${through} ORDER BY a.revision`);
  const allocations = new Map<string,RentalCycleAllocation[]>();
  const billsById = new Map(issued.map(b=>[b.id,b]));
  const appliedByBill = new Map<string,number>();
  const appliedPayments=new Map<string,Map<string,number>>();
  for (const a of entries) {
    const source=sources.get(a.sourceId), b=billsById.get(a.billId), amount=money(a.amount);
    if (!a.valid || !source || source.sourceHash!==a.sourceHash || source.kind!==a.sourceKind || source.remaining<amount
      || !b || b.issuedAt>a.allocatedAt || b.revision>=a.revision || a.revision>row.revision || amount<=0
      || Date.parse(source.occurredAt)>a.allocatedAt.getTime()) throw cycleConflict();
    checkEntry(a,b,a.allocatedAt,a);
    const net=sumMoney([appliedByBill.get(b.id) ?? 0,source.kind==="payment"?amount:-amount]);
    if (net<0 || net>money(b.amount)) throw cycleConflict();
    appliedByBill.set(b.id,net);
    const payments=appliedPayments.get(b.id) ?? new Map<string,number>();
    const payment=source.kind==="payment" ? source.sourceId : source.paymentSourceId;
    if (!payment) throw cycleConflict();
    const left=sumMoney([payments.get(payment) ?? 0,source.kind==="payment"?amount:-amount]);
    if (left<0) throw cycleConflict();
    payments.set(payment,left);
    appliedPayments.set(b.id,payments);
    source.remaining=sumMoney([source.remaining,-amount]);
    const set=allocations.get(b.id) ?? [];
    set.push({allocationId:a.id,sourceId:a.sourceId,kind:source.kind,allocatedAt:a.allocatedAt.toISOString(),amount});
    allocations.set(b.id,set);
  }
  // 沟通只写原协议修订和原操作收据。按当时的核销版本还原余额，之后到账、退款不改写原记录。
  const contacts=new Map<string,RentalCycleContact>();
  const reported=await tx.$queryRaw<Array<EntryProof & {occurredAt:Date}>>(sql`SELECT ${fields},v.revision,v."occurredAt",(${proof}) AS valid
    FROM rental_cycle_revisions v LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId" AND r."workspaceId"=v."workspaceId"
      AND r."orderId"=${orderId} AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId} AND v."agreementId"=${row.id}
      AND v.action='contact' AND v.revision<=${through} ORDER BY v.revision LIMIT 367`);
  let prior=0;
  const paidAtContact=new Map<string,number>();
  for (const event of reported) {
    const {revision,actorId,audience,operationId,occurredAt}=event;
    const input=cycleInputs.contact.safeParse(event.evidence?.input).data;
    const bill=input && billsById.get(input.billId);
    if (!event.valid || !input || !bill || !actorId || (audience!=="operator" && audience!=="staff") || timeline.has(revision)
      || input.operationId!==operationId || input.revision+1!==revision || input.agreementId!==row.id || input.planHash!==row.planHash
      || event.operationKey!=="cycle:"+hash([tenantId,workspaceId,audience,actorId,operationId])
      || event.requestHash!==hash({action:"contact",input}) || bill.revision>=revision || occurredAt<=bill.dueAt
      || contacts.has(bill.id) || input.reminderId!==contactKey(orderId,bill)) throw cycleConflict();
    while (prior<entries.length && entries[prior].revision<revision) {
      const a=entries[prior++];
      paidAtContact.set(a.billId,sumMoney([paidAtContact.get(a.billId) ?? 0,a.sourceKind==="payment"?money(a.amount):-money(a.amount)]));
    }
    const unpaidAtContact=sumMoney([money(bill.amount),-(paidAtContact.get(bill.id) ?? 0)]);
    const receipt={state:"committed",action:"contact",agreementId:row.id,operationId,orderId,planHash:row.planHash,revision,
      billId:bill.id,sequence:bill.sequence,occurredAt:occurredAt.toISOString()};
    if (unpaidAtContact<=0 || hash(event.evidence)!==hash({input,unpaidAtContact,receipt})) throw cycleConflict();
    contacts.set(bill.id,{billId:bill.id,reminderId:input.reminderId,sequence:bill.sequence,revision,channel:input.channel,
      outcome:input.outcome,recordedAt:receipt.occurredAt,unpaidAtContact});
    timeline.set(revision,occurredAt.getTime());
  }
  // 按原交易读取也要反核修订连续性，避免出账行/核销行缺失后被当作新一期或可再次分配的原款。
  if (timeline.size!==through-2) throw cycleConflict();
  let last=row.confirmedAt.getTime();
  for (let revision=3;revision<=through;revision++) {
    const at=timeline.get(revision);
    if (at===undefined || !Number.isFinite(at) || at<last) throw cycleConflict();
    last=at;
  }
  if (through===row.revision && last!==row.updatedAt.getTime()) throw cycleConflict();
  const funding={collected:balance.rental.collected,refunded:balance.rental.refunded,due:balance.rental.due,
    depositHeld:balance.deposit.balance,preauthorizationHeld:balance.preauthorization.balance,pending:uncertain,
    security:{depositRequired:roundMoney(balance.deposit.requiredAmount),depositDue:balance.deposit.due,
      preauthorizationRequired:roundMoney(balance.preauthorization.requiredAmount),captured:balance.rental.securityCaptured,
      pendingExtensionDeposit:balance.deposit.pendingExtensionAmount,
      pendingExtensionPreauthorization:balance.preauthorization.pendingExtensionAmount},
    unallocated:total("payment","remaining"),unallocatedRefund:total("refund","remaining")};
  return {balance,uncertain,funding,sources,issued,allocations,appliedPayments,renewals,periods,payable,endAt,contacts};
}

function contactKey(orderId:string,bill:Issued) {
  return hash(["cycle-overdue",orderId,bill.id,bill.sequence,bill.dueAt.toISOString()]);
}

export type CycleBilling = Awaited<ReturnType<typeof cycleBilling>>;
/** 从已经按受众裁剪的协议明细取待办，不产生后台发送、催缴或自动续期。
 * 到期前仅提示最近未结账单和约定应付时点；没有可信的保障期限时只提示核对原保障。 */
export function cycleReminders(state:CycleBilling, view:RentalCycleAgreement) {
  const result:RentalCycleReminder[]=[];
  const add=(kind:RentalCycleReminder["kind"],ref:string,eventAt?:string,sequence?:number,billId?:string)=>{
    result.push({kind,reminderId:hash(["cycle",view.agreementId,kind,ref,eventAt]),eventAt,sequence,billId});
  };
  const next=view.nextIssue && state.periods[view.nextIssue-1];
  if (next) add("issue",String(next.sequence),next.issueAt,next.sequence);
  if (!view.funding) return result;
  const last=view.bills.at(-1);
  if (last) add("bill_issued",last.billId,last.issuedAt,last.sequence,last.billId);
  if (view.settlement?.basis==="review") add("funding_review",state.orderId);
  else {
    let upcoming=false;
    for (const bill of view.bills) {
      if (!bill.unpaid) continue;
      const {billId,sequence,dueAt}=bill;
      if (bill.overdue) {
        result.push({kind:"overdue",reminderId:contactKey(state.orderId,state.issued[sequence-1]),billId,sequence,eventAt:dueAt});
      } else if (!upcoming) {
        add("payment_due",billId,dueAt,sequence,billId);
        upcoming=true;
      }
    }
  }
  const security=view.funding.security;
  if (view.funding.preauthorizationHeld>0 || security && (security.preauthorizationRequired>0 || security.depositDue>0))
    add("security_review",state.orderId);
  const pending=state.renewals.find(r=>r.status==="pending_payment");
  const finalPeriod=state.periods.at(-1);
  if (pending) add("renewal_pending",pending.extensionId,pending.confirmedAt);
  else if (finalPeriod && finalPeriod.startAt<=view.observedAt && view.observedAt<state.endAt
    && (state.orderStatus==="ready_for_pickup" || state.orderStatus==="renting")
    && (!state.review || state.review==="allocation_pending") && view.progress?.handovers.returns.length===0)
    add("renewal_review",state.orderId,state.endAt,finalPeriod.sequence);
  return result;
}
/** 同一快照下按原资金事件展示，不把一笔分配到多期的款项显示为多次到账。
 * 仅已出账且已到期的确定余额可与原整单待收比较；有未生效续租时即使碰巧同额也不能等同。 */
export function cycleSettlement(state:CycleBilling, bills:readonly RentalCycleBill[], at:Date):RentalCycleSettlement {
  const applied=new Map<string,RentalCycleSettlement["transactions"][number]["applied"]>();
  const unpaid:number[]=[], due:number[]=[], overdue:number[]=[];
  let known=!state.review && !state.creditSettlement;
  for (const bill of bills) {
    if (bill.unpaid===null || bill.overdue===null) known=false;
    else {
      unpaid.push(bill.unpaid);
      if (Date.parse(bill.dueAt)<=at.getTime()) due.push(bill.unpaid);
      if (bill.overdue) overdue.push(bill.unpaid);
    }
    for (const {sourceId,amount,allocatedAt} of bill.allocations) {
      const entries=applied.get(sourceId) ?? [];
      entries.push({sequence:bill.sequence,amount,allocatedAt});
      applied.set(sourceId,entries);
    }
  }
  const transactions=[...state.sources.values()].sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt) || a.sourceId.localeCompare(b.sourceId))
    .map(({kind,occurredAt,amount,sourceId})=>({kind,occurredAt,amount,applied:applied.get(sourceId) ?? []}));
  const dueNow=known?sumMoney(due):null;
  const pendingRenewal=state.pendingRenewal;
  return {transactions,pendingRenewal,billedUnpaid:known?sumMoney(unpaid):null,dueNow,overdue:known?sumMoney(overdue):null,
    basis:dueNow===null?"review":dueNow===0?"none_due":pendingRenewal===0 && state.funding.due===dueNow
      && !state.renewals.some(renewal=>renewal.status==="pending_payment") ? "order_balance" : "different_balance"};
}
export function cycleBillView(state: CycleBilling, bill: Issued, at:Date, mayContact=false): RentalCycleBill {
  const allocations=state.allocations.get(bill.id) ?? [];
  const collected=sumMoney(allocations.filter(a=>a.kind==="payment").map(a=>a.amount));
  const refunded=sumMoney(allocations.filter(a=>a.kind==="refund").map(a=>a.amount));
  if (refunded>collected) throw cycleConflict();
  const amount=money(bill.amount), delta=sumMoney([amount,-collected,refunded]);
  const settled=delta===0 && !state.funding.unallocatedRefund && state.review==="allocation_pending";
  const known=state.review===undefined || settled;
  const contact=mayContact && known && delta>0 && at>bill.dueAt && state.funding.due>=delta && !state.creditSettlement
    && !state.contacts.has(bill.id) && !state.pendingRenewal && !state.renewals.some(r=>r.status==="pending_payment");
  return {billId:bill.id,sequence:bill.sequence,issuedAt:bill.issuedAt.toISOString(),dueAt:bill.dueAt.toISOString(),amount,
    ...(contact?{contactReminderId:contactKey(state.orderId,bill)}:{}),
    allocations,collected,refunded,unpaid:known?Math.max(0,delta):null,overdue:known?delta>0 && at>bill.dueAt:null,
    collection:!known?"unknown":delta<0?"excess":delta===0?"settled":delta<amount?"partial":"unpaid"};
}
