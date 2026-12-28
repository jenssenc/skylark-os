/** 原票据义务按已核依据减真实蓝票加红票；申请占用仍是未完成义务，未知依据不记零。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../../contracts";
import { InvoiceAllocationSchema, InvoiceBasisSchema, InvoiceBookSchema, InvoiceEventSchema, unresolvedInvoiceEvents, InvoiceObservationSchema, InvoiceRequestSchema } from "../../invoices/contracts";
import { amountFields, invoiceHeld, invoiceQuota } from "../../invoices/ledger";
import { readInvoiceChargeIn, readInvoiceChargesIn } from "../../invoices/read-authority";
import { readInvoiceDisputeQuotaIn } from "../../invoices/quota-read";
import type { BusinessReference, CloseoutDetails } from "../contracts";
import { ChargeSchema } from "../contracts";
import { assertClaimChargeIdentity, readClaimInvoiceReview } from "../claim-finance/authority";
import { chargeAmounts, moneyCents, settlementConflict, signedMoney } from "../ledger";
import type { CloseoutDetailsContext, CloseoutDetailsOptions } from "./ports";
import { byId } from "./transport";

export async function invoiceDetailsIn<Native extends object>(context: CloseoutDetailsContext, enterpriseId: string,
  business: BusinessReference, options: CloseoutDetailsOptions<Native>) {
  const runner = options.invoiceRunner;
  const invoiceObligations: CloseoutDetails["invoiceObligations"] = [], facts: unknown[] = [], corrections: unknown[] = [];
  const claimInvoices: NonNullable<CloseoutDetails["claimInvoices"]> = [];
  const current = await (async () => {
    try {
      const scoped = await runner.context(context.store, context.access, enterpriseId);
      await runner.authorize(scoped, "invoices:read");
      return scoped;
    } catch (error) {
      if (!(error instanceof MultimodalError) || error.code !== "denied") throw error;
      return undefined;
    }
  })();
  if (!current) return { invoiceObligations, facts, reasons: ["当前岗位无票据读取权限，结单未列票据明细，义务状态沿原财务来源"], correctionVersion: undefined, claimInvoices: undefined };
  const charges = byId(ChargeSchema.array().parse(await context.store.settlements.businessCharges(enterpriseId, business)));
  const reasons = new Set<string>();
  for (const charge of charges) {
    if (charge.tenantId !== context.access.tenantId || charge.enterpriseId !== enterpriseId
      || charge.business.kind !== business.kind || charge.business.id !== business.id) settlementConflict("票据结单范围混入其他原费用");
    if (charge.state === "void") continue;
    // 原理赔参加者已复核原债务。财务适用性单列，不把赔付当采购或把追偿当销售。
    const claim = assertClaimChargeIdentity(charge);
    if (claim) {
      if (charge.state !== "confirmed") continue;
      const adjustments = byId(await context.store.settlements.adjustments(enterpriseId, charge.id));
      if (adjustments.some(row => row.tenantId !== charge.tenantId || row.enterpriseId !== enterpriseId || row.chargeId !== charge.id))
        return settlementConflict("理赔票据核对混入其他费用的调整");
      const amounts = chargeAmounts(charge, adjustments), review = await readClaimInvoiceReview(context.store, charge);
      if (review && requestFingerprint(review.amounts) !== requestFingerprint(amounts))
        return settlementConflict("本次理赔票据判据与原费用价税不一致");
      claimInvoices.push({ chargeId: charge.id, chargeRevision: charge.revision, claimId: claim.claimId, claimRevision: claim.claimRevision,
        direction: claim.direction, amounts, review });
      if (review?.applicability === "required") reasons.add("理赔仍有独立票据义务，须另核原凭据及办理结果");
      continue;
    }
    const read = await readInvoiceChargeIn(current, runner.sources, charge.id);
    if (requestFingerprint(read) !== requestFingerprint(charge)) settlementConflict("票据结单原费用在读取中变化");
    const original = await runner.facts(current, charge.id), allocations = byId(InvoiceAllocationSchema.array().parse(original.allocations)),
      requests = byId(InvoiceRequestSchema.array().parse(original.requests)), books = byId(InvoiceBookSchema.array().parse(original.books)),
      observations = byId(InvoiceObservationSchema.array().parse(original.observations));
    for (const values of [allocations, requests, books, observations]) for (const value of values)
      if (value.tenantId !== context.access.tenantId || value.enterpriseId !== enterpriseId) settlementConflict("原票据义务越出本企业");
    for (const value of allocations) {
      if (value.chargeId !== charge.id || value.basis.business.kind !== business.kind || value.basis.business.id !== business.id)
        settlementConflict("原票据分配不属于本费用及合同");
    }
    for (const value of requests) await readInvoiceChargesIn(current, runner.sources,
      { affectedChargeIds: value.lines.map(line => line.chargeId), direction: "outgoing", counterpartyId: value.counterpartyId });
    for (const value of books) await readInvoiceChargesIn(current, runner.sources, value);
    for (const value of observations) await readInvoiceChargesIn(current, runner.sources, value.registration);
    if (business.kind === "service") {
      // 正常开蓝票、交付、下载只改变报告。红票、作废和原票更正须保留到财务复核，即使金额已经恢复。
      const corrected = books.filter(row => row.state === "voided" || row.state === "corrected" || row.activeTranscriptionId)
        .map(row => [row.id, row.documentId, row.state, row.activeMatchId, row.activeTranscriptionId]);
      corrections.push({ chargeId: charge.id, corrected, red: allocations.filter(row => row.colour === "red"), observations });
    }
    // 匹配只证明账簿归属。销项票交付须另查原票事件，下载和申请均不能替代。
    const delivery = [], allocatedBooks = new Set(allocations.map(item => item.bookId));
    for (const item of allocations) {
      const book = books.find(row => row.id === item.bookId);
      if (!book || book.state !== "matched" || book.activeMatchId !== item.matchId || book.documentId !== item.documentId
        || book.direction !== (charge.direction === "receivable" ? "outgoing" : "incoming") || book.counterpartyId !== charge.counterpartyId || !book.affectedChargeIds.includes(charge.id))
        settlementConflict("原票分配与本行有效账簿不一致");
    }
    let undelivered = 0;
    for (const book of books) {
      if (book.direction !== "outgoing" || !allocatedBooks.has(book.id)) continue;
      const events = byId(InvoiceEventSchema.array().parse(await current.store.invoices.events(enterpriseId, book.id))).filter(event => event.kind === "delivery");
      if (events.some(event => event.tenantId !== context.access.tenantId || event.enterpriseId !== enterpriseId || event.bookId !== book.id
        || event.documentId !== book.documentId)) settlementConflict("交付事件与原销项账簿不一致");
      if (unresolvedInvoiceEvents({ book, events }).length || !events.some(event => event.outcome === "confirmed")) undelivered++;
      delivery.push(...events);
    }
    const invoiceFacts = { charge, allocations, requests, books, observations, ...(delivery.length ? { delivery } : {}) };
    const adjustments = charge.state === "confirmed" ? byId(await context.store.settlements.adjustments(enterpriseId, charge.id)) : [];
    const amounts = charge.state === "confirmed" ? chargeAmounts(charge, adjustments) : undefined;
    const zero = amounts && amountFields.every(field => moneyCents(amounts[field]) === 0n);
    const direction = charge.direction === "receivable" ? "outgoing" : "incoming";
    let raw, basisIssue: string | null = null;
    try { raw = amounts && !zero ? await runner.sources.basis?.(context.store, context.access, enterpriseId, charge.id) : undefined; }
    catch (error) {
      // 费用调整后旧核准依据会明确失效；阶段报告保留待核，不拿旧额度或零替代，也不吞当前撤权。
      if (!(error instanceof MultimodalError) || error.code !== "state_conflict") throw error;
      basisIssue = error.message;
    }
    if (!amounts || !raw && !zero) {
      invoiceObligations.push({ chargeId: charge.id, direction,
        remainingGross: null, state: charge.state === "confirmed" ? "basis_pending" : "charge_pending",
        evidence: charge.state === "confirmed" ? "原费用尚无当前核准开票依据，未结票据义务待核" : "原费用尚未确认有效，票据义务待核" });
      facts.push({ ...invoiceFacts, basis: null, basisIssue }); continue;
    }
    // 已确认原账为零时无新增票据价税，仍须核销项或进项原蓝红票、差异和未结申请。
    const basis = raw ? await runner.basis(current, charge.id) : null;
    if (raw && requestFingerprint(basis) !== requestFingerprint(InvoiceBasisSchema.parse(raw))) settlementConflict("结单开票依据在读取中变化");
    const originalQuota = invoiceQuota(basis ?? { chargeId: charge.id, eligible: amounts }, allocations, requests, books, observations);
    const quota = basis ? await readInvoiceDisputeQuotaIn(current, originalQuota, options.invoiceQuotaSources) : { ...originalQuota, dispute: null };
    const remaining = (field: typeof amountFields[number]) => moneyCents(quota.eligible[field]) - moneyCents(quota.blue[field]) + moneyCents(quota.red[field]);
    const pending = requests.some(value => invoiceHeld(value) && value.lines.some(line => line.chargeId === charge.id));
    const disputed = quota.dispute && (quota.dispute.resolutionPending || moneyCents(quota.dispute.disputedGross) > 0n);
    const partial = amountFields.some(field => quota.eligible[field] !== amounts[field]);
    const excess = amountFields.some(field => remaining(field) < 0n);
    invoiceObligations.push({ chargeId: charge.id, direction, remainingGross: signedMoney(remaining("gross")),
      state: excess ? "red_required" : quota.frozen ? "difference_pending" : pending ? "request_pending"
        : disputed ? "dispute_pending" : partial ? "basis_partial" : amountFields.some(field => remaining(field) > 0n) ? "outstanding" : undelivered ? "delivery_pending" : "balanced",
      evidence: `${basis ? `费用含税${amounts.gross}，核准范围${quota.eligible.gross}` : "原费用确认后的价税为零"}；真实蓝票${quota.blue.gross}、红票${quota.red.gross}；未结未税${signedMoney(remaining("net"))}、税额${signedMoney(remaining("tax"))}、含税${signedMoney(remaining("gross"))}；申请占用${quota.reserved.gross}不抵消未结义务。${partial ? "核准范围尚未覆盖全部费用。" : ""}${undelivered ? `另有${undelivered}张销项票未核实交付。` : ""}${quota.reasons.join("；")}` });
    facts.push({ ...invoiceFacts, basis, adjustments, quota });
  }
  await runner.authorize(await runner.context(context.store, context.access, enterpriseId), "invoices:read");
  return { invoiceObligations, facts, reasons: [...reasons], ...(claimInvoices.length ? { claimInvoices } : {}),
    correctionVersion: business.kind === "service" ? requestFingerprint(corrections) : undefined };
}
