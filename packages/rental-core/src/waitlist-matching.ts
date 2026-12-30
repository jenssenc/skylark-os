/** 候补只枚举本人明确接受的完整方案。原报价、资格、实际容量由同仓运行服务核验。 */
import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import type { ClientCreateQuoteRequest } from "./client-contracts";
import type { RentalHttpApplications } from "./http-applications";
import type { RentalAvailabilityRequest, RentalAvailabilityResult, RentalItemGroup, RentalQuoteSnapshotV1 } from "./contracts";
import type { RentalAvailabilitySnapshot } from "./postgres-core-facts";
import type { WaitlistHold } from "./postgres-waitlist-matching";
import { demandSchema, parseWait, waitLocations } from "./waitlist-validation";
import { compatibleWaitlistPlan, fitsWaitlistLine, waitlistPricing } from "./waitlist-matching-compatibility";
import { bufferedRentalPeriod } from "./occupancy";
import type { WaitlistCandidate, WaitlistDemand, WaitlistInventoryLine, WaitlistLine, WaitlistMatch, WaitlistShortage } from "./waitlist";

export interface WaitlistMatchInput {
  tenantId: string;
  workspaceId: string;
  customerId: string;
  demand: WaitlistDemand;
  intentId?: string;
  revision?: number;
  expiresAt?: string;
}
export interface WaitlistPlan {
  kind: WaitlistCandidate["kind"];
  request: ClientCreateQuoteRequest;
  /** 一份原需求可部分换型，几份原需求也可共用一个报价行。附件仍按原行核对。 */
  selections: Selection[];
  sourceLines: string[][];
  differences: string[];
}

const recoveryText = {
  awaitingReturn: "实物归还或仓库验收尚待确认，恢复时间待核实",
  turnaround: "部分库存仍在周转，恢复时间待核实",
  partialCleaning: "清洁库存仅部分恢复，剩余恢复时间待核实",
  restricted: "部分库存尚未解除限制，恢复时间待核实",
  reserved: "部分库存仍被预占，恢复时间待核实"
} as const;
type RecoveryEvidence = Set<keyof typeof recoveryText>;

/** 每个库存池只报一次缺口，索引回指所有共用该池的实际报价行。 */
export interface WaitlistDeficit {
  itemGroupId: string; missingQuantity: number; indexes: number[];
  recovery?: RecoveryEvidence;
}

/** 只解释本池已经参与原可用量核算的限制。预约截止、计划归还和周转结束均不产生未来恢复凭据。 */
export function waitlistRecoveryEvidence(pool: RentalAvailabilitySnapshot, hold: WaitlistHold | undefined,
  group: Pick<RentalItemGroup, "id" | "inventoryMode">, request: RentalAvailabilityRequest): RecoveryEvidence {
  const evidence: RecoveryEvidence = new Set();
  const { locationId } = request;
  const from = Date.parse(request.startAt), to = Date.parse(request.endAt);
  const consumable = group.inventoryMode === "consumable";
  for (const row of pool.reservations) {
    if (row.itemGroupId !== group.id || row.locationId !== locationId || row.quantity <= 0) continue;
    // 同批其他档期也在快照中。耗材沿原库存规则合计全部未释放份额，不等待归还。
    if (!consumable && (Date.parse(row.startAt) >= to || Date.parse(row.endAt) <= from)) continue;
    if (row.source === "asset_control") evidence.add("restricted");
    else if (!consumable && row.awaitingReturn) evidence.add("awaitingReturn");
    else evidence.add("reserved");
  }
  if (hold?.locationId === locationId) {
    if (hold.turnaround) evidence.add("turnaround");
    if (hold.partialCleaning) evidence.add("partialCleaning");
    if (!hold.turnaround && !hold.partialCleaning) evidence.add("restricted");
  }
  // DISABLED 也可能已永久退出，不能解释成正在等待解除的限制。
  if (group.inventoryMode === "serialized" && pool.assets.some(row => row.itemGroupId === group.id
    && row.locationId === locationId && row.status === "maintenance")) evidence.add("restricted");
  return evidence;
}

function recoveryReasons(evidence?: RecoveryEvidence) {
  const reasons = Object.entries(recoveryText).filter(([key]) => evidence?.has(key as keyof typeof recoveryText))
    .map(([, text]) => text);
  return reasons.length ? reasons : ["当前可用库存不足，补足时间待核实"];
}

/** 同一位客户、同一取货店的相邻方案在同一次只读事务内核对，限制持锁及等待时间。 */
export const WAITLIST_SUPPLY_BATCH_SIZE = 4;

const iso = (time: number) => new Date(time).toISOString();
const hour = 3_600_000;
const maxPlans = 32;
const maxDates = 9;
const maxQuoteGroups = 100;
const preference = { original: 0, reschedule: 1, location: 2, substitute: 3 } as const;

function times(demand: WaitlistDemand, observed: number) {
  const start = Date.parse(demand.startAt), end = Date.parse(demand.endAt);
  const earliest = Date.parse(demand.earliestStartAt ?? demand.startAt);
  const latest = Date.parse(demand.latestStartAt ?? demand.startAt);
  const options = new Set<number>();
  const offer = (time: number) => {
    if (time >= earliest && time > observed && time <= latest && options.size < maxDates) options.add(time);
  };
  offer(start);
  offer(earliest);
  offer(latest);
  const anchor = Math.max(start, start + Math.ceil((observed - start) / hour) * hour);
  offer(anchor);
  for (let offset = 1; offset <= maxDates; offset++) {
    offer(anchor + hour * offset);
    offer(anchor - hour * offset);
  }
  return { start, end, duration: end - start, flexible: earliest !== latest,
    options: [...options].sort((a, b) => Math.abs(a - start) - Math.abs(b - start) || a - b) };
}

