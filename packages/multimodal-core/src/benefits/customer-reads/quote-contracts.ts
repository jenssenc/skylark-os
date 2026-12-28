/** 本人报价优惠只接收所见版本和券号。金额来自已发布报价、原权益试算或原占用，不向客户投影发行预算与内部计费依据。 */
import { z } from "zod";
import { BillingTotals } from "../../billing/contracts";
import { BenefitPreviewSchema, BenefitReservationSchema, PreviewBenefits } from "../contracts";
import { CustomerCouponSchema } from "../receipts";

const id = z.string().uuid(), version = z.number().int().positive(), at = z.string().datetime();
export const CustomerQuoteBenefitScope = z.object({ enterpriseId: id, customerId: id, quoteId: id }).strict();
export const CustomerQuoteBenefitRequest = PreviewBenefits.pick({ couponIds: true }).extend({
  expectedVersion: version, expectedRevision: version, expectedShareRevision: version,
  offset: z.number().int().min(0).max(1000000).default(0), limit: z.number().int().min(1).max(20).default(10)
}).strict();
export type CustomerQuoteBenefitRequest = z.infer<typeof CustomerQuoteBenefitRequest>;
const coupon = CustomerCouponSchema.pick({ id: true, name: true, ruleVersion: true, discount: true, minimumEligibleGross: true,
  stacking: true, validFrom: true, validUntil: true, cancellationReturn: true });
const amounts = BenefitPreviewSchema.pick({ original: true, discountGross: true, discounted: true, allocations: true })
  .extend({ coupons: z.array(coupon).max(20), lines: z.array(BenefitPreviewSchema.shape.lines.element.extend({ title: z.string() })).min(1).max(100) });
const reservation = BenefitReservationSchema.pick({ id: true, revision: true, state: true, validUntil: true, updatedAt: true, orderId: true, orderKind: true })
  .extend({ amounts });
export const CustomerQuoteBenefitPage = CustomerQuoteBenefitScope.extend({
  tenantId: z.string(), userId: z.string(), version, revision: version, shareRevision: version, shareId: id,
  seller: z.string(), buyer: z.string(), validUntil: at, checkedAt: at, state: z.enum(["approved", "accepted", "superseded", "expired"]),
  publishedTotals: BillingTotals, reservation: reservation.nullable(), preview: amounts.nullable(),
  unavailable: z.string().nullable(), selectionIssue: z.string().nullable(), selected: z.array(coupon).max(20),
  rows: z.array(coupon.extend({ state: CustomerCouponSchema.shape.state, issue: z.string().nullable() })).max(20),
  total: z.number().int().nonnegative(), offset: CustomerQuoteBenefitRequest.shape.offset, limit: CustomerQuoteBenefitRequest.shape.limit
}).strict();
export type CustomerQuoteBenefitPage = z.infer<typeof CustomerQuoteBenefitPage>;
