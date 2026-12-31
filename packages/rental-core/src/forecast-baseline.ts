/** 固定输入的可解释日基准与前向回测。只预测已观察预约创建，不重算库存或采用经营动作。 */
import { BadRequestException } from "@nestjs/common";
import { businessDateKeyFromIndex, businessDayIndex, businessInstantAt } from "./business-day";
import { roundMoney } from "./money";
import type { ForecastBacktestPoint, ForecastEvaluation, ForecastMetric, ForecastSeries, ForecastSourceRun } from "./forecast";

interface Event { day: number; knownAt: number; value: number }
interface MetricEvents { metric: ForecastMetric; events: Event[]; unavailableDays: Set<number>; gaps: Set<string>; versions: Set<string> }
const average = (values: number[]) => values.reduce((sum, n) => sum + n, 0) / values.length;
const six = (value: number) => Math.round(value * 1000000) / 1000000;
const midnight = (day: number, zone: string) => businessInstantAt(businessDateKeyFromIndex(day), 0, zone);
const keyOf = (metric: Omit<ForecastMetric, "key">) => JSON.stringify([metric.kind, metric.itemGroupId, metric.unit, metric.currency, metric.taxRate]);
function metricEvents(input: ForecastSourceRun["input"]) {
  const found = new Map<string, MetricEvents>();
  const get = (metric: Omit<ForecastMetric, "key">) => {
    const key = keyOf(metric);
    let result = found.get(key);
    if (!result) { result = { metric: { key, ...metric }, events: [], unavailableDays: new Set(), gaps: new Set(), versions: new Set() }; found.set(key, result); }
    return result;
  };
  const orders = get({ kind: "bookings", itemGroupId: null, unit: "order", currency: null, taxRate: null });
  const requested = new Set(input.itemGroupIds);
  const missingPrice = new Set<number>(), missingModel = new Set<number>();
  const missingUnits=new Map<string,Set<number>>(), missingTax=new Map<string,Set<number>>();
  const markUnknown=(target:Map<string,Set<number>>,key:string,day:number)=>{
    const days=target.get(key) ?? new Set<number>();
    days.add(day);target.set(key,days);
  };
  for (const row of input.orders) {
    const day = businessDayIndex(row.createdAt, input.timeZone), knownAt = row.knownAt ? Date.parse(row.knownAt) : NaN;
    if (!Number.isFinite(knownAt) || !row.lines.length || row.gaps.includes("quote_scope_limited") || row.gaps.includes("original_quote_unverified")) {
      orders.unavailableDays.add(day); orders.gaps.add("original_booking_unverified"); continue;
    }
    orders.events.push({ day, knownAt, value: 1 });
    const quantities = new Map<string, { metric: MetricEvents; value: number }>();
    for (const line of row.lines) {
      if (!line.itemGroupId) missingModel.add(day);
      if (!line.itemGroupId || !requested.has(line.itemGroupId)) continue;
      const metric = get({ kind: "requested_quantity", itemGroupId: line.itemGroupId,
        unit: line.unit ?? "unknown", currency: null, taxRate: null });
      if (!line.unit || !line.inventoryMode) {
        metric.unavailableDays.add(day); metric.gaps.add("historical_unit_missing");
        markUnknown(missingUnits,line.itemGroupId,day);continue;
      }
      const sum = quantities.get(metric.metric.key) ?? { metric, value: 0 };
      sum.value += line.quantity; quantities.set(metric.metric.key, sum);
    }
    for (const { metric, value } of quantities.values()) metric.events.push({ day, knownAt, value });
    if (row.price) {
      const { currency, taxRate, rentalAmount } = row.price;
      const rent = get({ kind: "quoted_rent", itemGroupId: null, unit: "currency", currency, taxRate });
      rent.versions.add(JSON.stringify([row.price.pricingPlanVersion, row.price.ruleVersion]));
      if (taxRate === null) {
        rent.unavailableDays.add(day); rent.gaps.add("historical_tax_basis_missing");
        markUnknown(missingTax,currency,day);
      }
      else rent.events.push({ day, knownAt, value: rentalAmount });
    } else { missingPrice.add(day); orders.gaps.add("some_original_prices_missing"); }
  }
  for (const itemGroupId of input.itemGroupIds) if (![...found.values()].some(s => s.metric.itemGroupId === itemGroupId)) {
    const absent = get({ kind: "requested_quantity", itemGroupId, unit: "unknown", currency: null, taxRate: null });
    absent.gaps.add("model_history_missing");
  }
  // 一份缺模型或缺原报价的原单可能属于任一选中型号或币种，不能让它在其他序列变成零。
  const unknown = [...orders.unavailableDays];
  for (const series of found.values()) {
    for (const day of unknown) series.unavailableDays.add(day);
    if (unknown.length) series.gaps.add("original_booking_unverified");
    if (series.metric.kind === "quoted_rent") {
      for (const day of missingPrice) series.unavailableDays.add(day);
      if (missingPrice.size) series.gaps.add("original_price_missing");
      // 同币种的税依据未知时，不能在任一已知税口径序列中把该原报价算作零。
      const days=series.metric.currency ? missingTax.get(series.metric.currency) : undefined;
      if (days?.size) {
        for (const day of days) series.unavailableDays.add(day);
        series.gaps.add("historical_tax_basis_missing");
      }
    }
    if (series.metric.kind === "requested_quantity") {
      for (const day of missingModel) series.unavailableDays.add(day);
      if (missingModel.size) series.gaps.add("historical_model_missing");
      // 型号已知、单位缺失的数量仍可能属于它的任一单位，不能只隔离 unknown 分组。
      const days=series.metric.itemGroupId ? missingUnits.get(series.metric.itemGroupId) : undefined;
      if (days?.size) {
        for (const day of days) series.unavailableDays.add(day);
        series.gaps.add("historical_unit_missing");
      }
    }
    if (series.versions.size > 1) series.gaps.add("pricing_or_rule_version_changed");
  }
  return [...found.values()].sort((a, b) => a.metric.key.localeCompare(b.metric.key));
}
function trail(events: Event[], start: number, before: number, knownAt: number, unknown: Set<number>) {
  const values = new Array<number>(before - start).fill(0);
  if ([...unknown].some(day => start <= day && day < before)) return null;
  for (const event of events) if (event.day >= start && event.day < before) {
    // 固定输入中已能证实该日有迟到原件；在较早原点不能把未核全的日值当作零或部分总数。
    if (event.knownAt > knownAt) return null;
    values[event.day - start] += event.value;
  }
  return values;
}
function predictions(history: number[], targetOffset: number) {
  const n = history.length;
  if (n < 28) return null;
  const baseline = average(history.slice(-7));
  const weekday = [7, 14, 21, 28].map(offset => history[n + targetOffset - offset]);
  return { baseline, candidate: average(weekday) };
}
function residualWidth(values: number[]) {
  if (values.length < 7) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)];
}
function projectSeries(metric: MetricEvents, first: number, before: number, cutoff: number, horizon: number, zone: string): ForecastSeries {
  const { events, unavailableDays, gaps } = metric;
  const knownThrough=new Map<number,number>();
  for (const event of events) knownThrough.set(event.day,Math.max(knownThrough.get(event.day) ?? 0,event.knownAt));
  if (events.some(event=>event.knownAt>midnight(event.day+1,zone))) gaps.add("late_original_booking_evidence");
  // 一天结束才知道该日的总数。迟到的原建单收据还会推迟可知时点，不能以业务发生日代替。
  const actualKnownAt=(date:string)=>{
    const day=Math.floor(Date.parse(date+"T00:00:00.000Z")/86400000);
    return Math.max(midnight(day+1,zone),knownThrough.get(day) ?? 0);
  };
  const output: ForecastSeries = { metric: metric.metric, state: "insufficient", selected: "none", validatedHorizonDays: 0,
    observed: [], forecast: [], backtest: [], quality: { observations: 0, meanAbsoluteError: null, meanBias: null,
      baselineMeanAbsoluteError: null, candidateMeanAbsoluteError: null, empiricalCoverage: null }, gaps: [] };
  // 没有确证的开业/采集起点时，不把第一笔以前的空白天补成零。
  const firstEvent = Math.min(...events.map(e => e.day));
  const start = Math.max(first, firstEvent), actuals = Number.isFinite(start) ? trail(events, start, before, cutoff, new Set()) : null;
  for (let day = first; day < before; day++) output.observed.push({ date: businessDateKeyFromIndex(day),
    value: actuals && day >= start && !unavailableDays.has(day) ? actuals[day - start] : null });
  if (start > first) gaps.add("history_before_first_observation_unknown");
  if (gaps.has("pricing_or_rule_version_changed")) {
    output.gaps = [...gaps].sort(); return output;
  }
  if (!actuals || before - start < 35) {
    gaps.add("insufficient_rolling_history"); output.gaps = [...gaps].sort(); return output;
  }
  const rounding = metric.metric.kind === "quoted_rent" ? roundMoney : six;
  // 最多35个原点，每个原点只使用此前可知的28天。目标实际值独立读取，不进入该原点训练。
  for (let origin = Math.max(start + 28, before - 35); origin < before; origin++) {
    const history = trail(events, origin - 28, origin, midnight(origin, zone), unavailableDays);
    if (!history) continue;
    for (let offset = 0; offset < horizon && origin + offset < before; offset++) {
      if (unavailableDays.has(origin + offset)) continue;
      const predicted = predictions(history, offset)!;
      output.backtest.push({ origin: businessDateKeyFromIndex(origin), date: businessDateKeyFromIndex(origin + offset),
        horizonDay: offset + 1, actual: rounding(actuals[origin + offset - start]),
        baseline: rounding(predicted.baseline), candidate: rounding(predicted.candidate) });
    }
  }
  const folds = output.backtest;
  for (let day = 1; day <= horizon; day++) {
    if (folds.filter(f => f.horizonDay === day).length < 7) break;
    output.validatedHorizonDays = day;
  }
  const current = trail(events, before - 28, before, cutoff, unavailableDays);
  if (!current || output.validatedHorizonDays < horizon) {
    gaps.add("requested_horizon_not_validated"); output.gaps = [...gaps].sort(); return output;
  }
  // 用较早原点评选，较晚原点报告质量，避免按同一份评估结果宣称模型已改进。
  const origins = [...new Set(folds.map(f => f.origin))], split = origins[Math.floor(origins.length / 2)];
  const splitAt=midnight(Math.floor(Date.parse(split+"T00:00:00.000Z")/86400000),zone);
  // 多日预测的较早原点可能覆盖评估段；选模只能使用分界以前已经可核的完整目标日。
  const selection = folds.filter(f => f.origin < split && actualKnownAt(f.date)<=splitAt);
  const validation = folds.filter(f => f.origin >= split);
  if (!selection.length || !validation.length) { gaps.add("independent_validation_missing"); output.gaps = [...gaps]; return output; }
  const mae = (rows: ForecastBacktestPoint[], key: "baseline" | "candidate") => average(rows.map(f => Math.abs(f[key] - f.actual)));
  const candidate = mae(selection, "candidate") < mae(selection, "baseline");
  const reliable = candidate && mae(validation, "candidate") < mae(validation, "baseline");
  const chosen = reliable ? "candidate" : "baseline";
  output.selected = reliable ? "same_weekday_4_week_mean" : "trailing_7_day_mean";
  output.state = reliable ? "forecast" : "baseline";
  if (!reliable) gaps.add("candidate_not_better_than_baseline");
  const residuals = new Map<number, Array<{ knownFrom: number; value: number }>>();
  let covered = 0, intervals = 0;
  for (const fold of folds) {
    const prior = residuals.get(fold.horizonDay) ?? [];
    // 同一 horizon 的前一个原点可能尚未迎来实际结果，不能提前拿它校准当时区间。
    const originAt=midnight(Math.floor(Date.parse(fold.origin+"T00:00:00.000Z")/86400000),zone);
    const width = residualWidth(prior.filter(r => r.knownFrom <= originAt).map(r => r.value));
    if (fold.origin >= split && width !== null) {
      intervals++; if (Math.abs(fold.actual - fold[chosen]) <= width) covered++;
    }
    prior.push({ knownFrom: actualKnownAt(fold.date),
      value: Math.abs(fold.actual - fold[chosen]) });
    residuals.set(fold.horizonDay, prior);
  }
  output.quality = { observations: validation.length,
    meanAbsoluteError: six(mae(validation, chosen)), meanBias: six(average(validation.map(f => f[chosen] - f.actual))),
    baselineMeanAbsoluteError: six(mae(validation, "baseline")), candidateMeanAbsoluteError: six(mae(validation, "candidate")),
    empiricalCoverage: intervals ? six(covered / intervals) : null };
  for (let offset = 0; offset < horizon; offset++) {
    const p = predictions(current, offset)!, value = rounding(p[chosen]);
    const width = residualWidth((residuals.get(offset + 1) ?? []).filter(r=>r.knownFrom<=cutoff).map(r => r.value));
    output.forecast.push({ date: businessDateKeyFromIndex(before + offset), value, baseline: rounding(p.baseline),
      lower: width === null ? null : rounding(Math.max(0, value - width)), upper: width === null ? null : rounding(value + width),
      interval: width === null ? "unavailable" : "empirical_absolute_residual" });
  }
  output.gaps = [...gaps].sort(); return output;
}

