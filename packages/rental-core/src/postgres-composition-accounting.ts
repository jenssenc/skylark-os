/** 固定组合的金额只来自原成员期间。逐笔核对半开区间和整份数量，跨版本的月额不按天数或件数重摊。 */
import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import type { z } from "zod";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetAccounting } from "./asset-accounting";
import type { AssetPeriodCost, AssetPeriodEntry, AssetPeriodTarget, AssetPeriodView } from "./asset-accounting-period";
import { periodAuthority } from "./postgres-asset-accounting";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { assetMonth, periodTotals } from "./asset-accounting-ledger";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { businessDateKey, businessDateKeyFromIndex, businessDayIndex, businessInstantAt, isValidTimeZone } from "./business-day";
import type { FixedComposition, FixedCompositionEvent } from "./fixed-compositions";
import type { compositionAccountingQuery, CompositionAccountingEntry, CompositionAccountingGap,
  CompositionAccountingMember, CompositionAccountingView, CompositionTaxBasis } from "./composition-accounting";

export type CompositionPeriodReader = (target: AssetPeriodTarget, month: string,
  observeOrder: (order: AssetAccounting) => void) => Promise<AssetPeriodView | null>;
type Query = z.output<typeof compositionAccountingQuery>;
type Interval = { start: number; end: number };
type RentIntervals = Map<string, Interval & { weightMillis: number; amount: number }>;
type Period = Pick<AssetPeriodView, "timeZone" | "startAt" | "endAt" | "observedAt">;
const invalid = () => new ServiceUnavailableException("固定组合与原资产期间的对象、时间或明细依据不一致");

/** 换货、续租和原报价行可共用同一个行号，只用原期间采用的目标键和原确认版本匹配。 */
function collectRentIntervals(intervals: RentIntervals, order: AssetAccounting, assetId: string, query: Query) {
  for (const line of order.lines) {
    const asset = line.assets.find(row => row.assetId === assetId);
    if (!asset) continue;
    const key = rentCashTargetKey(line);
    for (const slice of asset.months) {
      if ((query.basis === "recorded" ? line.recordedMonth : slice.month) !== query.month) continue;
      const id = JSON.stringify([order.orderId, key, line.recordedAt, slice.month]);
      if (intervals.has(id)) throw invalid();
      intervals.set(id, { start: Date.parse(line.feeStartAt), end: Date.parse(line.feeEndAt),
        weightMillis: slice.weightMillis, amount: slice.amount });
    }
  }
}

function originalCost(entry: AssetPeriodEntry, costs: AssetPeriodCost[]) {
  if (entry.source !== "receipt" && entry.source !== "work_order") return undefined;
  const classification = entry.metric === "capital" || entry.metric === "capitalPaid" ? "capital" : "expense";
  return costs.find(cost => cost.kind === entry.source && cost.id === entry.sourceId
    && cost.classification === classification && String(cost.revision) === entry.revision);
}

