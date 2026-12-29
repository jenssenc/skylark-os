/** 候补只枚举本人明确接受的完整方案。原报价、资格、实际容量由同仓运行服务核验。 */
import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import type { ClientCreateQuoteRequest } from "./client-contracts";
import type { RentalHttpApplications } from "./http-applications";
import type { RentalAvailabilityResult, RentalItemGroup, RentalQuoteSnapshotV1 } from "./contracts";
import { demandSchema, parseWait, waitLocations } from "./waitlist-validation";
import { compatibleWaitlistPlan, fitsWaitlistLine } from "./waitlist-matching-compatibility";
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

/** 每个库存池只报一次缺口，索引回指所有共用该池的实际报价行。 */
export interface WaitlistDeficit { itemGroupId: string; missingQuantity: number; indexes: number[] }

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
function* selections(line: WaitlistLine, models: string[], quantity = line.quantity): Generator<Selection[]> {
  // 先整行选型。余量只分给还未使用的型号，递归深度取决于备选型号数，与件数无关。
  for (const itemGroupId of models) yield [{ original: line, itemGroupId, quantity }];
  // 一份用量或分组价格不能拆成两个独立收费依据。
  if (models.length < 2 || line.usageQuantity !== undefined || line.pricingGroupId) return;
  for (let replaced = 1; replaced < quantity; replaced++) {
    for (let i = 0; i < models.length - 1; i++) {
      for (const rest of selections(line, models.slice(i + 1), replaced)) {
        yield [{ original: line, itemGroupId: models[i], quantity: quantity - replaced }, ...rest];
      }
    }
  }
}

