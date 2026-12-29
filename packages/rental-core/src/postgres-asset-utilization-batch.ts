/** 同一获权快照内按对象合并相邻期间，再按请求原顺序裁剪。跨对象、地点或间断区间不沿用期初。 */
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { assetUtilizationBounds, calculateAssetUtilization, type AssetTimeRange, type AssetTimeFact, type AssetTimeGap,
  type AssetUtilization, type AssetUtilizationQuery, type AssetUtilizationTarget, type AssetUtilizationWindow,
  type CompositionUtilizationView } from "./asset-utilization";
import { UtilizationHistory } from "./asset-utilization-history";
import type { CompositionMemberSource, FixedCompositionEvent } from "./fixed-compositions";

type Period = { index: number; window: AssetUtilizationWindow; start: number; end: number };
export interface UtilizationRead {
  target: AssetUtilizationTarget;
  history: UtilizationHistory;
  periods: Period[];
}

export function utilizationReads(queries: readonly AssetUtilizationQuery[], asOf: string) {
  const objects = new Map<string, { target: AssetUtilizationTarget; periods: Period[] }>();
  for (const [index, { startAt, endAt, ...target }] of queries.entries()) {
    const key = JSON.stringify(target.kind === "lot" ? [target.kind, target.lotId]
      : [target.kind, target.kind === "stock" ? target.itemGroupId : target.assetId, target.locationId]);
    const window = { startAt, endAt, asOf };
    const { start, end } = assetUtilizationBounds(window);
    const item = objects.get(key) ?? { target, periods: [] as Period[] };
    item.periods.push({ index, window, start, end });
    objects.set(key, item);
  }
  const reads: UtilizationRead[] = [];
  for (const { target, periods } of objects.values()) {
    periods.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let offset = 0; offset < periods.length;) {
      const first = offset;
      let last = periods[offset++];
      while (offset < periods.length && periods[offset].start <= last.end) {
        const part = periods[offset++];
        if (part.end > last.end) last = part;
      }
      const history = new UtilizationHistory({ ...periods[first].window, endAt: last.window.endAt });
      reads.push({ target, history, periods: periods.slice(first, offset) });
    }
  }
  return reads;
}

// 多月连续时每条原件只分派给实际相交的月份。重叠窗口也各自得到完整原件，异常和百分比按本窗重新核算。
function partition<T extends AssetTimeRange>(sources: readonly T[], periods: Period[]) {
  const buckets = periods.map((): T[] => []);
  let latest = -Infinity;
  const ends = periods.map(period => latest = Math.max(latest, period.end));
  for (const source of sources) {
    const start = Date.parse(source.startAt), end = Date.parse(source.endAt);
    let lo = 0, hi = periods.length;
    while (lo < hi) {
      const middle = Math.floor((lo + hi) / 2);
      if (ends[middle] <= start) lo = middle + 1;
      else hi = middle;
    }
    for (let i = lo; i < periods.length && periods[i].start < end; i++) {
      if (periods[i].end > start) buckets[i].push(source);
    }
  }
  return buckets;
}

export function collectUtilization(read: UtilizationRead, unit: string, results: AssetUtilization[]) {
  const { target, history, periods } = read;
  if (!unit) throw new ServiceUnavailableException("经营对象缺少计量单位");
  const facts = periods.length === 1 ? [history.facts] : partition<AssetTimeFact>(history.facts, periods);
  const gaps = periods.length === 1 ? [history.gaps] : partition<AssetTimeGap>(history.gaps, periods);
  for (const [i, { index, window }] of periods.entries())
    results[index] = calculateAssetUtilization(target, unit, window, facts[i], gaps[i]);
}

type Member = CompositionUtilizationView["intervals"][number]["members"][number];

/** 档案在改组后仍可修订。同一份旧修订只核一次，查询仅返回匹配结果，不向组合暴露档案内容。 */
async function verifyEarlierProfiles(tx: RentalCoreFactTransaction, scope: FixedCompositionEvent["after"],
  earlier: Map<string, { frozen: CompositionMemberSource; members: Member[] }>) {
  if (!earlier.size) return;
  const revisions = [...earlier.values()];
  const expected = revisions.map(({ frozen }, index) => ({ index, id: frozen.id, revision: frozen.revision,
    effective: frozen.effectiveFrom, recorded: frozen.sourceRecordedAt }));
  const matches = await tx.$queryRaw<{ position: number }[]>(sql`
    SELECT original.index AS position FROM jsonb_to_recordset(${JSON.stringify(expected)}::jsonb)
      AS original(index integer,id text,revision bigint,effective text,recorded text)
    JOIN rental_asset_operating_profile_events e ON e."tenantId"=${scope.tenantId} AND e."workspaceId"=${scope.workspaceId}
      AND e."assetId"=original.id AND e.revision=original.revision
      AND e.body->'after' @> jsonb_build_object('tenantId',e."tenantId",'workspaceId',e."workspaceId",'assetId',e."assetId",
        'revision',e.revision,'effectiveFrom',original.effective,'recordedAt',original.recorded)
      AND to_char(e."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=original.recorded`);
  const verified = new Set(matches.map(row => row.position));
  for (const [i, { members }] of revisions.entries()) {
    if (!verified.has(i)) for (const member of members) member.gap = "source_changed";
  }
}

