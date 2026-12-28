/** 只投影同一订单事务内已经核权的原件。计租、确认、收付三条时间轴彼此独立。 */
import { businessDateKey, businessInstantAt } from "./business-day";
import type { AssetAccounting, AssetAccountingCash, AssetAccountingIssue, AssetAccountingMonth } from "./asset-accounting";
import type { ConfirmedRentCash, RentCashAsset } from "./confirmed-rent-cash";
import type { RentalOrder } from "./contracts";
import type { AccountingRentBasis } from "./postgres-rent-cash-basis";
import type { OrderRentBasis } from "./order-rent-basis";
import { apportionAssetRent } from "./order-asset-rent";
import { assetCashPortions, cashPartsByLine } from "./asset-cash-portions";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { sumMoney } from "./money";

const monthOf = (instant: string, zone: string) => businessDateKey(instant, zone).slice(0, 7);
function nextMonth(month: string) {
  const year = Number(month.slice(0, 4)), index = Number(month.slice(5));
  return (index === 12 ? String(year + 1).padStart(4, "0") + "-01" : month.slice(0, 5) + String(index + 1).padStart(2, "0")) + "-01";
}

/** 对整个已确认份额一次分期。负向调整复用正向的稳定余分顺序，再恢复符号。 */
export function assetServiceMonths(asset: AccountingRentBasis["assets"][number],
  basis: Pick<AccountingRentBasis, "feeStartAt" | "feeEndAt">, zone: string, allowDurationSplit: boolean): AssetAccountingMonth[] {
  const weights = new Map<string, number>();
  let previous = -Infinity, duration = 0;
  const from = Date.parse(basis.feeStartAt), to = Date.parse(basis.feeEndAt);
  if (!(from < to)) return [];
  for (const slice of [...asset.slices].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt))) {
    let at = Date.parse(slice.startAt);
    const end = Date.parse(slice.endAt);
    if (!(from <= at && at < end && end <= to && ("lotId" in asset || previous <= at))) return [];
    previous = end;
    duration += (end - at) * slice.quantity;
    if (!Number.isSafeInteger(duration)) return [];
    while (at < end) {
      const month = monthOf(new Date(at).toISOString(), zone);
      const until = Math.min(end, businessInstantAt(nextMonth(month), 0, zone));
      if (!(until > at) || monthOf(new Date(until - 1).toISOString(), zone) !== month) return [];
      weights.set(month, (weights.get(month) ?? 0) + (until - at) * slice.quantity);
      if (weights.size > 600 || (!allowDurationSplit && weights.size > 1)) return [];
      at = until;
    }
  }
  if (duration !== asset.weightMillis) return [];
  const split = apportionAssetRent(Math.abs(asset.amount), Array.from(weights, ([assetId, weightMillis]) => ({ assetId, weightMillis })));
  if (!split) return [];
  const sign = asset.amount < 0 ? -1 : 1;
  return Array.from(weights, ([month, weightMillis]) => {
    const share = split.get(month)!;
    return { month, weightMillis, amount: sign * share.amount, roundingCent: share.roundingCent ? sign : 0 };
  });
}

function cashTotal(rows: readonly Pick<RentCashAsset, "collected" | "refunded" | "voided" | "net">[]): AssetAccountingCash {
  return { collected: sumMoney(rows.map(row => row.collected)), refunded: sumMoney(rows.map(row => row.refunded)),
    voided: sumMoney(rows.map(row => row.voided ?? 0)), net: sumMoney(rows.map(row => row.net)) };
}
function summarizeCash(cash: ConfirmedRentCash, zone: string, issues: Set<AssetAccountingIssue>): AssetAccounting["cash"] {
  if (!cash.totals) { issues.add("cash_unverified"); return null; }
  const source = cashTotal([cash.totals]);
  const attributed = cashTotal(cash.status === "attributed" ? cash.assets : cash.reconciliation?.lines.flatMap(row => row.assets) ?? []);
  const unassigned = { collected: sumMoney([source.collected, -attributed.collected]),
    refunded: sumMoney([source.refunded, -attributed.refunded]), voided: sumMoney([source.voided, -attributed.voided]),
    net: sumMoney([source.net, -attributed.net]) };
  const movements: NonNullable<AssetAccounting["cash"]>["movements"] = [];
  for (const event of cash.sources) {
    movements.push({ eventId: event.id, at: event.at, month: monthOf(event.at, zone),
      kind: event.action === "refund" ? "refund" : event.origin ? "allocation" : "receipt", amount: event.amount });
    if (event.reversal) movements.push({ eventId: event.reversal.id, at: event.reversal.at,
      month: monthOf(event.reversal.at, zone), kind: "reversal", amount: event.amount });
  }
  const total = (kind: "positive" | "refund" | "reversal") => sumMoney(movements.filter(row => kind === "positive"
    ? row.kind === "receipt" || row.kind === "allocation" : row.kind === kind).map(row => row.amount));
  if (new Set(movements.map(row => row.eventId)).size !== movements.length || total("positive") !== source.collected
    || total("refund") !== source.refunded || total("reversal") !== source.voided
    || [source, attributed, unassigned].some(row => row.collected < 0 || row.refunded < 0 || row.voided < 0
      || sumMoney([row.collected, -row.refunded, -row.voided]) !== row.net)) {
    issues.add("cash_conflict"); return null;
  }
  if (unassigned.collected || unassigned.refunded || unassigned.voided) issues.add("cash_unassigned");
  if (cash.status === "pending" && (cash.reason === "cash_allocation_conflict" || cash.reason === "cash_exceeds_original")) issues.add("cash_conflict");
  if (cash.reconciliation?.sourceReversed) issues.add("allocation_reversed");
  movements.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.eventId.localeCompare(b.eventId));
  return { source, attributed, unassigned, movements };
}