/** 服务月金额的发生时间是分期起点。能证实整笔均在本版内才可计入，现金则只看原发生时刻。 */
function assignment(entry: AssetPeriodEntry, cost: AssetPeriodCost | undefined, membership: Interval,
  view: AssetPeriodView, basis: Query["basis"], rents: RentIntervals):
  "assigned" | "outside_interval" | "service_interval_unverified" | "crosses_revision" {
  const zone = view.timeZone;
  const at = Date.parse(entry.occurredAt);
  if (!Number.isFinite(at) || assetMonth(entry.occurredAt, zone) !== entry.month
    || assetMonth(entry.recordedAt, zone) !== entry.recordedMonth) throw invalid();
  if (membership.start >= membership.end || at >= membership.end) return "outside_interval";
  if (entry.metric !== "rent" && entry.metric !== "expense" && entry.metric !== "depreciation")
    return at < membership.start ? "outside_interval" : "assigned";

  const monthEnd = Date.parse(periodInstant(addAccountingMonths(entry.month, 1), zone));
  let end: number | undefined;
  if (entry.metric === "rent") {
    const rent = rents.get(JSON.stringify([entry.sourceId, entry.key, entry.revision, entry.month]));
    if (rent && rent.amount === entry.amount) {
      const start = Math.max(rent.start, Date.parse(periodInstant(entry.month, zone)));
      end = Math.min(rent.end, monthEnd);
      if (start !== at || !(rent.weightMillis > 0 && rent.weightMillis <= end - at)) return "service_interval_unverified";
      // 换机后单件可能只占完整费用行的几段。整行落在本版本内即可核定，跨版本不能拿时长反推片段起止。
      if (end > membership.start && (at < membership.start || end > membership.end) && rent.weightMillis < end - at)
        return "service_interval_unverified";
    }
  } else if (entry.metric === "expense" && cost) {
    const start = Math.max(Date.parse(cost.serviceFrom), Date.parse(periodInstant(entry.month, zone)));
    if (start !== at) return "service_interval_unverified";
    end = Math.min(Date.parse(cost.serviceTo), monthEnd);
  } else if (entry.metric === "depreciation" && (basis === "current" || basis === "recorded")) {
    // 仅实时口径有同一份逐月政策明细。已结版本不能用今天的折旧计划补出截止日。
    const slice = view.depreciation?.schedule.find(row => String(row.revision) === entry.revision
      && row.month === entry.month && row.expense === entry.amount);
    if (slice) {
      const stop = businessDateKeyFromIndex(businessDayIndex(entry.occurredAt, zone) + slice.days);
      end = businessInstantAt(stop, 0, zone);
    }
  }
  if (end !== undefined) {
    if (!Number.isFinite(end) || end < at || end > monthEnd) return "service_interval_unverified";
    if (end === at) return at < membership.start ? "outside_interval" : "assigned";
    if (end <= membership.start) return "outside_interval";
    return at >= membership.start && end <= membership.end ? "assigned" : "crosses_revision";
  }
  // 租金月片、折旧月片及旧成本快照可能只有起点。只有完整覆盖剩余服务月才可据此确定归属。
  if (monthEnd <= membership.start) return "outside_interval";
  return at >= membership.start && monthEnd <= membership.end ? "assigned" : "service_interval_unverified";
}

