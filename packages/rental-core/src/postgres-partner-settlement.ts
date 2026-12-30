/** 只从 ALC 原分摊和已核实物取数。结算确认追加本次差额，不重算客户账、已付凭证或前次确认。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalRuleConfig } from "./contracts";
import { categoryAdoptionRuleStructureErrors } from "./category-adoption-rule-structure";
import { effectiveTaxRule } from "./rule-defaults";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import type { accountingSources } from "./postgres-asset-accounting-sources";
import { accountingGapCodes } from "./asset-accounting-gaps";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { businessDayIndex, isValidTimeZone } from "./business-day";
import { partnerLineAmounts } from "./partner-settlement-amounts";
import { assertAssetPaymentReferenceAvailable } from "./postgres-asset-exit-storage";
import { requestFingerprint } from "./postgres-idempotency";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { sumMoney } from "./money";
import { partnerPaymentAllocations, partnerPaymentPosition, paymentState } from "./partner-payments";
import type { PartnerHandover, PartnerInput, PartnerPreview, PartnerReceipt, PartnerSettlementLine } from "./partner-assets";
import { invalidPartner, partnerConflict, partnerReturnLocation, type partnerHistory, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";

type Facts = Awaited<ReturnType<typeof accountingSources>>;
type Sources = PartnerSettlementLine["sources"];
type SettlementInput = PartnerInput<"reconcile" | "submit" | "dispute" | "resolve" | "confirm" | "pay" | "reverse_payment">;
type History = Awaited<ReturnType<typeof partnerHistory>>;
type Period = { zone: string; month: string; start: number; end: number; observedAt: string;
  confirmed: History["confirmed"]; signatures: Map<string, { recordedAt: string; revision: number }>;
  accepted: History["accepted"]; breaks: Array<{ start: number; end: number }>; terminatedAt: number };
const day = (time: number, zone: string) => businessDayIndex(new Date(time).toISOString(), zone);
const targetKey = ({ target }: Pick<PartnerReceipt, "target">) => JSON.stringify([target.kind, target.id]);

/** 续签只延长有效期，过期后的空档没有授权原件。已有期间沿当时的有效区间复核。 */
function agreementBreaks(versions: History["versions"]) {
  const breaks: Period["breaks"] = [];
  for (let index = 1; index < versions.length; index++) {
    const start = Date.parse(versions[index - 1].terms.endAt), end = Date.parse(versions[index].recordedAt);
    if (start < end) breaks.push({ start, end });
  }
  return breaks;
}
const uncovered = (period: Period, from: number, until: number) =>
  period.breaks.some(gap => from < gap.end && gap.start < until);

/** 协议明确按实际占有的营业日计费。提前交回只按各原交接的数量减免，半开区间在零点结束不多计一天。 */
function fixedCost(record: PartnerRecord, receipt: PartnerReceipt, period: Period, sources: Sources, gaps: Set<string>,
  handovers: readonly PartnerHandover[]) {
  const { fee } = record.terms;
  if (fee.mode !== "fixed") throw invalidPartner();
  const from = Math.max(Date.parse(record.startAt), Date.parse(receipt.receivedAt), period.start);
  const until = Math.min(Date.parse(record.endAt), period.end, period.terminatedAt);
  const prior = period.confirmed.get(receipt.id)?.byMonth.get(period.month);
  if (from >= until && !prior) return;
  const charge = (quantity: number, returned?: PartnerHandover) => {
    const end = returned ? Math.min(until, Date.parse(returned.handedOverAt)) : until;
    // 月初前已签退的份额不再计费或待验。首次确认后才补签的早退保留零天依据，供历次调整复核。
    const signature = returned && period.signatures.get(returned.exitId);
    if (!quantity || from >= end && !(prior && signature && signature.revision > prior.firstConfirmedRevision)) return;
    if (!receipt.acceptedAt) gaps.add("inspection_pending");
    if (from < end && uncovered(period, from, end)) { gaps.add("basis_missing"); return; }
    const days = from >= end ? 0 : day(end - 1, period.zone) - day(from, period.zone) + 1;
    const cents = Math.round(fee.dailyUnitFee * 100) * quantity * days;
    if (!Number.isSafeInteger(cents) || days < 0) throw new ConflictException("租入期间或日费金额超出可核范围");
    sources.push({ kind: "fixed", sourceId: receipt.id, key: returned?.exitId ?? receipt.id,
      revision: String(record.termsRevision), amount: cents / 100, occurredAt: new Date(from).toISOString(),
      recordedAt: signature?.recordedAt ?? returned?.recordedAt ?? receipt.recordedAt,
      fixed: { quantity, days, dailyUnitFee: fee.dailyUnitFee, exitId: returned?.exitId ?? null, exitRevision: returned?.exitRevision ?? null } });
  };
  let units = receipt.quantity;
  if (fee.earlyReturnRelief) for (const returned of handovers) {
    if (Date.parse(returned.handedOverAt) >= Math.min(period.end, Date.parse(record.endAt))) continue;
    if (returned.awaitingAcknowledgement || returned.type !== "return_to_owner") gaps.add("handover_pending");
    units -= returned.quantity;
    charge(returned.quantity, returned);
  }
  charge(units);
}

