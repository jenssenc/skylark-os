/** 建议只读原业务。准备引用原修订，执行和最终资格仍回原域；历史效果不以今天的配置重算。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { randomUUID } from "node:crypto";
import { exitAuthority } from "./asset-exit-policy";
import { RentalAssetExitApplication } from "./asset-exit-application";
import { assertForecastCurrent, type ForecastActor } from "./forecast-access";
import type { ForecastServices } from "./forecast-application";
import type { ForecastSourceRun, ForecastEvaluationRun } from "./forecast";
import type { ForecastAdvice, ForecastAdviceGenerateInput, ForecastAdviceEvidence, ForecastAdvicePreparation, ForecastAdviceEffect } from "./forecast-advice";
import type { AssetExitSource } from "./asset-exit";
import { assessMaintenanceAdvice, assertMaintenanceAdviceRead, assertMaintenanceTargetVisible, observeMaintenanceAdvice, type MaintenanceAdviceTarget } from "./forecast-advice-maintenance";
import type { Prisma } from "@prisma/client";
import { assessSupplyAdvice, readAdviceSupply, supplyTarget, supplyPreparation, observeSupplyAdvice, type SupplyAdviceTarget } from "./forecast-advice-supply";
import { maintenancePreparation } from "./forecast-advice-maintenance";
import { assessPricingAdvice, readAdvicePricing, assertAdvicePricingAuthority, pricingPreparation, observePricingAdvice,
  type PricingAdviceTarget } from "./forecast-advice-pricing";

export type AdviceTarget = AssetExitSource | MaintenanceAdviceTarget | SupplyAdviceTarget | PricingAdviceTarget;
export const isMaintenanceTarget=(target:AdviceTarget):target is MaintenanceAdviceTarget=>"type" in target && target.type==="maintenance";
export const isSupplyTarget=(target:AdviceTarget):target is SupplyAdviceTarget=>"type" in target && target.type==="supply";
export const isPricingTarget=(target:AdviceTarget):target is PricingAdviceTarget=>"type" in target && target.type==="pricing";
export function adviceTargetDeadline(target:AdviceTarget|null) {
  if (!target) return null;
  return isMaintenanceTarget(target) ? target.control.startAt
    : isSupplyTarget(target) ? target.terms.expectedAt : isPricingTarget(target) ? target.plan.draft?.effectiveTo ?? null : null;
}
export function advicePreparationTarget(target:AdviceTarget,operationId:string):ForecastAdvicePreparation["target"] {
  if (isMaintenanceTarget(target)) return maintenancePreparation(target,operationId);
  if (isSupplyTarget(target)) return supplyPreparation(target,operationId);
  if (isPricingTarget(target)) return pricingPreparation(target,operationId);
  return {kind:"asset_exit.propose",objectId:randomUUID(),operationId,expectedRevision:0,
    prefill:{target:target.target,quantity:target.remainingQuantity},requiresOriginalConfirmation:true};
}

export interface AdviceAssessment {
  readiness:ForecastAdvice["readiness"];reason:string;assumptions:string[];expectedImpact:string;invalidation:string[];
  evidence:ForecastAdviceEvidence;target:AdviceTarget|null;targetHash:string|null;
}
export async function assertAdviceTargetRead(tx:Prisma.TransactionClient,services:ForecastServices,actor:ForecastActor,target:AdviceTarget) {
  if (isMaintenanceTarget(target)) await assertMaintenanceTargetVisible(tx,services,actor,target);
  else if (isSupplyTarget(target)) await readAdviceSupply(tx,actor,target.id);
  else if (isPricingTarget(target)) assertAdvicePricingAuthority(actor);
  else exitAuthority(getRequestIdentity(),actor.tenantId,actor.workspaceId);
}
export async function assessAdvice(services:ForecastServices,actor:ForecastActor,input:ForecastAdviceGenerateInput,
  source:ForecastSourceRun,evaluation:ForecastEvaluationRun|undefined,observedAt:string,comparison?:ForecastSourceRun):Promise<AdviceAssessment> {
  const original=source.input,{kind,itemGroupId}=input;
  if (!original.itemGroupIds.includes(itemGroupId)) throw new ForbiddenException("建议型号不在固定输入范围");
  assertForecastCurrent(actor,original.locationId);
  if (evaluation && (evaluation.evaluation.sourceRunId!==source.runId || evaluation.inputSha256!==source.inputSha256))
    throw new ConflictException("预测评估与固定输入不是同一原件");
  const demands=original.waitlist.filter(row=>row.locationId===original.locationId && row.status==="active"
    && row.conversion?.state!=="observed" && Date.parse(row.startAt)>Date.parse(observedAt) && row.originalMissing.some(line=>line.itemGroupId===itemGroupId));
  const unique=new Map<string,typeof demands[number]>();
  let ambiguousDemand=false;
  for (const row of demands) {
    const old=unique.get(row.demandIdentity);
    if (old && hash([old.locationId,old.startAt,old.endAt,old.originalMissing])!==hash([row.locationId,row.startAt,row.endAt,row.originalMissing])) ambiguousDemand=true;
    else unique.set(row.demandIdentity,row);
  }
  const quantities=[...unique.values()].flatMap(row=>row.originalMissing.filter(line=>line.itemGroupId===itemGroupId).map(line=>line.missingQuantity));
  const capacity=original.capacity?.lines.find(line=>line.itemGroupId===itemGroupId);
  const orders=original.orders.filter(row=>row.lines.some(line=>line.itemGroupId===itemGroupId));
  const unidentifiedOrder=original.orders.some(row=>!row.lines.length || row.lines.some(line=>line.itemGroupId===null));
  const evidence:ForecastAdviceEvidence={sourceRunId:source.runId,inputSha256:source.inputSha256,evaluationRunId:evaluation?.runId ?? null,
    sourceAsOf:original.asOf,observedAt,observedBookings:unidentifiedOrder || orders.some(row=>row.knownAt===null || row.gaps.length || !row.lifecycle)
      ? null : orders.filter(row=>row.lifecycle!.cancelledAt===null).length,
    unfulfilledIntents:!ambiguousDemand && original.coverage.some(row=>row.source==="waitlist" && row.state==="observed") ? unique.size : null,
    missingQuantity:!ambiguousDemand && quantities.length && quantities.every((n):n is number=>n!==null) ? quantities.reduce((a,b)=>a+b,0) : null,
    availableQuantity:capacity?.availableQuantity ?? null,currency:null,contribution:null,residual:null,residualBasis:"unavailable",
    idleQuantityMillis:null,gaps:[]};
  const result:AdviceAssessment={readiness:"needs_evidence",reason:"原依据尚不足以准备业务动作",
    assumptions:["已观察订单不等于总市场需求","建议没有占用库存或承诺收入"],
    expectedImpact:"仅供获权人员核对；实际结果分别读取原业务与原资金",
    invalidation:["原范围或对象修订变化","建议或准备期限已过","原依据不可核"],evidence,target:null,targetHash:null};
  if (kind==="replenish") {
    if (ambiguousDemand) evidence.gaps.push("normalized_demand_evidence_ambiguous");
    await assessSupplyAdvice(services,actor,input,source,result);
  } else if (kind==="transfer") {
    if (!comparison || comparison.runId!==input.comparisonRunId) evidence.gaps.push("other_location_original_input_required");
    else {
      const other=comparison.input;
      assertForecastCurrent(actor,other.locationId);
      if (other.locationId===original.locationId || !other.itemGroupIds.includes(itemGroupId))
        throw new ConflictException("调拨对照须为同一型号的另一获权地点");
      const donor=other.capacity?.lines.find(line=>line.itemGroupId===itemGroupId);
      evidence.transfer={comparisonRunId:comparison.runId,locationId:other.locationId,sourceAsOf:other.asOf,
        availableQuantity:donor?.availableQuantity ?? null,transportCost:null,transportCurrency:null,travelMinutes:null};
      if (!original.capacity || !other.capacity || original.capacity.startAt!==other.capacity.startAt
        || original.capacity.endAt!==other.capacity.endAt) evidence.gaps.push("both_locations_same_original_window_required");
      if (!donor || donor.availableQuantity<=0) evidence.gaps.push("donor_original_spare_capacity_not_observed");
      if (evidence.unfulfilledIntents===null || evidence.missingQuantity===null) evidence.gaps.push("original_shortage_coverage_incomplete");
      result.assumptions.push("两地容量各有原观察时点，不能合称同时锁定的可发数量");
    }
    evidence.gaps.push("transport_time_and_cost_unverified");
    result.reason="调拨须核两地同时段原容量、实物及运输条件，不能按一地历史空闲直接发运";
  } else if (kind==="maintenance") {
    await assessMaintenanceAdvice(services,actor,input,source,result);
  } else if (kind==="pricing") {
    await assessPricingAdvice(services,actor,input,source,result);
  } else if (input.target) {
    const target=await services.primary.core.assetExitSource(actor.tenantId,input.target.kind,input.target.id);
    assertForecastCurrent(actor,original.locationId);
    if (target.target.locationId!==original.locationId || target.itemGroupId!==itemGroupId)
      throw new ForbiddenException("退出对象不在原分析地点和型号内");
    result.target=target;result.targetHash=hash(target);
    const costs=original.costs.filter(row=>row.result.itemGroupId===itemGroupId && row.result.locationId===original.locationId);
    const found=costs.flatMap(row=>row.result.assets.filter(asset=>asset.target.kind===input.target!.kind && asset.target.id===input.target!.id));
    const cost=found.length===1 ? found[0] : undefined;
    const time=await services.primary.core.assetUtilization(actor.tenantId,{kind:input.target.kind,
      ...(input.target.kind==="asset"?{assetId:input.target.id,locationId:original.locationId}:{lotId:input.target.id}),
      startAt:original.from,endAt:original.before});
    const period=cost && await services.primary.core.assetPeriod(actor.tenantId,input.target,cost.ledgerMonth,false);
    assertForecastCurrent(actor,original.locationId);
    evidence.currency=cost?.currency ?? null;evidence.contribution=cost?.contribution ?? null;
    evidence.idleQuantityMillis=time.status==="complete" && !time.gaps.length ? time.quantityMillis.idle : null;
    const depreciation=period?.depreciation;
    if (depreciation?.policies.length && depreciation.remainingQuantity===target.remainingQuantity && period?.current.gaps.length===0) {
      evidence.residual=depreciation.remainingResidual;evidence.residualBasis="original_depreciation_policy";
    }
    if (!cost || cost.gaps.length || costs.some(row=>row.result.gaps.length) || cost.contribution===null || cost.restructuredAt) evidence.gaps.push("complete_original_cost_required");
    if (evidence.residual===null) evidence.gaps.push("original_residual_basis_missing");
    if (evidence.idleQuantityMillis===null) evidence.gaps.push("historical_idle_unverified");
    else if (time.quantityMillis.idle!==time.quantityMillis.registered || time.quantityMillis.registered==="0") {
      evidence.gaps.push("not_continuously_idle");result.readiness="no_action";
    }
    if (Date.parse(original.before)-Date.parse(original.from)<28*86400000) evidence.gaps.push("idle_observation_less_than_four_weeks");
    if (target.remainingQuantity<=0 || target.requiresOwnerAuthorization) evidence.gaps.push("disposal_right_or_quantity_unverified");
    if (period && (period.itemGroupId!==itemGroupId || period.locationId!==original.locationId || period.currency!==cost?.currency))
      throw new ConflictException("原期间与退出对象的地点、型号或币种不符");
    if (!evidence.gaps.length) result.readiness="ready";
    result.reason=result.readiness==="ready" ? "原区间内持续闲置，成本与残值可核，可准备人工退出评估" : "退出评估的闲置、成本、残值或处分权仍需核对";
    result.assumptions.push("本版只对至少28天且全段可核的持续闲置提出退出评估","账面残值不是市场售价或实际回款","历史闲置不保证未来无需求");
  }
  evidence.gaps=[...new Set(evidence.gaps)];
  return result;
}

/** 准备只预分配原表单对象和原号。它不调用 propose/approve/dispose。 */
export async function currentAdviceTarget(services:ForecastServices,actor:ForecastActor,advice:ForecastAdvice,expected:AdviceTarget) {
  if (isPricingTarget(expected)) {
    assertAdvicePricingAuthority(actor,true);
    const {plan}=await readAdvicePricing(services,actor,expected.plan.id);
    if (hash({type:"pricing",plan})!==hash(expected)) throw new ConflictException("原营销草稿、适用范围或修订已变化");
    return;
  }
  if (isSupplyTarget(expected)) {
    await services.database.$transaction(async tx=>{
      const {record}=await readAdviceSupply(tx,actor,expected.id,true);
      if (hash(supplyTarget(record))!==hash(expected)) throw new ConflictException("原合作草稿或费用、到达条款已变化");
    },{isolationLevel:"RepeatableRead",timeout:15000});
    return;
  }
  if (isMaintenanceTarget(expected)) {
    const authority=assertMaintenanceAdviceRead(actor,true);
    if (!["rental-core:maintenance:manage","rental-core:asset:control:manage"].every(authority.allowed))
      throw new ForbiddenException("养护错峰准备须有原工单和管控办理权限");
    assertForecastCurrent(actor,advice.locationId);return;
  }
  exitAuthority(getRequestIdentity(),actor.tenantId,actor.workspaceId,"propose");
  const current=await services.primary.core.assetExitSource(actor.tenantId,expected.target.kind,expected.target.id);
  assertForecastCurrent(actor,advice.locationId);
  if (hash(current)!==hash(expected)) throw new ConflictException("原权属、地点或数量已变化，请重新生成建议，不能续用旧准备");
}

