/** 仅用于管理核算。起点日计入、退出当日停止。变更从新起点接续已有净值，历史政策不可重算。 */
import { ConflictException } from "@nestjs/common";
import type { AssetDepreciation, AssetDepreciationPolicy, AssetPayback, AssetPeriodEntry } from "./asset-accounting-period";
import { businessDateKey, businessInstantAt, isCalendarDateKey } from "./business-day";
import { sumMoney } from "./money";

export function addAccountingMonths(month: string, by: number) {
  const year = Number(month.slice(0, 4)), index = Number(month.slice(5)) - 1 + by;
  const date = new Date(Date.UTC(year, index, 1));
  if (!(date.getUTCFullYear() >= 1000 && date.getUTCFullYear() <= 9999)) throw new ConflictException("经营期间超出可核算范围");
  return date.toISOString().slice(0, 7);
}
export const periodInstant = (month: string, zone: string) => new Date(businessInstantAt(month + "-01", 0, zone)).toISOString();
const nextDay = (day: string) => new Date(Date.parse(day + "T00:00:00Z") + 86_400_000).toISOString().slice(0,10);
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
const cents = (amount: number) => BigInt(Math.round(sumMoney([amount]) * 100));

export function managementDepreciation(policies: AssetDepreciationPolicy[], asOfDate: string, exitDate: string | null,
  selectedMonth: string): AssetDepreciation | null {
  if (!policies.length) return null;
  const schedule: AssetDepreciation["schedule"] = [];
  let bookValue = policies[0].before;
  for (const [index, policy] of policies.entries()) {
    const { startDate, residual, impairment, before, basis, months, revision } = policy;
    const successor = policies[index + 1];
    if (!isCalendarDateKey(startDate) || policy.method !== "straight_line" || months < 1 || !Number.isInteger(months)
      || residual < 0 || impairment < 0 || basis < residual || sumMoney([before, -impairment]) !== basis
      || index > 0 && policies[index-1].startDate >= startDate || exitDate && startDate >= exitDate)
      throw new ConflictException("折旧起点、净值、期限、残值或退出日期不相容，请重核政策");
    if (startDate > asOfDate) break;
    const until = [nextDay(asOfDate), ...(exitDate ? [exitDate] : []), ...(successor ? [successor.startDate] : [])].sort()[0];
    const limit = cents(basis) - cents(residual), start = startDate.slice(0,7);
    let remaining = limit;
    bookValue = basis;
    // 只有到达约定期限才消化尾差。提前退出、变更和观察日截断均保留尚未摊销的净值。
    for (let i = 0; i <= months; ++i) {
      const month = addAccountingMonths(start, i), first = month + "-01", next = addAccountingMonths(month, 1) + "-01";
      const from = i ? first : startDate;
      if (from >= until || (i > 0 && remaining === 0n)) break;
      const calendarDays = days(first, next), finalDay = i === months
        ? month + "-" + String(Math.min(calendarDays + 1, Number(startDate.slice(-2)))).padStart(2, "0") : next;
      const stop = i === months && !isCalendarDateKey(finalDay) ? next : finalDay;
      const to = until < stop ? until : stop;
      if (to <= from) break;
      const elapsed = days(from, to), divisor = BigInt(months * calendarDays);
      const naturalEnd = to === stop && (i === months || i === months - 1 && startDate.endsWith("-01"));
      const regular = (limit * BigInt(elapsed) + divisor / 2n) / divisor;
      const portion = naturalEnd || regular > remaining ? remaining : regular;
      remaining -= portion;
      bookValue = Number(remaining + cents(residual)) / 100;
      schedule.push({ month, days: elapsed, calendarDays, expense: Number(portion) / 100,
        impairment: i ? 0 : impairment, revision, bookValue });
    }
  }
  const selected = schedule.filter(row => row.month === selectedMonth);
  return { policies, schedule, bookValue, accumulated: sumMoney(schedule.map(row => row.expense)),
    expense: sumMoney(selected.map(row => row.expense)), impairment: sumMoney(selected.map(row => row.impairment)) };
}

/** 将当时知道的投入与净回收分别累加。后来的冲销和追加投入不会清除首次覆盖日。 */
export function assetPayback(rows: readonly AssetPeriodEntry[], complete: boolean, zone: string): AssetPayback {
  if (!complete) return { status: "incomplete", investment: null, netReturned: null, firstCoveredAt: null, remaining: null };
  const events = new Map<number, { invested: number; returned: number }>();
  for (const row of rows) {
    const sign = row.metric === "received" || row.metric === "disposal" ? 1
      : ["refunded", "voided", "expensePaid"].includes(row.metric) ? -1 : 0;
    if (!sign && row.metric !== "capitalPaid") continue;
    const instant = Date.parse(row.occurredAt);
    if (!Number.isFinite(instant)) throw new ConflictException("回本原款时点无效");
    const totals = events.get(instant) ?? { invested: 0, returned: 0 };
    if (sign) totals.returned = sumMoney([totals.returned, sign * row.amount]);
    else totals.invested = sumMoney([totals.invested, row.amount]);
    events.set(instant, totals);
  }
  let investment = 0, netReturned = 0, firstCoveredAt: string | null = null;
  for (const [at, event] of [...events].sort(([a],[b]) => a - b)) {
    investment = sumMoney([investment, event.invested]);
    netReturned = sumMoney([netReturned, event.returned]);
    if (investment < 0) throw new ConflictException("历史资本冲回超过原投入");
    if (investment > 0 && netReturned >= investment && !firstCoveredAt) firstCoveredAt = businessDateKey(new Date(at).toISOString(), zone);
  }
  return { investment, netReturned, firstCoveredAt, remaining: investment ? sumMoney([investment, -netReturned]) : null,
    status: investment === 0 ? "not_applicable" : netReturned >= investment ? "covered" : firstCoveredAt ? "uncovered_again" : "uncovered" };
}
