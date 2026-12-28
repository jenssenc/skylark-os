/** 客户只读已获权报价和本人可见券。占用、核销与取消返还仍由原审核、接受、取消事务决定。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../../contracts";
import { quoteAcceptedTotals, toBenefitQuoteFacts } from "../../orders/rules";
import { benefitQuoteFingerprint, calculateBenefits } from "../calculation";
import { authorizeBenefitCustomer, benefitConflict, type BenefitsContext } from "../context";
import { CouponIssueSchema, type BenefitPreview, type CouponIssue } from "../contracts";
import { assertCustomerBenefitReturnHistory } from "../customer-returns/integrity";
import { readBenefitReservationIn } from "../read-authority";
import { customerCoupon } from "../receipts";
import type { BenefitsSources } from "../ports";
import type { BenefitsTransactions } from "../transactions";
import { CustomerQuoteBenefitPage, type CustomerQuoteBenefitRequest } from "./quote-contracts";

const denied = (): never => { throw new MultimodalError("denied", "该报价或券不属于当前获权客户"); };
const changed = (): never => { throw new MultimodalError("revision_conflict", "报价、份额或券已变化，请从原报价重新核对"); };
function couponInfo(value: CouponIssue) {
  const { name, version: ruleVersion, discount, validFrom, stacking, minimumEligibleGross, cancellationReturn } = value.rule;
  return { id: value.id, name, ruleVersion, discount, validFrom, validUntil: value.validUntil, stacking, minimumEligibleGross, cancellationReturn };
}

export async function customerQuoteBenefitsIn(context: BenefitsContext, sources: Partial<BenefitsSources>, transactions: BenefitsTransactions,
  target: { enterpriseId: string; customerId: string; quoteId: string }, input: CustomerQuoteBenefitRequest, clock: () => Date): Promise<CustomerQuoteBenefitPage> {
  const { store, access, enterprise } = context, { enterpriseId, customerId, quoteId } = target;
  if (access.principal?.audience !== "client" || access.principal.subjectId !== access.userId || access.principal.tenantId !== access.tenantId
    || access.benefitsPermissions?.includes("benefits:preview") || enterprise.id !== enterpriseId) return denied();
  if (new Set(input.couponIds).size !== input.couponIds.length) return benefitConflict("同一张券只能选择一次");
  async function source() {
    if (!sources.customerQuote) return benefitConflict("未接通本人原报价读取");
    const result = await sources.customerQuote(store, access, enterpriseId, quoteId);
    if (!result || result.quote.customerId !== customerId || result.quote.customerUserId !== access.userId
      || result.quote.tenantId !== access.tenantId || result.quote.enterpriseId !== enterpriseId || result.quote.id !== quoteId
      || !result.quote.releasedAt || !["approved", "accepted", "superseded", "expired"].includes(result.quote.state)) return denied();
    const { quote } = result;
    if (quote.revision !== input.expectedRevision || quote.version !== input.expectedVersion || result.shareRevision !== input.expectedShareRevision) return changed();
    const original = quote.benefitReservation;
    if (!original) return { ...result, recorded: null };
    // 报价快照保留当时的占用。释放和核销要另读原占用，不能用当前券状态倒推。
    const { reservation, returns } = await readBenefitReservationIn(context, sources, original.id);
    if (reservation.quoteId !== quoteId || reservation.customerId !== customerId || reservation.id !== original.id
      || reservation.quoteRevision !== original.quoteRevision || requestFingerprint(reservation.snapshot) !== requestFingerprint(original.snapshot)
      || reservation.snapshot.basisFingerprint !== benefitQuoteFingerprint(toBenefitQuoteFacts(quote))
      || (quote.state === "accepted") !== (reservation.state === "consumed")
      || reservation.orderId !== original.orderId || reservation.orderKind !== original.orderKind) return changed();
    assertCustomerBenefitReturnHistory(reservation, returns);
    return { ...result, recorded: reservation };
  }
  const observed = await source(), { quote, recorded } = observed, facts = toBenefitQuoteFacts(quote), publishedTotals = quoteAcceptedTotals(quote);
  const labels = new Map(quote.lines.map(line => [line.lineId, line.title]));
  function authorizedCoupon(raw: CouponIssue | undefined, expectedId: string) {
    if (!raw) return denied();
    const value = CouponIssueSchema.parse(raw);
    if (value.id !== expectedId || value.tenantId !== access.tenantId || value.enterpriseId !== enterpriseId || value.customerId !== customerId
      || value.recipientId !== null && value.recipientId !== access.userId || value.rule.id !== value.ruleId || value.rule.code !== value.ruleCode
      || value.rule.tenantId !== access.tenantId || value.rule.enterpriseId !== enterpriseId) return denied();
    return value;
  }
  function amounts(value: BenefitPreview) {
    if (value.lines.length !== labels.size || value.quoteId !== quoteId || value.customerId !== customerId
      || value.basisFingerprint !== benefitQuoteFingerprint(facts)) return changed();
    return { original: value.original, discountGross: value.discountGross, discounted: value.discounted, allocations: value.allocations,
      lines: value.lines.map(line => ({ ...line, title: labels.get(line.lineId) ?? changed() })),
      coupons: value.couponSnapshots.map(row => couponInfo(authorizedCoupon(row, row.id))) };
  }
  const reservation = recorded && { id: recorded.id, revision: recorded.revision, validUntil: recorded.validUntil, updatedAt: recorded.updatedAt,
    state: recorded.state, orderId: recorded.orderId, orderKind: recorded.orderKind, amounts: amounts(recorded.snapshot) };
  const now = clock();
  const unavailable = !observed.open || quote.state !== "approved" ? "本版已成交或已停止接受，只能核对原记录。"
    : Date.parse(quote.validUntil) <= now.getTime() ? "本版报价已过期。"
    : enterprise.state !== "active" ? "当前企业已停止新增业务。"
    : reservation && (reservation.state !== "reserved" || Date.parse(reservation.validUntil) <= now.getTime()) ? "原报价占用已失效，请核对新报价。" : null;
  const { offset, limit } = input;
  if (unavailable && input.couponIds.length) return changed();
  const readCoupons = async () => {
    if (unavailable) return { rows: [], total: 0, selected: [] };
    await authorizeBenefitCustomer(context, customerId);
    const page = await store.benefits.coupons(enterpriseId, { customerId, offset, limit }, access.userId);
    const rows = page.rows.map(value => authorizedCoupon(value, value.id));
    if (new Set(rows.map(row => row.id)).size !== rows.length || rows.length !== Math.min(limit, Math.max(0, page.total - offset))) return changed();
    const selected = await Promise.all(input.couponIds.map(async id => rows.find(row => row.id === id)
      ?? authorizedCoupon(await store.benefits.coupon(enterpriseId, id), id)));
    return { rows, total: page.total, selected };
  };
  const coupons = await readCoupons(), { selected } = coupons;
  // 候选与已选集合一起交原计费算法判断，不根据面额或线路文字猜测。
  function issueFor(group: CouponIssue[]) {
    try { calculateBenefits(facts, group, now); return null; }
    catch (error) { if (error instanceof MultimodalError && error.code === "state_conflict") return error.message; throw error; }
  }
  const selectionIssue = selected.length ? issueFor(selected) : null;
  const preview = !selected.length || selectionIssue ? null : amounts(await transactions.preview(store, access, enterpriseId, { quoteId, couponIds: input.couponIds }));
  const rows = coupons.rows.map(row => ({ ...couponInfo(row), state: customerCoupon(row, now).state,
    issue: input.couponIds.includes(row.id) ? selectionIssue : issueFor([...selected, row]) }));
  const current = await store.find(enterpriseId);
  if (!current || current.tenantId !== access.tenantId || current.id !== enterpriseId || current.state !== enterprise.state
    || requestFingerprint(coupons) !== requestFingerprint(await readCoupons()) || requestFingerprint(observed) !== requestFingerprint(await source())) return changed();
  const end = clock().getTime();
  if (!unavailable && [quote.validUntil, ...(reservation ? [reservation.validUntil] : []), ...coupons.rows.flatMap(row => [row.rule.validFrom, row.validUntil]),
    ...selected.flatMap(row => [row.rule.validFrom, row.validUntil])].some(value => Date.parse(value) > now.getTime() && Date.parse(value) <= end)) return changed();
  return CustomerQuoteBenefitPage.parse({ ...target, tenantId: access.tenantId, userId: access.userId, version: quote.version, revision: quote.revision,
    shareId: quote.shareId, shareRevision: observed.shareRevision, seller: quote.seller.legalName, buyer: quote.customer.legalName, validUntil: quote.validUntil,
    checkedAt: now.toISOString(), state: quote.state, publishedTotals, reservation, preview, selected: selected.map(couponInfo),
    unavailable, selectionIssue, rows, total: coupons.total, offset, limit });
}