/** 报价和订单的原税率、税额及冻结规则必须相符。只有完整原规则整组缺省税项时才沿用计价域的缺省口径。 */
async function untaxedOrders(tx: RentalCoreFactTransaction, actor: PartnerActor, ids: Set<string>, currency: string) {
  const verified = new Set<string>();
  if (!ids.size) return verified;
  const rows = await tx.$queryRaw<{ ids: string[]; rule: RentalRuleConfig }[]>(sql`
    SELECT array_agg(o.id) AS ids, q."ruleSnapshot" AS rule FROM rental_orders o JOIN rental_quotes q
    ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId" AND q.id=o."quoteId"
    WHERE o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
      AND o.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...ids])} AS JSONB)))
      AND o.currency=${currency} AND q.currency=o.currency AND o."taxRate"=0 AND q."taxRate"=0 AND o."taxAmount"=0 AND q."taxAmount"=0
      AND NOT o."legacyDepositUnverified" AND NOT q."legacyDepositUnverified"
      AND o."ruleVersion"=q."ruleVersion" AND btrim(q."ruleVersion")<>''
      AND o."ruleSnapshot"=q."ruleSnapshot" AND jsonb_typeof(q."ruleSnapshot")='object'
    GROUP BY q."ruleSnapshot"`);
  for (const { rule, ids: matches } of rows) {
    if (rule.tax === null || rule.tax === undefined && categoryAdoptionRuleStructureErrors(rule).length) continue;
    const tax = effectiveTaxRule(rule);
    if (tax.inclusive === true && tax.rate === 0) for (const id of matches) verified.add(id);
  }
  return verified;
}

/** 只解开 orderEntries 冻结的内部键。原费用行、原资金和分配修订各自保留，不拿付款时间替代租期。 */
function cashReference({ sourceId, key }: { sourceId: string; key: string }) {
  const [line, cashEventId] = JSON.parse(key) as string[];
  if (!line || !cashEventId) throw invalidPartner();
  return { line: JSON.stringify([sourceId, line]), cashEventId };
}

/** 归属只沿原服务交集。先收后用、退场后到账和跨期退款仍按各自真实资金发生月核对。 */
function serviceScope(record: PartnerRecord, receipt: PartnerReceipt, facts: Facts | undefined, terminatedAt: number) {
  const start = Math.max(Date.parse(receipt.receivedAt), Date.parse(record.startAt));
  const end = Math.min(Date.parse(record.endAt), terminatedAt, facts?.exitedAt ? Date.parse(facts.exitedAt) : Infinity);
  const periods = new Map(facts?.rentPeriods.map(row => [JSON.stringify([row.orderId, row.key]), row]));
  const outside = (line: string) => {
    const slices = periods.get(line)?.slices;
    return !!slices?.length && slices.every(slice => Date.parse(slice.endAt) <= start || Date.parse(slice.startAt) >= end);
  };
  return { start, end, periods, outside };
}

/** 已确认后新增的实收、实退和企业原核销冲回不会自动改账。按接收、月份和原分配标记待核，
 * 同月多次确认只与最后一次的整月来源比较。这里不读取合作成本或任何客户身份字段。 */
