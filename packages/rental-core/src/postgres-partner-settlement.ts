/** 只从 ALC 原分摊和已核实物取数。结算确认追加本次差额，不重算客户账、已付凭证或前次确认。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { randomUUID } from "node:crypto";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import type { accountingSources } from "./postgres-asset-accounting-sources";
import { accountingGapCodes } from "./asset-accounting-gaps";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { businessDayIndex, isValidTimeZone } from "./business-day";
import { cumulativeCents } from "./acquisition-cost-basis";
import { assertAssetPaymentReferenceAvailable } from "./postgres-asset-exit-storage";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { partnerPaymentAllocations, paymentState } from "./partner-payments";
import type { PartnerHandover, PartnerInput, PartnerPreview, PartnerReceipt, PartnerSettlementLine } from "./partner-assets";
import { invalidPartner, partnerConflict, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";

type Facts = Awaited<ReturnType<typeof accountingSources>>;
type Sources = PartnerSettlementLine["sources"];
type SettlementInput = PartnerInput<"reconcile" | "submit" | "dispute" | "resolve" | "confirm" | "pay" | "reverse_payment">;
type Period = { zone: string; month: string; start: number; end: number; observedAt: string };
const day = (time: number, zone: string) => businessDayIndex(new Date(time).toISOString(), zone);
const targetKey = ({ target }: Pick<PartnerReceipt, "target">) => JSON.stringify([target.kind, target.id]);

/** 协议明确按实际占有的营业日计费。提前交回只按各原交接的数量减免，半开区间在零点结束不多计一天。 */
function fixedCost(record: PartnerRecord, receipt: PartnerReceipt, period: Period, sources: Sources, gaps: Set<string>,
  handovers: readonly PartnerHandover[]) {
  const { fee } = record.terms;
  if (fee.mode !== "fixed") throw invalidPartner();
  const from = Math.max(Date.parse(record.startAt), Date.parse(receipt.receivedAt), period.start);
  const until = Math.min(Date.parse(record.endAt), period.end);
  if (from >= until) return;
  if (!receipt.acceptedAt) gaps.add("inspection_pending");
  const charge = (quantity: number, through: number, key: string) => {
    const end = Math.min(until, through);
    if (!quantity || from >= end) return;
    const days = day(end - 1, period.zone) - day(from, period.zone) + 1;
    const cents = Math.round(fee.dailyUnitFee * 100) * quantity * days;
    if (!Number.isSafeInteger(cents) || days <= 0) throw new ConflictException("租入期间或日费金额超出可核范围");
    sources.push({ kind: "fixed", sourceId: receipt.id, key, revision: String(record.termsRevision), amount: cents / 100,
      occurredAt: new Date(from).toISOString(), recordedAt: receipt.recordedAt });
  };
  let units = receipt.quantity;
  if (fee.earlyReturnRelief) for (const returned of handovers) {
    if (Date.parse(returned.handedOverAt) >= until) continue;
    if (returned.awaitingAcknowledgement || returned.type !== "return_to_owner") gaps.add("handover_pending");
    units -= returned.quantity;
    charge(returned.quantity, Date.parse(returned.handedOverAt), returned.exitId);
  }
  charge(units, until, receipt.id);
}

/** 原订单与冻结报价均明确不计税才可直接取券后租金。价内税尚无逐笔实收税拆分时，本行留待核。 */
async function untaxedOrders(tx: RentalCoreFactTransaction, actor: PartnerActor, ids: Set<string>, currency: string) {
  if (!ids.size) return new Set<string>();
  const rows = await tx.$queryRaw<{ id: string }[]>(sql`SELECT o.id FROM rental_orders o JOIN rental_quotes q
    ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId" AND q.id=o."quoteId"
    WHERE o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
      AND o.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...ids])} AS JSONB)))
      AND o.currency=${currency} AND q.currency=o.currency AND o."taxRate"=0 AND q."taxRate"=0 AND o."taxAmount"=0 AND q."taxAmount"=0
      AND NOT o."legacyDepositUnverified" AND NOT q."legacyDepositUnverified"
      AND o."ruleSnapshot"->'tax'=q."ruleSnapshot"->'tax' AND q."ruleSnapshot"->'tax' @> '{"inclusive":true,"rate":0}'::jsonb`);
  return new Set(rows.map(row => row.id));
}