type Selection = { original: WaitlistLine; itemGroupId: string; quantity: number };
type DefaultUnit = ReturnType<typeof waitlistPricing>["defaultUnit"];
function* selections(line: WaitlistLine, models: string[], quantity = line.quantity): Generator<Selection[]> {
  // 优先留足原件，再轮询整行替代。不能让十几个整行备选挤掉只需替换一件的方案。
  const split = quantity > 1 && line.usageQuantity === undefined && !line.pricingGroupId;
  for (const itemGroupId of models) {
    if (split && models[0] === line.itemGroupId && itemGroupId !== line.itemGroupId)
      yield [{ original: line, itemGroupId: line.itemGroupId, quantity: quantity - 1 }, { original: line, itemGroupId, quantity: 1 }];
    yield [{ original: line, itemGroupId, quantity }];
  }
  if (!split || models.length < 2) return;
  for (let replaced = 1; replaced < quantity; replaced++) {
    for (let i = 0; i < models.length - 1; i++) {
      if (replaced === 1 && models[i] === line.itemGroupId) continue;
      for (const rest of selections(line, models.slice(i + 1), replaced)) {
        yield [{ original: line, itemGroupId: models[i], quantity: quantity - replaced }, ...rest];
      }
    }
  }
}

/** 同一价组只准一行。先交集每份原需求许可且满足硬条件的型号，保留各自附件和数量。 */
function* pricedSelections(lines: WaitlistLine[], models: string[]): Generator<Selection[]> {
  for (const itemGroupId of models) yield lines.map(original => ({ original, itemGroupId, quantity: original.quantity }));
}

function selectionStreams(lines: WaitlistLine[], fits: ((line: WaitlistLine, id: string) => boolean) | undefined,
  explain?: (reason: string) => void, defaultUnit?: DefaultUnit) {
  const prices = new Map<string, { lines: WaitlistLine[]; models: string[] }>();
  const families: Array<{ lines: WaitlistLine[]; models: string[] }> = [];
  for (const line of lines) {
    const models = [...new Set([line.itemGroupId, ...line.alternativeItemGroupIds ?? []])].filter(id => !fits || fits(line, id));
    if (!models.length) return;
    if (line.quantity > 1 && models.length > 1) {
      if (line.pricingGroupId) explain?.("同一定价分组只能按一个型号报价，已保留整行选型");
      else if (line.usageQuantity !== undefined) explain?.("同一份用量不能拆分计价，已保留整行选型");
    }
    const price = line.pricingGroupId && prices.get(line.pricingGroupId);
    if (!price) {
      const family = { lines: [line], models };
      families.push(family);
      if (line.pricingGroupId) prices.set(line.pricingGroupId, family);
      continue;
    }
    const first = price.lines[0];
    const common = price.models.filter(id => models.includes(id));
    const unit = defaultUnit?.(line.pricingGroupId);
    if (!common.length || (first.pricingUnit ?? unit) !== (line.pricingUnit ?? unit)
      || first.usageQuantity !== undefined || line.usageQuantity !== undefined) {
      explain?.("同一定价分组的需求行缺少可合并报价的共同型号或计价条件");
      return;
    }
    if (first.itemGroupId !== line.itemGroupId) explain?.("同一定价分组只能按一个型号报价，已保留各行共同接受的型号");
    price.lines.push(line);
    price.models = common;
  }
  return families.map(({ lines, models }) => lines.length === 1 ? selections(lines[0], models) : pricedSelections(lines, models));
}

/** 原报价对每个型号或定价组只接受一行。仅合计同一实际型号、同一计价依据的件数。 */
function quoteLines(selected: Selection[], defaultUnit?: DefaultUnit) {
  const lines: ClientCreateQuoteRequest["lines"] = [];
  const sourceLines: string[][] = [];
  const indexes = new Map<string, number>();
  for (const { itemGroupId, quantity, original } of selected) {
    const { lineId, pricingGroupId, pricingUnit, usageQuantity } = original;
    const key = pricingGroupId ?? itemGroupId;
    const index = indexes.get(key);
    if (index !== undefined) {
      const line = lines[index];
      const unit = defaultUnit?.(pricingGroupId);
      if (line.itemGroupId !== itemGroupId || line.pricingGroupId !== pricingGroupId
        || (line.pricingUnit ?? unit) !== (pricingUnit ?? unit)
        || line.usageQuantity !== undefined || usageQuantity !== undefined) return;
      // 一行显式选择默认单位，另一行省略时可合报。保留显式要求，试算仍要逐行对回。
      if (pricingUnit) line.pricingUnit = pricingUnit;
      line.quantity += quantity;
      sourceLines[index].push(lineId);
    } else {
      indexes.set(key, lines.length);
      lines.push({ itemGroupId, quantity, ...(pricingGroupId ? { pricingGroupId } : {}),
        ...(pricingUnit ? { pricingUnit } : {}), ...(usageQuantity !== undefined ? { usageQuantity } : {}) });
      sourceLines.push([lineId]);
    }
  }
  if (lines.length <= maxQuoteGroups) return { lines, sourceLines };
}

/** 先给各行一次替换机会，再尝试多行同时换型。只向右扩展，避免同一组选择因替换顺序不同重复入队。 */
function* combinations<T>(streams: Generator<T>[]): Generator<T[]> {
  // 预算限制的是整单方案数。只在队列扩展到某一行时取下一种搭配，避免每行都预生成整份预算。
  const choices: { stream: Generator<T>; options: T[] }[] = [];
  for (const stream of streams) {
    const first = stream.next();
    if (first.done) return;
    choices.push({ stream, options: [first.value] });
  }
  const queue = [{ indexes: streams.map(() => 0), first: 0 }];
  for (const { indexes, first } of queue) {
    yield indexes.map((choice, i) => choices[i].options[choice]);
    for (let i = first; i < streams.length && queue.length <= maxPlans; i++) {
      const { stream, options } = choices[i];
      if (indexes[i] + 1 === options.length) {
        const option = stream.next();
        if (option.done) continue;
        options.push(option.value);
      }
      const next = indexes.slice();
      next[i]++;
      queue.push({ indexes: next, first: i });
    }
  }
}

type Place = Pick<WaitlistDemand, "fulfillmentMode" | "fulfillmentLocationId" | "returnLocationId">;
function placeKey(place: Place) {
  return JSON.stringify([place.fulfillmentMode, place.fulfillmentLocationId, place.returnLocationId ?? place.fulfillmentLocationId]);
}

