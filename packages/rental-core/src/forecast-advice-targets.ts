/** 建议只读原业务。准备引用原修订，执行和最终资格仍回原域；历史效果不以今天的配置重算。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { exitAuthority } from "./asset-exit-policy";
import { RentalAssetExitApplication } from "./asset-exit-application";
import { assertForecastCurrent, type ForecastActor } from "./forecast-access";
import type { ForecastServices } from "./forecast-application";
import type { ForecastSourceRun, ForecastEvaluationRun } from "./forecast";
import type { ForecastAdvice, ForecastAdviceGenerateInput, ForecastAdviceEvidence, ForecastAdvicePreparation, ForecastAdviceEffect } from "./forecast-advice";
import type { AssetExitSource } from "./asset-exit";
import { assessMaintenanceAdvice, assertMaintenanceAdviceRead, observeMaintenanceAdvice, type MaintenanceAdviceTarget } from "./forecast-advice-maintenance";

export type AdviceTarget = AssetExitSource | MaintenanceAdviceTarget;
export const isMaintenanceTarget=(target:AdviceTarget):target is MaintenanceAdviceTarget=>"type" in target && target.type==="maintenance";

export interface AdviceAssessment {
  readiness:ForecastAdvice["readiness"];reason:string;assumptions:string[];expectedImpact:string;invalidation:string[];
  evidence:ForecastAdviceEvidence;target:AdviceTarget|null;targetHash:string|null;
}
export function assertAdviceTargetRead(actor:ForecastActor,target:AdviceTarget) {
  if (isMaintenanceTarget(target)) assertMaintenanceAdviceRead(actor);
  else exitAuthority(getRequestIdentity(),actor.tenantId,actor.workspaceId);
}
export async function assessAdvice(services:ForecastServices,actor:ForecastActor,input:ForecastAdviceGenerateInput,
  source:ForecastSourceRun,evaluation:ForecastEvaluationRun|undefined,observedAt:string):Promise<AdviceAssessment> {
  const original=source.input,{kind,itemGroupId}=input;
  if (!original.itemGroupIds.includes(itemGroupId)) throw new ForbiddenException("建议型号不在固定输入范围");
  assertForecastCurrent(actor,original.locationId);
  if (evaluation && (evaluation.evaluation.sourceRunId!==source.runId || evaluation.inputSha256!==source.inputSha256))
    throw new ConflictException("预测评估与固定输入不是同一原件");
  const demands=original.waitlist.filter(row=>row.locationId===original.locationId && row.status==="active"
    && row.conversion?.state!=="observed" && row.startAt>observedAt && row.originalMissing.some(line=>line.itemGroupId===itemGroupId));
  const unique=new Map(demands.map(row=>[row.demandIdentity,row]));
  const quantities=[...unique.values()].flatMap(row=>row.originalMissing.filter(line=>line.itemGroupId===itemGroupId).map(line=>line.missingQuantity));
  const capacity=original.capacity?.lines.find(line=>line.itemGroupId===itemGroupId);
  const evidence:ForecastAdviceEvidence={sourceRunId:source.runId,inputSha256:source.inputSha256,evaluationRunId:evaluation?.runId ?? null,
    sourceAsOf:original.asOf,observedAt,observedBookings:original.orders.some(row=>row.knownAt===null || row.gaps.length) ? null : original.orders.length,
    unfulfilledIntents:original.coverage.some(row=>row.source==="waitlist" && row.state==="observed") ? unique.size : null,
    missingQuantity:quantities.length && quantities.every((n):n is number=>n!==null) ? quantities.reduce((a,b)=>a+b,0) : null,
    availableQuantity:capacity?.availableQuantity ?? null,currency:null,contribution:null,residual:null,residualBasis:"unavailable",
    idleQuantityMillis:null,gaps:[]};
  const result:AdviceAssessment={readiness:"needs_evidence",reason:"原依据尚不足以准备业务动作",
    assumptions:["已观察订单不等于总市场需求","建议没有占用库存或承诺收入"],
    expectedImpact:"仅供获权人员核对；实际结果分别读取原业务与原资金",
    invalidation:["原范围或对象修订变化","建议或准备期限已过","原依据不可核"],evidence,target:null,targetHash:null};
  if (kind==="replenish") {
    evidence.gaps.push(...(evidence.unfulfilledIntents===null?["waitlist_coverage_incomplete"]:[]),
      "acquisition_cost_and_arrival_not_confirmed","procurement_preparation_not_selected");
    result.reason=unique.size ? "有独立缺货意向，补货仍须核原取得成本、实际到达和上游授权" : "未观察到可核的未成交缺货意向";
    if (!unique.size && evidence.unfulfilledIntents===0) result.readiness="no_action";
  } else if (kind==="transfer") {
    evidence.gaps.push("both_locations_and_original_occupancy_required","transport_time_and_cost_unverified");
    result.reason="调拨须核两地同时段原容量、实物及运输条件，不能按一地历史空闲直接发运";
  } else if (kind==="maintenance") {
    await assessMaintenanceAdvice(services,actor,input,source,result);
  } else if (kind==="pricing") {
    evidence.gaps.push("price_policy_revision_and_original_draft_required","price_elasticity_not_estimated");
    result.reason="原报价可解释历史成交，不能据其推算涨降价收益或覆盖旧单";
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