function memberPeriod(member: FixedComposition["members"][number], version: FixedComposition,
  effectiveTo: string | null, view: AssetPeriodView | null, query: Query, period: Period, rents: RentIntervals): CompositionAccountingMember {
  const { source, quantity } = member;
  const membership = { start: Math.max(Date.parse(version.effectiveFrom), Date.parse(source.effectiveFrom)),
    end: effectiveTo ? Date.parse(effectiveTo) : Infinity };
  const start = Math.max(membership.start, Date.parse(period.startAt)), end = Math.min(membership.end, Date.parse(period.endAt));
  const interval = start < end ? { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() } : null;
  if (!view) return { source, quantity, interval, periodVersion: null, observedAt: null,
    entries: [], unassigned: [], gaps: ["currency_missing"] };
  if (view.target.kind !== source.kind || view.target.id !== source.id || view.month !== query.month) throw invalid();
  if (view.timeZone !== period.timeZone || view.startAt !== period.startAt || view.endAt !== period.endAt
    || businessDateKey(view.observedAt, view.timeZone) !== businessDateKey(period.observedAt, period.timeZone))
    throw new ConflictException("组合成员核算时区或营业日已变化，请重新读取");
  const snapshot = query.basis === "closed" ? view.closed : query.basis === "adjusted" ? view.adjusted ?? view.closed : view.current;
  const rows = query.basis === "recorded" ? view.recorded : snapshot?.entries ?? [];
  const gaps = new Set(snapshot?.gaps ?? ["not_closed"]);
  if (view.pendingAdjustment.length) gaps.add("adjustment_pending");
  if (!interval && query.basis !== "recorded") gaps.add("outside_interval");
  let reason: CompositionAccountingGap | undefined;
  if (snapshot && Math.max(Date.parse(version.recordedAt), Date.parse(source.sourceRecordedAt)) > Date.parse(snapshot.observedAt))
    reason = "membership_unverified";
  else if (source.itemGroupId !== view.itemGroupId || source.unit !== view.unit) reason = "source_changed";
  else if (quantity !== source.quantity || quantity !== view.quantity) reason = "partial_quantity";
  if (reason) gaps.add(reason);
  // 只在同一成员内识别重复来源。两件各自获得的同一订单行份额都有各自的原件。
  const identity = (row: AssetPeriodEntry) => JSON.stringify([row.source, row.sourceId, row.key, row.metric, row.month]);
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = identity(row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const entries: CompositionAccountingEntry[] = [], unassigned: CompositionAccountingMember["unassigned"] = [];
  for (const row of rows) {
    if ((query.basis === "recorded" ? row.recordedMonth : row.month) !== query.month) throw invalid();
    const cost = originalCost(row, view.costs);
    const result = assignment(row, cost, membership, view, query.basis, rents);
    if (result === "outside_interval") continue;
    const entry = { ...row, taxBasis: cost?.taxBasis ?? "unspecified" };
    const issue = counts.get(identity(row)) !== 1 ? "source_conflict" : reason ?? (result === "assigned" ? null : result);
    if (issue) {
      gaps.add(issue);
      unassigned.push({ entry, reason: issue });
    } else entries.push(entry);
  }
  if (snapshot && !entries.length && !unassigned.length && !gaps.has("outside_interval")) gaps.add("no_entries");
  return { source, quantity, currency: view.currency, periodVersion: snapshot?.version ?? null,
    observedAt: snapshot?.observedAt ?? null, interval, entries, unassigned, gaps: [...gaps].sort() };
}

function compositionGroups(members: CompositionAccountingMember[]) {
  const groups = new Map<string, { currency: string; taxBasis: CompositionTaxBasis; entries: CompositionAccountingEntry[] }>();
  for (const { currency, entries } of members) for (const entry of entries) {
    if (!currency) throw invalid();
    const key = JSON.stringify([currency, entry.taxBasis]);
    let group = groups.get(key);
    if (!group) {
      group = { currency, taxBasis: entry.taxBasis, entries: [] };
      groups.set(key, group);
    }
    // 同一张订单可能已按原权重分给多件。这里只累计每件已核的份额，不再叠加期间或组合总额。
    group.entries.push(entry);
  }
  return Array.from(groups.values(), ({ currency, taxBasis, entries }) => ({ currency, taxBasis,
    amounts: periodTotals(entries, entries.some(row => row.metric === "depreciation")) }));
}

export async function readCompositionAccounting(tx: RentalCoreFactTransaction, identity: Partial<RequestIdentity> | undefined,
  history: FixedCompositionEvent[], query: Query, read: CompositionPeriodReader): Promise<CompositionAccountingView> {
  const event = history[query.revision - 1];
  if (!event || event.action === "close") throw new BadRequestException("请选择登记或重组产生的成员版本");
  const version = event.after;
  const { tenantId, workspaceId } = version;
  // 缺币种的成员也必须通过该类经营对象的原期间权限，绝不以缺项吞掉撤权或原件冲突。
  for (const kind of new Set(version.members.map(member => member.source.kind)))
    periodAuthority(identity, tenantId, workspaceId, { kind });
  const settings = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone
    FROM rental_tenant_business_settings WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}`);
  const timeZone = settings[0]?.zone;
  if (settings.length !== 1 || !timeZone || !isValidTimeZone(timeZone)) throw new ConflictException("经营核算需要明确有效的营业时区");
  const period = { timeZone, startAt: periodInstant(query.month, timeZone),
    endAt: periodInstant(addAccountingMonths(query.month, 1), timeZone), observedAt: new Date().toISOString() };
  const effectiveTo = history[query.revision]?.after.recordedAt ?? null;
  const members: CompositionAccountingMember[] = [];
  for (const member of version.members) {
    const { kind, id } = member.source;
    const rents: RentIntervals = new Map();
    const view = await read({ kind, id }, query.month, order => collectRentIntervals(rents, order, id, query));
    members.push(memberPeriod(member, version, effectiveTo, view, query, period, rents));
  }
  return { id: version.id, revision: version.revision, headRevision: history.length, label: version.label,
    effectiveFrom: version.effectiveFrom, effectiveTo, recordedAt: version.recordedAt,
    month: query.month, basis: query.basis, ...period, members, groups: compositionGroups(members),
    gaps: [...new Set(members.flatMap(member => member.gaps))].sort() };
}
