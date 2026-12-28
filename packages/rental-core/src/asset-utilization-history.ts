/** 将原库存流水和状态事件还原为经营区间。每个来源保留原键，不能跨过断链延续上一个余额。 */
import { assetUtilizationBounds, type AssetTimeFact, type AssetTimeGap, type AssetTimeGapReason,
  type AssetTimeKind, type AssetUtilizationWindow } from "./asset-utilization";

export class UtilizationHistory {
  readonly facts: AssetTimeFact[] = [];
  readonly gaps: AssetTimeGap[] = [];
  readonly start: number;
  readonly end: number;
  readonly asOf: number;

  constructor(readonly window: AssetUtilizationWindow) {
    const { start, end, asOf } = assetUtilizationBounds(window);
    this.start = start;
    this.end = end;
    this.asOf = asOf;
  }

  add(kind: AssetTimeKind, sourceId: string, locationId: string | null, start: number, end: number, quantity = 1) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || !Number.isSafeInteger(quantity) || quantity < 0) {
      this.gap("source_conflict", this.start, this.end, sourceId);
      return;
    }
    if (start === end || end <= this.start || start >= this.end || !quantity) return;
    this.facts.push({ kind, sourceId, locationId, quantity,
      startAt: new Date(Math.max(this.start, start)).toISOString(), endAt: new Date(Math.min(this.end, end)).toISOString() });
  }

  gap(reason: AssetTimeGapReason, start = this.start, end = this.end, sourceId?: string) {
    if (start >= end || end <= this.start || start >= this.end) return;
    this.gaps.push({ reason, sourceId, startAt: new Date(Math.max(this.start, start)).toISOString(),
      endAt: new Date(Math.min(this.end, end)).toISOString() });
  }
}

export interface StockTimeEntry {
  id: string;
  createdAt: Date;
  onHandBefore: number;
  onHandAfter: number;
  quantityDelta: number;
  maintenanceQuantity: number;
  maintenanceDelta: number;
}

/** 同一地点同一事务可同时有归还转入、隔离。只有前后像能唯一串起才决定该时刻的余额，不能按 UUID 猜顺序。 */
export function readStockTimeline(history: UtilizationHistory, locationId: string, entries: readonly StockTimeEntry[],
  balance: { onHandQuantity: number; maintenanceQuantity: number; updatedAt: Date } | null) {
  if (!entries.length) {
    history.gap("ledger_missing");
    return;
  }
  let previous: StockTimeEntry | undefined;
  const emit = (entry: StockTimeEntry, until: number) => {
    const from = entry.createdAt.getTime();
    if (from >= history.end) return;
    history.add("registered", entry.id, locationId, from, until, entry.onHandAfter);
    history.add("maintenance", entry.id, locationId, from, until, entry.maintenanceQuantity);
  };
  let unknownFrom = Math.min(entries[0].createdAt.getTime(), history.start);
  for (let i = 0; i < entries.length;) {
    const at = entries[i].createdAt.getTime();
    if (!Number.isFinite(at) || i > 0 && at < unknownFrom) throw new RangeError("库存流水时序无效");
    const batch: StockTimeEntry[] = [];
    while (i < entries.length && entries[i].createdAt.getTime() === at) batch.push(entries[i++]);
    const valid = batch.every(row => row.onHandBefore >= 0 && row.onHandAfter >= 0
      && row.onHandBefore + row.quantityDelta === row.onHandAfter && row.maintenanceQuantity >= 0
      && row.maintenanceQuantity <= row.onHandAfter && row.maintenanceQuantity - row.maintenanceDelta >= 0
      && row.maintenanceQuantity - row.maintenanceDelta <= row.onHandBefore);
    let last = previous;
    // 同毫秒内有多条时，对每个前像只允许一条后继，歧义保留为缺口。
    const next = new Map(batch.map(row => [row.onHandBefore + ":" + (row.maintenanceQuantity - row.maintenanceDelta), row]));
    if (valid && next.size === batch.length) {
      let key = last ? last.onHandAfter + ":" + last.maintenanceQuantity : "0:0";
      while (next.has(key)) {
        last = next.get(key)!;
        next.delete(key);
        key = last.onHandAfter + ":" + last.maintenanceQuantity;
      }
    }
    if (next.size) {
      const incomplete = !previous && valid && batch.length === 1;
      history.gap(incomplete ? "ledger_missing" : "ledger_conflict", previous?.createdAt.getTime() ?? unknownFrom, at, batch[0].id);
      if (!valid || batch.length > 1) history.gap("ledger_conflict", at, entries[i]?.createdAt.getTime() ?? history.end, batch[0].id);
      last = valid && batch.length === 1 ? batch[0] : undefined;
    } else if (previous) emit(previous, at);
    else if (unknownFrom < at) history.gap("ledger_missing", unknownFrom, at);
    unknownFrom = at;
    previous = last;
  }
  if (!previous) history.gap("ledger_missing", unknownFrom);
  else if (previous.createdAt.getTime() >= history.end) return;
  else if (!balance || balance.updatedAt.getTime() <= history.asOf && (balance.onHandQuantity !== previous.onHandAfter
    || balance.maintenanceQuantity !== previous.maintenanceQuantity)) {
    history.gap("ledger_conflict", previous.createdAt.getTime(), history.end, previous.id);
  } else emit(previous, history.end);
}

export interface AssetSiteChange { at: number; locationId: string; sourceId: string }
export interface AssetStateEntry { id: string; createdAt: Date; fromStatus: string | null; toStatus: string; source: string }

/** 地点只从冻结的交接、调拨、签收等原时点向后延续。全空间单件在地点未知时仍能核实在册时间。 */
export function readAssetTimeline(history: UtilizationHistory, states: readonly AssetStateEntry[], sites: AssetSiteChange[],
  activatedAt: number | null, exitedAt: number | null, locationId: string | undefined) {
  const until = Math.min(history.end, exitedAt ?? history.end);
  if (activatedAt === null) {
    history.gap("activation_missing", history.start, until);
    return;
  }
  if (exitedAt !== null && exitedAt < activatedAt) history.gap("source_conflict", exitedAt, activatedAt);
  if (activatedAt >= until) return;
  const start = Math.max(activatedAt, history.start);
  const first = states[0];
  if (!first || first.source !== "onboarding" || first.fromStatus !== null) {
    history.gap("status_missing", start, until);
    return;
  }
  history.gap("status_missing", start, Math.min(until, first.createdAt.getTime()));
  sites.sort((a, b) => a.at - b.at);
  let site = 0;
  for (let i = 0; i < states.length; i++) {
    const state = states[i], next = states[i + 1];
    const from = Math.max(start, state.createdAt.getTime()), to = Math.min(until, next?.createdAt.getTime() ?? until);
    if (next && next.fromStatus !== state.toStatus && from < to) history.gap("status_missing", from, to, state.id);
    if (from >= to) continue;
    for (let at = from; at < to;) {
      while (site < sites.length && sites[site].at <= at) site++;
      const end = Math.min(to, sites[site]?.at ?? to), known = sites[site - 1]?.locationId ?? null;
      if (locationId && !known) history.gap("location_missing", at, end);
      if (!locationId || locationId === known) {
        history.add("registered", state.id, known, at, end);
        switch (state.toStatus) {
          case "MAINTENANCE": case "INSPECTION": history.add("maintenance", state.id, known, at, end); break;
          case "DISABLED": history.add("disabled", state.id, known, at, end); break;
          case "RESERVED": history.add("reserved", state.id, known, at, end); break;
        }
      }
      at = end;
    }
  }
}