export function pendingPartnerCash(record: PartnerRecord, receipt: PartnerReceipt, facts: Facts, cutoff: number,
  confirmed: ReadonlyMap<string, PartnerSettlementLine> | undefined, terminatedAt: number) {
  const pending = new Map<string, string | null>();
  if (record.terms.fee.mode !== "share" || Date.parse(receipt.recordedAt) > cutoff) return pending;
  const { outside } = serviceScope(record, receipt, facts, terminatedAt);
  const original = new Map<string, { month: string; source: Sources[number] }>();
  for (const [month, line] of confirmed ?? []) {
    for (const source of line.sources) {
      if (source.kind === "work_order") continue;
      const key = JSON.stringify([month, source.kind, source.sourceId, source.key]);
      if (original.has(key)) throw invalidPartner();
      original.set(key, { month, source });
    }
  }
  for (const row of facts.entries) {
    if (row.source !== "order" || row.metric !== "received" && row.metric !== "refunded" && row.metric !== "voided"
      || Date.parse(row.recordedAt) > cutoff || Date.parse(row.occurredAt) > cutoff || outside(cashReference(row).line)) continue;
    const key = JSON.stringify([row.month, row.metric, row.sourceId, row.key]);
    const before = original.get(key)?.source;
    original.delete(key);
    if (before && sameSource(before, row)) continue;
    const registered = Math.max(Date.parse(receipt.recordedAt), Date.parse(row.recordedAt));
    const prior = pending.get(row.month);
    if (!prior || Date.parse(prior) < registered) pending.set(row.month, new Date(registered).toISOString());
  }
  // 原归属已撤销但缺可证的更正登记时刻，保留原月份待核，不编造一条现金冲销。
  for (const { month } of original.values()) if (!pending.has(month)) pending.set(month, null);
  return pending;
}

/** 原费用与实际退款各有自己的时点。单件或批次已在 ALC 分好，按原单及费用行核累计，
 * 同一行的核减不能在下个月再次全额使用。原核销冲回沿原核销，不占用退款依据。 */
function rentEvidence(facts: Facts, period: Period, receiptId: string) {
  const received = new Set<string>(), refundBalance = new Map<string, number>();
  const cutoff = Date.parse(period.observedAt);
  const refunds = new Map<string, { line: string; actual: number; confirmed: number }>();
  const reserve = (month: string, line: string, amount: number, kind: "actual" | "confirmed") => {
    const key = JSON.stringify([month, line]);
    const row = refunds.get(key) ?? { line, actual: 0, confirmed: 0 };
    row[kind] = sumMoney([row[kind], amount]);
    refunds.set(key, row);
  };
  for (const row of facts.entries) {
    if (row.source !== "order" || !(Date.parse(row.recordedAt) <= cutoff)) continue;
    if (row.metric === "rent" && row.amount < 0) {
      // 提前归还核减仍指向原报价行。换货、续租负数有独立的现金目标，不能抵用其他费用行。
      const [kind, , quoteLine] = JSON.parse(row.key) as [string, string, number];
      const line = kind === "reduction" ? rentCashTargetKey({ quoteLine }) : row.key;
      const key = JSON.stringify([row.sourceId, line]);
      refundBalance.set(key, sumMoney([refundBalance.get(key) ?? 0, -row.amount]));
    } else if (row.metric === "received" || row.metric === "refunded") {
      const key = cashReference(row).line;
      if (row.metric === "received") received.add(key);
      else if (Date.parse(row.occurredAt) < period.end) reserve(row.month, key, row.amount, "actual");
    }
  }
  // 补办早月时保留后月已用的核减。其他月份改归属后，原结算未更正前不得重复占用这份额度。
  // 本月用新原件替换上版，各月仍在原账的同笔退款只占一次。
  for (const [month, line] of period.confirmed.get(receiptId)?.byMonth ?? []) {
    if (month === period.month) continue;
    for (const row of line.sources) if (row.kind === "refunded") reserve(month, cashReference(row).line, row.amount, "confirmed");
  }
  for (const { line, actual, confirmed } of refunds.values())
    refundBalance.set(line, sumMoney([refundBalance.get(line) ?? 0, -Math.max(actual, confirmed)]));
  return { received, refundBalance };
}