function planDifferences(demand: WaitlistDemand, request: ClientCreateQuoteRequest, selections: Selection[]) {
  const { startAt, endAt, fulfillmentMode, fulfillmentLocationId, returnLocationId } = request;
  const differences: string[] = [];
  if (Date.parse(startAt) !== Date.parse(demand.startAt))
    differences.push(`取还时间由 ${demand.startAt} 至 ${demand.endAt} 改为 ${startAt} 至 ${endAt}（UTC）`);
  if (placeKey(request) !== placeKey(demand))
    differences.push(`履约 ${fulfillmentMode}，领取 ${fulfillmentLocationId}，归还 ${returnLocationId ?? fulfillmentLocationId}`);
  for (const { original, quantity, itemGroupId } of selections) {
    if (itemGroupId !== original.itemGroupId)
      differences.push(`行 ${original.lineId} 的 ${quantity} 件由 ${original.itemGroupId} 改为 ${itemGroupId}`);
    else if (quantity < original.quantity) differences.push(`行 ${original.lineId} 保留原型号 ${itemGroupId} ×${quantity}`);
  }
  return differences;
}

function searchWindows(demand: WaitlistDemand, starts: number[], accepts?: (place: Place) => boolean) {
  const original = !accepts || accepts(demand);
  const windows = original ? starts.map(start => ({ place: demand as Place, start, moved: false })) : [];
  const seen = new Set([placeKey(demand)]);
  const alternatives = (demand.alternativeLocations ?? []).filter(place => {
    const key = placeKey(place);
    if (seen.has(key)) return false;
    seen.add(key);
    return !accepts || accepts(place);
  });
  // 同店改期优先，跨店按同一时点轮询，避免一家店的全部日期挤掉后续地点。
  const firstRound = windows.length + alternatives.length;
  for (const start of starts) for (const place of alternatives) windows.push({ place, start, moved: true });
  return { windows, firstRound };
}

/** 日期和型号交错展开，各自靠前的选项优先。防止一个地点或一个备选用完全部名额。 */
function* windowChoices<T, V>(times: T[], options: V[]) {
  for (let rank = 0; rank < times.length + options.length - 1; rank++) {
    const first = Math.max(0, rank - times.length + 1);
    for (let index = first; index <= Math.min(rank, options.length - 1); index++)
      yield [times[rank - index], options[index]] as const;
  }
}

/** 固定顺序先原样、改期、其它地点，再看替代。连续窗口只抽查有限时点，必须保留未查全标志。 */
export function waitlistPlans(demand: WaitlistDemand, observed: number, fits?: (line: WaitlistLine, id: string) => boolean,
  accepts?: (place: Place) => boolean, explain?: (reason: string) => void, defaultUnit?: DefaultUnit) {
  const period = times(demand, observed);
  const { windows, firstRound } = searchWindows(demand, period.options, accepts);
  const plans: WaitlistPlan[] = [];
  if (!windows.length) return { plans, incomplete: false };
  const streams = selectionStreams(demand.lines, fits, explain, defaultUnit);
  if (!streams) return { plans, incomplete: false };
  const order = new Map(demand.lines.map((line, index) => [line.lineId, index]));
  let incomplete = period.flexible;
  const variants = [];
  let visited = 0;
  for (const choices of combinations(streams)) {
    if (++visited > maxPlans) { incomplete = true; break; }
    const selected = choices.flat().sort((a, b) => order.get(a.original.lineId)! - order.get(b.original.lineId)!);
    const priced = quoteLines(selected, defaultUnit);
    if (!priced) {
      explain?.("原报价无法合并部分计价行，尚未查全");
      incomplete = true;
      continue;
    }
    const substitute = selected.some(row => row.itemGroupId !== row.original.itemGroupId);
    variants.push({ selected, priced, substitute });
  }
  const original = variants[0] && !variants[0].substitute ? variants.shift() : undefined;
  const originalLimit = Math.max(firstRound, Math.ceil(maxPlans / 2), maxPlans - windows.length * variants.length);
  const originalWindows = original ? windows.slice(0, originalLimit) : [];
  if (original && originalWindows.length < windows.length) incomplete = true;
  const rounds = original ? [{ times: originalWindows, options: [original] }] : [];
  if (variants.length) rounds.push({ times: windows, options: variants });
  for (const { times, options } of rounds) {
    for (const [{ place, start, moved }, { selected, priced, substitute }] of windowChoices(times, options)) {
      if (plans.length >= maxPlans) return { plans, incomplete: true };
      const { fulfillmentLocationId, fulfillmentMode, returnLocationId } = place;
      const startAt = iso(start), endAt = iso(start + period.duration);
      const request: ClientCreateQuoteRequest = { startAt, endAt, fulfillmentLocationId, fulfillmentMode,
        ...(returnLocationId ? { returnLocationId } : {}),
        ...(demand.deliveryAddressId && ["delivery", "onsite_delivery"].includes(fulfillmentMode)
          ? { deliveryAddressId: demand.deliveryAddressId } : {}),
        ...(demand.services ? { services: structuredClone(demand.services) } : {}),
        lines: priced.lines };
      plans.push({ kind: substitute ? "substitute" : moved ? "location" : start !== period.start ? "reschedule" : "original",
        request, selections: selected, sourceLines: priced.sourceLines, differences: planDifferences(demand, request, selected) });
    }
  }
  return { plans, incomplete };
}

/** 只用原库存返回的缺口安排试算顺序。套装按每套实际减少的必需件数向上取整，
 * 候选始终是客户允许的整套型号。每个方案仍走原报价、整单库存与实物适配。 */
