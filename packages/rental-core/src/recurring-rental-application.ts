/** 协议草稿只冻结条款和已核报价。本人确认参加原建单事务；周期出账只引用原单，不创建第二份债权。 */
import { ConflictException, ForbiddenException, HttpException, ServiceUnavailableException } from "@nestjs/common";
import { CoreAccessError } from "@rental-os/core-host";
import { randomUUID } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalIndustryEntitlement } from "./industry-entitlements";
import { cycleClock, cycleQuote, type CycleSources, type CycleTx } from "./postgres-recurring-source";
import { CycleAccess, cycleAllowed, cyclePermit, type CycleActor } from "./recurring-rental-access";
import { cycleBillView, cycleBilling, cycleReminders, cycleSettlement, type CycleBilling } from "./postgres-recurring-billing";
import type { RentalCycleBillPage, RentalStaffCycleBillQuery } from "./recurring-rental";
import { prepareCycleRenewal } from "./postgres-recurring-renewal";
import { cycleProgress } from "./postgres-recurring-progress";
import type { RentalCycleRenewalInput, RentalCycleRenewalQuery } from "./recurring-rental";
import { sumMoney } from "./money";
import { CycleStore, cycleKey, cycleConflict, checkCyclePlan, cycleSummary, type AgreementRow } from "./postgres-recurring-rental";
import { partnerCycleSupply } from "./postgres-partner-supply";
import { CYCLE_BILL, CYCLE_CONTACT, CYCLE_MANAGE, CYCLE_RECONCILE, type RentalCycleContactInput, type RentalCycleAllocateInput, type RentalCycleAgreement, type RentalCycleConfirmInput,
  type RentalCycleDraftInput, type RentalCycleIssueInput, type RentalCycleListQuery, type RentalCycleOriginal,
  type RentalCyclePage, type RentalCycleReceipt, type RentalCycleTerms, type RentalCycleWithdrawInput } from "./recurring-rental";