function settlementLine(record: PartnerRecord, receipt: PartnerReceipt, facts: Facts | undefined, period: Period,
  untaxed: ReadonlySet<string>, handovers: readonly PartnerHandover[]): PartnerSettlementLine {
  const { fee } = record.terms;
  const { start, end, month, observedAt } = period;
  const sources: Sources = [], gaps = new Set<string>();
  const { start: lifetimeStart, end: lifetimeEnd, periods, outside } = serviceScope(record, receipt, facts, period.terminatedAt);
  if (!facts && (fee.mode !== "fixed" || fee.deduction !== "none")) throw invalidPartner();
  if (facts && (facts.currency !== record.terms.currency || facts.owner !== "external" || facts.quantity !== receipt.quantity
    || facts.itemGroupId !== record.itemGroupId || facts.restructuredAt
    || !partnerReturnLocation(record.terms, facts.locationId))) gaps.add("source_changed");
  for (const code of facts ? accountingGapCodes(facts, start, end, observedAt) : []) {
    if (fee.mode === "share" && (code.startsWith("cash_") || ["line_unconfirmed", "period_unverified", "original_conflict",
      "original_missing", "fee_unlinked", "lot_order_unlinked", "lot_history_pending"].includes(code))) gaps.add(code);
    if (fee.deduction !== "none" && ["work_cost_pending", "lot_work_unlinked"].includes(code)) gaps.add(code);
  }
  if (fee.mode === "fixed") fixedCost(record, receipt, period, sources, gaps, handovers);
  const expenses = new Map(facts?.costs.filter(cost => cost.kind === "work_order" && cost.classification === "expense")
    .map(cost => [cost.id, cost]));
  const evidence = fee.mode === "share" && facts ? rentEvidence(facts, period, receipt.id) : null;
  const positiveRent = new Set<string>();
  for (const row of facts?.entries ?? []) {
    if (row.month !== month || Date.parse(row.occurredAt) >= end) continue;
    const { sourceId, key, revision, amount, occurredAt, recordedAt } = row;
    if (row.source === "work_order" && row.metric === "expense" && fee.deduction !== "none") {
      const cost = expenses.get(sourceId);
      if (!cost || String(cost.revision) !== revision) throw invalidPartner();
      const from = Date.parse(cost.serviceFrom), until = Date.parse(cost.serviceTo);
      // 区间截止落在接收时刻的旧工单不扣。恰在接收时刻发生的一次性工单仍保留。
      if (until < lifetimeStart || until === lifetimeStart && from < until || from >= lifetimeEnd) continue;
      if (!(lifetimeStart <= from && from <= until && until <= lifetimeEnd && Date.parse(recordedAt) <= Date.parse(observedAt))
        || uncovered(period, from, Math.max(from + 1, until))) gaps.add("deduction_period_unverified");
      else sources.push({ kind: "work_order", sourceId, key, revision, amount, occurredAt, recordedAt });
    }
    if (!evidence || row.source !== "order") continue;
    if (row.metric === "rent" && row.amount > 0) {
      const original = JSON.stringify([sourceId, key]);
      if (!outside(original)) positiveRent.add(original);
    }
    if (row.metric !== "received" && row.metric !== "refunded" && row.metric !== "voided") continue;
    const { line: original, cashEventId } = cashReference(row);
    const service = periods.get(original);
    const accepted = period.accepted.get(receipt.id);
    if (!service?.slices.length || accepted === undefined || !(Date.parse(service.from) < Date.parse(service.until))) {
      gaps.add("rent_period_unverified");
      continue;
    }
    // 原行可能由多件接力。不能用整行租期代替每件的起止，更不能用本次收退款日判断是否已经交回。
    if (outside(original)) continue;
    if (service.slices.some(slice => {
      const from = Date.parse(slice.startAt), until = Date.parse(slice.endAt);
      return !(Math.max(lifetimeStart, accepted, Date.parse(service.from)) <= from && from < until
        && until <= Math.min(lifetimeEnd, Date.parse(service.until))) || uncovered(period, from, until);
    })) gaps.add("rent_period_unverified");
    if (!(Date.parse(recordedAt) <= Date.parse(observedAt))) gaps.add("cash_unverified");
    if (row.metric === "refunded") {
      const balance = evidence.refundBalance.get(original);
      if (balance === undefined || balance < 0) gaps.add("cash_unverified");
    }
    if (!untaxed.has(sourceId)) gaps.add("tax_unassigned");
    const { orderLineId, quoteLine, feeAmount, attributedAmount, confirmedAt } = service;
    sources.push({ kind: row.metric, sourceId, key, revision, amount, occurredAt, recordedAt,
      rent: { orderLineId, quoteLine, feeAmount, attributedAmount, confirmedAt, cashEventId } });
  }
  sources.sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.key.localeCompare(b.key) || a.kind.localeCompare(b.kind));
  const revenue = sources.filter(row => row.kind !== "work_order");
  // 已核预收、晚到账都只在资金发生月参与一次分成。跨月服务行不能再把同一原款标成缺失。
  if (evidence && !revenue.length && [...positiveRent].some(key => !evidence.received.has(key))) gaps.add("cash_unverified");
  const base = gaps.size || !revenue.length ? null : sumMoney(revenue.map(row =>
    row.kind === "refunded" || row.kind === "voided" ? -row.amount : row.amount));
  const deductionPending = gaps.has("work_cost_pending") || gaps.has("lot_work_unlinked") || gaps.has("deduction_period_unverified");
  const deductions = fee.deduction === "none" || deductionPending ? null
    : sumMoney(sources.filter(row => row.kind === "work_order").map(row => row.amount));
  const history = period.confirmed.get(receipt.id);
  const amounts = partnerLineAmounts(fee, history, month, base, deductions);
  if (amounts.payable === null && (history?.byMonth.has(month) || !revenue.length && sources.length)) gaps.add("basis_missing");
  return { receiptId: receipt.id, target: receipt.target, quantity: receipt.quantity, sources, base, deductions,
    ...amounts, gaps: [...gaps].sort() };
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
  actor: PartnerActor, record: PartnerRecord, month: string, now: Date, handovers: readonly PartnerHandover[], history: History): Promise<PartnerPreview> {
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
  const period: Period = { zone, month, start, end, observedAt: now.toISOString(), accepted: history.accepted,
    confirmed: history.confirmed, signatures: new Map(history.timeline.flatMap(({ input, recordedAt, revision }) =>
      input.action === "return" ? [[input.exitId, { recordedAt, revision }] as const] : [])),
    breaks: agreementBreaks(history.versions), terminatedAt: history.terminatedAt ? Date.parse(history.terminatedAt) : Infinity };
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
    revisions: [...all].map(([id, facts]) => [id, facts.revisions.filter(version => version !== facts.partnerCosts?.version), facts.rentPeriods]) });
  const hasChanges = lines.some(line => !unchangedLine(line, history.confirmed.get(line.receiptId)?.byMonth.get(month)));
  return { ...result, previewToken, hasChanges };
}