function prioritizeShortfall(plans: WaitlistPlan[], current: WaitlistPlan, remainingFrom: number, deficits: WaitlistDeficit[],
  guide: { demand: WaitlistDemand; groups: ReadonlyMap<string, RentalItemGroup>; alternatives: ReadonlyMap<string, string[]>;
    guided: Set<WaitlistPlan>; defaultUnit: DefaultUnit }) {
  const { demand, groups, alternatives, guided, defaultUnit } = guide;
  const next = plans.findIndex((plan, index) => index >= remainingFrom && plan.kind === "substitute");
  const first = next < 0 ? plans.length : next;
  if (first >= maxPlans || !deficits.length || !alternatives.size) return;
  const missing = new Map(deficits.map(row => [row.itemGroupId, row.missingQuantity]));
  const pools = new Map<string, Map<string, number>>();
  function usage(id: string) {
    const cached = pools.get(id);
    if (cached) return cached;
    const units = new Map<string, number>();
    const group = groups.get(id)!;
    if (group.inventoryMode === "bundle") {
      for (const part of group.bundleComponents) {
        if (!part.optional && missing.has(part.itemGroupId)) units.set(part.itemGroupId, part.quantity);
      }
    } else if (missing.has(id)) units.set(id, 1);
    pools.set(id, units);
    return units;
  }
  // 不把余量再次塞回同一行已用完的型号。来源行与最终选型相同的组合只试一次。
  const used = new Map<string, Set<string>>();
  const prices = new Map<string, WaitlistLine[]>();
  for (const { original, itemGroupId } of current.selections) {
    const ids = used.get(original.lineId) ?? new Set<string>();
    ids.add(itemGroupId);
    used.set(original.lineId, ids);
    if (original.pricingGroupId) {
      const lines = prices.get(original.pricingGroupId) ?? [];
      lines.push(original);
      prices.set(original.pricingGroupId, lines);
    }
  }
  function* swaps({ original, itemGroupId }: Selection) {
    const priced = original.pricingGroupId ? prices.get(original.pricingGroupId) : undefined;
    if (priced && original !== priced[0]) { yield undefined; return; }
    const before = usage(itemGroupId);
    if (before.size) for (const id of alternatives.get(original.lineId) ?? []) {
      if (used.get(original.lineId)?.has(id)) continue;
      if (priced?.some(row => !alternatives.get(row.lineId)?.includes(id))) continue;
      const after = usage(id);
      const saved = new Map<string, number>();
      for (const pool of missing.keys()) {
        const delta = (before.get(pool) ?? 0) - (after.get(pool) ?? 0);
        if (delta) saved.set(pool, delta);
      }
      if ([...saved.values()].some(delta => delta > 0)) yield { id, saved };
    }
    // 共享同一组件时也尝试保留这一行，由其他受权行补缺。
    yield undefined;
  }
  const place = placeKey(current.request);
  const sameWindow = (plan: WaitlistPlan) => plan.request.startAt === current.request.startAt && placeKey(plan.request) === place;
  const key = (rows: Selection[]) => JSON.stringify(rows.map(row => [row.original.lineId, row.itemGroupId, row.quantity]).sort());
  const seen = new Set(plans.filter((plan, i) => (i < first || guided.has(plan)) && sameWindow(plan)).map(plan => key(plan.selections)));
  const priority: WaitlistPlan[] = [];
  const limit = Math.ceil((maxPlans - first) / 2);
  for (const choices of combinations(current.selections.map(swaps))) {
    const remaining = new Map(missing);
    const selected: Selection[] = [];
    const groupChoice = new Map<string, string>();
    for (const [index, row] of current.selections.entries()) {
      const { original, quantity } = row;
      const price = original.pricingGroupId;
      if (price && groupChoice.has(price)) {
        selected.push({ ...row, itemGroupId: groupChoice.get(price)! });
        continue;
      }
      const swap = choices[index];
      let needed = 0;
      if (swap) for (const [pool, delta] of swap.saved) {
        if (delta > 0) needed = Math.max(needed, Math.ceil(remaining.get(pool)! / delta));
      }
      if (!swap || !needed) {
        selected.push(row);
        continue;
      }
      const wholeLine = price || original.usageQuantity !== undefined;
      const moved = wholeLine ? quantity : Math.min(quantity, needed);
      if (moved < quantity) selected.push({ ...row, quantity: quantity - moved });
      selected.push({ original, itemGroupId: swap.id, quantity: moved });
      if (price) groupChoice.set(price, swap.id);
      const changed = price ? prices.get(price)!.reduce((sum, line) => sum + line.quantity, 0) : moved;
      for (const [pool, delta] of swap.saved) remaining.set(pool, remaining.get(pool)! - changed * delta);
    }
    if ([...remaining.values()].some(amount => amount > 0) || selected.every(row => row.itemGroupId === row.original.itemGroupId)) continue;
    const signature = key(selected);
    if (seen.has(signature)) continue;
    const priced = quoteLines(selected, defaultUnit);
    if (!priced) continue;
    seen.add(signature);
    const request = { ...current.request, lines: priced.lines };
    priority.push({ kind: "substitute", selections: selected, sourceLines: priced.sourceLines,
      request, differences: planDifferences(demand, request, selected) });
    if (priority.length >= limit) break;
  }
  if (!priority.length) return;
  for (const plan of priority) guided.add(plan);
  const rest = plans.slice(first).filter(plan => guided.has(plan) || !sameWindow(plan) || !seen.has(key(plan.selections)));
  // 各地点和时间先轮到一份能消除当地缺口的选型。原档期优先试一份，再继续核原型号改期。
  const rounds = new Map<string, number>();
  const ranked = [...rest.filter(plan => guided.has(plan)), ...priority].map(plan => {
    const window = JSON.stringify([placeKey(plan.request), plan.request.startAt]);
    const rank = rounds.get(window) ?? 0;
    rounds.set(window, rank + 1);
    return { plan, rank };
  });
  const ordered = ranked.sort((a, b) => a.rank - b.rank).map(row => row.plan);
  plans.splice(first, plans.length - first, ...ordered.concat(rest.filter(plan => !guided.has(plan))).slice(0, maxPlans - first));
  if (current.kind === "original" && first > remainingFrom) {
    const [nearest] = plans.splice(first, 1);
    plans.splice(remainingFrom, 0, nearest);
  }
}

/** 原报价冻结套装的全部成员，含备选件。读口的上限按去重后的型号数计，超限时不能推断库存不足。 */
function quoteGroupIds(plan: WaitlistPlan, groups: ReadonlyMap<string, RentalItemGroup>) {
  const ids = new Set<string>();
  for (const { itemGroupId } of plan.selections) {
    if (ids.has(itemGroupId)) continue;
    ids.add(itemGroupId);
    const group = groups.get(itemGroupId);
    if (!group) throw new ServiceUnavailableException("候补方案缺少原目录型号");
    for (const part of group.bundleComponents) ids.add(part.itemGroupId);
    if (ids.size > maxQuoteGroups) return;
  }
  return ids;
}

