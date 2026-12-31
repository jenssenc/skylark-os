/** 改期原件：经办提案与本人确认分开；只读取确切修订、原变更和原报价消费，不由日期漂移补完成。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { roundMoney } from "./money";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { cycleClock, cycleQuote, type CycleTx } from "./postgres-recurring-source";
import { cycleConflict, cycleKey, type AgreementRow, type CycleStore } from "./postgres-recurring-rental";
import { cycleInputs } from "./recurring-rental-validation";
import type { CycleActor } from "./recurring-rental-access";
import type { RentalQuoteSnapshotV1, RescheduleRentalOrderChangeRequest } from "./contracts";
import type { RentalCyclePlan, RentalCycleReceipt, RentalCycleReschedule, RentalCycleReschedulePreview,
  RentalCycleReschedulePrepareInput, RentalCycleRescheduleQuery, RentalCycleRescheduleInput } from "./recurring-rental";

export type CycleRescheduleProposal = { proposalId:string; revision:number; occurredAt:string; operatorId:string;
  input:RentalCycleReschedulePrepareInput; preview:RentalCycleReschedulePreview; plan:RentalCyclePlan; quoteHash:string };
type Revision = { revision:number; action:string; actorId:string; audience:"staff"|"operator"|"client";
  idempotencyKey:string; requestHash:string; occurredAt:Date; evidence:unknown; receipt:unknown; original:boolean };
const nativeKey = (row:AgreementRow,proposalId:string) => `cycle-reschedule:${hash([row.id,proposalId])}`;
export const cycleRescheduleProposalId = (row:AgreementRow,actor:CycleActor,operationId:string,revision:number) =>
  `cycle-reschedule:${hash([row.id,cycleKey(actor,operationId),revision])}`;
const sourceHash = (preview:Omit<RentalCycleReschedulePreview,"sourceHash">,quoteHash:string,plan:RentalCyclePlan) => hash({preview,quoteHash,plan});
const termsFor = (row:AgreementRow,quoteId:string) => ({...row.plan.terms,quoteId});
const pricingBasis = (quote:RentalQuoteSnapshotV1) => hash({version:quote.pricingPlanVersion,
  priceVersionId:quote.priceVersionId,priceVersion:quote.priceVersion,calendarVersion:quote.calendarVersion,
  rates:quote.rateSnapshot,context:quote.pricingContext});
function nativeInput(row:AgreementRow,proposal:CycleRescheduleProposal):RescheduleRentalOrderChangeRequest {
  return {type:"reschedule",quoteId:proposal.preview.quoteId,agreementId:row.id,proposalId:proposal.proposalId,
    sourceHash:proposal.preview.sourceHash,expectedUpdatedAt:proposal.preview.expectedUpdatedAt,
    customerConfirmed:true,reason:proposal.input.reason};
}

/** 即使没有账单，改期也须具有独立可回读原件。草案不改变排期；只有完整已提交链条才替换未来周期。 */
export async function cycleReschedules(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,through=row.revision) {
  const {tenantId,workspaceId}=actor;
  const revisions=await tx.$queryRaw<Revision[]>(sql`SELECT v.revision,v.action,v."actorId",v.audience,v."operationKey" AS "idempotencyKey",
    v."requestHash",v."occurredAt",v.evidence,v.evidence->'receipt' AS receipt,
    (r.id IS NOT NULL AND r.status='succeeded' AND r."requestHash"=v."requestHash" AND r.response=v.evidence->'receipt'
      AND r."orderId"=${row.orderId}) AS original
    FROM rental_cycle_revisions v LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId"
      AND r."workspaceId"=v."workspaceId" AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId} AND v."agreementId"=${row.id}
      AND v.revision<=${through} AND v.action IN ('reschedule_prepare','reschedule') ORDER BY v.revision LIMIT 367`);
  if (revisions.length>366 || !row.orderId) { if (revisions.length) throw cycleConflict(); }
  let plan=row.plan, payable=plan.payable, expectedStart=plan.startAt, expectedEnd=plan.endAt;
  const originalQuote=revisions.length ? await store.access.sources.foundation.businessFacts.findQuote(tenantId,row.quoteId,tx) : undefined;
  if (revisions.length && !originalQuote) throw cycleConflict();
  const proposals=new Map<string,CycleRescheduleProposal>(), reschedules:RentalCycleReschedule[]=[], timeline=new Map<number,number>();
  for (const revision of revisions) {
    const evidence=revision.evidence as Record<string,unknown>, receipt=revision.receipt as RentalCycleReceipt;
    if (!revision.original || !evidence || !receipt || receipt.action!==revision.action || receipt.revision!==revision.revision
      || receipt.agreementId!==row.id || receipt.planHash!==row.planHash || receipt.orderId!==row.orderId || receipt.occurredAt!==revision.occurredAt.toISOString()
      || cycleKey({...actor,userId:revision.actorId,audience:revision.audience},receipt.operationId)!==revision.idempotencyKey)
      throw cycleConflict();
    timeline.set(revision.revision,revision.occurredAt.getTime());
    if (revision.action==="reschedule_prepare") {
      const parsed=cycleInputs.reschedulePrepare.safeParse(evidence.input), preview=evidence.preview as RentalCycleReschedulePreview;
      const proposed=evidence.plan as RentalCyclePlan, quoteHash=evidence.quoteHash;
      if (!parsed.success || revision.audience==="client" || typeof quoteHash!=="string" || !preview || !proposed
        || parsed.data.operatorConfirmed!==true || parsed.data.operationId!==receipt.operationId
        || receipt.proposalId!==cycleRescheduleProposalId(row,{...actor,userId:revision.actorId,audience:revision.audience},receipt.operationId,revision.revision)
        || proposals.has(receipt.proposalId!)
        || parsed.data.agreementId!==row.id || parsed.data.planHash!==row.planHash || parsed.data.revision+1!==revision.revision
        || parsed.data.sourceHash!==preview.sourceHash || parsed.data.quoteId!==preview.quoteId
        || preview.agreementId!==row.id || preview.planHash!==row.planHash || preview.revision!==parsed.data.revision
        || preview.originalStartAt!==expectedStart || preview.originalEndAt!==expectedEnd
        || preview.startAt!==proposed.startAt || preview.endAt!==proposed.endAt || preview.payableAmount!==proposed.payable
        || preview.differenceAmount!==roundMoney(proposed.payable-payable)
        || preview.additionalAmount!==Math.max(0,preview.differenceAmount) || preview.refundReviewAmount!==Math.max(0,-preview.differenceAmount)
        || preview.currency!==proposed.currency || preview.orderId!==row.orderId || preview.inventory!=="recheck_on_confirm"
        || hash(preview.periods)!==hash(proposed.periods) || proposed.terms.quoteId!==preview.quoteId
        || hash({...proposed.terms,quoteId:row.quoteId})!==hash(row.plan.terms)
        || hash({action:revision.action,input:parsed.data})!==revision.requestHash) throw cycleConflict();
      const {sourceHash:declared,...basis}=preview;
      if (sourceHash(basis,quoteHash,proposed)!==declared) throw cycleConflict();
      const quote=await cycleQuote(store.access.sources,tx,actor,termsFor(row,preview.quoteId),false,proposed);
      const quoted=await store.access.sources.foundation.businessFacts.findQuote(tenantId,preview.quoteId,tx);
      if (!quoted || pricingBasis(quoted)!==pricingBasis(originalQuote!)) throw cycleConflict();
      if (quote.quoteHash!==quoteHash || hash(quote.plan)!==hash(proposed) || quote.customerId!==row.customerId
        || hash(quote.places)!==hash(row.places)) throw cycleConflict();
      proposals.set(receipt.proposalId!,{proposalId:receipt.proposalId!,revision:revision.revision,occurredAt:receipt.occurredAt,
        operatorId:revision.actorId,input:parsed.data,preview,plan:proposed,quoteHash});
      continue;
    }
    const parsed=cycleInputs.reschedule.safeParse(evidence.input), proposal=parsed.success ? proposals.get(parsed.data.proposalId) : undefined;
    if (!parsed.success || !proposal || revision.audience!=="client" || revision.actorId!==row.customerId
      || proposal.revision+1!==revision.revision || parsed.data.revision!==proposal.revision || parsed.data.agreementId!==row.id
      || parsed.data.planHash!==row.planHash || parsed.data.operationId!==receipt.operationId
      || (proposal.plan.terms.proration==="whole_period")!==(parsed.data.acceptWholePeriod===true)
      || !!proposal.plan.enterprisePayer!==(parsed.data.acceptEnterprisePayer===true)
      || parsed.data.sourceHash!==proposal.preview.sourceHash || receipt.proposalId!==proposal.proposalId || !receipt.changeId
      || hash({action:revision.action,input:parsed.data})!==revision.requestHash) throw cycleConflict();
    const input=nativeInput(row,proposal), key=nativeKey(row,proposal.proposalId);
    const [native]=await tx.$queryRaw<Array<{valid:boolean}>>(sql`SELECT true AS valid
      FROM rental_order_changes c JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
        AND r.action='order.change.reschedule' AND r."idempotencyKey"=c."idempotencyKey" AND r.status='succeeded'
      JOIN rental_quotes q ON q."tenantId"=c."tenantId" AND q."workspaceId"=c."workspaceId" AND q.id=${proposal.preview.quoteId}
      WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${row.orderId} AND c.id=${receipt.changeId}
        AND c.type='reschedule' AND c.status='applied' AND c."idempotencyKey"=${key}
        AND c.request=CAST(${JSON.stringify(input)} AS JSONB) AND c."requestedBy"=${proposal.operatorId} AND c."appliedBy"=${row.customerId}
        AND c."appliedAt"=${postgresUtc(revision.occurredAt)} AND c."requestedAt"=c."appliedAt" AND c."createdAt"=c."appliedAt"
        AND c."refundAmount"=${proposal.preview.refundReviewAmount}
        AND c."additionalAmount"=${proposal.preview.additionalAmount} AND c."depositDelta"=0 AND c."preAuthDelta"=0
        AND c."beforeSnapshot"->>'startAt'=${expectedStart} AND c."beforeSnapshot"->>'effectiveEndAt'=${expectedEnd}
        AND c."beforeSnapshot"->>'endAt'=${row.plan.endAt} AND (c."beforeSnapshot"->>'finalPayableAmount')::numeric=${payable}
        AND c."afterSnapshot"->>'startAt'=${proposal.plan.startAt} AND c."afterSnapshot"->>'effectiveEndAt'=${proposal.plan.endAt}
        AND c."afterSnapshot"->>'endAt'=${row.plan.endAt} AND (c."afterSnapshot"->>'finalPayableAmount')::numeric=${proposal.plan.payable}
        AND r.response->'order'->>'customerId'=${row.customerId} AND r."orderId"=c."orderId"
        AND r."requestHash"=${hash({orderId:row.orderId,input})} AND r.response->'change'->>'id'=c.id
        AND r.response->'change'->'request'=c.request AND r.response->'change'->'beforeSnapshot'=c."beforeSnapshot"
        AND r.response->'change'->'afterSnapshot'=c."afterSnapshot"
        AND r.response->'change'->'diff'=c.diff AND r.response->'change'->>'type'=c.type
        AND r.response->'change'->>'status'=c.status AND r.response->'change'->>'orderId'=c."orderId"
        AND r.response->'change'->>'requestedBy'=c."requestedBy" AND r.response->'change'->>'appliedBy'=c."appliedBy"
        AND r.response->'change'->>'appliedAt'=${receipt.occurredAt}
        AND c."beforeSnapshot"->>'updatedAt'=${proposal.preview.expectedUpdatedAt}
        AND c."afterSnapshot"->>'updatedAt'=${receipt.occurredAt}
        AND r.response->'order'->>'startAt'=${proposal.plan.startAt}
        AND r.response->'order'->>'endAt'=${row.plan.endAt} AND r.response->'order'->>'effectiveEndAt'=${proposal.plan.endAt}
        AND (r.response->'order'->>'finalPayableAmount')::numeric=${proposal.plan.payable}
        AND c.diff=CAST(${JSON.stringify({quoteId:proposal.preview.quoteId,sourceHash:proposal.preview.sourceHash,
          agreementId:row.id,proposalId:proposal.proposalId,differenceAmount:proposal.preview.differenceAmount,
          funding:"unchanged",originalQuoteId:row.quoteId})} AS JSONB)
        AND q."consumedOrderId"=c."orderId" AND q."consumedAt"=c."appliedAt"
        AND NOT EXISTS (SELECT 1 FROM rental_cycle_bills b WHERE b."tenantId"=c."tenantId" AND b."workspaceId"=c."workspaceId"
          AND b."agreementId"=${row.id} AND b."issuedAt"<=c."appliedAt")`);
    if (!native?.valid) throw cycleConflict();
    plan=proposal.plan; payable=plan.payable; expectedStart=plan.startAt; expectedEnd=plan.endAt;
    reschedules.push({...proposal.preview,proposalId:proposal.proposalId,changeId:receipt.changeId,appliedAt:receipt.occurredAt,appliedRevision:revision.revision});
  }
  // 不能只排除变更类型而漏掉孤儿原件。历史收据仅核其原序号以前；当前视图须逐笔穷尽。
  const last=reschedules.at(-1);
  if (row.orderId && (through===row.revision || last)) {
    const native=await tx.$queryRaw<Array<{id:string;status:string}>>(sql`SELECT c.id,c.status FROM rental_order_changes c
      WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${row.orderId} AND c.type='reschedule'
        AND (${through===row.revision} OR c.sequence<=(SELECT x.sequence FROM rental_order_changes x
          WHERE x."tenantId"=c."tenantId" AND x."workspaceId"=c."workspaceId" AND x."orderId"=c."orderId" AND x.id=${last?.changeId??null}))
      ORDER BY c.sequence LIMIT 367`);
    const expected=new Set(reschedules.map(item=>item.changeId));
    if (native.length!==expected.size || native.some(item=>item.status!=="applied" || !expected.has(item.id))) throw cycleConflict();
  }
  if (row.orderId && through===row.revision) {
    const [orphan]=await tx.$queryRaw<Array<{id:string}>>(sql`SELECT r.id FROM rental_order_idempotency_records r
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."orderId"=${row.orderId}
        AND r.action='order.change.reschedule' AND r.status='succeeded'
        AND NOT EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId"
          AND c."orderId"=r."orderId" AND c.type='reschedule' AND c.status='applied'
          AND c."idempotencyKey"=r."idempotencyKey" AND c.id=r.response#>>'{change,id}') LIMIT 1`);
    if (orphan) throw cycleConflict();
  }
  const latest=[...proposals.values()].at(-1);
  return {plan,payable,reschedules,timeline,proposals,
    proposal:latest?.revision===through ? {proposalId:latest.proposalId,preparedRevision:latest.revision,preparedAt:latest.occurredAt,
      reason:latest.input.reason,preview:latest.preview} : undefined};
}

