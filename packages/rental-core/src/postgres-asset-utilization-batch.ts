/** 同一获权快照内按实物或库存池合并相邻期间，再按请求地点和原顺序裁剪。间断区间各取期初。 */
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { assetUtilizationBounds, calculateAssetUtilization, type AssetTimeRange, type AssetTimeFact, type AssetTimeGap,
  type AssetUtilization, type AssetUtilizationQuery, type AssetUtilizationTarget, type AssetUtilizationWindow,
  type CompositionUtilizationView } from "./asset-utilization";
import { UtilizationHistory } from "./asset-utilization-history";
import type { CompositionMemberSource, FixedCompositionEvent } from "./fixed-compositions";

type Period = { index: number; window: AssetUtilizationWindow; target: AssetUtilizationTarget; start: number; end: number };
export interface UtilizationRead {
  target: AssetUtilizationTarget;
  history: UtilizationHistory;
  periods: Period[];
}

export function utilizationReads(queries: readonly AssetUtilizationQuery[], asOf: string) {
  const objects = new Map<string, { target: AssetUtilizationTarget; periods: Period[] }>();
  for (const [index, { startAt, endAt, ...target }] of queries.entries()) {
    const key = JSON.stringify(target.kind === "stock" ? [target.kind, target.itemGroupId, target.locationId]
      : [target.kind, target.kind === "lot" ? target.lotId : target.assetId]);
    const window = { startAt, endAt, asOf };
    const { start, end } = assetUtilizationBounds(window);
    const item = objects.get(key) ?? { target, periods: [] as Period[] };
    item.periods.push({ index, window, target, start, end });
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

/** 只有合读触及来源上限才拆批；每一子批仍在同一事务，单一期间越界向调用方明确报错。 */
export class UtilizationReadLimit extends ServiceUnavailableException {
  constructor(source: string) { super(`${source}超过读取上限，请缩小经营期间或对象范围`); }
}

export async function readBounded<T extends UtilizationRead>(batch: T[], run: (items: T[]) => Promise<void>): Promise<void> {
  try {
    await run(batch);
  } catch (error) {
    if (!(error instanceof UtilizationReadLimit)) throw error;
    // 丢弃失败合读期间已追加的事实，同一原件不能在重读时再积分一次。
    if (batch.length > 1) {
      const middle = Math.floor(batch.length / 2);
      for (const part of [batch.slice(0, middle), batch.slice(middle)]) {
        await readBounded(part.map(item => ({ ...item, history: new UtilizationHistory(item.history.window) })), run);
      }
      return;
    }
    const item = batch[0], { periods, history } = item;
    if (periods.some(part => part.start === history.start && part.end === history.end)) throw error;
    const middle = Math.floor(periods.length / 2);
    for (const part of [periods.slice(0, middle), periods.slice(middle)]) {
      const last = part.reduce((a, b) => a.end > b.end ? a : b);
      const narrower = new UtilizationHistory({ ...part[0].window, endAt: last.window.endAt });
      await readBounded([{ ...item, history: narrower, periods: part }], run);
    }
  }
}

/** 同一物件可能因改组而间隔多期出现，每轮最多带一个连续区间，便于按原键分发。 */
export function distinctBatches<T>(reads: T[], key: (read: T) => string, size = 100) {
  const rounds: T[][] = [], counts = new Map<string, number>();
  for (const read of reads) {
    const id = key(read), index = counts.get(id) ?? 0;
    (rounds[index] ??= []).push(read);
    counts.set(id, index + 1);
  }
  const batches: T[][] = [];
  for (const round of rounds) for (let i = 0; i < round.length; i += size) batches.push(round.slice(i, i + size));
  return batches;
}

/** 单次查询中每件实物都有独立的上下界，改组前后的资产无需共用最宽窗口。 */
export function assetWindows(items: { assetId: string; history: UtilizationHistory }[]) {
  const rows = items.map(({ assetId, history }) => sql`(${assetId}::text,${postgresUtc(new Date(history.start))},${postgresUtc(new Date(history.end))})`);
  return sql`(VALUES ${join(rows)}) AS requested("assetId",lo,hi)`;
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
  const { history, periods } = read;
  if (!unit) throw new ServiceUnavailableException("经营对象缺少计量单位");
  const facts = periods.length === 1 ? [history.facts] : partition<AssetTimeFact>(history.facts, periods);
  const gaps = periods.length === 1 ? [history.gaps] : partition<AssetTimeGap>(history.gaps, periods);
  for (const [i, { index, window, target }] of periods.entries()) {
    // 全空间可证在册但无地点的时间，只在按店投影时标为缺口，不把本店未知解释成零在册。
    const missing = target.kind === "asset" && target.locationId ? facts[i].flatMap(fact =>
      fact.kind === "registered" && fact.locationId === null ? [{ reason: "location_missing" as const,
        startAt: fact.startAt, endAt: fact.endAt }] : []) : [];
    results[index] = calculateAssetUtilization(target, unit, window, facts[i], missing.length ? gaps[i].concat(missing) : gaps[i]);
  }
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
    // 一个成员跨修订可出现多次，单核条数无法识别同物错期、错店或计量单位变化。
    if (!result || result.unit !== member.unit || result.window.startAt !== queries[i].startAt
      || result.window.endAt !== queries[i].endAt || result.window.asOf !== window.asOf
      || result.target.kind !== member.kind
      || result.target.kind === "asset" && (result.target.assetId !== member.id || result.target.locationId !== undefined)
      || result.target.kind === "lot" && result.target.lotId !== member.id)
      throw new ServiceUnavailableException("组合成员与原经营对象或期间不一致");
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