export class RecurringRentalApplication {
  private readonly access: CycleAccess;
  private readonly store: CycleStore;
  constructor(private readonly sources: CycleSources, private readonly entitlement: RentalIndustryEntitlement<CycleTx>) {
    this.access = new CycleAccess(sources,entitlement);
    this.store = new CycleStore(this.access);
  }
  async original(actor: CycleActor, operationId: string): Promise<RentalCycleOriginal> {
    return this.access.run(actor, async tx => (await this.store.original(tx,actor,operationId)) ??
      { state: "unknown" as const, operationId, retryable:false as const },true);
  }
  private async previous(tx: CycleTx, actor: CycleActor, operationId: string, request: object) {
    const prior = await this.store.original(tx,actor,operationId,request);
    if (prior?.state === "unknown") throw cycleConflict();
    return prior;
  }
  list(actor: CycleActor, input: RentalCycleListQuery): Promise<RentalCyclePage> {
    const { page=1,pageSize=20,locationId,status } = input;
    return this.access.run(actor,async tx => {
      const where = sql`${this.access.scope(actor)} ${locationId ? sql`AND a."locationId"=${locationId}` : sql``}
        ${status ? sql`AND a.status=${status}` : sql``}`;
      const [count] = await tx.$queryRaw<{total: bigint}[]>(sql`SELECT count(*) AS total FROM rental_cycle_agreements a WHERE ${where}`);
      const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_cycle_agreements a WHERE ${where}
        ORDER BY a."createdAt" DESC,a.id LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`);
      return { page,pageSize,total:Number(count.total),items:rows.map(row => { checkCyclePlan(actor,row); return cycleSummary(row); }) };
    });
  }
  bills(actor:CycleActor,input:RentalStaffCycleBillQuery):Promise<RentalCycleBillPage> {
    if (actor.client ? input.customerId!==undefined : !cycleAllowed(actor,"rental-os:finance:view"))
      throw new ForbiddenException("周期账单仅供本人或当前财务可见范围核对");
    return this.access.run(actor,async tx=>{
      const at=await cycleClock(tx), {after,dueFrom,dueBefore,locationId,agreementId,customerId}=input;
      // 先按账单日索引读有界区间，再按同一快照的原资金做状态筛选。不能把未核销或回包未知当欠费。
      const limit=12;
      const candidates=await tx.$queryRaw<Array<{agreementId:string;billId:string;dueAt:Date;sequence:number}>>(sql`
        SELECT b."agreementId",b.id AS "billId",b."dueAt",b.sequence FROM rental_cycle_bills b
        JOIN rental_cycle_agreements a ON a."tenantId"=b."tenantId" AND a."workspaceId"=b."workspaceId" AND a.id=b."agreementId"
        WHERE ${this.access.scope(actor)}
          ${agreementId?sql`AND a.id=${agreementId}`:sql``}
          ${customerId?sql`AND a."customerId"=${customerId}`:sql``}
          ${locationId?sql`AND a."locationId"=${locationId}`:sql``}
          ${dueFrom?sql`AND b."dueAt">=${postgresUtc(new Date(dueFrom))}`:sql``}
          ${dueBefore?sql`AND b."dueAt"<${postgresUtc(new Date(dueBefore))}`:sql``}
          ${after?sql`AND (b."dueAt",b.id)>(${postgresUtc(new Date(after.dueAt))},${after.billId})`:sql``}
        ORDER BY b."dueAt",b.id LIMIT ${limit+1}`);
      const checked=new Map<string,{agreement:AgreementRow;state:CycleBilling}>();
      const page:RentalCycleBillPage={observedAt:at.toISOString(),items:[]};
      for (const key of candidates.slice(0,limit)) {
        let entry=checked.get(key.agreementId);
        if (!entry) {
          const agreement=await this.store.get(tx,actor,key.agreementId);
          entry={agreement,state:await cycleBilling(tx,this.store,actor,agreement,false)};
          checked.set(key.agreementId,entry);
        }
        const {agreement,state}=entry, bill=state.issued[key.sequence-1];
        if (!bill || bill.id!==key.billId || bill.dueAt.getTime()!==key.dueAt.getTime()) throw cycleConflict();
        const {allocations:_,...view}=cycleBillView(state,bill,at,cycleAllowed(actor,CYCLE_CONTACT));
        if (input.collection!==undefined && input.collection!==view.collection || input.overdue!==undefined && input.overdue!==view.overdue) continue;
        page.items.push({...view,agreementId:agreement.id,revision:agreement.revision,planHash:agreement.planHash,
          orderId:state.orderId,locationId:agreement.locationId,currency:bill.currency,startAt:bill.startAt.toISOString(),
          endAt:bill.endAt.toISOString(),review:state.review});
      }
      if (candidates.length>limit) {
        const last=candidates[limit-1];
        page.next={dueAt:last.dueAt.toISOString(),billId:last.billId};
      }
      return page;
    });
  }
  private async previewIn(tx: CycleTx, actor: CycleActor, terms: RentalCycleTerms) {
    cyclePermit(actor,CYCLE_MANAGE);
    const source = await cycleQuote(this.sources,tx,actor,terms,true);
    await this.access.customer(tx,actor,source.customerId);
    return source;
  }
  preview(actor: CycleActor, terms: RentalCycleTerms) {
    return this.access.run(actor,async tx => (await this.previewIn(tx,actor,terms)).plan);
  }
  draft(actor: CycleActor, input: RentalCycleDraftInput) {
    const request = {action:"draft",input}, {tenantId,workspaceId} = actor;
    return this.access.run(actor,async tx => {
      const prior = await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      const {plan,places,customerId,quoteHash} = await this.previewIn(tx,actor,input.terms);
      if (plan.planHash !== input.planHash) throw cycleConflict();
      // 拟约不留库存、不消费报价。只在这次短事务内与原报价消费互斥；已授权试算不持这把锁。
      const [locked]=await tx.$queryRaw<{id:string}[]>(sql`SELECT id FROM rental_quotes WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND id=${plan.terms.quoteId} AND "consumedAt" IS NULL AND "consumedOrderId" IS NULL FOR SHARE`);
      const at = await cycleClock(tx), id = randomUUID();
      const deadline = Math.min(Date.parse(plan.expiresAt),Date.parse(plan.startAt));
      if (!locked || !(at.getTime()<deadline)) throw cycleConflict();
      if (await tx.$executeRaw(sql`INSERT INTO rental_cycle_agreements ("tenantId","workspaceId",id,"customerId","locationId","quoteId",
        "liveQuoteId","createdBy","createdAt","updatedAt",revision,status,"planHash",plan,"quoteHash",places)
        VALUES (${tenantId},${workspaceId},${id},${customerId},${plan.locationId},${plan.terms.quoteId},${plan.terms.quoteId},${actor.userId},
          ${postgresUtc(at)},${postgresUtc(at)},1,'draft',${plan.planHash},CAST(${JSON.stringify(plan)} AS JSONB),${quoteHash},
          CAST(${JSON.stringify(places)} AS JSONB)) ON CONFLICT ("tenantId","workspaceId","liveQuoteId") DO NOTHING`) !== 1)
        throw new ConflictException("该报价已有关联协议，请核对原协议或原操作号");
      const receipt=await this.store.record(tx,actor,request,{ state:"committed",action:"draft",agreementId:id,revision:1,
        operationId:input.operationId,planHash:plan.planHash,occurredAt:at.toISOString() },{ plan,quoteHash },async () => {});
      if (receipt.agreementId!==id || (await cycleClock(tx)).getTime()>=deadline) throw cycleConflict();
      return receipt;
    });
  }
  withdraw(actor: CycleActor, input: RentalCycleWithdrawInput) {
    cyclePermit(actor,CYCLE_MANAGE);
    const request = { action:"withdraw",input };
    return this.access.run(actor,async tx => {
      const prior = await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      const row = await this.store.get(tx,actor,input.agreementId,input);
      if (row.status !== "draft") throw cycleConflict();
      return this.store.record(tx,actor,request,{ state:"committed",action:"withdraw",agreementId:row.id,
        revision:row.revision+1,planHash:row.planHash,operationId:input.operationId,occurredAt:(await cycleClock(tx)).toISOString() },
      { reason:input.reason },async () => {
        if (await tx.$executeRaw(sql`UPDATE rental_cycle_agreements SET status='withdrawn',"liveQuoteId"=NULL
          WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${row.id} AND status='draft'`) !== 1)
          throw cycleConflict();
      });
    });
  }
  async confirm(actor: CycleActor, input: RentalCycleConfirmInput): Promise<RentalCycleReceipt> {
    if (!actor.client || input.acceptTerms !== true) throw new ForbiddenException("须由当前客户本人明确确认协议");
    const { tenantId,workspaceId,userId,client } = actor, { agreementId,operationId } = input;
    const request = { action:"confirm",input }, orderKey = cycleKey(actor,operationId);
    const pending = await this.access.run(actor, async tx => {
      const prior = await this.previous(tx,actor,operationId,request);
      if (prior) return { prior };
      const row = await this.store.get(tx,actor,agreementId);
      if (row.status !== "draft" || row.planHash !== input.planHash || row.revision !== input.revision) throw cycleConflict();
      if ((row.plan.terms.proration === "whole_period") !== (input.acceptWholePeriod === true))
        throw new ConflictException("整期收费必须单独确认，折算方式不得变更");
      return { quoteId:row.quoteId };
    });
    if (pending.prior) return pending.prior;
    const { quoteId } = pending;
    let expectedId: string | undefined;
    const submit = () => this.sources.client.api.createOrder(client,{quoteId},{headers:{"idempotency-key":orderKey}},undefined,{
      begin: async (tx,binding) => {
        if (binding.tenantId !== tenantId || binding.workspaceId !== workspaceId || binding.idempotencyKey !== orderKey
          || binding.request.quoteId !== quoteId || binding.request.customerId !== userId || binding.request.customerType !== "personal"
          || binding.request.bookingIdentity?.enterpriseContractAndPayer) throw cycleConflict();
        const check = await this.access.enter(tx,actor);
        const row = await this.store.get(tx,actor,agreementId,input);
        if (row.status !== "draft" || row.quoteId !== quoteId) throw cycleConflict();
        const source = await cycleQuote(this.sources,tx,actor,row.plan.terms,true,row.plan);
        if (source.plan.planHash !== input.planHash || source.customerId !== userId) throw cycleConflict();
        return { revalidate: async () => {
          // 原预占、券、资格、容量与建单幂等已写入同一未提交事务。只接收本次原键，不按最新订单猜测。
          const created = await cycleQuote(this.sources,tx,actor,row.plan.terms,false,row.plan);
          const orderId = created.consumedOrderId;
          if (!orderId || created.quoteHash !== row.quoteHash || created.plan.planHash !== row.planHash || !created.consumedAt)
            throw cycleConflict();
          const orderHash = binding.requestFingerprint;
          if (!await this.store.orderBound(tx,actor,{ ...row,orderId,orderKey,orderHash })) throw cycleConflict();
          const order = await this.access.order(tx,actor,orderId,userId);
          if (order.startAt.toISOString() !== row.plan.startAt || order.endAt.toISOString() !== row.plan.endAt
            || order.fulfillmentLocationId !== row.locationId || order.finalPayableAmount == null
            || Number(order.finalPayableAmount) !== row.plan.payable) throw cycleConflict();
          // 持有原本人会话、租户与预占锁。由合作域按同一有限区间核自有和外部供给，不能靠自报权属放行。
          const supply = await partnerCycleSupply(tx,{tenantId,workspaceId},orderId,order.startAt,order.endAt,this.entitlement);
          const at = await cycleClock(tx);
          const deadline = new Date(Math.min(Date.parse(row.plan.expiresAt),order.startAt.getTime()));
          if (at < order.createdAt || at >= deadline) throw cycleConflict();
          await this.store.record(tx,actor,request,{ state:"committed",action:"confirm",agreementId,revision:row.revision+1,
            planHash:row.planHash,operationId,orderId,occurredAt:at.toISOString() },{ input,orderKey,orderHash,supply },async () => {
            if (await tx.$executeRaw(sql`UPDATE rental_cycle_agreements SET status='active',"confirmedAt"=${postgresUtc(at)},
              "orderId"=${orderId},"orderKey"=${orderKey},"orderHash"=${orderHash}
              WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${agreementId} AND status='draft'
              AND "customerId"=${userId} AND "liveQuoteId"=${quoteId} AND "confirmedAt" IS NULL
              AND (clock_timestamp() AT TIME ZONE 'UTC')<${postgresUtc(deadline)}`) !== 1) throw cycleConflict();
          });
          await check();
          if ((await cycleClock(tx))>=deadline) throw cycleConflict();
          expectedId=orderId;
        } };
      }
    });
    // 原事务提交后还有本人订单投影、快照同步。此时丢回复只在新事务核原号，不能重调建单。
    const denied = (error:unknown) => error instanceof HttpException && [401,403].includes(error.getStatus())
      || error instanceof CoreAccessError && error.code==="denied";
    const unknown = () => new ServiceUnavailableException({state:"unknown",operationId,retryable:false,
      message:"协议确认结果尚未核齐，请保留原操作号只读核对"});
    const result=await submit().catch((error:unknown) => {
      if (!expectedId || denied(error)) throw error;
      return undefined;
    });
    if (result && expectedId && expectedId!==result.order.id) throw unknown();
    expectedId ??=result?.order.id;
    if (!expectedId) throw unknown();
    try {
      const receipt=await this.access.run(actor,tx=>this.store.original(tx,actor,operationId,request),true);
      if (receipt?.state==="committed" && receipt.action==="confirm" && receipt.orderId===expectedId
        && receipt.agreementId===agreementId && receipt.planHash===input.planHash && receipt.revision===input.revision+1) return receipt;
    } catch (error) {
      if (denied(error)) throw error;
    }
    throw unknown();
  }
  private async prepareRenewal(tx:CycleTx,actor:CycleActor,input:RentalCycleRenewalQuery) {
    if (!actor.client) throw new ForbiddenException("请由本人办理续约");
    const row=await this.store.get(tx,actor,input.agreementId,input);
    if ("acceptTerms" in input && (row.plan.terms.proration==="whole_period")!==("acceptWholePeriod" in input && input.acceptWholePeriod===true))
      throw new ConflictException("续约整期收费必须单独确认，折算方式不得变更");
    const current=await cycleBilling(tx,this.store,actor,row,true);
    if (current.review && current.review!=="allocation_pending" || current.renewals.length>=366) throw cycleConflict();
    return prepareCycleRenewal(tx,this.sources,actor,row,input,current.periods.length,this.entitlement);
  }
  renewal(actor:CycleActor,input:RentalCycleRenewalQuery) {
    return this.access.run(actor,async tx=>(await this.prepareRenewal(tx,actor,input)).preview);
  }
  renew(actor:CycleActor,input:RentalCycleRenewalInput):Promise<RentalCycleReceipt> {
    if (!actor.client || input.acceptTerms!==true) throw new ForbiddenException("请由本人明确确认续约");
    const {tenantId,workspaceId,userId}=actor, {operationId,agreementId,newEndAt}=input;
    const key=cycleKey(actor,operationId), request={action:"renew",input};
    return this.access.run(actor,async tx=>{
      const prior=await this.previous(tx,actor,operationId,request);
      if (prior) return prior;
      const {preview,priced,basisHash,supply}=await this.prepareRenewal(tx,actor,input);
      const {orderId}=preview;
      if (preview.previewHash!==input.previewHash) throw cycleConflict();
      const result=await this.sources.foundation.idempotent.executeInTransaction({tenantId,orderId,action:"order.extend",key,
        fallbackKey:key,request:{orderId,newEndAt,services:[]},replay:async()=>undefined,
        run:async()=>{
          // 同一次订单锁内使用刚核定的价格和原动作；既不模拟支付，也不把待补款的申请视为已预占。
          const applied=await this.sources.primary.core.requestOrderExtension(tenantId,orderId,priced,
            {idempotencyKey:key,operator:"client:"+userId},tx);
          await this.sources.primary.business.synchronizeExtensionCoupon(tenantId,applied.extension,tx);
          return applied;
        }},tx);
      const {extension}=result.result, at=await cycleClock(tx);
      if (extension.tenantId!==tenantId || extension.workspaceId!==workspaceId || extension.orderId!==orderId
        || extension.idempotencyKey!==key || extension.status!==(priced.paymentRequired?"pending_payment":"effective")
        || extension.newEndAt!==newEndAt || extension.originalEndAt!==preview.originalEndAt || extension.serviceSnapshots?.length
        || at.getTime()>=Date.parse(preview.originalEndAt)) throw cycleConflict();
      return this.store.record(tx,actor,request,{state:"committed",action:"renew",agreementId,operationId,orderId,
        revision:input.revision+1,planHash:input.planHash,extensionId:extension.id,extensionState:priced.paymentRequired?"pending_payment":"effective",
        occurredAt:at.toISOString()},{input,preview,basisHash,supply},async()=>{});
    },false,true);
  }
  detail(actor: CycleActor, id: string): Promise<RentalCycleAgreement> {
    return this.access.run(actor,async tx => {
      const row = await this.store.get(tx,actor,id);
      const state = row.status==="active" ? await cycleBilling(tx,this.store,actor,row,false) : undefined;
      const at = await cycleClock(tx);
      const view: RentalCycleAgreement = { ...cycleSummary(row),plan:row.plan,observedAt:at.toISOString(),bills:[] };
      if (!state) return view;
      const financial = !!actor.client || actor.permissions.some(p=>["*","rental-os:finance:view"].includes(p));
      if (financial) view.funding=state.funding;
      view.confirmedAt=row.confirmedAt?.toISOString(); view.orderStatus=state.orderStatus;
      view.renewals=state.renewals;
      view.progress=await cycleProgress(tx,actor,row,state,at,financial);
      if (financial || state.review==="original_changed" || state.review==="original_cancelled") view.review=state.review;
      if (cycleAllowed(actor,CYCLE_RECONCILE)) view.sources=[...state.sources.values()];
      const mayContact=cycleAllowed(actor,CYCLE_CONTACT);
      if (mayContact) view.contacts=[...state.contacts.values()];
      view.bills=state.issued.map(b=>{
        const bill=cycleBillView(state,b,at,mayContact);
        if (financial) return bill;
        return {...bill,allocations:[],collected:null,refunded:null,unpaid:null,overdue:null,collection:"unknown" as const};
      });
      if (financial) view.settlement=cycleSettlement(state,view.bills,at);
      const next=state.periods[state.issued.length];
      if (next && Date.parse(next.issueAt)<=at.getTime() && cycleAllowed(actor,CYCLE_BILL)
        && state.review!=="original_changed" && state.review!=="original_cancelled") view.nextIssue=next.sequence;
      view.reminders=cycleReminders(state,view);
      return view;
    });
  }
  issue(actor:CycleActor,input:RentalCycleIssueInput) {
    cyclePermit(actor,CYCLE_BILL);
    const request={ action:"issue",input }, {tenantId,workspaceId}=actor;
    return this.access.run(actor,async tx=>{
      const prior=await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      const row=await this.store.get(tx,actor,input.agreementId,input);
      const state=await cycleBilling(tx,this.store,actor,row,true);
      if (state.review==="original_changed" || state.review==="original_cancelled") throw cycleConflict();
      const at=await cycleClock(tx), p=state.periods[state.issued.length];
      if (!p || p.sequence!==input.sequence || Date.parse(p.issueAt)>at.getTime()) throw new ConflictException("未到出账时点或期次已变化");
      const id=randomUUID(), revision=row.revision+1;
      return this.store.record(tx,actor,request,{state:"committed",action:"issue",operationId:input.operationId,
        agreementId:row.id,revision,planHash:row.planHash,orderId:state.orderId,sequence:p.sequence,billId:id,occurredAt:at.toISOString()},
        {period:p,quoteHash:row.quoteHash},async()=>{
          await tx.$executeRaw(sql`INSERT INTO rental_cycle_bills ("tenantId","workspaceId","agreementId",id,revision,sequence,
            "orderId","startAt","endAt","issuedAt","dueAt",amount,currency) VALUES (${tenantId},${workspaceId},${row.id},${id},
            ${revision},${p.sequence},${state.orderId},${postgresUtc(new Date(p.startAt))},${postgresUtc(new Date(p.endAt))},
            ${postgresUtc(at)},${postgresUtc(new Date(p.dueAt))},${p.amount},${row.plan.currency})`);
        });
    },false,true);
  }
  contact(actor:CycleActor,input:RentalCycleContactInput) {
    cyclePermit(actor,CYCLE_CONTACT);
    const request={action:"contact",input};
    return this.access.run(actor,async tx=>{
      const prior=await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      // 原协议锁串行不同操作号；原订单锁内重取资金和待入账事实。只记已发生的沟通，不触发发送。
      const row=await this.store.get(tx,actor,input.agreementId,input);
      const state=await cycleBilling(tx,this.store,actor,row,true);
      const bill=state.issued.find(b=>b.id===input.billId);
      if (!bill) throw cycleConflict();
      const at=await cycleClock(tx), current=cycleBillView(state,bill,at,true);
      if (!current.contactReminderId || current.contactReminderId!==input.reminderId || !current.overdue || !current.unpaid)
        throw new ConflictException("本期欠款、跟进记录或收款依据已变化，请核对原账单");
      return this.store.record(tx,actor,request,{state:"committed",action:"contact",agreementId:row.id,revision:row.revision+1,
        planHash:row.planHash,operationId:input.operationId,orderId:state.orderId,billId:bill.id,sequence:bill.sequence,occurredAt:at.toISOString()},
        {input,unpaidAtContact:current.unpaid},async()=>{});
    },false,true);
  }
  allocate(actor:CycleActor,input:RentalCycleAllocateInput) {
    cyclePermit(actor,CYCLE_RECONCILE);
    const request={action:"allocate",input}, {tenantId,workspaceId}=actor;
    return this.access.run(actor,async tx=>{
      const prior=await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      const row=await this.store.get(tx,actor,input.agreementId,input);
      const state=await cycleBilling(tx,this.store,actor,row,true);
      const source=state.sources.get(input.sourceId), bill=state.issued.find(b=>b.id===input.billId), at=await cycleClock(tx);
      if (!source || !bill || source.sourceHash!==input.sourceHash || source.remaining<input.amount || state.funding.pending
        || (source.kind==="payment" && (state.review==="original_cancelled" || state.review==="original_changed"))
        || Date.parse(source.occurredAt)>at.getTime()) throw cycleConflict();
      const current=cycleBillView(state,bill,at);
      if (current.allocations.some(a=>a.sourceId===source.sourceId) || current.collected===null || current.refunded===null)
        throw cycleConflict();
      const net=sumMoney([current.collected,-current.refunded]);
      if (source.kind==="refund" && (!source.paymentSourceId ||
        (state.appliedPayments.get(bill.id)?.get(source.paymentSourceId) ?? 0)<input.amount))
        throw new ConflictException("退款必须对应本期已核销的同一笔原收款，且不得超过其剩余分配额");
      if ((source.kind==="payment" ? sumMoney([current.amount,-net]) : net)<input.amount)
        throw new ConflictException("分配金额超过本期剩余租金或已收金额");
      const id=randomUUID(), revision=row.revision+1;
      return this.store.record(tx,actor,request,{state:"committed",action:"allocate",operationId:input.operationId,
        agreementId:row.id,revision,planHash:row.planHash,orderId:state.orderId,sequence:bill.sequence,billId:bill.id,
        allocationId:id,occurredAt:at.toISOString()},input,async()=>{
          await tx.$executeRaw(sql`INSERT INTO rental_cycle_allocations ("tenantId","workspaceId",id,"agreementId",revision,"billId",
            "sourceKind","sourceId","sourceHash",amount,"allocatedAt") VALUES (${tenantId},${workspaceId},${id},${row.id},${revision},
            ${bill.id},${source.kind},${source.sourceId},${source.sourceHash},${input.amount},${postgresUtc(at)})`);
        });
    },false,true);
  }
}