function months(rows: { month: string; amount: number }[]) {
  const grouped = new Map<string, number>();
  for (const row of rows) grouped.set(row.month, sumMoney([grouped.get(row.month) ?? 0, row.amount]));
  return [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([month, amount]) => ({ month, amount }));
}

export function projectOrderAccounting(order: RentalOrder, original: OrderRentBasis, bases: readonly AccountingRentBasis[],
  cash: ConfirmedRentCash, timeZone: string, durationLines: ReadonlySet<number>): AssetAccounting {
  const issues = new Set<AssetAccountingIssue>();
  if (original.status !== "available" || original.lineLinkStatus !== "available")
    issues.add([original.status, original.lineLinkStatus].includes("source_conflict") ? "original_conflict" : "original_missing");
  const quoted = original.groups.flatMap(group => group.lines);
  const confirmed = bases.filter(row => !row.target);
  const pendingLines = quoted.filter(row => !confirmed.some(item => item.quoteLine === row.quoteLine)).map(row => {
    const preview = original.assetAttributions.find(item => item.quoteLine === row.quoteLine);
    return { quoteLine: row.quoteLine, amount: row.net, reason: preview?.status === "pending" ? preview.reason : "line_unconfirmed" };
  });
  if (pendingLines.length) issues.add("line_unconfirmed");
  if (original.status === "available" && confirmed.some(row => !quoted.some(item => item.quoteLine === row.quoteLine
    && item.net === row.amount && item.originalOrderLineId === row.orderLineId))) issues.add("original_conflict");
  const summary = summarizeCash(cash, timeZone, issues);
  const assetsByLine = new Map<string, RentCashAsset[]>();
  if (summary) {
    if (cash.status === "attributed") assetsByLine.set(rentCashTargetKey(cash), cash.assets);
    else for (const row of cash.reconciliation?.lines ?? []) assetsByLine.set(rentCashTargetKey(row), row.assets);
  }
  const parts = cashPartsByLine(cash);
  const lines = bases.map(row => {
    const key = rentCashTargetKey(row);
    const cashAssets = new Map(assetsByLine.get(key)?.map(asset => [asset.assetId, asset]));
    const timed = assetCashPortions(row, cashAssets, parts.get(key) ?? []);
    if (cashAssets.size && !timed) issues.add("cash_timing_unknown");
    const item = order.lines.find(line => line.id === row.orderLineId);
    const pricing = order.calendarSnapshot?.filter(day => day.itemGroupId === item?.itemGroupId) ?? [];
    // 逐日取价仅代表计价依据。跨期存在阶梯或分时差异时不可套用均价。
    const uniform = durationLines.has(row.quoteLine) && !row.target && pricing.length > 0 && pricing.every(day => day.unitAmount === pricing[0].unitAmount
      && day.multiplier === pricing[0].multiplier && day.unitCount > 0);
    const assets = row.assets.map(asset => {
      const portions = assetServiceMonths(asset, row, timeZone, uniform);
      if (!portions.length) issues.add("period_unverified");
      const assigned = cashAssets.get(asset.assetId);
      return { assetId: asset.assetId, assetNo: asset.assetNo, amount: asset.amount, months: portions,
        cash: assigned ? cashTotal([assigned]) : null, cashEntries: timed?.get(asset.assetId)?.rows ?? null };
    });
    return { quoteLine: row.quoteLine, orderLineId: row.orderLineId, ...(row.target ? { target: row.target } : {}),
      recordedAt: row.recordedAt, recordedMonth: monthOf(row.recordedAt, timeZone), feeStartAt: row.feeStartAt,
      feeEndAt: row.feeEndAt, amount: row.amount, assets };
  });
  const confirmedOriginal = confirmed.length ? sumMoney(confirmed.map(row => row.amount)) : null;
  const pendingOriginal = original.net === null || issues.has("original_conflict") ? null : sumMoney([original.net, -(confirmedOriginal ?? 0)]);
  const adjustments = bases.filter(row => row.target);
  const confirmedAdjustments = adjustments.length ? sumMoney(adjustments.map(row => row.amount)) : null;
  const confirmedRent = lines.length ? sumMoney(lines.map(row => row.amount)) : null;
  const linked = new Set(adjustments.flatMap(row => row.chargeCodes ?? []));
  const fees = order.chargeLines.filter(row => !["discount", "coupon", "rental", "deposit", "preauthorization"].includes(row.type)
    && row.amount !== 0).map(row => ({ code: row.code, type: row.type, amount: row.amount, linked: linked.has(row.code) }));
  if (fees.some(row => !row.linked) || sumMoney(fees.map(row => row.amount)) !== (confirmedAdjustments ?? 0)) issues.add("fee_unlinked");
  return { orderId: order.id, orderUpdatedAt: order.updatedAt, observedAt: cash.observedAt, currency: cash.currency, timeZone, lines,
    originalNet: original.net, confirmedOriginal, pendingOriginal, confirmedAdjustments, confirmedRent, pendingLines, fees,
    serviceMonths: months(lines.flatMap(row => row.assets.flatMap(asset => asset.months))),
    recordedMonths: months(lines.map(row => ({ month: row.recordedMonth, amount: row.amount }))), cash: summary, issues: [...issues] };
}