/** 原定价组可以补充默认计价单位与成员快照，不能改换候选已经点明的型号或履约条件。 */
function matchesPlan(request: RentalQuoteSnapshotV1["request"], plan: ClientCreateQuoteRequest) {
  return request.startAt === plan.startAt && request.endAt === plan.endAt && placeKey(request) === placeKey(plan)
    && request.deliveryAddressId === plan.deliveryAddressId && !request.deliveryAddressDraft
    && request.lines.length === plan.lines.length && request.lines.every((line, index) => {
      const selected = plan.lines[index];
      return line.reservationPrecision === "exact_model" && line.itemGroupId === selected.itemGroupId
        && line.pricingGroupId === selected.pricingGroupId && line.quantity === selected.quantity
        && line.usageQuantity === selected.usageQuantity && (!selected.pricingUnit || line.pricingUnit === selected.pricingUnit);
    });
}

type MatchCore = Pick<RentalHttpApplications["core"], "readBusinessContext" | "resolvePricingGroupQuotePreview"
  | "readWaitlistSupply" | "readWaitlistSupplyBatch">;
type MatchBusiness = Pick<RentalHttpApplications["business"], "previewWaitlistQuote">;
type PreparedPlan = Awaited<ReturnType<MatchBusiness["previewWaitlistQuote"]>> & {
  plan: WaitlistPlan;
  evidence: Exclude<ReturnType<typeof compatibleWaitlistPlan>, "incomplete" | null>;
};

/** 原报价可能合并同型号的多条需求。先核对整行数量，再将同一次库存裁定还原至原清单顺序。 */
function originalInventoryLines(input: WaitlistMatchInput, plan: WaitlistPlan, quote: RentalQuoteSnapshotV1,
  inventory: RentalAvailabilityResult, deficits: WaitlistDeficit[]): WaitlistInventoryLine[] {
  const lines = input.demand.lines.map<WaitlistInventoryLine>(({ lineId, itemGroupId, quantity }) =>
    ({ lineId, itemGroupId, quantity, unit: null, status: "unknown" }));
  const remaining = new Map(lines.map(line => [line.lineId, line]));
  // 原查货事务已逐份比对冻结库存快照。单位只取该份报价的原型号，套装不能借用短缺组件的单位。
  const basis = quote.inventoryBasis;
  if (!basis || basis.tenantId !== input.tenantId || basis.workspaceId !== input.workspaceId) return lines;
  const groups = new Map(basis.groups.map(group => [group.id, group]));
  const affected = new Set(deficits.flatMap(pool => pool.indexes));
  for (const [index, stock] of inventory.lines.entries()) {
    const sources = plan.sourceLines[index].map(id => {
      const line = remaining.get(id);
      if (!line || line.itemGroupId !== stock.itemGroupId) throw new ServiceUnavailableException("候补原清单与查货型号不一致");
      remaining.delete(id);
      return line;
    });
    if (sources.reduce((sum, line) => sum + line.quantity, 0) !== stock.requestedQuantity)
      throw new ServiceUnavailableException("候补原清单与查货数量不一致");
    const group = groups.get(stock.itemGroupId);
    if (group?.tenantId !== input.tenantId || !group.unit?.trim()) continue;
    for (const line of sources) {
      line.unit = group.unit;
      // 单行数量可能足够，但必需组件与散租行争用同一库存池。保留整单核算回写的逐行结果。
      if (stock.available) line.status = "satisfied";
      else if (affected.has(index)) line.status = "blocked";
    }
  }
  if (remaining.size) throw new ServiceUnavailableException("候补原清单缺少查货行");
  return lines;
}

/** 缺件必须指向实际不足的报价行或其必需件。每个池只准出现一次，避免重复计量或覆盖缺口。 */
function shortageLines(plan: WaitlistPlan, inventory: RentalAvailabilityResult, deficits: WaitlistDeficit[],
  groups: ReadonlyMap<string, RentalItemGroup>): WaitlistShortage[] {
  if (!deficits.length) return [];
  // 只核缺口的原行归属，不从缺量倒推任何一行有货。套装和散租共同依赖一池时，少一行也不能发布。
  const affected = new Map<string, Set<number>>();
  for (const deficit of deficits) {
    if (!deficit?.itemGroupId || affected.has(deficit.itemGroupId))
      throw new ServiceUnavailableException("候补缺件库存池缺失或重复");
    affected.set(deficit.itemGroupId, new Set());
  }
  for (const [index, line] of inventory.lines.entries()) {
    const group = groups.get(line.itemGroupId);
    if (!group) throw new ServiceUnavailableException("候补查货的原型号待核实");
    if (group.inventoryMode === "bundle") {
      for (const part of group.bundleComponents) if (!part.optional) affected.get(part.itemGroupId)?.add(index);
    } else affected.get(group.id)?.add(index);
  }
  return deficits.map(({ itemGroupId, missingQuantity, indexes, recovery }) => {
    const expected = affected.get(itemGroupId)!;
    if (!Number.isSafeInteger(missingQuantity) || missingQuantity <= 0 || !Array.isArray(indexes) || !indexes.length
      || indexes.length !== expected.size || new Set(indexes).size !== indexes.length
      || indexes.some(index => !expected.has(index) || !plan.sourceLines[index]?.length || inventory.lines[index]?.available !== false))
      throw new ServiceUnavailableException("候补缺件来源不完整");
    const ids = [...new Set(indexes.flatMap(index => plan.sourceLines[index]))];
    return { lineId: ids[0], lineIds: ids, itemGroupId, missingQuantity,
      ...(plan.kind === "original" && { recoveryReasons: recoveryReasons(recovery) }),
      reason: ids.length === 1 ? "必要库存不足" : "多行共用库存不足，涉及需求行 " + ids.join("、") };
  });
}

