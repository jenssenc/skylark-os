/** 客户端只确认当前原提案；缺少服务端有效期、期次或原单绑定时不得猜测后继续。 */
import type { RentalCycleAgreement, RentalCycleReschedulePreview } from "../src/recurring-rental";

const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const instant = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const cents = (value: number) => Number.isFinite(value) && Number.isSafeInteger(Math.round(value * 100))
  && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;
export const cycleRescheduleProposalId = (value: unknown): value is string => typeof value === "string"
  && /^cycle-reschedule:[a-f0-9]{64}$/.test(value);

/** 原签约保持不动；仅沿同协议、同原单且连续的生效改期取当前区间。缺件不退回旧租期。 */
export function cycleRescheduleTerm(view: RentalCycleAgreement) {
  if (!Array.isArray(view.reschedules)) return;
  let startAt = view.plan.startAt, endAt = view.plan.endAt, payable = view.plan.payable, revision = 1;
  const changes = new Set<string>(), proposals = new Set<string>();
  for (const row of view.reschedules) {
    if (row.agreementId !== view.agreementId || row.orderId !== view.orderId || row.planHash !== view.planHash
      || !id(row.changeId) || !cycleRescheduleProposalId(row.proposalId) || !hash(row.sourceHash)
      || changes.has(row.changeId) || proposals.has(row.proposalId) || !Number.isSafeInteger(row.appliedRevision)
      || row.appliedRevision <= revision || row.appliedRevision > view.revision || row.revision + 2 !== row.appliedRevision
      || row.originalStartAt !== startAt || row.originalEndAt !== endAt || row.currency !== view.currency
      || ![row.startAt,row.endAt,row.appliedAt].every(instant) || !(Date.parse(row.startAt) < Date.parse(row.endAt))
      || ![row.payableAmount,row.differenceAmount].every(cents) || row.payableAmount < 0
      || Math.round((row.payableAmount - payable) * 100) !== Math.round(row.differenceAmount * 100)) return;
    changes.add(row.changeId); proposals.add(row.proposalId);
    startAt = row.startAt; endAt = row.endAt; payable = row.payableAmount; revision = row.appliedRevision;
  }
  return {startAt,endAt,payable};
}

function checkedPreview(view: RentalCycleAgreement, offer: RentalCycleReschedulePreview, revision: number, now: number) {
  if (view.status !== "active" || !id(view.orderId)
    || view.orderStatus !== "reserved" && view.orderStatus !== "ready_for_pickup"
    || !Array.isArray(view.bills) || view.bills.length || !Array.isArray(view.reschedules)) return;
  const original = cycleRescheduleTerm(view);
  if (!offer || offer.agreementId !== view.agreementId || offer.revision !== revision
    || !hash(offer.planHash) || offer.planHash !== view.planHash || view.plan.planHash !== view.planHash
    || offer.orderId !== view.orderId || !id(offer.quoteId) || offer.quoteId === view.quoteId
    || !original || offer.originalStartAt !== original.startAt || offer.originalEndAt !== original.endAt
    || !hash(offer.sourceHash) || offer.currency !== view.currency || offer.inventory !== "recheck_on_confirm"
    || ![offer.expectedUpdatedAt,offer.originalStartAt,offer.originalEndAt,offer.startAt,offer.endAt,offer.expiresAt,view.observedAt].every(instant)
    || !(Date.parse(offer.startAt) < Date.parse(offer.endAt))
    || !(Date.parse(offer.expiresAt) > Math.max(now,Date.parse(view.observedAt)))
    || Date.parse(offer.expiresAt) > Date.parse(offer.startAt)
    || ![offer.payableAmount,offer.differenceAmount,offer.additionalAmount,offer.refundReviewAmount].every(cents)
    || [offer.payableAmount,offer.additionalAmount,offer.refundReviewAmount].some(value => value < 0)
    || Math.round(offer.differenceAmount * 100) !== Math.round((offer.additionalAmount - offer.refundReviewAmount) * 100)
    || Math.round((offer.payableAmount - original.payable) * 100) !== Math.round(offer.differenceAmount * 100)
    || offer.additionalAmount > 0 && offer.refundReviewAmount > 0
    || !Array.isArray(offer.periods) || !offer.periods.length || offer.periods.length > 366) return;
  let through = offer.startAt, total = 0;
  for (const [index,period] of offer.periods.entries()) {
    if (period.sequence !== index + 1 || period.startAt !== through || !instant(period.endAt)
      || !(Date.parse(period.endAt) > Date.parse(period.startAt)) || !cents(period.amount) || period.amount < 0) return;
    through = period.endAt; total += Math.round(period.amount * 100);
  }
  if (through !== offer.endAt || total !== Math.round(offer.payableAmount * 100)) return;
  return offer;
}

/** 经办试算只核当前报价与原协议，不伪造客户待确认提案。 */
export function cycleReschedulePreview(view: RentalCycleAgreement, offer: RentalCycleReschedulePreview, now = Date.now()) {
  return checkedPreview(view, offer, view.revision, now);
}

export function currentCycleReschedule(view?: RentalCycleAgreement, now = Date.now()) {
  const proposal = view?.rescheduleProposal;
  if (!view || !proposal || !cycleRescheduleProposalId(proposal.proposalId) || proposal.preparedRevision !== view.revision
    || !instant(proposal.preparedAt) || !proposal.reason?.trim()) return;
  return checkedPreview(view, proposal.preview, view.revision - 1, now) ? proposal : undefined;
}
