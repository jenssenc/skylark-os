/** 冻结保险人原报价与当前订单标的逐项核对。未知事故时点交资格原件保留，已确认承保历史沿原保单版本。 */
import { createHash } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import type { InsuranceOffer, InsurancePlan, InsurancePolicy, InsuranceSubject } from "./rental-insurance";
import type { InsuranceOrderSource } from "./rental-insurance-ports";
import { requestFingerprint as hash } from "./postgres-idempotency";

export const insuranceSubjectKey = (subject: InsuranceSubject) => subject.kind + ":" + (subject.allocationId ?? subject.orderLineId);
export function insuranceSubjects(source: InsuranceOrderSource, plan: InsurancePlan, prior: InsurancePolicy | null = null) {
  // 分批归还会拆出真实分配，退保仍须引用原保单全部标的及份额。
  const candidates = plan.action === "cancel"
    ? prior?.subjects.map(({ coverageFrom: _from, coverageTo: _to, ...subject }) => subject) ?? [] : source.subjects;
  const all = new Map(candidates.map(subject => [insuranceSubjectKey(subject), subject]));
  if (all.size !== candidates.length || plan.action === "cancel" && (!prior || plan.subjects.length !== candidates.length))
    throw new ConflictException("退保须逐项核对原承保标的及全部份额");
  const used = new Set<string>(), lines = new Map<string, Set<string>>();
  return plan.subjects.map(reference => {
    const key = reference.kind + ":" + reference.id, subject = all.get(key);
    const active = source.subjectStates.find(entry => entry.kind === reference.kind && entry.id === reference.id);
    if (!subject || used.has(key) || reference.quantity > subject.quantity || subject.assetId && reference.quantity !== 1
      || plan.action === "cancel" && reference.quantity !== subject.quantity
      || plan.action !== "cancel" && reference.kind === "order_line"
        && (active?.activeQuantity === undefined || reference.quantity > active.activeQuantity))
      throw new ConflictException("投保标的重复、份额或原件已变化");
    used.add(key);
    const kinds = lines.get(subject.orderLineId) ?? new Set<string>();
    kinds.add(subject.kind); lines.set(subject.orderLineId, kinds);
    if (kinds.size > 1) throw new ConflictException("同一订单行与其分配标的不能重复投保同一份额");
    return { ...subject, quantity: reference.quantity };
  });
}

export function assertInsuranceOffer(offer: InsuranceOffer, source: InsuranceOrderSource, plan: InsurancePlan,
  prior: InsurancePolicy | null, now: Date) {
  const invalid = () => new ConflictException("保险人产品、资格、标的或冻结报价不可核对，请重新准备");
  const product = offer.product, selected = insuranceSubjects(source, plan, prior);
  const cancellation = plan.action === "cancel";
  if (plan.action === "apply" && ["completed", "cancelled", "closed"].includes(source.status.toLowerCase())) throw invalid();
  if (offer.sourceVersion !== source.sourceVersion || product.productId !== plan.productId || product.productVersion !== plan.productVersion
    || product.termsHash !== createHash("sha256").update(product.terms).digest("hex")
    || offer.currency !== (cancellation ? prior?.currency : source.currency)
    || !product.regions.includes(offer.region) || !cancellation && (!product.categoryCodes.includes(source.categoryCode)
      || !(Date.parse(product.validFrom) <= now.getTime() && now.getTime() < Date.parse(product.validTo)))
    || !(now.getTime() < Date.parse(offer.expiresAt)) || !(now.getTime() <= Date.parse(plan.effectiveAt))
    || !(Date.parse(plan.coverageFrom) < Date.parse(plan.coverageTo))
    || offer.coverageFrom !== plan.coverageFrom || offer.coverageTo !== plan.coverageTo
    || plan.action === "apply" && (prior !== null || Date.parse(plan.coverageFrom) < Date.parse(plan.effectiveAt))
    || plan.action !== "apply" && !prior
    || plan.action === "amend" && (!prior?.product.changeSupported || !product.changeSupported)
    || plan.action === "cancel" && !product.cancellationSupported) throw invalid();
  // 批改沿原保单身份和计价单位，原条款的变更许可同样参与核验。
  if (prior && (product.insurer.id !== prior.product.insurer.id || offer.currency !== prior.currency)) throw invalid();
  if (cancellation && (!prior || hash(product) !== hash(prior.product) || offer.region !== prior.region
    || offer.coverageFrom !== prior.coverageFrom || offer.coverageTo !== prior.coverageTo
    || offer.sumInsured !== prior.sumInsured || offer.deductible !== prior.deductible)) throw invalid();
  const required = ["region", "subject", "parties", "period", "pre_existing_risk"] as const;
  const rules = new Set(offer.eligibility.map(item => item.rule));
  if (rules.size !== offer.eligibility.length || required.some(rule => !rules.has(rule))
    || offer.eligibility.some(item => !item.passed) || offer.subjects.length !== selected.length) throw invalid();
  for (const field of ["policyholder", "insured", "beneficiary"] as const) {
    const party = offer[field], expected = plan[field] === "tenant" ? source.tenantId : source.customerId;
    if (party.kind !== plan[field] || (cancellation ? hash(party) !== hash(prior?.[field]) : party.id !== expected)) throw invalid();
  }
  const quoted = new Map(offer.subjects.map(subject => [insuranceSubjectKey(subject), subject]));
  if (quoted.size !== selected.length) throw invalid();
  for (const subject of selected) {
    const item = quoted.get(insuranceSubjectKey(subject));
    if (!item) throw invalid();
    const { coverageFrom, coverageTo, ...identity } = item;
    if (hash(identity) !== hash(subject) || !(Date.parse(coverageFrom) < Date.parse(coverageTo))
      || Date.parse(coverageFrom) < Date.parse(offer.coverageFrom) || Date.parse(coverageTo) > Date.parse(offer.coverageTo)
      || product.itemGroupIds.length && !product.itemGroupIds.includes(subject.itemGroupId)
      || !product.subjectKinds.includes(subject.kind === "order_line" ? "order_line" : subject.assetId ? "serialized" : "quantity")) throw invalid();
    const before = prior?.subjects.find(entry => insuranceSubjectKey(entry) === insuranceSubjectKey(subject)
      && entry.quantity >= subject.quantity && entry.assetId === subject.assetId && entry.itemGroupId === subject.itemGroupId
      && entry.orderLineId === subject.orderLineId);
    if (cancellation && (!before || hash(item) !== hash(before))) throw invalid();
    const state = source.subjectStates.find(entry => entry.kind === subject.kind && entry.id === (subject.allocationId ?? subject.orderLineId));
    if (plan.action !== "cancel" && !before && (!state || ["returned", "released", "cancelled", "completed", "closed"].includes(state.status.toLowerCase()))) throw invalid();
    if ((!before || coverageFrom !== before.coverageFrom) && Date.parse(coverageFrom) < Date.parse(plan.effectiveAt)) throw invalid();
  }
  return selected;
}