/** 与正式重新报价比较稳定交易条件。报价号和本次观察时间不参与，地址只进入摘要。 */
export function waitlistQuoteTerms(quote: RentalQuoteSnapshotV1) {
  const { currency, payableAmount, depositAmount, receivableAmount, preAuthAmount, taxRate, taxAmount, ruleVersion,
    priceVersionId, categoryVersionId, capabilitySnapshot, capabilityRequirementsSnapshot, inventoryBasis,
    serviceSnapshots, request, deliveryAddressSnapshot, membershipSnapshot, pricingContext } = quote;
  const qualification = quote.ruleSnapshot.qualification;
  const qualifications = qualification.required ? membershipSnapshot?.qualifications
    .filter(row => qualification.documentTypes.includes(row.qualificationType))
    .map(({ id, qualificationType, status, expiresAt, updatedAt }) => ({ id, qualificationType, status, expiresAt, updatedAt }))
    .sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1) : undefined;
  return requestFingerprint({ currency, payableAmount, depositAmount, receivableAmount, preAuthAmount, taxRate, taxAmount,
    ruleVersion, priceVersionId, categoryVersionId, capabilitySnapshot, capabilityRequirementsSnapshot, inventoryBasis,
    qualifications, membershipPlan: membershipSnapshot?.personalPlan?.planVersionId,
    policy: pricingContext?.marketing?.policyRevision, offer: pricingContext?.marketing?.selected,
    decisions: quote.capabilityDecisions?.map(({ id, at, ...terms }) => terms),
    rule: quote.ruleSnapshot, calendar: quote.calendarVersion, pricing: quote.pricingPlanVersion, amounts: quote.rentalLineAmounts,
    rental: quote.rentalAmount, fulfillment: quote.fulfillmentAmount, discounts: quote.appliedDiscountPlanIds,
    serviceSnapshots, request, deliveryAddressSnapshot });
}

function unavailable(error: unknown) {
  // 只折叠确切的依赖不可用，身份、委托或地点失权必须终止整次观察。
  if (error instanceof HttpException) return error.getStatus() === 408 || error.getStatus() >= 500;
  return error instanceof Error && "code" in error && ["P1001", "P1002", "P1008", "P1017", "P2024", "P2028", "P2034"].includes(String(error.code));
}

function candidateOf(input: WaitlistMatchInput, plan: WaitlistPlan, quote: RentalQuoteSnapshotV1,
  observedAt: string, compatibility: string[]): WaitlistCandidate {
  const { kind, request } = plan;
  const expires = Math.min(Date.parse(quote.expiresAt), Date.parse(request.startAt), input.expiresAt ? Date.parse(input.expiresAt) : Infinity);
  if (!(expires > Date.now())) throw new ServiceUnavailableException("候补试算依据已失效");
  const terms = waitlistQuoteTerms(quote);
  const candidateId = requestFingerprint({ input, kind, request, terms });
  const { qualification, fulfillment } = quote.ruleSnapshot;
  const differences = [...plan.differences, "试算应付 " + quote.payableAmount + " " + quote.currency,
    "押金 " + quote.depositAmount + "，预授权 " + quote.preAuthAmount,
    `领取前准备 ${fulfillment.pickupBufferMinutes ?? 0} 分钟，归还后周转 ${fulfillment.returnBufferMinutes ?? 0} 分钟`,
    qualification.required ? "已核验所需资格，最低有效天数 " + qualification.minimumValidityDays : "当前规则无需额外资格"];
  for (const service of quote.serviceSnapshots) differences.push(service.serviceName + "，" + service.serviceLocationId
    + "，" + service.scheduledStartAt + " 至 " + service.scheduledEndAt);
  const budget = input.demand.budget;
  if (budget && budget.currency !== quote.currency) differences.push("预算币种不同，未换算");
  else if (budget && quote.payableAmount > budget.amount) differences.push("试算超过偏好预算");
  return { candidateId, kind, request, observedAt, expiresAt: iso(expires), differences,
    basis: ["库存与周转已按整单复核，未锁货", "报价规则 " + quote.ruleVersion, "价格版本 " + (quote.priceVersion ?? quote.priceVersionId),
      ...compatibility] };
}

