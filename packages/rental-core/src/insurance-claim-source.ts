/** 用风险发生时已签发并生效的原版保单逐件核标的。后续退保、换货或补登不得追溯产生保障。 */
import type { InspectionClaimCase, InspectionClaimItem } from "./inspection-claims";
import type { InsuranceRecord } from "./postgres-rental-insurance";
import type { InsuranceOrderSource } from "./rental-insurance-ports";
import type { CoveredLoss } from "./insurance-claim";
import type { InsurancePolicy } from "./rental-insurance";
import { requestFingerprint as hash } from "./postgres-idempotency";

const stamp = Date.parse;
export function claimCoverage(record: InsuranceRecord, order: InsuranceOrderSource,
  target: InspectionClaimCase, items: InspectionClaimItem[]) {
  const gaps = new Set<string>();
  if (target.state !== "open") gaps.add("案件已结，须先沿原案重开");
  // 原案件未另行补录时，仅接受全部受损行已经核准且相同的事故时刻。发现和登记永远不能代替事故。
  const verified = items.filter(item => item.incidentAt && !item.gaps.includes("incident_unverified"));
  const originalAt = verified.length && verified.length === items.length
    && verified.every(item => stamp(item.incidentAt!) === stamp(verified[0].incidentAt!)) ? verified[0].incidentAt : null;
  const incidentAt = target.timing?.occurredAt ?? originalAt;
  const at = incidentAt ? stamp(incidentAt) : NaN;
  if (!Number.isFinite(at) || target.gaps.includes("incident_conflict")) gaps.add("实际事故时点未核清");
  if (target.gaps.some(gap => ["allocation_unknown", "baseline_missing", "waiver_unverified"].includes(gap)))
    gaps.add("原分配、交付基线或免赔依据未核清");
  let policy: InsurancePolicy | undefined;
  let accepted: InsuranceRecord["requests"][number] | undefined;
  for (const request of record.requests) {
    if (request.status !== "observed" || request.observation?.outcome === "pending") {
      if (stamp(request.dispatch.plan.effectiveAt) <= at) gaps.add("有影响事故时段的保险申请待核");
      continue;
    }
    const candidate = request.observation?.policy;
    if (request.observation?.outcome !== "accepted" || !candidate || stamp(candidate.effectiveAt) > at) continue;
    if (candidate.cancelledAt && stamp(candidate.cancelledAt) <= at) { policy = undefined; accepted = undefined; continue; }
    if (stamp(candidate.issuedAt) > at || stamp(request.createdAt) > at) {
      gaps.add("事故发生后的承保或批改不能追溯使用");
      continue;
    }
    policy = candidate;
    accepted = request;
  }
  if (!policy || !accepted || !(stamp(policy.coverageFrom) <= at && at < stamp(policy.coverageTo))) gaps.add("事故时段无可核承保原件");
  if (policy && policy.currency !== order.currency) gaps.add("保单与订单币种不同，须核对原合同");
  const losses: CoveredLoss[] = [];
  for (const item of items) {
    const allocation = order.subjects.find(row => row.kind === "allocation" && row.allocationId === item.allocationId);
    if (!allocation || !item.allocationId || !item.itemGroupId || !item.quantity || item.quantity > allocation.quantity
      || allocation.assetId !== item.assetId || item.itemGroupId !== allocation.itemGroupId || !item.incidentNotBefore
      || !(stamp(item.incidentNotBefore) <= at && at <= stamp(item.discoveredAt))) {
      gaps.add("受损对象与实际持有时段待核");
      continue;
    }
    const matching = policy?.subjects.filter(subject => subject.orderLineId === allocation.orderLineId
      && subject.itemGroupId === item.itemGroupId && subject.quantity >= item.quantity!
      && (subject.kind === "allocation" ? subject.allocationId === item.allocationId && subject.assetId === item.assetId
        : subject.quantity === order.subjects.find(line => line.kind === "order_line" && line.orderLineId === allocation.orderLineId)?.quantity)
      && stamp(subject.coverageFrom) <= at && at < stamp(subject.coverageTo));
    if (matching?.length !== 1) gaps.add("受损对象缺少唯一的承保标的");
    const reduction = item.interests.find(interest => interest.kind === "liability_reduction");
    losses.push({ source: { inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex },
      allocationId: item.allocationId, itemGroupId: item.itemGroupId, assetId: item.assetId, quantity: item.quantity,
      assessed: item.assessed, customerCharge: item.chargeNet, waiverReduction: reduction?.amount ?? null });
  }
  if (!losses.length || losses.length > 100) gaps.add("受损项目缺失或超过单次报案范围");
  const binding = accepted?.binding;
  // 与保单批改前后和各次案件修订共享额度，不能因适配配置换版而重新给额度。
  const limitKey = policy && binding && hash([binding.provider, binding.merchantReference, policy.product.insurer.id, policy.limitId]);
  return { gaps: [...gaps], policy, binding, incidentAt, losses, limitKey, coordination: accepted?.dispatch.plan.coordination };
}