export async function prepareCycleReschedule(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,
  query:RentalCycleRescheduleQuery) {
  if (row.status!=="active" || !row.orderId || query.quoteId===row.quoteId) throw cycleConflict();
  const {tenantId,workspaceId}=actor, sources=store.access.sources;
  const order=await sources.primary.core.lockOrderForUpdate(tenantId,row.orderId,tx);
  if (!await store.orderBound(tx,actor,row)) throw cycleConflict();
  const [{count}]=await tx.$queryRaw<Array<{count:bigint}>>(sql`SELECT count(*) AS count FROM rental_cycle_bills
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "agreementId"=${row.id}`);
  if (Number(count)!==0) throw new ConflictException("本期已出账或已有收款分配，须保留原账，不能整体改写租期");
  const history=await cycleReschedules(tx,store,actor,row);
  if (query.revision===row.revision && history.timeline.size>364) throw new ConflictException("改期原修订已达协议上限，须核对后续协议");
  if (order.startAt!==history.plan.startAt || (order.effectiveEndAt??order.endAt)!==history.plan.endAt
    || order.endAt!==row.plan.endAt || order.finalPayableAmount!==history.plan.payable) throw cycleConflict();
  await tx.$queryRaw(sql`SELECT id FROM rental_quotes WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${query.quoteId} FOR UPDATE`);
  const next=await cycleQuote(sources,tx,actor,termsFor(row,query.quoteId),true);
  if (next.customerId!==row.customerId || hash(next.places)!==hash(row.places)
    || hash(next.plan.enterprisePayer??null)!==hash(row.plan.enterprisePayer??null)) throw new ForbiddenException("改期不得更换客户、地点或企业付款主体");
  const quote=await sources.foundation.businessFacts.findQuote(tenantId,query.quoteId,tx);
  const originalQuote=await sources.foundation.businessFacts.findQuote(tenantId,row.quoteId,tx);
  if (!quote || !originalQuote || pricingBasis(quote)!==pricingBasis(originalQuote))
    throw new ConflictException("本次只改排期，须沿原冻结费率和日历版本报价，不能顺带换价或更换计价规则");
  await sources.primary.core.assertOrderRescheduleAvailable(tenantId,order,quote,tx);
  const at=await cycleClock(tx);
  if (Date.parse(next.plan.expiresAt)<=at.getTime() || Date.parse(next.plan.startAt)<=at.getTime()) throw cycleConflict();
  const difference=roundMoney(next.plan.payable-history.plan.payable);
  const basis:Omit<RentalCycleReschedulePreview,"sourceHash">={...query,orderId:row.orderId,expectedUpdatedAt:order.updatedAt,
    originalStartAt:history.plan.startAt,originalEndAt:history.plan.endAt,startAt:next.plan.startAt,endAt:next.plan.endAt,
    currency:next.plan.currency,payableAmount:next.plan.payable,differenceAmount:difference,additionalAmount:Math.max(0,difference),
    refundReviewAmount:Math.max(0,-difference),periods:next.plan.periods,inventory:"recheck_on_confirm"};
  return {preview:{...basis,sourceHash:sourceHash(basis,next.quoteHash,next.plan)},plan:next.plan,quoteHash:next.quoteHash,quote};
}