/** 只在候补已核本人、受托或通知范围后调用。一次观察不保存报价，正式选择仍走原报价和建单。 */
export function createWaitlistMatcher(core: MatchCore, business: MatchBusiness) {
  return async (value: WaitlistMatchInput): Promise<WaitlistMatch> => {
    const input = { ...value, demand: parseWait(demandSchema, value.demand) };
    const { tenantId, workspaceId, customerId, demand } = input;
    const identity = getRentalHumanRequestIdentity();
    if (!identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
      || !customerId || !["client", "operator", "staff"].includes(identity.audience ?? "")
      || identity.audience === "client" && identity.userId !== customerId) throw new ForbiddenException("候补观察需要当前受权身份");
    const binding = requestFingerprint(identity), observed = Date.now(), observedAt = iso(observed);
    const assertCurrent = () => {
      const current = getRentalHumanRequestIdentity();
      if (!current || requestFingerprint(current) !== binding) throw new ForbiddenException("候补查货期间身份或范围变化");
    };
    const permitted = getRequestLocationIds();
    if (permitted && waitLocations(demand).some(id => !permitted.includes(id))) throw new ForbiddenException("候补地点不在当前授权范围");
    if (Date.parse(demand.latestStartAt ?? demand.startAt) <= observed || input.expiresAt && !(Date.parse(input.expiresAt) > observed))
      return { observedAt, status: "unsupported", complete: true, candidates: [], shortages: [], reasons: ["已超过可办理时段"] };
    const context = await core.readBusinessContext(tenantId).catch(error => {
      if (!unavailable(error)) throw error;
      return undefined;
    });
    assertCurrent();
    if (!context?.categoryVersionId || context.categoryAdoptionRevision === undefined || context.profile.tenantId !== tenantId
      || context.settings.tenantId !== tenantId)
      return { observedAt, status: "unavailable", complete: false, candidates: [], shortages: [], reasons: ["当前品类依据暂不可核实"] };
    const groups = new Map(context.groups.map(group => [group.id, group]));
    const places = new Map(context.locations.filter(row => row.tenantId === tenantId && row.status === "enabled").map(row => [row.id, row]));
    const operators = new Map(context.operators.filter(row => row.tenantId === tenantId && row.status === "enabled").map(row => [row.id, row]));
    const candidates: WaitlistCandidate[] = [], shortages: WaitlistShortage[] = [];
    let originalInventory: WaitlistInventoryLine[] | undefined;
    const withinBudget = new Set<string>();
    const reasons = new Set<string>();
    const alternatives = new Map<string, string[]>();
    const guided = new Set<WaitlistPlan>();
    const pricing = waitlistPricing(context);
    const guide = { demand, groups, alternatives, guided, defaultUnit: pricing.defaultUnit };
    const { plans, incomplete } = waitlistPlans(demand, observed, (line, id) => {
      if (line.pricingGroupId && !pricing.includes(line.pricingGroupId, id)) {
        reasons.add("部分型号无法按所选定价分组报价");
        return false;
      }
      if (!fitsWaitlistLine(context, groups, line, id, undefined, pricing)) {
        reasons.add("部分型号不满足原目录、计价分组、套装或必要规格条件");
        return false;
      }
      if (line.alternativeItemGroupIds?.length) {
        const ids = alternatives.get(line.lineId) ?? [];
        ids.push(id);
        alternatives.set(line.lineId, ids);
      }
      return true;
    }, ({ fulfillmentLocationId, returnLocationId, fulfillmentMode }) => {
      // 目录已能排除的取还组合不占试算名额。留下的组合仍由原履约准入和报价事务裁定。
      const pickup = places.get(fulfillmentLocationId), dropoff = places.get(returnLocationId ?? fulfillmentLocationId);
      const operator = pickup?.operatorId && operators.get(pickup.operatorId);
      const delivery = fulfillmentMode === "delivery" || fulfillmentMode === "onsite_delivery";
      if (delivery && (context.category.businessModel.deliveryDestination === "customer_address") !== Boolean(demand.deliveryAddressId)) {
        reasons.add("配送地址与当前品类的履约要求不符");
        return false;
      }
      if (context.settings.fulfillment.enabledModes.includes(fulfillmentMode) && operator
        && (fulfillmentMode !== "partner_pickup_return" || operator.type === "partner")
        && pickup.capabilities.includes(delivery ? "delivery" : "pickup") && dropoff?.capabilities.includes("return")
        && dropoff.operatorId && operators.has(dropoff.operatorId)) return true;
      reasons.add("部分取还地点或履约方式当前不可用");
      return false;
    }, reason => reasons.add(reason), pricing.defaultUnit);
    let complete = !incomplete, failed = false, restricted = false, shortage = false;
    const limit = observed + 8000;
    function handleFailure(error: unknown) {
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        reasons.add("部分型号、地点、服务或租期不满足原报价条件");
      } else if (error instanceof ConflictException) {
        restricted = true;
        reasons.add("资格、品类规则或原报价依据受限，请重新核对");
      } else if (unavailable(error)) {
        failed = true;
        complete = false;
        reasons.add("部分原库存、资格或报价资料暂不可核实");
      } else throw error;
    }
    const prepare = async (plan: WaitlistPlan): Promise<PreparedPlan | undefined> => {
      assertCurrent();
      const { fulfillmentLocationId } = plan.request;
      try {
        const request = await core.resolvePricingGroupQuotePreview(tenantId, { ...plan.request, customerType: "personal",
          customerId, bookingIdentity: { bookingIdentity: "personal" } }, context);
        if (request.customerId !== customerId || !matchesPlan(request, plan.request))
          throw new ServiceUnavailableException("原定价分组与候选方案不一致");
        const { quote, verify } = await business.previewWaitlistQuote(tenantId, context, request);
        if (quote.tenantId !== tenantId || quote.categoryVersionId !== context.categoryVersionId
          || requestFingerprint(quote.request) !== requestFingerprint(request) || !quote.priceVersionId || !quote.ruleVersion
          || !quote.currency || !(Date.parse(quote.expiresAt) > Date.now())
          || ![quote.payableAmount, quote.depositAmount, quote.preAuthAmount, quote.receivableAmount].every(Number.isFinite)
          || quote.serviceSnapshots.length !== (plan.request.services?.length ?? 0)
          || quote.serviceSnapshots.some((row, index) => {
            const selected = plan.request.services?.[index];
            return !selected || row.workspaceId !== workspaceId || !places.has(row.serviceLocationId)
              || row.serviceId !== selected.serviceId || row.quantity !== selected.quantity
              || row.serviceLocationId !== (selected.serviceLocationId ?? fulfillmentLocationId)
              || row.scheduledStartAt !== (selected.scheduledStartAt ?? plan.request.startAt)
              || row.scheduledEndAt !== (selected.scheduledEndAt ?? plan.request.endAt);
          }))
          throw new ServiceUnavailableException("试算与原清单或当前空间依据不一致");
        const evidence = compatibleWaitlistPlan(context, groups, plan, quote, limit, pricing);
        if (evidence === "incomplete") {
          complete = false;
          reasons.add("器材组合超出本次核对范围，请收窄清单后再查");
          return;
        }
        if (!evidence) {
          reasons.add("部分方案的规格、附件适配或品类能力依据不足");
          return;
        }
        return { plan, quote, verify, evidence };
      } catch (error) { handleFailure(error); }
    };
    function accept({ plan, evidence, quote }: PreparedPlan, supply: Awaited<ReturnType<MatchCore["readWaitlistSupply"]>>, remainingFrom: number) {
      if (!supply || !Array.isArray(supply.deficits)) throw new ServiceUnavailableException("候补查货缺少原库存裁定");
      const { fulfillmentLocationId } = plan.request;
      const { inventory, physicalInventory = inventory, deficits, services, pendingReturn, documentRestricted, equipment } = supply;
      const period = bufferedRentalPeriod(plan.request.startAt, plan.request.endAt, quote.ruleSnapshot);
      const invalidInventory = (result: RentalAvailabilityResult) => !result || !Array.isArray(result.lines) || result.locationId !== fulfillmentLocationId
        || result.startAt !== period.startAt || result.endAt !== period.endAt || result.lines.length !== plan.request.lines.length
        || plan.request.lines.some((line, index) => {
          const row = result.lines[index];
          return !row || row.itemGroupId !== line.itemGroupId
            || row.requestedQuantity !== line.quantity || typeof row.available !== "boolean"
            || !Number.isSafeInteger(row.availableQuantity) || row.availableQuantity < 0
            || row.available && row.availableQuantity < row.requestedQuantity;
        })
        || result.available !== result.lines.every(row => row.available) || result.available && deficits.length > 0;
      if (invalidInventory(inventory) || physicalInventory !== inventory && (invalidInventory(physicalInventory)
        || inventory.lines.some((row, i) => row.available && !physicalInventory.lines[i].available
          || row.availableQuantity > physicalInventory.lines[i].availableQuantity))
        || quote.serviceSnapshots.length && typeof services?.available !== "boolean"
        || !(Date.parse(quote.expiresAt) > Date.now()) || Date.parse(plan.request.startAt) <= Date.now())
        throw new ServiceUnavailableException("候补整单库存或服务观察已失效");
      const missing = shortageLines(plan, physicalInventory, deficits, groups);
      if (plan.kind === "original") originalInventory = originalInventoryLines(input, plan, quote, physicalInventory, deficits);
      if (quote.serviceSnapshots.length && !services?.available) {
        restricted = true;
        reasons.add("所需服务或运力当前无法承接整单");
      }
      if (documentRestricted) {
        restricted = true;
        reasons.add("部分方案缺少证照有效期覆盖整段租期的可交付资产");
        return;
      }
      if (!inventory.available) {
        if (pendingReturn && (plan.kind !== "original" || !deficits.some(row => row.recovery?.has("awaitingReturn"))))
          reasons.add("部分方案仍需等待实物归还或承运验收，暂不能确认有货");
        if (!deficits.length) {
          complete = false;
          reasons.add("无法证明所选套装完整可用");
          return;
        }
        if (!quote.serviceSnapshots.length || services?.available) shortage = true;
        // 同一需求的其他日期、地点或替代方案不得扩大全部缺件数。
        if (plan.kind === "original") {
          shortages.push(...missing);
          for (const pool of missing) for (const reason of pool.recoveryReasons ?? []) reasons.add(reason);
        }
        if (incomplete && (!quote.serviceSnapshots.length || services?.available))
          prioritizeShortfall(plans, plan, remainingFrom, deficits, guide);
        return;
      }
      if (evidence.review && equipment !== "verified") {
        if (equipment === "incompatible") reasons.add("实际可排器材无法满足所选附件关系或整套兼容要求");
        else { complete = false; reasons.add("实际器材组合尚未核完"); }
        return;
      }
      if (!quote.serviceSnapshots.length || services?.available) {
        if (equipment === "verified") evidence.basis.push("已核实整套器材存在连续可排且兼容的实物组合");
        const candidate = candidateOf(input, plan, quote, observedAt, evidence.basis);
        if (!candidates.some(row => row.candidateId === candidate.candidateId)) candidates.push(candidate);
        if (demand.budget && demand.budget.currency === quote.currency && quote.payableAmount <= demand.budget.amount)
          withinBudget.add(candidate.candidateId);
      }
    }
    // 不在库存事务内试算报价。一次只预备相邻的同店方案，逐份保留报价和附件关系，缺口只调整未查询的队列。
    let position = 0;
    while (position < plans.length) {
      assertCurrent();
      if (Date.now() >= limit || candidates.length >= 8) { complete = false; break; }
      const batch: PreparedPlan[] = [];
      const first = plans[position];
      const maxBatch = incomplete && first.kind === "original" && alternatives.size ? 1
        : Math.min(WAITLIST_SUPPLY_BATCH_SIZE, 8 - candidates.length);
      const pools = new Set<string>();
      while (position < plans.length && batch.length < maxBatch && Date.now() < limit) {
        const plan = plans[position];
        if (plan.request.fulfillmentLocationId !== first.request.fulfillmentLocationId) break;
        const ids = quoteGroupIds(plan, groups);
        if (!ids) {
          complete = false;
          reasons.add("部分方案含套装成员的型号数超过原报价读取上限，请收窄清单");
          position++;
          continue;
        }
        for (const id of ids) pools.add(id);
        if (pools.size > maxQuoteGroups) break;
        position++;
        const prepared = await prepare(plan);
        if (prepared) batch.push(prepared);
      }
      if (!batch.length) continue;
      if (Date.now() >= limit) { complete = false; break; }
      assertCurrent();
      let supplies: Awaited<ReturnType<MatchCore["readWaitlistSupplyBatch"]>> | undefined;
      if (batch.length > 1) {
        try {
          const results = await core.readWaitlistSupplyBatch(tenantId, batch.map(({ quote, verify, evidence }) =>
            ({ quote, verify, reviewEquipment: evidence.review })));
          if (!Array.isArray(results) || results.length !== batch.length || batch.some((_, i) => !results[i]))
            throw new ServiceUnavailableException("候补批量观察缺少对应的整单结果");
          supplies = results;
        } catch (error) {
          // 组合查货是只读操作。单份不适用或合读超限时拆回原读口，失权和连接错误不能当作缺货。
          if (!(error instanceof ConflictException || error instanceof BadRequestException
            || error instanceof NotFoundException || error instanceof ServiceUnavailableException)) {
            handleFailure(error);
            continue;
          }
        }
      }
      for (const [index, item] of batch.entries()) {
        assertCurrent();
        if (!supplies && Date.now() >= limit) { complete = false; break; }
        try {
          const supply = supplies ? supplies[index] : await core.readWaitlistSupply(tenantId, item.quote, item.verify, item.evidence.review);
          accept(item, supply, position);
        } catch (error) { handleFailure(error); }
      }
    }
    assertCurrent();
    const valid = candidates.filter(row => Date.parse(row.expiresAt) > Date.now());
    // 仅在同类、已经整单复核的候选之间优先展示符合预算的方案。同档沿用日期和地点的稳定次序。
    valid.sort((a, b) => preference[a.kind] - preference[b.kind]
      || Number(withinBudget.has(b.candidateId)) - Number(withinBudget.has(a.candidateId)));
    if (valid.length < candidates.length) { complete = false; reasons.add("部分方案已过期，请重新查货"); }
    if (!complete) reasons.add("仅核对了部分方案，尚未查全");
    const status = valid.length ? "available" : failed ? "unavailable" : !complete ? "incomplete"
      : shortage ? "shortage" : restricted ? "restricted" : "unsupported";
    return { observedAt, status, complete, candidates: valid, shortages, reasons: [...reasons],
      ...(originalInventory && { originalInventory }) };
  };
}