/** 原申请收据与实物结果分开。不能通过相似对象、金额或今天的来源修订认领历史。 */
export async function observeAdviceTarget(services:ForecastServices,actor:ForecastActor,preparation:ForecastAdvicePreparation):Promise<ForecastAdviceEffect> {
  const ref=preparation.target;
  if (ref.kind==="preventive.arrange") return observeMaintenanceAdvice(services,actor,preparation,ref);
  if (ref.kind==="partner.draft") return observeSupplyAdvice(services,actor,preparation,ref);
  if (ref.kind==="marketing.save_draft") return observePricingAdvice(services,actor,preparation,ref);
  const receipt=await new RentalAssetExitApplication(services.primary.core,services.foundation.idempotent)
    .read(actor.tenantId,actor.userId,ref.objectId,"propose",ref.operationId);
  const effect:ForecastAdviceEffect={state:"unknown",observedAt:new Date().toISOString(),objectId:ref.objectId,operationId:ref.operationId,
    originalRevision:null,originalStatus:null,disposedQuantity:null,received:null,refunded:null,currency:null,causalAttribution:false,gaps:[]};
  if (receipt.status==="unknown") {effect.gaps.push("original_result_not_observed");return effect;}
  if (receipt.status==="rejected") {effect.state="rejected";return effect;}
  const original=await services.primary.core.assetExit(actor.tenantId,ref.objectId);
  const record=original.record, event=original.history.find(row=>row.operationId===ref.operationId && row.action==="propose");
  if (!event || record.createdBy!==actor.userId || event.recordedBy!==actor.userId || event.revision!==receipt.revision
    || record.id!==ref.objectId || record.workspaceId!==actor.workspaceId || record.tenantId!==actor.tenantId
    || hash(record.fields.target)!==hash(ref.prefill.target) || record.fields.quantity!==ref.prefill.quantity
    || Date.parse(event.recordedAt)<Date.parse(preparation.preparedAt)) throw new ConflictException("原退出申请与采用准备不一致");
  effect.originalRevision=record.revision;effect.originalStatus=record.status;
  if (Date.parse(event.recordedAt)>=Date.parse(preparation.expiresAt)) {effect.gaps.push("original_action_after_preparation_expired");return effect;}
  effect.state=record.status==="disposed" ? "effective" : record.status==="cancelled" || record.status==="rejected" ? "cancelled" : "original_saved";
  if (record.disposition && record.status==="disposed") {
    effect.disposedQuantity=record.disposition.quantity;
    effect.received=record.funds?.received ?? null;effect.refunded=record.funds?.refunded ?? null;effect.currency=record.funds?.currency ?? null;
  }
  return effect;
}