function sameSource(prior: Sources[number], row: Pick<Sources[number], "amount" | "revision" | "occurredAt" | "recordedAt">) {
  return row.amount === prior.amount && row.revision === prior.revision
    && row.occurredAt === prior.occurredAt && row.recordedAt === prior.recordedAt;
}

/** 比例为零或分摊尾差可让真实新增收退的应付差额为零。按原接收的当月来源判断是否重复确认。 */
function unchangedLine(line: PartnerSettlementLine, previous: PartnerSettlementLine | undefined) {
  if (!previous || line.difference !== 0 || previous.base !== line.base || previous.deductions !== line.deductions
    || previous.sources.length !== line.sources.length) return false;
  return line.sources.every((row, index) => {
    const prior = previous.sources[index];
    return row.kind === prior.kind && row.sourceId === prior.sourceId && row.key === prior.key && sameSource(prior, row)
      && (!prior.rent || isDeepStrictEqual(row.rent, prior.rent)) && (!prior.fixed || isDeepStrictEqual(row.fixed, prior.fixed));
  });
}

export async function partnerSettle<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, record: PartnerRecord, input: SettlementInput, eventId: string, now: Date, handovers: readonly PartnerHandover[], history: History) {
  if (input.action === "reconcile") {
    const { hasChanges, ...preview } = await partnerPreview(tx, accounting, actor, record, input.month, now, handovers, history);
    if (preview.previewToken !== input.previewToken || !preview.lines.length) throw partnerConflict();
    const old = record.settlements.filter(row => row.month === input.month && row.status !== "superseded");
    if (old.some(row => row.lines.some(line => line.disputed))) throw new ConflictException("请先沿原结算行解决争议");
    if (!hasChanges) throw new ConflictException("该月已确认，当前没有新的合作款来源或差额");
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
    const preview = await partnerPreview(tx, accounting, actor, record, bill.month, now, handovers, history);
    if (preview.previewToken !== bill.previewToken) throw new ConflictException("原费用、退款或资产依据已变化，请重新对账");
    if (input.action === "submit") { bill.status = "submitted"; return; }
    const account = record.accounts.at(-1);
    const eligible = bill.lines.filter(line => !line.disputed);
    if (!eligible.length || eligible.length !== bill.lines.length && !record.terms.splitDisputed
      || bill.lines.some(line => line.gaps.length || line.difference === null))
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
  const position = partnerPaymentPosition(bill);
  if (position.paid === null) throw invalidPartner();
  bill.paid = position.paid;
  bill.outstanding = sumMoney([bill.difference, -position.paid]);
  bill.paymentStatus = position.paymentStatus;
}