function settlementLine(record: PartnerRecord, receipt: PartnerReceipt, facts: Facts | undefined, period: Period,
  untaxed: ReadonlySet<string>, handovers: readonly PartnerHandover[]): PartnerSettlementLine {
  const { fee } = record.terms;
  const { start, end, month, observedAt } = period;
  const sources: Sources = [], gaps = new Set<string>();
  const lifetimeStart = Math.max(Date.parse(receipt.receivedAt), Date.parse(record.startAt));
  const lifetimeEnd = Math.min(Date.parse(record.endAt), facts?.exitedAt ? Date.parse(facts.exitedAt) : Infinity);
  if (!facts && (fee.mode !== "fixed" || fee.deduction !== "none")) throw invalidPartner();
  if (facts && (facts.currency !== record.terms.currency || facts.owner !== "external" || facts.quantity !== receipt.quantity
    || facts.itemGroupId !== record.itemGroupId || facts.locationId !== record.locationId || facts.restructuredAt)) gaps.add("source_changed");
  for (const code of facts ? accountingGapCodes(facts, start, end, observedAt) : []) {
    if (fee.mode === "share" && (code.startsWith("cash_") || ["line_unconfirmed", "period_unverified", "original_conflict",
      "original_missing", "fee_unlinked", "lot_order_unlinked", "lot_history_pending"].includes(code))) gaps.add(code);
    if (fee.deduction !== "none" && ["work_cost_pending", "lot_work_unlinked"].includes(code)) gaps.add(code);
  }
  if (fee.mode === "fixed") fixedCost(record, receipt, period, sources, gaps, handovers);
  const periods = new Map(facts?.rentPeriods.map(row => [JSON.stringify([row.orderId, row.key]), row]));
  for (const row of facts?.entries ?? []) {
    if (row.month !== month || Date.parse(row.occurredAt) >= end) continue;
    const { sourceId, key, revision, amount, occurredAt, recordedAt } = row;
    if (row.source === "work_order" && row.metric === "expense" && fee.deduction !== "none") {
      const cost = facts?.costs.find(item => item.kind === "work_order" && item.id === sourceId && item.classification === "expense");
      if (!cost) throw invalidPartner();
      if (Date.parse(cost.serviceTo) < lifetimeStart || Date.parse(cost.serviceFrom) >= lifetimeEnd) continue;
      if (Date.parse(cost.serviceFrom) < lifetimeStart || Date.parse(cost.serviceTo) > lifetimeEnd) gaps.add("deduction_period_unverified");
      else sources.push({ kind: "work_order", sourceId, key, revision, amount, occurredAt, recordedAt });
    }
    if (fee.mode !== "share" || row.source !== "order"
      || row.metric !== "received" && row.metric !== "refunded" && row.metric !== "voided") continue;
    // 只解开 orderEntries 生成的内部来源键。预收、迟到到账与退款按资金发生月列明，归属按原服务段。
    const [line] = JSON.parse(row.key) as string[];
    const service = periods.get(JSON.stringify([sourceId, line]));
    if (!service || !receipt.acceptedAt || !(Date.parse(service.from) < Date.parse(service.until))) {
      gaps.add("rent_period_unverified");
      continue;
    }
    if (Date.parse(service.until) <= lifetimeStart || Date.parse(service.from) >= lifetimeEnd) continue;
    if (Date.parse(service.from) < lifetimeStart || Date.parse(service.until) > lifetimeEnd) gaps.add("rent_period_unverified");
    if (!untaxed.has(sourceId)) gaps.add("tax_unassigned");
    sources.push({ kind: row.metric, sourceId, key, revision, amount, occurredAt, recordedAt });
  }
  sources.sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.key.localeCompare(b.key) || a.kind.localeCompare(b.kind));
  const revenue = sources.filter(row => row.kind !== "work_order");
  if (fee.mode === "share" && !revenue.length && facts?.entries.some(row => row.source === "order" && row.metric === "rent"
    && row.month === month && row.amount > 0)) gaps.add("cash_unverified");
  const base = gaps.size || !revenue.length ? null : sumMoney(revenue.map(row =>
    row.kind === "refunded" || row.kind === "voided" ? -row.amount : row.amount));
  const deductions = sumMoney(sources.filter(row => row.kind === "work_order").map(row => row.amount));
  let payable: number | null = null;
  if (base !== null) {
    const value = fee.deduction === "basis" ? sumMoney([base, -deductions]) : base;
    const share = fee.mode === "fixed" ? value : Math.sign(value) * cumulativeCents(Math.round(Math.abs(value) * 100), fee.rateBps, 10000) / 100;
    payable = fee.deduction === "payable" ? sumMoney([share, -deductions]) : share;
  }
  const previouslyConfirmed = sumMoney(record.settlements.filter(row => row.month === month && row.status === "confirmed")
    .flatMap(row => row.lines.filter(line => line.confirmed && line.receiptId === receipt.id).map(line => {
      if (line.difference === null) throw invalidPartner();
      return line.difference;
    })));
  if (payable === null && (previouslyConfirmed || deductions)) gaps.add("basis_missing");
  return { receiptId: receipt.id, target: receipt.target, quantity: receipt.quantity, sources, base,
    deductions: fee.deduction === "none" ? null : deductions, payable, previouslyConfirmed,
    difference: payable === null ? null : sumMoney([payable, -previouslyConfirmed]), gaps: [...gaps].sort() };
}

