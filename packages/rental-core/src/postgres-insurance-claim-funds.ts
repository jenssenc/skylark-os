/** 普通争议和保险核款共用原单收退与逐项费用。没有分款凭据时，资金只归订单。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { Decimal, sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import type { RentalApplication } from "./application";
import { assetProfileId } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import type { InsuranceClaimCustomerFunds } from "./insurance-claim";
import type { InspectionClaimItem } from "./inspection-claims";
import { roundMoney, sumMoney } from "./money";
import { requestFingerprint } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";

type Tx = Prisma.TransactionClient;
type Scope = { tenantId: string; workspaceId: string; orderId: string; caseId: string };
type Reader = Pick<RentalApplication["foundation"]["funding"], "readOrderExplanationFacts">;
type Projection = InsuranceClaimCustomerFunds["events"][number];
type Disposition = { id: string; action: string; fundingEventId: string | null; sourceEventId: string | null;
  amount: unknown; idempotencyKey: string | null; paymentMethod: string | null; hasEvidence: boolean; createdAt: Date };
const invalid = () => new ConflictException("原客户资金、收退凭据或原款关系待核");
const instant = (value: Date) => {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw invalid();
  return value.toISOString();
};
const amount = (value: unknown) => {
  if (typeof value !== "number" && !Decimal.isDecimal(value)) throw invalid();
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 9999999999.99 || roundMoney(number) !== number) throw invalid();
  return number;
};
const unique = (values: string[]) => [...new Set(values)].sort();

export async function readInsuranceClaimCustomerFunds(tx: Tx, scope: Scope, items: readonly InspectionClaimItem[], funding: Reader)
  : Promise<{ customer: InsuranceClaimCustomerFunds; sourceOrderUpdatedAt: string }> {
  if (!tx || "$transaction" in tx || Object.values(scope).some(id => !assetProfileId.safeParse(id).success))
    throw new BadRequestException("案件资金须沿原案件事务读取");
  const identity = structuredClone(getRentalHumanRequestIdentity()), locations = structuredClone(getRequestLocationIds());
  const binding = requestFingerprint([identity, locations]);
  // 原资金服务再次核当前财务、订单、本人及地点范围，未取得授权时不读取辅助原件。
  const facts = await funding.readOrderExplanationFacts(scope.tenantId, scope.workspaceId, scope.orderId, tx);
  const currency = RENTAL_CURRENCY_CODES.find(code => code === facts.currency);
  if (!currency || !items.length || items.length > 100 || items.some(item => item.caseId !== scope.caseId)) throw invalid();
  const { tenantId, workspaceId, orderId, caseId } = scope, where = { tenantId, workspaceId, orderId };
  const [raw, payments, refunds, dispositions] = await Promise.all([
    tx.rentalFundingEvent.findMany({ where, take: 201, orderBy: [{ at: "asc" }, { id: "asc" }],
      select: { id: true, instrument: true, action: true, amount: true, provider: true, paymentMethod: true,
        idempotencyKey: true, at: true, createdAt: true } }),
    tx.rentalPaymentIntent.findMany({ where, take: 201, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, instrument: true, provider: true, method: true, amount: true, currency: true, status: true,
        externalTransactionId: true, paidAt: true, createdAt: true, updatedAt: true } }),
    tx.rentalPaymentRefund.findMany({ where, take: 201, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, paymentIntentId: true, provider: true, method: true, amount: true, currency: true,
        status: true, revision: true, externalRefundId: true, succeededAt: true, fundedAt: true, createdAt: true, updatedAt: true } }),
    tx.$queryRaw<Disposition[]>(sql`SELECT id, action, "createdAt", detail->>'fundingEventId' AS "fundingEventId",
        detail#>>'{request,sourceEventId}' AS "sourceEventId", detail#>'{request,amount}' AS amount,
        detail#>>'{request,idempotencyKey}' AS "idempotencyKey", detail#>>'{request,paymentMethod}' AS "paymentMethod",
        NULLIF(detail#>>'{request,evidenceFileAssetId}','') IS NOT NULL AS "hasEvidence"
      FROM "OperationLog" WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "rentalOrderId"=${orderId}
        AND action IN ('deposit.offline.refund','deposit.offline.capture','rental.offline.refund')
      ORDER BY "createdAt", id LIMIT 201`)
  ]);
  if ([raw, payments, refunds, dispositions].some(rows => rows.length > 200) || raw.length !== facts.events.length)
    throw new ConflictException("原资金勾稽超过完整读取上限或读取期间已变化");
  const eventsById = new Map(raw.map(row => [row.id, row]));
  const paymentById = new Map(payments.map(row => [row.id, row]));
  const refundById = new Map(refunds.map(row => [row.id, row]));
  const confirmedRegistrations = facts.offlineRegistrations.filter(row => row.fundingEventId !== null);
  const registrations = new Map(confirmedRegistrations.map(row => [row.fundingEventId, row]));
  if (registrations.size !== confirmedRegistrations.length) throw invalid();
  const byKey = new Map(raw.map(row => [JSON.stringify([row.instrument, row.action, row.idempotencyKey]), row]));
  const disposed = new Map<string, Disposition[]>();
  for (const row of dispositions) {
    if (!row.fundingEventId || !eventsById.has(row.fundingEventId)) throw invalid();
    const list = disposed.get(row.fundingEventId) ?? [];
    list.push(row); disposed.set(row.fundingEventId, list);
  }
  const events: Projection[] = facts.events.map(original => {
    const row = eventsById.get(original.id);
    if (!row || row.instrument !== original.instrument || row.action !== original.action || amount(row.amount) !== original.amount
      || instant(row.at) !== original.at || row.provider !== original.recordedProvider) throw invalid();
    const gaps: string[] = [], event: Projection = { id: row.id, instrument: original.instrument, action: original.action,
      amount: original.amount, currency, occurredAt: original.at, recordedAt: instant(row.createdAt),
      originalEventId: null, accounting: original.accounting, receipt: null, amountScope: "order", gaps };
    if (row.action === "fail") return event;
    if (original.accounting !== "original_recorded_funds") { gaps.push("funds_unverified"); return event; }
    if (row.action === "initiate" || row.action === "append") {
      if (original.accountingProvider === "offline") {
        const receipt = registrations.get(row.id);
        if (receipt?.status === "confirmed" && receipt.confirmedAt && receipt.amount === event.amount
          && receipt.instrument === row.instrument && row.idempotencyKey === "staff-offline:" + receipt.id)
          event.receipt = { kind: "offline_registration", id: receipt.id, originalId: null, revision: null, status: receipt.status };
      } else {
        const payment = paymentById.get(row.idempotencyKey.slice("payment:".length));
        if (row.idempotencyKey.startsWith("payment:") && payment?.status === "paid" && payment.paidAt
          && payment.externalTransactionId && payment.instrument === row.instrument && payment.provider === row.provider
          && payment.currency === currency && amount(payment.amount) === event.amount)
          event.receipt = { kind: "online_payment", id: payment.id, originalId: null, revision: null, status: payment.status };
      }
    } else if (original.accountingProvider === "offline") {
      const logs = disposed.get(row.id) ?? [], log = logs.length === 1 ? logs[0] : undefined;
      const source = log?.sourceEventId ? eventsById.get(log.sourceEventId) : undefined;
      const receipt = source ? registrations.get(source.id) : undefined;
      if (log?.hasEvidence && source && receipt?.status === "confirmed" && receipt.confirmedAt
        && source.instrument === row.instrument && ["initiate", "append"].includes(source.action)
        && ["offline", "mock"].includes(source.provider) && source.idempotencyKey === "staff-offline:" + receipt.id
        && amount(source.amount) === receipt.amount && receipt.instrument === source.instrument
        && log.action === row.instrument + ".offline." + row.action && log.idempotencyKey === row.idempotencyKey
        && amount(log.amount) === event.amount && (row.action !== "refund" || log.paymentMethod === row.paymentMethod
          && source.paymentMethod === row.paymentMethod)) {
        event.originalEventId = source.id;
        event.receipt = { kind: "offline_disposition", id: log.id, originalId: receipt.id, revision: null, status: "recorded" };
      }
    } else if (row.action === "refund") {
      const refund = refundById.get(row.idempotencyKey.slice("payment-refund:".length));
      const payment = refund && paymentById.get(refund.paymentIntentId);
      const source = payment && ["initiate", "append"].flatMap(action => {
        const item = byKey.get(JSON.stringify([row.instrument, action, "payment:" + payment.id]));
        return item ? [item] : [];
      });
      if (row.idempotencyKey.startsWith("payment-refund:") && refund?.status === "succeeded" && refund.fundedAt
        && refund.succeededAt && refund.externalRefundId && payment?.status === "paid" && payment.externalTransactionId
        && payment.paidAt && source?.length === 1 && payment.instrument === row.instrument
        && refund.currency === currency && payment.currency === currency
        && refund.provider === row.provider && payment.provider === row.provider && refund.method === payment.method
        && amount(refund.amount) === event.amount && amount(payment.amount) === amount(source[0].amount)) {
        event.originalEventId = source[0].id;
        event.receipt = { kind: "online_refund", id: refund.id, originalId: payment.id, revision: refund.revision, status: refund.status };
      }
    }
    if (!event.receipt) gaps.push("funding_receipt_unverified");
    return event;
  });
  const receipts = new Map<string, Projection[]>();
  for (const event of events) if (event.receipt) {
    const key = JSON.stringify([event.receipt.kind, event.receipt.id]);
    const uses = receipts.get(key) ?? [];
    uses.push(event); receipts.set(key, uses);
  }
  for (const uses of receipts.values()) if (uses.length > 1) uses.forEach(event => event.gaps.push("receipt_reused"));
  const projected = new Map(events.map(row => [row.id, row]));
  const used = new Map<string, Projection[]>();
  for (const event of events) if (event.originalEventId) {
    const source = projected.get(event.originalEventId);
    if (!source?.receipt || source.gaps.length || Date.parse(source.occurredAt) > Date.parse(event.occurredAt))
      event.gaps.push("original_receipt_unverified");
    const list = used.get(event.originalEventId) ?? [];
    list.push(event); used.set(event.originalEventId, list);
  }
  for (const [id, rows] of used) {
    const source = projected.get(id)!;
    if (sumMoney(rows.map(row => row.amount)) > source.amount) rows.forEach(row => row.gaps.push("original_receipt_overdrawn"));
  }
  const gaps: string[] = [];
  // 收押、退押或冻结本身均不抵偿损失。仅原收退和确有抵扣的金额需要继续核对损失归属。
  if (events.some(row => row.amount > 0 && (row.action === "capture" || row.instrument === "rental"
    && ["initiate", "append", "refund"].includes(row.action)))) gaps.push("order_funds_not_allocated_to_loss");
  if (facts.rentalCash.coverage !== "available") gaps.push("rental_funds_unverified");
  if (facts.deposit.coverage !== "available") gaps.push("deposit_funds_unverified");
  if (facts.preauthorization.coverage !== "available") gaps.push("preauthorization_unverified");
  const pending: InsuranceClaimCustomerFunds["pending"] = [];
  const missingFunding = new Set<string>();
  for (const payment of payments) {
    if (payment.currency !== currency || !["rental", "deposit", "preauthorization"].includes(payment.instrument)) throw invalid();
    if (["pending", "processing", "unknown", "verified_pending_funding", "funding_failed"].includes(payment.status)) pending.push({ kind: "payment", id: payment.id,
      originalPaymentId: null, amount: amount(payment.amount), currency, status: payment.status, recordedAt: instant(payment.createdAt) });
    if (["paid", "verified_pending_funding", "funding_failed"].includes(payment.status)
      && !receipts.has(JSON.stringify(["online_payment", payment.id]))) {
      gaps.push("payment_funding_missing");
      missingFunding.add(payment.instrument);
    }
  }
  for (const refund of refunds) {
    const payment = paymentById.get(refund.paymentIntentId);
    if (!payment) throw invalid();
    if (refund.currency !== currency) throw invalid();
    if (["pending", "accepted", "funding_pending"].includes(refund.status)) pending.push({ kind: "refund", id: refund.id,
      originalPaymentId: refund.paymentIntentId, amount: amount(refund.amount), currency,
      status: refund.status, recordedAt: instant(refund.createdAt) });
    if (["succeeded", "funding_pending"].includes(refund.status)
      && !receipts.has(JSON.stringify(["online_refund", refund.id]))) {
      gaps.push("refund_funding_missing");
      missingFunding.add(payment.instrument);
    }
  }
  for (const receipt of facts.offlineRegistrations) if (receipt.status === "pending") pending.push({ kind: "offline_registration",
    id: receipt.id, originalPaymentId: null, amount: receipt.amount, currency,
    status: receipt.status, recordedAt: receipt.registeredAt });
  const incomplete = (instrument: Projection["instrument"]) => events.some(row => row.instrument === instrument && row.action !== "fail" && row.gaps.length)
    || missingFunding.has(instrument);
  const losses: InsuranceClaimCustomerFunds["losses"] = items.map(item => ({
    source: { inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex }, inspectionRevision: item.revision,
    assessed: item.assessed, customerCharge: item.chargeNet, charges: structuredClone(item.charges),
    adjustments: structuredClone(item.adjustments), response: structuredClone(item.response),
    // 原免赔已沿首次裁定核定。后续申诉减费不再算成免赔额度。
    waiverReduction: item.interests.find(interest => interest.kind === "liability_reduction")?.amount ?? null,
    gaps: [...item.gaps] }));
  const result = { orderId, caseId, currency, amountScope: "order" as const, losses, events, pending,
    source: facts.source, consistency: facts.consistency, coverage: facts.coverage,
    rental: facts.rentalCash.coverage === "available" && !incomplete("rental") ? { collected: facts.rentalCash.collected,
      refunded: facts.rentalCash.refunded, netReceived: facts.rentalCash.netReceived } : null,
    deposit: facts.deposit.coverage === "available" && !incomplete("deposit") ? { collected: facts.deposit.collected,
      captured: facts.deposit.captured, refunded: facts.deposit.refunded, balance: facts.deposit.balance } : null,
    preauthorization: facts.preauthorization.coverage === "available" && !incomplete("preauthorization")
      ? { frozen: facts.preauthorization.frozen, captured: facts.preauthorization.captured,
        released: facts.preauthorization.released, balance: facts.preauthorization.balance } : null,
    gaps: unique([...gaps, ...events.flatMap(row => row.gaps)]) };
  if (requestFingerprint([getRentalHumanRequestIdentity(), getRequestLocationIds()]) !== binding)
    throw new ForbiddenException("案件资金读取期间身份或地点范围已变化");
  // 可核摘要采用原修订及原时间，查询观察时钟不参与原件版本。
  const sourceVersion = requestFingerprint([scope, facts.sourceOrderUpdatedAt, result,
    facts.offlineRegistrations, dispositions.map(row => [row.id, row.action, row.fundingEventId, row.sourceEventId,
      row.amount, row.idempotencyKey, row.paymentMethod, row.hasEvidence, instant(row.createdAt)]),
    payments.map(row => [row.id, row.status, row.instrument, row.provider, row.method, row.currency, amount(row.amount),
      row.externalTransactionId, row.paidAt && instant(row.paidAt), instant(row.updatedAt)]),
    refunds.map(row => [row.id, row.paymentIntentId, row.revision, row.status, row.provider, row.method, row.currency,
      amount(row.amount), row.externalRefundId, row.succeededAt && instant(row.succeededAt), row.fundedAt && instant(row.fundedAt),
      instant(row.updatedAt)])]);
  return { customer: { ...result, sourceVersion }, sourceOrderUpdatedAt: facts.sourceOrderUpdatedAt };
}