/** history 来自原组合仓储的完整修订及索引核对。后继版本的登记时刻同时结束前一版，关闭本身不新开区间。 */
export async function compositionUtilization(tx: RentalCoreFactTransaction, history: FixedCompositionEvent[],
  window: AssetUtilizationWindow, timeZone: string,
  source: (kind: "lot" | "asset", id: string) => Promise<CompositionMemberSource & { effectiveTo?: string | null }>,
  read: (queries: AssetUtilizationQuery[]) => Promise<AssetUtilization[]>): Promise<CompositionUtilizationView> {
  const { start, end, asOf } = assetUtilizationBounds(window);
  const intervals: CompositionUtilizationView["intervals"] = [];
  const earlier = new Map<string, { frozen: CompositionMemberSource; members: Member[] }>();
  let headRevision = 0;
  for (const [index, event] of history.entries()) {
    const version = event.after;
    if (Date.parse(version.recordedAt) > asOf) break;
    headRevision = version.revision;
    if (event.action === "close") break;
    const from = Math.max(start, Date.parse(version.effectiveFrom));
    const until = Math.min(end, history[index + 1] ? Date.parse(history[index + 1].after.recordedAt) : end);
    if (from >= until) continue;
    const range = { startAt: new Date(from).toISOString(), endAt: new Date(until).toISOString() };
    const members: Member[] = [];
    for (const { source: frozen, quantity } of version.members) {
      const { kind, id, revision, label, unit } = frozen;
      const member: Member = { kind, id, revision, label, quantity, unit, gap: null, result: null };
      members.push(member);
      const current = await source(kind, id);
      if (current.kind !== kind || current.id !== id || current.revision < revision || unit !== current.unit
        || current.itemGroupId !== frozen.itemGroupId || Date.parse(frozen.sourceRecordedAt) > Date.parse(version.recordedAt)
        || (kind === "lot" || current.revision === revision) && (frozen.effectiveFrom !== current.effectiveFrom
          || frozen.sourceRecordedAt !== current.sourceRecordedAt)
        || kind === "lot" && (revision !== 1 || frozen.quantity > current.quantity || frozen.locationId !== current.locationId
          || current.effectiveTo && until > Date.parse(current.effectiveTo))) {
        member.gap = "source_changed";
      } else if (kind === "asset" && current.revision > revision) {
        const key = JSON.stringify([id, revision, frozen.effectiveFrom, frozen.sourceRecordedAt]);
        const entry = earlier.get(key) ?? { frozen, members: [] as Member[] };
        entry.members.push(member);
        earlier.set(key, entry);
      }
    }
    intervals.push({ ...range, revision: version.revision, label: version.label, recordedAt: version.recordedAt, members });
  }
  if (!headRevision) throw new BadRequestException("观察时点尚无此组合的已登记版本");
  await verifyEarlierProfiles(tx, history[0].after, earlier);
  const queries: AssetUtilizationQuery[] = [], consumers: Member[] = [];
  for (const { startAt, endAt, members } of intervals) for (const member of members) {
    if (member.gap) continue;
    const { kind, id } = member;
    consumers.push(member);
    queries.push(kind === "asset" ? { kind, assetId: id, startAt, endAt } : { kind, lotId: id, startAt, endAt });
  }
  const results = await read(queries);
  if (results.length !== consumers.length) throw new ServiceUnavailableException("组合成员期间不完整");
  for (const [i, member] of consumers.entries()) {
    const result = results[i];
    // 退出一块后，余下一块可成为整份成员。逐段核在册数，不能用初始数量否定退出后的全量登记，
    // 也不能把改组前的部分成员分摊成整个批次的出租量。
    if (member.kind === "lot" && result.slices.some(slice => slice.quantities.registered > member.quantity))
      member.gap = "partial_quantity";
    else if (member.kind === "lot" && result.slices.some(slice => slice.quantities.registered < member.quantity
      && !slice.issues.length)) member.gap = "source_changed";
    else member.result = result;
  }
  return { compositionId: history[0].after.id, headRevision, window, timeZone, intervals };
}