/** 当期可核事实与历史付款按原件读权逐次复验。只拿原单分摊，不消费含合作扣项的经营贡献。 */
export async function partnerBases<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, record: PartnerRecord, at: Date) {
  if (!actor.seeSettlement) throw new ForbiddenException("合作对账需财务读取权限");
  const all = new Map<string, Facts>();
  // 纯日租费只用已核的原接收、实际交接和营业日。没有下游订单甚至没有下游成交权限也能对账。
  if (record.terms.fee.mode === "fixed" && record.terms.fee.deduction === "none") {
    const settings = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone
      FROM rental_tenant_business_settings WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}`);
    if (settings.length !== 1 || !isValidTimeZone(settings[0].zone)) throw new ConflictException("合作结算缺少有效营业时区");
    if (record.settlements.some(bill => bill.zone !== settings[0].zone || bill.lines.some(line => line.sources.some(row => row.kind !== "fixed"))))
      throw new ConflictException("原固定费时区或结算模式已变化");
    return { all, zone: settings[0].zone };
  }
  if (!actor.has("rental-os:order:view")) throw new ForbiddenException("合作分摊需要原交易读取权限");
  let zone = "";
  for (const kind of ["asset", "lot"] as const) {
    const ids = record.receipts.filter(receipt => receipt.target.kind === kind).map(receipt => receipt.target.id);
    for (let index = 0; index < ids.length; index += 100) {
      const batch = await accounting.operatingBasis(tx, actor.tenantId, kind, ids.slice(index, index + 100), at.toISOString());
      for (const [id, source] of batch) {
        if (source.scope.workspaceId !== actor.workspaceId || source.scope.actor !== actor.userId || zone && source.scope.zone !== zone)
          throw invalidPartner();
        zone = source.scope.zone;
        all.set(JSON.stringify([kind, id]), source.facts);
      }
    }
  }
  if (record.receipts.length !== all.size) throw invalidPartner();
  // 撤权、原件移除或门店变化不能经旧结算快照绕过。
  for (const settlement of record.settlements) for (const line of settlement.lines) {
    const facts = all.get(targetKey(line));
    if (!facts || line.sources.some(row => row.kind !== "fixed" && !facts.sourceLocations.some(ref =>
      ref.sourceId === row.sourceId && ref.source === (row.kind === "work_order" ? "work_order" : "order"))))
      throw new ForbiddenException("原结算来源已不在当前可见范围");
  }
  return { zone, all };
}

export async function partnerPreview<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, record: PartnerRecord, month: string, now: Date, handovers: readonly PartnerHandover[]): Promise<PartnerPreview> {
  if (!record.activatedAt || !record.receipts.length) throw new ConflictException("合作协议尚无实际接收依据");
  const { all, zone } = await partnerBases(tx, accounting, actor, record, now);
  const start = Date.parse(periodInstant(month, zone));
  const end = Math.min(now.getTime() + 1, Date.parse(periodInstant(addAccountingMonths(month, 1), zone)));
  if (!(start < end)) throw new ConflictException("结算月份尚未开始");
  const ids = new Set<string>();
  if (record.terms.fee.mode === "share") for (const facts of all.values()) for (const row of facts.entries)
    if (row.month === month && row.source === "order") ids.add(row.sourceId);
  const currency = record.terms.currency;
  const untaxed = await untaxedOrders(tx, actor, ids, currency);
  const period = { zone, month, start, end, observedAt: now.toISOString() };
  const exits = new Map<string, PartnerHandover[]>();
  for (const exit of handovers) {
    const rows = exits.get(exit.receiptId) ?? [];
    rows.push(exit);
    exits.set(exit.receiptId, rows);
  }
  const lines = record.receipts.map(receipt => settlementLine(record, receipt, all.get(targetKey(receipt)), period, untaxed,
    exits.get(receipt.id) ?? []))
    .filter(line => line.sources.length || line.gaps.length || line.previouslyConfirmed);
  const difference = !lines.length || lines.some(line => line.difference === null) ? null : sumMoney(lines.map(row => row.difference!));
  const result = { month, currency, zone, termsRevision: record.termsRevision, lines, difference };
  const previewToken = requestFingerprint({ id: record.id, termsRevision: record.termsRevision, result,
    revisions: [...all].map(([id, facts]) => [id, facts.revisions.filter(version => version !== facts.partnerCosts?.version)]) });
  return { ...result, previewToken };
}

export async function partnerSettle<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, record: PartnerRecord, input: SettlementInput, eventId: string, now: Date, handovers: readonly PartnerHandover[]) {
  if (input.action === "reconcile") {
    const preview = await partnerPreview(tx, accounting, actor, record, input.month, now, handovers);
    if (preview.previewToken !== input.previewToken || !preview.lines.length) throw partnerConflict();
    const old = record.settlements.filter(row => row.month === input.month && row.status !== "superseded");
    if (old.some(row => row.lines.some(line => line.disputed))) throw new ConflictException("请先沿原结算行解决争议");
    if (old.some(row => row.status === "confirmed") && preview.lines.every(line => line.difference === 0))
      throw new ConflictException("该月已确认，当前没有新的合作款差额");
    for (const row of old) if (row.status !== "confirmed") row.status = "superseded";
    record.settlements.push({ ...preview, id: eventId, status: "reconciling", confirmedAt: null, accountRevision: null,
      lines: preview.lines.map(row => ({ ...row, id: randomUUID(), disputed: false, confirmed: false })),
      payments: [], paymentStatus: null, paid: null, outstanding: null });
    return;
  }
  const bill = record.settlements.find(row => row.id === input.settlementId);
  if (!bill || bill.status === "superseded") throw new NotFoundException("未找到可办理的原结算单");
  if (input.action === "confirm" || input.action === "submit") {
    if (bill.status !== (input.action === "submit" ? "reconciling" : "submitted")) throw partnerConflict();
    const preview = await partnerPreview(tx, accounting, actor, record, bill.month, now, handovers);
    if (preview.previewToken !== bill.previewToken) throw new ConflictException("原费用、退款或资产依据已变化，请重新对账");
    if (input.action === "submit") { bill.status = "submitted"; return; }
    const account = record.accounts.at(-1);
    const eligible = bill.lines.filter(line => !line.disputed && line.difference !== null && !line.gaps.length);
    if (!eligible.length || eligible.length !== bill.lines.length && (!record.terms.splitDisputed || bill.lines.some(line => line.gaps.length)))
      throw new ConflictException("尚有未归集来源或未解争议，当前协议不能确认这些行");
    const total = sumMoney(eligible.map(line => line.difference!));
    for (const line of eligible) line.confirmed = true;
    bill.status = "confirmed";
    bill.confirmedAt = now.toISOString();
    bill.accountRevision = account?.revision ?? null;
    bill.difference = total;
    bill.outstanding = total;
    bill.paymentStatus = paymentState(total, null);
    return;
  }
  await partnerBases(tx, accounting, actor, record, now);
  if (input.action === "dispute" || input.action === "resolve") {
    const line = bill.lines.find(row => row.id === input.lineId);
    if (!line || line.disputed === (input.action === "dispute")) throw partnerConflict();
    line.disputed = input.action === "dispute";
    return;
  }
  if (!bill.confirmedAt || bill.status !== "confirmed" || bill.difference === null || bill.outstanding === null
    || input.currency !== bill.currency || Date.parse(input.occurredAt) > now.getTime()
    || Date.parse(input.occurredAt) < Date.parse(bill.confirmedAt)) throw partnerConflict();
  // 确认应付独立于实付。未指定账户的原单在首次核款时绑定，之后只沿原账户办理。
  const account = bill.accountRevision === null ? record.accounts.at(-1) : record.accounts.find(row => row.revision === bill.accountRevision);
  if (!account || Date.parse(account.verifiedAt) > Date.parse(input.occurredAt))
    throw new ConflictException("须提供付款发生前已核验的收款主体与账户");
  const allocations = partnerPaymentAllocations(bill, input);
  let paymentId: string | null = null, channel: string;
  if (input.action === "pay") {
    if (input.accountRevision !== account.revision || input.beneficiary !== account.beneficiary
      || !record.terms.splitDisputed && bill.lines.some(line => line.disputed) || bill.difference <= 0)
      throw new ConflictException("请核对原确认账户、应付差额与冻结争议行");
    channel = input.channel;
  } else {
    const prior = bill.payments.find(row => row.id === input.paymentId && row.action === "pay");
    if (!prior || prior.accountRevision !== account.revision || prior.beneficiary !== account.beneficiary) throw invalidPartner();
    paymentId = prior.id;
    channel = prior.channel;
  }
  await assertAssetPaymentReferenceAvailable(tx, actor.tenantId, actor.workspaceId, input.reference);
  bill.accountRevision = account.revision;
  bill.payments.push({ id: eventId, action: input.action, paymentId, allocations, amount: input.amount, currency: input.currency,
    reference: input.reference, occurredAt: new Date(input.occurredAt).toISOString(), recordedAt: now.toISOString(),
    beneficiary: account.beneficiary, channel, accountRevision: account.revision, evidenceReference: input.evidenceReference });
  bill.paid = sumMoney(bill.payments.map(row => row.action === "pay" ? row.amount : -row.amount));
  bill.outstanding = sumMoney([bill.difference, -bill.paid]);
  bill.paymentStatus = paymentState(bill.difference, bill.paid);
}
