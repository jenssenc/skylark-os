/** 闲置退出只准备原申请。原区间逐段核在册量和占用，成本及折旧取同一截止，处分权按办理当下复核。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { businessDateKeyFromIndex, businessDayIndex, businessInstantAt } from "./business-day";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { assertForecastCurrent, type ForecastActor } from "./forecast-access";
import type { ForecastServices } from "./forecast-application";
import type { ForecastSourceInput } from "./forecast";
import type { ForecastAdviceGenerateInput, ForecastAdviceEvidence } from "./forecast-advice";
import type { AdviceAssessment } from "./forecast-advice-targets";
import type { AssetExitSource } from "./asset-exit";
import type { AssetUtilizationView } from "./asset-utilization";

// 营业日跨夏令时不一定有 24 小时。首日不足一天时从下一个营业日边界开始计数。
function wholeBusinessDays({from,before,timeZone}:ForecastSourceInput) {
  const start=businessDayIndex(from,timeZone), end=businessDayIndex(before,timeZone);
  const first=businessInstantAt(businessDateKeyFromIndex(start),0,timeZone);
  return Math.max(0,end-start-(Date.parse(from)>first ? 1:0));
}

function continuity(time:AssetUtilizationView,source:AssetExitSource,input:ForecastSourceInput):
  Pick<NonNullable<ForecastAdviceEvidence["idleWindow"]>,"status"|"minimumRegistered"> {
  const target=time.target,location=input.locationId;
  const start=Date.parse(input.from),end=Date.parse(input.before);
  const unknown={status:"unverified" as const,minimumRegistered:null};
  if (time.timeZone!==input.timeZone || source.timeZone!==input.timeZone || time.unit!==source.unit
    || time.window.asOf!==input.asOf || time.window.startAt!==input.from || time.window.endAt!==input.before
    || target.kind!==source.target.kind || (target.kind==="asset" ? target.assetId!==source.target.id || target.locationId!==location
      : target.lotId!==source.target.id) || time.sources.some(row=>row.kind==="registered" && row.locationId!==location)
    || !["complete","not_applicable"].includes(time.status) || time.gaps.length || time.quantityMillis.idle===null
    || time.coveredMillis!==end-start || !time.slices.length || !Number.isFinite(Date.parse(source.effectiveFrom))) return unknown;
  // 总闲置量等于总在册量也可能只是新启用、整段离店或中途归零。只认原对象连续可证的剩余份数。
  let cursor=start, minimumRegistered=Number.MAX_SAFE_INTEGER;
  let idle=source.remainingQuantity>0 && Date.parse(source.effectiveFrom)<=start;
  for (const slice of time.slices) {
    const until=Date.parse(slice.endAt),registered=slice.quantities.registered;
    if (Date.parse(slice.startAt)!==cursor || !(until>cursor && until<=end) || slice.overlap || slice.issues.length
      || slice.idle===null || !Number.isSafeInteger(registered) || registered<0) return unknown;
    minimumRegistered=Math.min(minimumRegistered,registered);
    if (registered<source.remainingQuantity || slice.idle!==registered) idle=false;
    cursor=until;
  }
  if (cursor!==end) return unknown;
  return {status:idle ? "continuous":"interrupted",minimumRegistered};
}

export async function assessExitAdvice(tx:Prisma.TransactionClient,services:ForecastServices,actor:ForecastActor,
  input:ForecastAdviceGenerateInput,original:ForecastSourceInput,result:AdviceAssessment,preparing:boolean) {
  const {target,itemGroupId}=input,{evidence}=result,core=services.primary.core;
  if (!target) throw new ConflictException("退出建议须指定原资产或经营批次");
  const costs=original.costs.filter(row=>row.result.itemGroupId===itemGroupId && row.result.locationId===original.locationId);
  const matches=costs.flatMap(row=>row.result.assets.filter(a=>a.target.kind===target.kind && a.target.id===target.id));
  const cost=costs.length===1 && matches.length===1 ? matches[0] : undefined;
  const {source,period,ended,ownershipKnown}=await core.assetExitBasisIn(tx,actor.tenantId,target,original.asOf,cost?.ledgerMonth,preparing);
  if (source.target.locationId!==original.locationId || source.itemGroupId!==itemGroupId)
    throw new ForbiddenException("退出对象不在原分析地点和型号内");
  if (source.timeZone!==original.timeZone || period && (period.itemGroupId!==itemGroupId || period.locationId!==original.locationId
    || period.timeZone!==original.timeZone || period.currency!==cost?.currency || period.unit!==source.unit))
    throw new ConflictException("原期间与退出对象的地点、型号、单位、时区或币种不符");
  result.target=source;result.targetHash=hash(source);
  const window={startAt:original.from,endAt:original.before,asOf:original.asOf};
  const time=await core.assetUtilization(actor.tenantId,{kind:target.kind,
    ...(target.kind==="asset"?{assetId:target.id,locationId:original.locationId}:{lotId:target.id}),
    startAt:window.startAt,endAt:window.endAt},tx,original.asOf);
  const check=continuity(time,source,original);
  const days=wholeBusinessDays(original);
  evidence.idleWindow={...check,startAt:original.from,endAt:original.before,timeZone:original.timeZone,wholeBusinessDays:days,
    remainingQuantity:source.remainingQuantity,sourceRevision:source.target.revision,unit:source.unit,ledgerMonth:cost?.ledgerMonth ?? null,
    evidenceHash:hash({window,slices:time.slices,period:period?.previewToken ?? null,source:result.targetHash})};
  evidence.idleQuantityMillis=check.status==="unverified" ? null:time.quantityMillis.idle;
  if (check.status==="unverified") evidence.gaps.push("historical_idle_unverified");
  if (check.status==="interrupted") {evidence.gaps.push("not_continuously_idle");result.readiness="no_action";}
  if (days<28) evidence.gaps.push("idle_observation_less_than_four_weeks");
  if (ended || !ownershipKnown || source.remainingQuantity<=0 || source.requiresOwnerAuthorization)
    evidence.gaps.push("disposal_right_or_quantity_unverified");
  evidence.currency=cost?.currency ?? null;evidence.contribution=cost?.contribution ?? null;
  if (!cost || cost.gaps.length || costs[0].result.gaps.length || cost.contribution===null || cost.restructuredAt || !period)
    evidence.gaps.push("complete_original_cost_required");
  else {
    const current=await core.operatingComparison(tx,actor.tenantId,{itemGroupId,locationId:original.locationId},window,original.timeZone);
    const depreciation=period.depreciation;
    if (current.version!==costs[0].sourceVersion) evidence.gaps.push("original_period_source_changed");
    else if (depreciation?.policies.length && depreciation.remainingQuantity===source.remainingQuantity && !period.current.gaps.length) {
      evidence.residual=depreciation.remainingResidual;evidence.residualBasis="original_depreciation_policy";
    }
  }
  if (evidence.residual===null) evidence.gaps.push("original_residual_basis_missing");
  if (!evidence.gaps.length) result.readiness="ready";
  result.reason=result.readiness==="ready" ? "原区间内持续闲置，成本与残值可核，可准备人工退出评估" : "退出评估的闲置、成本、残值或处分权仍需核对";
  result.assumptions.push("本版只对至少28天且全段可核的持续闲置提出退出评估","账面残值不是市场售价或实际回款","历史闲置不保证未来无需求");
  assertForecastCurrent(actor,original.locationId);
}