export async function applyCycleReschedule(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,input:RentalCycleRescheduleInput) {
  if (!actor.client || actor.userId!==row.customerId || !row.orderId) throw new ForbiddenException("改期须由原用单客户本人确认");
  const history=await cycleReschedules(tx,store,actor,row), proposal=history.proposals.get(input.proposalId);
  if (!proposal || proposal.revision!==row.revision || proposal.preview.sourceHash!==input.sourceHash) throw cycleConflict();
  if ((proposal.plan.terms.proration==="whole_period")!==(input.acceptWholePeriod===true)
    || !!proposal.plan.enterprisePayer!==(input.acceptEnterprisePayer===true)) throw new ConflictException("须确认本次整期计费及企业付款告知");
  const fresh=await prepareCycleReschedule(tx,store,actor,row,{agreementId:row.id,revision:proposal.preview.revision,
    planHash:row.planHash,quoteId:proposal.preview.quoteId});
  if (hash(fresh.preview)!==hash(proposal.preview) || hash(fresh.plan)!==hash(proposal.plan)) throw cycleConflict();
  const sources=store.access.sources, request=nativeInput(row,proposal), key=nativeKey(row,proposal.proposalId);
  const result=await sources.foundation.idempotent.executeInTransaction({tenantId:actor.tenantId,action:"order.change.reschedule",key,fallbackKey:key,
    request:{orderId:row.orderId,input:request},orderId:row.orderId,
    run:()=>sources.primary.core.applyOrderReschedule(actor.tenantId,row.orderId!,fresh.quote,request,
      {idempotencyKey:key,requestedBy:proposal.operatorId,appliedBy:actor.userId},tx),replay:async()=>undefined},tx);
  const at=new Date(result.result.change.appliedAt!);
  if (!await sources.foundation.businessFacts.consumeQuoteIfAvailable(actor.tenantId,fresh.quote.id,row.orderId,at.toISOString(),tx)
    || Date.parse(fresh.quote.expiresAt)<=(await cycleClock(tx)).getTime()) throw cycleConflict();
  return {result:result.result,at,proposal};
}