/** 原报价对每个型号或定价组只接受一行。仅合计同一实际型号、同一计价依据的件数。 */
function quoteLines(selected: Selection[]) {
  const lines: ClientCreateQuoteRequest["lines"] = [];
  const sourceLines: string[][] = [];
  const indexes = new Map<string, number>();
  for (const { itemGroupId, quantity, original } of selected) {
    const { lineId, pricingGroupId, pricingUnit, usageQuantity } = original;
    const key = pricingGroupId ?? itemGroupId;
    const index = indexes.get(key);
    if (index !== undefined) {
      const line = lines[index];
      if (line.itemGroupId !== itemGroupId || line.pricingGroupId !== pricingGroupId || line.pricingUnit !== pricingUnit
        || line.usageQuantity !== undefined || usageQuantity !== undefined) return;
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

/** 固定顺序先原样、改期、其它地点，再看替代。连续窗口只抽查有限时点，必须保留未查全标志。 */
export function waitlistPlans(demand: WaitlistDemand, observed: number, fits?: (line: WaitlistLine, id: string) => boolean,
  accepts?: (place: Place) => boolean) {
  const period = times(demand, observed);
  const { windows, firstRound } = searchWindows(demand, period.options, accepts);
  const plans: WaitlistPlan[] = [];
  if (!windows.length) return { plans, incomplete: false };
  const models = demand.lines.map(line => [...new Set([line.itemGroupId, ...line.alternativeItemGroupIds ?? []])]
    .filter(id => !fits || fits(line, id)));
  if (models.some(options => !options.length)) return { plans, incomplete: false };
  let incomplete = period.flexible;
  const variants = [];
  for (const choices of combinations(demand.lines.map((line, i) => selections(line, models[i])))) {
    const selected = choices.flat();
    const priced = quoteLines(selected);
    if (!priced) {
      incomplete = true;
      continue;
    }
    const substitute = selected.some(row => row.itemGroupId !== row.original.itemGroupId);
    variants.push({ selected, priced, substitute });
  }
  const original = variants[0] && !variants[0].substitute ? variants.shift() : undefined;
  const originalLimit = Math.max(firstRound, maxPlans - windows.length * variants.length);
  const originalWindows = original ? windows.slice(0, originalLimit) : [];
  if (original && originalWindows.length < windows.length) incomplete = true;
  // 备选优先核对原时点，再轮到其他日期和地点。返回顺序仍是原样、改期、换店、替代。
  const rounds = original ? [{ times: originalWindows, options: [original] }] : [];
  if (variants.length) rounds.push({ times: windows, options: variants });
  for (const { times, options } of rounds) {
    for (const { place, start, moved } of times) for (const { selected, priced, substitute } of options) {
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
function prioritizeShortfall(plans: WaitlistPlan[], current: WaitlistPlan, remainingFrom: number, demand: WaitlistDemand, deficits: WaitlistDeficit[],
  groups: ReadonlyMap<string, RentalItemGroup>, alternatives: ReadonlyMap<string, string[]>, guided: Set<WaitlistPlan>) {
  const next = plans.findIndex((plan, index) => index >= remainingFrom && plan.kind === "substitute" && !guided.has(plan));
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
  for (const { original, itemGroupId } of current.selections) {
    const ids = used.get(original.lineId) ?? new Set<string>();
    ids.add(itemGroupId);
    used.set(original.lineId, ids);
  }
  function* swaps({ original, itemGroupId }: Selection) {
    const before = usage(itemGroupId);
    if (before.size) for (const id of alternatives.get(original.lineId) ?? []) {
      if (used.get(original.lineId)?.has(id)) continue;
      const after = usage(id);
      const saved = new Map<string, number>();
      for (const [pool, amount] of before) {
        const delta = amount - (after.get(pool) ?? 0);
        if (delta > 0) saved.set(pool, delta);
      }
      if (saved.size) yield { id, saved };
    }
    // 共享同一组件时也尝试保留这一行，由其他受权行补缺。
    yield undefined;
  }
  const place = placeKey(current.request);
  const sameWindow = (plan: WaitlistPlan) => plan.request.startAt === current.request.startAt && placeKey(plan.request) === place;
  const key = (rows: Selection[]) => JSON.stringify(rows.map(row => [row.original.lineId, row.itemGroupId, row.quantity]).sort());
  const seen = new Set(plans.slice(0, first).filter(sameWindow).map(plan => key(plan.selections)));
  const priority: WaitlistPlan[] = [];
  const limit = Math.ceil((maxPlans - first) / 2);
  for (const choices of combinations(current.selections.map(swaps))) {
    const remaining = new Map(missing);
    const selected: Selection[] = [];
    for (const [index, row] of current.selections.entries()) {
      const swap = choices[index];
      let needed = 0;
      if (swap) for (const [pool, delta] of swap.saved)
        needed = Math.max(needed, Math.ceil((remaining.get(pool) ?? 0) / delta));
      if (!swap || !needed) {
        selected.push(row);
        continue;
      }
      const { original, quantity } = row;
      const wholeLine = original.pricingGroupId || original.usageQuantity !== undefined;
      const moved = wholeLine ? quantity : Math.min(quantity, needed);
      if (moved < quantity) selected.push({ ...row, quantity: quantity - moved });
      selected.push({ original, itemGroupId: swap.id, quantity: moved });
      for (const [pool, delta] of swap.saved) {
        const left = (remaining.get(pool) ?? 0) - moved * delta;
        if (left > 0) remaining.set(pool, left);
        else remaining.delete(pool);
      }
    }
    if (remaining.size) continue;
    const signature = key(selected);
    if (seen.has(signature)) continue;
    const priced = quoteLines(selected);
    if (!priced) continue;
    seen.add(signature);
    const request = { ...current.request, lines: priced.lines };
    priority.push({ kind: "substitute", selections: selected, sourceLines: priced.sourceLines,
      request, differences: planDifferences(demand, request, selected) });
    if (priority.length >= limit) break;
  }
  if (!priority.length) return;
  for (const plan of priority) guided.add(plan);
  const rest = plans.slice(first).filter(plan => !sameWindow(plan) || !seen.has(key(plan.selections)));
  plans.splice(first, plans.length - first, ...priority, ...rest.slice(0, maxPlans - first - priority.length));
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
  const seen = new Set<string>();
  return deficits.map(({ itemGroupId, missingQuantity, indexes }) => {
    if (!itemGroupId || seen.has(itemGroupId) || !Number.isSafeInteger(missingQuantity) || missingQuantity <= 0 || !indexes.length
      || indexes.some(index => {
        const selected = plan.request.lines[index]?.itemGroupId;
        if (!Number.isInteger(index) || !selected || !plan.sourceLines[index]?.length || inventory.lines[index]?.available !== false) return true;
        return selected !== itemGroupId && !groups.get(selected)?.bundleComponents.some(part => !part.optional && part.itemGroupId === itemGroupId);
      }))
      throw new ServiceUnavailableException("候补缺件来源不完整");
    seen.add(itemGroupId);
    const ids = [...new Set(indexes.flatMap(index => plan.sourceLines[index]))];
    return { lineId: ids[0], lineIds: ids, itemGroupId, missingQuantity,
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
    const { plans, incomplete } = waitlistPlans(demand, observed, (line, id) => {
      if (!fitsWaitlistLine(context, groups, line, id)) {
        reasons.add("部分型号不满足原目录、计价分组、套装或必要规格条件");
        return false;
      }
      if (id !== line.itemGroupId) {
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
    });
    if (!plans.length && incomplete) reasons.add("原报价无法合并部分计价行，尚未查全");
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
        const evidence = compatibleWaitlistPlan(context, groups, plan, quote, limit);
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
      const { fulfillmentLocationId } = plan.request;
      const { inventory, physicalInventory = inventory, deficits, services, pendingReturn, documentRestricted, equipment } = supply;
      const period = bufferedRentalPeriod(plan.request.startAt, plan.request.endAt, quote.ruleSnapshot);
      const invalidInventory = (result: RentalAvailabilityResult) => result.locationId !== fulfillmentLocationId
        || result.startAt !== period.startAt || result.endAt !== period.endAt || result.lines.length !== plan.request.lines.length
        || result.lines.some((row, index) => row.itemGroupId !== plan.request.lines[index].itemGroupId
          || row.requestedQuantity !== plan.request.lines[index].quantity || typeof row.available !== "boolean"
          || !Number.isSafeInteger(row.availableQuantity) || row.availableQuantity < 0
          || row.available && row.availableQuantity < row.requestedQuantity)
        || result.available !== result.lines.every(row => row.available) || result.available && deficits.length > 0;
      if (invalidInventory(inventory) || physicalInventory !== inventory && invalidInventory(physicalInventory)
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
        if (pendingReturn) reasons.add("部分方案仍需等待实物归还或承运验收，暂不能确认有货");
        if (!deficits.length) {
          complete = false;
          reasons.add("无法证明所选套装完整可用");
          return;
        }
        if (!quote.serviceSnapshots.length || services?.available) shortage = true;
        // 同一需求的其他日期、地点或替代方案不得扩大全部缺件数。
        if (plan.kind === "original") shortages.push(...missing);
        if (incomplete && (!quote.serviceSnapshots.length || services?.available))
          prioritizeShortfall(plans, plan, remainingFrom, demand, deficits, groups, alternatives, guided);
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
          supplies = await core.readWaitlistSupplyBatch(tenantId, batch.map(({ quote, verify, evidence }) =>
            ({ quote, verify, reviewEquipment: evidence.review })));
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
    if (withinBudget.size) valid.sort((a, b) => preference[a.kind] - preference[b.kind]
      || Number(withinBudget.has(b.candidateId)) - Number(withinBudget.has(a.candidateId)));
    if (valid.length < candidates.length) { complete = false; reasons.add("部分方案已过期，请重新查货"); }
    if (!complete) reasons.add("仅核对了部分方案，尚未查全");
    const status = valid.length ? "available" : failed ? "unavailable" : !complete ? "incomplete"
      : shortage ? "shortage" : restricted ? "restricted" : "unsupported";
    return { observedAt, status, complete, candidates: valid, shortages, reasons: [...reasons],
      ...(originalInventory && { originalInventory }) };
  };
}
