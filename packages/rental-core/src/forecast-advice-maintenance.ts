/** 养护建议引用原生效项目、待办与商业延期上限。准备不安排工单，验收和解除仍回原业务。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { assertForecastCurrent, type ForecastActor } from "./forecast-access";
import { preventiveActor } from "./preventive-maintenance-access";
import { PREVENTIVE_ARRANGE, type PreventiveDue, type PreventiveProject, type PreventiveVersion } from "./preventive-maintenance";
import { commercialDeferralLimit } from "./preventive-deferral";
import { preventiveExecutionAction } from "./postgres-preventive-lot";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { authorizedPlan } from "./postgres-preventive-plans";
import { adviceClock } from "./postgres-forecast-advice";
import type { ForecastServices } from "./forecast-application";
import type { ForecastSourceRun } from "./forecast";
import type { AdviceAssessment } from "./forecast-advice-targets";
import type { ForecastAdviceGenerateInput, ForecastAdviceEffect, ForecastAdvicePreparation, ForecastMaintenancePreparation } from "./forecast-advice";
import type { Prisma } from "@prisma/client";

export interface MaintenanceAdviceTarget {
  type:"maintenance"; plan:PreventiveVersion; project:PreventiveProject; due:PreventiveDue;
  control:NonNullable<ForecastMaintenancePreparation["prefill"]["control"]>;
}
export function assertMaintenanceAdviceRead(actor:ForecastActor,write=false) {
  const current=preventiveActor(write ? PREVENTIVE_ARRANGE : undefined);
  if (current.tenantId!==actor.tenantId || current.workspaceId!==actor.workspaceId || current.actorId!==actor.userId)
    throw new ForbiddenException("养护建议的原身份或空间不符");
  return current;
}
export async function assertMaintenanceTargetVisible(tx:Prisma.TransactionClient,services:ForecastServices,
  actor:ForecastActor,target:MaintenanceAdviceTarget) {
  const authority=assertMaintenanceAdviceRead(actor);
  await authorizedPlan(tx,services.preventiveServices,authority,target.plan.plan);
  assertForecastCurrent(actor,target.due.target.locationId);
}
export async function assessMaintenanceAdvice(services:ForecastServices,actor:ForecastActor,input:ForecastAdviceGenerateInput,
  source:ForecastSourceRun,result:AdviceAssessment) {
  const {evidence}=result,original=source.input,at=evidence.observedAt;
  result.reason="养护错峰须核原项目、待办、商业延期期限与同型号替代容量";
  if (!input.preventivePlanId || input.target?.kind!=="asset") {
    evidence.gaps.push("original_plan_and_serialized_asset_required");return;
  }
  const access=assertMaintenanceAdviceRead(actor);access.site(original.locationId);
  const detail=await services.preventive.detail(input.preventivePlanId),active=detail.active;
  assertForecastCurrent(actor,original.locationId);
  if (!active || !detail.preview) {evidence.gaps.push("active_plan_and_original_due_missing");return;}
  if (active.plan.locationId!==original.locationId) throw new ForbiddenException("养护计划不在原分析地点");
  const rows=detail.preview.rows.filter(row=>row.target.kind==="asset" && row.target.id===input.target!.id
    && (!input.preventiveProjectId || row.projectId===input.preventiveProjectId));
  if (rows.length!==1) {evidence.gaps.push("unique_original_project_required");return;}
  const due=rows[0],project=active.plan.projects.find(row=>row.id===due.projectId);
  if (due.target.locationId!==original.locationId || due.target.itemGroupId!==input.itemGroupId)
    throw new ForbiddenException("养护实物与分析型号或地点不符");
  if (!project || due.gaps.length || !due.baseline || due.pendingRevision!==active.revision
    || !["due","overdue"].includes(due.phase) || !(due.executionRevision===0 && !due.workOrderId
      || due.executionRevision>0 && due.workOrderId && due.workStatus==="cancelled")) {
    evidence.gaps.push("original_pending_cycle_not_ready");return;
  }
  // 强制项目只回原立即办理；建议不能新发延期许可。
  const latest=project.mandatory ? null : commercialDeferralLimit([project]);
  const capacity=original.capacity,line=capacity?.lines.find(row=>row.itemGroupId===input.itemGroupId);
  if (!latest || Date.parse(latest)<=Date.parse(at)) evidence.gaps.push("commercial_deferral_not_available");
  if (!capacity || !line || line.inventoryMode!=="serialized" || line.availableQuantity<2
    || Date.parse(capacity.startAt)<=Date.parse(at)) evidence.gaps.push("original_future_spare_capacity_required");
  const end=capacity && new Date(Date.parse(capacity.startAt)+project.estimatedMinutes*60000).toISOString();
  if (capacity && end && (Date.parse(end)>Date.parse(capacity.endAt) || latest && Date.parse(capacity.startAt)>Date.parse(latest)))
    evidence.gaps.push("original_window_cannot_cover_project");
  if (capacity && !evidence.gaps.length) {
    const current=await services.primary.core.readAvailability(actor.tenantId,{locationId:original.locationId,
      startAt:capacity.startAt,endAt:capacity.endAt,lines:[{itemGroupId:input.itemGroupId,quantity:2}]});
    if (!current.available || current.lines.length!==1 || current.lines[0].itemGroupId!==input.itemGroupId
      || current.lines[0].availableQuantity<2) evidence.gaps.push("current_spare_capacity_no_longer_available");
  }
  const controls=(await services.primary.core.assetControlTypes(actor.tenantId)).filter(row=>(!input.preventiveControlTypeCode || row.code===input.preventiveControlTypeCode)
    && row.enabled && row.blocksRental
    && row.requiresWorkOrder && row.releaseRequiresAcceptance && row.workOrderType===project.workType);
  if (controls.length!==1) evidence.gaps.push("unique_original_control_policy_required");
  if (evidence.gaps.length || !capacity || !latest || !end || controls.length!==1) return;
  const control=controls[0];
  result.target={type:"maintenance",plan:active,project,due,
    control:{typeCode:control.code,revision:control.revision,startAt:capacity.startAt,plannedEndAt:end,emergency:false}};
  result.targetHash=hash(result.target);result.readiness="ready";
  result.reason="原非强制待办允许商业延期，所选未来时段的原可承诺量可支持错峰安排复核";
  result.assumptions.push("固定输入与本次原库存均可核同型号替代余量，仍不是为指定实物锁货或保证未来空闲",
    "安排仍须原服务核实该件预约、证照、管控及项目修订","预计完成不代表实际验收或重新可租");
  result.expectedImpact="准备该原周期在已有商业期限内的养护安排；不会自动延期强制项目、派单或释放供给";
  evidence.maintenance={planId:active.planId,planRevision:active.revision,projectId:project.id,cycleId:due.cycleId,
    latestStartAt:latest,startAt:capacity.startAt,plannedEndAt:end,capacityObservedAt:capacity.observedAt};
}
export function maintenancePreparation(target:MaintenanceAdviceTarget,operationId:string):ForecastMaintenancePreparation {
  return {kind:"preventive.arrange",operationId,requiresOriginalConfirmation:true,
    prefill:{action:"arrange",assetId:target.due.target.id,assigneeId:target.plan.plan.assigneeId,
      cycles:[{planId:target.plan.planId,planRevision:target.plan.revision,cycleId:target.due.cycleId,
        expectedRevision:target.due.executionRevision}],control:target.control}};
}
/** 原执行读口先核收据与对象，以下只核同一准备的原安排，不执行业务。 */
export async function observeMaintenanceAdvice(services:ForecastServices,actor:ForecastActor,
  preparation:ForecastAdvicePreparation,ref:ForecastMaintenancePreparation):Promise<ForecastAdviceEffect> {
  assertMaintenanceAdviceRead(actor);
  const receipt=await services.preventive.executionOriginal(ref.operationId);
  const effect:ForecastAdviceEffect={state:"unknown",observedAt:new Date().toISOString(),objectId:null,operationId:ref.operationId,
    originalRevision:null,originalStatus:null,disposedQuantity:null,received:null,refunded:null,currency:null,causalAttribution:false,gaps:[]};
  if (receipt.status==="unknown") {effect.gaps.push("original_result_not_observed");return effect;}
  if (receipt.action!=="arrange" || receipt.operationId!==ref.operationId) throw new ConflictException("原养护收据与准备不符");
  if (receipt.status==="rejected") {effect.state="rejected";return effect;}
  const work=await services.preventive.work(receipt.workOrderId),expected=ref.prefill.cycles;
  if (receipt.cycles.length!==expected.length || work.projects.length!==expected.length
    || expected.some(cycle=>!receipt.cycles.some(row=>row.cycleId===cycle.cycleId && row.revision===cycle.expectedRevision+1)
      || !work.projects.some(row=>row.cycleId===cycle.cycleId && row.planId===cycle.planId && row.planRevision===cycle.planRevision)))
    throw new ConflictException("原工单的周期或计划修订与准备不符");
  return services.database.$transaction(async tx=>{
    await lockRentalBusinessTenant(tx,actor.tenantId);
    const authority=assertMaintenanceAdviceRead(actor);
    const origin=await services.foundation.receipts.find(actor.tenantId,preventiveExecutionAction,
      hash([authority.audience,actor.userId,ref.operationId]),tx);
    const rows=await tx.$queryRaw<Array<{body:{reason:string;recordedAt:string};recordedAt:Date;assetId:string|null;
      locationId:string}>>(sql`SELECT a.body,a."recordedAt",w."assetId",w."locationId"
      FROM rental_preventive_actions a JOIN rental_work_orders w ON w."tenantId"=a."tenantId" AND w."workspaceId"=a."workspaceId"
        AND w.id=a."workOrderId" WHERE a."tenantId"=${actor.tenantId} AND a."workspaceId"=${actor.workspaceId}
        AND a."workOrderId"=${receipt.workOrderId} AND a."operationId"=${ref.operationId} AND a."recordedBy"=${actor.userId}
        AND a.action='arrange' LIMIT 2`);
    const event=rows[0];
    if (rows.length!==1 || !event.body?.reason || event.assetId!==ref.prefill.assetId
      || !origin || origin.status!=="succeeded" || origin.orderId!==null
      || origin.requestHash!==hash({...ref.prefill,operationId:ref.operationId,confirmed:true,reason:event.body.reason})
      || event.body.recordedAt!==event.recordedAt.toISOString()
      || Date.parse(event.body.recordedAt)<Date.parse(preparation.preparedAt)) throw new ConflictException("原养护安排缺少同一准备的完整依据");
    authority.site(event.locationId);assertForecastCurrent(actor,event.locationId);
    effect.observedAt=await adviceClock(tx);effect.objectId=receipt.workOrderId;
    effect.workOrderId=receipt.workOrderId;effect.controlId=receipt.controlId;
    effect.originalStatus=work.status;effect.originalRevision=receipt.cycles[0].revision;
    const control=ref.prefill.control,deferral=receipt.deferral;
    if (!control || !deferral || deferral.startAt!==control.startAt || deferral.plannedEndAt!==control.plannedEndAt
      || deferral.typeCode!==control.typeCode || deferral.typeRevision!==control.revision
      || Date.parse(event.body.recordedAt)>=Date.parse(preparation.expiresAt)) {
      effect.gaps.push("original_arrangement_not_within_prepared_basis");return effect;
    }
    effect.state=work.status==="cancelled" ? "cancelled" : work.status==="completed"
      && work.projects.every(row=>row.result?.decision==="passed") ? "effective" : "original_saved";
    if (receipt.controlId) effect.gaps.push("capacity_release_requires_original_control_result");
    return effect;
  },{isolationLevel:"RepeatableRead",timeout:15000});
}