export function evaluateForecast(run: ForecastSourceRun, horizonDays: number): ForecastEvaluation {
  if (!Number.isSafeInteger(horizonDays) || horizonDays < 1 || horizonDays > 7) throw new BadRequestException("首批验证窗口为1至7天");
  const input = run.input, zone = input.timeZone, first = businessDayIndex(input.from, zone), before = businessDayIndex(input.before, zone);
  if (midnight(first, zone) !== Date.parse(input.from) || midnight(before, zone) !== Date.parse(input.before))
    throw new BadRequestException("日预测输入必须覆盖完整营业日");
  if (midnight(before, zone) !== midnight(businessDayIndex(input.asOf, zone), zone))
    throw new BadRequestException("首批预测从固定截止的最近完整营业日开始，不跨空白历史外推");
  const metrics = metricEvents(input), series = metrics.map(m => projectSeries(m, first, before, Date.parse(input.asOf), horizonDays, zone));
  return { version: "rental-forecast-baseline-1", sourceRunId: run.runId, sourceInputSha256: run.inputSha256,
    cutoff: input.asOf, timeZone: zone, horizonDays, maxValidatedHorizonDays: Math.max(0, ...series.map(s => s.validatedHorizonDays)),
    parameters: { granularity: "business_day", trainingDays: 28, baselineDays: 7, weekdaySamples: 4,
      maxOrigins: 35, minOriginsPerHorizon: 7, residualQuantile: 0.9, intervalGuarantee: "empirical_only", samplePolicy: "complete_known_day_2" },
    target: "observed_visible_booking_creation", series,
    gaps: ["observed_bookings_are_not_total_demand", "no_automatic_business_action",
      ...(input.orders.some(o => o.lifecycle === null) ? ["some_historical_lifecycle_unavailable"] : [])] };
}
