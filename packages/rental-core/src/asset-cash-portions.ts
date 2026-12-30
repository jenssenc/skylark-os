/** 订单已归属收付按冻结权重还原到每笔发生时间。不得改变原调节、核销或逐件总额。 */
import type { AssetCashPortion } from "./asset-accounting";
import type { ConfirmedRentCash, RentCashAsset, RentCashEvent } from "./confirmed-rent-cash";
import { apportionAssetRent } from "./order-asset-rent";
import { rentCashTargetKey, type RentCashBasis, type RentCashReconciliation } from "./rent-cash-reconciliation";

type Part = { event: RentCashEvent; allocationId: string | null; amount: number; recordedAt: string };
const cents = (amount: number) => Math.round(amount * 100);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** 已撤回的人工分配不再有效。企业原核销冲销则保留原笔和冲销两笔。 */
export function cashPartsByLine(cash: ConfirmedRentCash) {
  if (cash.status === "pending" && cash.reconciliation) return reconciledCashPartsByLine(cash.reconciliation);
  const lines = new Map<string, Part[]>();
  if (cash.status === "attributed") {
    lines.set(rentCashTargetKey(cash), cash.sources.map(event => ({ event, amount: event.amount,
      allocationId: null, recordedAt: event.at })));
  }
  return lines;
}

export function reconciledCashPartsByLine(sheet: Pick<RentCashReconciliation, "entries" | "events">) {
  const lines = new Map<string, Part[]>();
  const reversed = new Set(sheet.entries.flatMap(row => row.kind === "reverse" ? [row.allocationId] : []));
  const events = new Map(sheet.events.map(event => [event.id, event]));
  for (const row of sheet.entries) {
    if (row.kind !== "allocate" || reversed.has(row.id)) continue;
    const event = events.get(row.eventId);
    if (!event) continue;
    const key = rentCashTargetKey(row), parts = lines.get(key) ?? [];
    parts.push({ event, amount: row.amount, allocationId: row.id, recordedAt: row.recordedAt });
    lines.set(key, parts);
  }
  return lines;
}

/** 冲销和期间必须复用同一笔核销的逐件余分，不能将冲销金额作为新的一笔重新分摊。 */
export function splitAssetCash(basis: RentCashBasis, assigned: ReadonlyMap<string, RentCashAsset>, parts: Part[]) {
  if (!assigned.size || assigned.size !== basis.assets.length || basis.assets.some(asset => !assigned.has(asset.assetId))) return null;
  const totals = new Map<string, { received: number; refunded: number; voided: number; rows: AssetCashPortion[] }>();
  for (const id of assigned.keys()) totals.set(id, { received: 0, refunded: 0, voided: 0, rows: [] });
  const ordered = [...parts].sort((a, b) => Date.parse(a.event.at) - Date.parse(b.event.at)
    || compare(a.event.id, b.event.id) || compare(a.allocationId ?? "", b.allocationId ?? ""));
  for (const metric of ["received", "refunded"] as const) {
    const rows = ordered.filter(row => (row.event.action === "refund") === (metric === "refunded"));
    let cumulative = 0;
    for (const [index, row] of rows.entries()) {
      const { event, allocationId, recordedAt } = row;
      cumulative += cents(row.amount);
      if (!Number.isSafeInteger(cumulative) || !(row.amount > 0 && row.amount <= event.amount)
        || !Number.isFinite(Date.parse(event.at)) || !Number.isFinite(Date.parse(recordedAt))
        || Date.parse(recordedAt) < Date.parse(event.at)) return null;
      // 逐笔单独取整会把多笔的余分反复给同一件。按累计值之差拆分，末笔沿用已核总额。
      const last = index === rows.length - 1;
      const shares = last ? null : apportionAssetRent(cumulative / 100, basis.assets);
      if (!last && !shares) return null;
      let allocated = 0;
      for (const [id, target] of assigned) {
        const total = totals.get(id)!;
        const final = cents(metric === "received" ? target.collected : target.refunded);
        const value = shares ? cents(shares.get(id)!.amount) : final;
        const delta = value - total[metric];
        // 最大余数法可能在累计金额增加时减少单件一分。不能造出负收款或强移原核销尾差。
        if (!Number.isSafeInteger(delta) || delta < 0 || value > final) return null;
        if (!delta) continue;
        total[metric] = value;
        allocated += delta;
        total.rows.push({ eventId: event.id, allocationId, reversalId: null, metric,
          amount: delta / 100, occurredAt: event.at, recordedAt });
        if (event.reversal) {
          if (metric !== "received" || !event.origin || !(Date.parse(event.reversal.at) >= Date.parse(event.at))) return null;
          total.voided += delta;
          total.rows.push({ eventId: event.id, allocationId, reversalId: event.reversal.id, metric: "voided",
            amount: delta / 100, occurredAt: event.reversal.at, recordedAt: event.reversal.at });
        }
      }
      if (allocated !== cents(row.amount)) return null;
    }
  }
  for (const [id, target] of assigned) {
    const total = totals.get(id)!;
    if (total.received !== cents(target.collected) || total.refunded !== cents(target.refunded)) return null;
    total.rows.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || compare(a.eventId, b.eventId));
  }
  return totals;
}

/** 原正向费用的退款须由当时已归属的实收覆盖。同一时刻合并，核销冲销另沿原笔保留。 */
function refundsCoveredByReceipts(rows: readonly AssetCashPortion[]) {
  let previousAt: number | undefined, balance = 0;
  for (const row of rows) {
    const at = Date.parse(row.occurredAt);
    if (at !== previousAt && balance < 0) return false;
    if (row.metric === "received") balance += cents(row.amount);
    else if (row.metric === "refunded") balance -= cents(row.amount);
    previousAt = at;
  }
  return balance >= 0;
}

/** 到账与归属确认分别保留。自动归属的登记须等原资产份额确认，人工归属须有其后的原登记。 */
export function assetCashPortions(basis: RentCashBasis & { recordedAt: string },
  assigned: ReadonlyMap<string, RentCashAsset>, parts: Part[]) {
  const confirmedAt = Date.parse(basis.recordedAt);
  if (!Number.isFinite(confirmedAt)) return null;
  const totals = splitAssetCash(basis, assigned, parts);
  if (!totals) return null;
  for (const [id, target] of assigned) {
    const total = totals.get(id)!;
    if (total.voided !== cents(target.voided ?? 0) || total.received - total.refunded - total.voided !== cents(target.net)) return null;
    if (basis.amount >= 0 && !refundsCoveredByReceipts(total.rows)) return null;
    for (const row of total.rows) {
      const registeredAt = Date.parse(row.recordedAt);
      if (row.allocationId !== null && registeredAt < confirmedAt) return null;
      row.recordedAt = new Date(Math.max(registeredAt, confirmedAt)).toISOString();
    }
  }
  return totals;
}
