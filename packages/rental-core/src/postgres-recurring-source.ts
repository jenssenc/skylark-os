/** 周期协议的租金/期间只认一次原报价。计划不写报价、不复算优惠、不收款。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { originalRentBasis } from "./order-rent-basis";
import { assertQuoteReadAccess } from "./server-quote-access";
import { rentalCyclePeriods } from "./recurring-rental-periods";
import { cycleId } from "./recurring-rental-validation";
import type { RentalApplication } from "./application";
import type { RentalCyclePlan, RentalCycleTerms } from "./recurring-rental";

export type CycleTx = Prisma.TransactionClient;
export type CycleSources = Pick<RentalApplication, "database" | "foundation" | "client" | "customers" | "primary">;
export type CycleScope = { tenantId: string; workspaceId: string };
export async function cycleClock(tx: CycleTx) {
  const [clock] = await tx.$queryRaw<{ now: Date }[]>(sql`SELECT date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC') AS now`);
  if (!Number.isFinite(clock?.now?.getTime())) throw new ConflictException("无法核实当前办理时点");
  return clock.now;
}
export async function cycleQuote(sources: CycleSources, tx: CycleTx, {tenantId,workspaceId}: CycleScope,
  terms: RentalCycleTerms, current: boolean) {
  const quote = await sources.foundation.businessFacts.findQuote(tenantId,terms.quoteId,tx);
  if (!quote || quote.tenantId !== tenantId || quote.id !== terms.quoteId || !quote.sourceSnapshot
    || quote.sourceSnapshot.workspaceId !== workspaceId) throw new NotFoundException("未找到当前经营空间的原报价");
  assertQuoteReadAccess(quote);
  const { request, pricingContext, consumedAt, consumedOrderId } = quote;
  const customerId = request.customerId;
  if (!customerId || !cycleId.safeParse(customerId).success || request.customerType !== "personal" || quote.membershipSnapshot?.enterpriseContractAndPayer)
    throw new ForbiddenException("企业协议需沿原企业授权和授信办理，个人通道不可代办");
  if (!pricingContext?.timeZone || !quote.currency || !Number.isFinite(Date.parse(request.startAt))
    || !Number.isFinite(Date.parse(request.endAt)) || !Number.isFinite(Date.parse(quote.expiresAt))) throw new ConflictException("原计价时区或期限缺失");
  if (quote.taxRate == null || !Number.isFinite(quote.taxRate) || quote.taxRate < 0 ||
    [quote.payableAmount,quote.depositAmount,quote.preAuthAmount].some(n=>!Number.isFinite(n) || n<0))
    throw new ConflictException("原税率、应付或保障金额不可核实");
  const timeZone = pricingContext.timeZone;
  const startAt = new Date(request.startAt).toISOString(), endAt = new Date(request.endAt).toISOString();
  const places = [...new Set([request.fulfillmentLocationId, request.returnLocationId,
    ...(request.services ?? []).map(s => s.serviceLocationId), ...(quote.serviceSnapshots ?? []).map(s => s.serviceLocationId)]
    .filter((id): id is string => id !== undefined))].sort();
  if (!places.length || places.some(id => !cycleId.safeParse(id).success)) throw new ConflictException("原报价地点依据缺失");
  if (current) {
    const [valid] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT q.id FROM rental_quotes q JOIN rental_tenant_business_settings b
      ON b."tenantId"=q."tenantId" AND b."workspaceId"=q."workspaceId"
      WHERE q."tenantId"=${tenantId} AND q."workspaceId"=${workspaceId} AND q.id=${quote.id}
        AND b.settings#>>'{calendar,timeZone}'=${timeZone} AND NOT q."legacyDepositUnverified"
        AND q."consumedAt" IS NULL AND q."consumedOrderId" IS NULL AND q."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        AND NOT EXISTS (SELECT 1 FROM rental_waitlist_selections s WHERE s."quoteId"=q.id)
        AND NOT EXISTS (SELECT 1 FROM rental_orders o WHERE o."tenantId"=q."tenantId" AND o."workspaceId"=q."workspaceId" AND o."quoteId"=q.id)`);
    if (!valid || consumedAt || consumedOrderId || Date.parse(startAt) <= (await cycleClock(tx)).getTime())
      throw new ConflictException("须使用当前时区、未过期、未占用且保障明确的正式报价");
  }
  const basis = originalRentBasis(workspaceId,{ orderId: "", quoteId: quote.id, quoteNo: quote.quoteNo,
    currency: quote.currency, orderUpdatedAt: quote.createdAt }, { rentalAmount: quote.rentalAmount,
    discountAmount: quote.discountAmount, couponAmount: quote.couponAmount, lines: request.lines, charges: quote.chargeLines,
    targetAmounts: quote.rentalLineAmounts, plans: quote.discountEvaluations, coupon: quote.couponEvaluation,
    members: quote.membershipBenefitEvaluations });
  if (basis.status !== "available" || basis.gross == null || basis.net == null || basis.net > quote.payableAmount)
    throw new ConflictException("原租金、营销、会员或优惠券归属不可核实");
  const periods = rentalCyclePeriods(terms,startAt,endAt,timeZone,basis.net);
  const snapshot: Omit<RentalCyclePlan,"planHash"> = { terms, startAt, endAt, timeZone, locationId: request.fulfillmentLocationId,
    quoteNo: quote.quoteNo, expiresAt: quote.expiresAt, currency: quote.currency, taxRate: quote.taxRate,
    lines: basis.groups.flatMap(group => group.lines.map(({quoteLine,itemGroupId,quantity}) => ({quoteLine,itemGroupId,quantity})))
      .sort((a,b) => a.quoteLine-b.quoteLine), gross: basis.gross, marketing: sumMoney(basis.groups.map(g => g.marketing)),
    membership: sumMoney(basis.groups.map(g => g.membership)), coupon: sumMoney(basis.groups.map(g => g.coupon)), rent: basis.net,
    payable: quote.payableAmount, deposit: quote.depositAmount, preauthorization: quote.preAuthAmount, periods };
  const quoteHash = requestFingerprint({ ...quote, consumedAt: undefined, consumedOrderId: undefined });
  const planHash = requestFingerprint({ tenantId,workspaceId,customerId,places,quoteHash,snapshot });
  return { customerId, places, quoteHash, consumedAt, consumedOrderId, plan: { ...snapshot, planHash } };
}
