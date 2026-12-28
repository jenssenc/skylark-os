/**
 * Rental 预防性养护（REX-PM-01～PM-04）纯业务规则与到期计算内核。
 * 严格落实：
 * 1) 营业时区下的月末锚定日期运算（1/31→2月末→3/31 不漂移）；
 * 2) 多条件任一可信到期即判到期，其余缺项单列；无到期且缺必要读数判“依据不足”；
 * 3) 无历史验收基线时不得用计划创建日/当前读数冒充上次验收；
 * 4) 读数倒退缺少换表/修正依据时判“依据不足”，不静默截零；
 * 5) 唯一周期键防重扫/修订/多实例重复开单；强制安全项禁止商业延期绕过。
 */
import { createHash } from "node:crypto";
import type { SystemRulesConfig } from "./tenant-bootstrap-contracts";
import {
  PM_METRIC_UNITS,
  type PmBaselineRecord,
  type PmObservationStatus,
  type PmObligationRecord,
  type PmPlanFields,
  type PmPlanItem,
  type PmPlanRecord,
  type PmReadingAdjustmentRecord,
  type PmTargetType,
  type PmTriggerEvaluation,
  type PmTriggerMetric,
  type PmTriggerRule,
} from "./preventive-maintenance";

export interface PmTrustedMetricObservation {
  metric: "mileage" | "operating_hours" | "rental_count" | "shutter_count";
  unit: string;
  value: number;
  capturedAt: string;
  stale?: boolean;
  sourceRef: string;
}

export interface PmItemDueResult {
  observationStatus: PmObservationStatus;
  dueAt: string | null;
  evaluations: PmTriggerEvaluation[];
  missingEvidenceReasons: string[];
  missingBaseline: boolean;
}

/** 唯一周期身份：同一 (planId, itemId, targetType, targetId, cycleSeq) 在重扫、修订及多实例下只对应一条有效待办。 */
export function buildPreventiveCycleKey(input: {
  planId: string;
  itemId: string;
  targetType: PmTargetType;
  targetId: string;
  cycleSeq: number;
}): string {
  const raw = `pm_v1:${input.planId}:${input.itemId}:${input.targetType}:${input.targetId}:${input.cycleSeq}`;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return `pm_cyc_${digest}`;
}

function zonedDateParts(date: Date, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map = Object.fromEntries(formatter.formatToParts(date).map(p => [p.type, p.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 将营业时区本地时刻反解为准确 UTC Date（对 DST 间隙取最接近的前向有效时刻）。 */
function zonedPartsToDate(
  parts: { year: number; month: number; day: number; hour: number; minute: number; second: number },
  timeZone: string,
): Date {
  let guess = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  for (let i = 0; i < 3; i++) {
    const observed = zonedDateParts(new Date(guess), timeZone);
    const observedUtc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    );
    const desiredUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const diff = desiredUtc - observedUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

/**
 * 保留锚定日的月周期加法（需求 §2.3 & §4.2）：
 * 例：1月31日锚定 + 1个月 → 2月28/29日；+ 2个月 → 3月31日，不因小月永久漂移。
 */
export function addAnchoredMonthsInTimeZone(
  anchorIso: string,
  monthsToAdd: number,
  timeZone: string,
  subtractDays = 0,
): Date {
  const base = zonedDateParts(new Date(anchorIso), timeZone);
  const zeroBasedMonth = base.month - 1 + monthsToAdd;
  const targetYear = base.year + Math.floor(zeroBasedMonth / 12);
  const targetMonth = ((zeroBasedMonth % 12) + 12) % 12 + 1;
  const clampedDay = Math.min(base.day, daysInMonth(targetYear, targetMonth));
  const shifted = new Date(Date.UTC(targetYear, targetMonth - 1, clampedDay - subtractDays));
  return zonedPartsToDate(
    {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: base.hour,
      minute: base.minute,
      second: base.second,
    },
    timeZone,
  );
}

export function addDaysInTimeZone(anchorIso: string, daysToAdd: number, timeZone: string): Date {
  const base = zonedDateParts(new Date(anchorIso), timeZone);
  const shifted = new Date(Date.UTC(base.year, base.month - 1, base.day + daysToAdd));
  return zonedPartsToDate(
    {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: base.hour,
      minute: base.minute,
      second: base.second,
    },
    timeZone,
  );
}

function roundToPrecision(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

/**
 * 结合换表、归零和修正记录计算基线以来的真实读数增量。
 * 若当前读数低于基线且缺少可信换表/修正记录，拒绝静默截零并返回 unexplained reversal。
 */
export function computeEffectiveMetricDelta(input: {
  metric: "mileage" | "operating_hours" | "rental_count" | "shutter_count";
  baselineValue: number;
  baselineCapturedAt: string;
  currentValue: number;
  currentCapturedAt: string;
  precision: number;
  adjustments: readonly PmReadingAdjustmentRecord[];
}): { ok: true; delta: number } | { ok: false; reason: string } {
  const relevant = input.adjustments
    .filter(
      adj =>
        adj.metric === input.metric
        && adj.status !== "pending_review"
        && Date.parse(adj.effectiveAt) > Date.parse(input.baselineCapturedAt)
        && Date.parse(adj.effectiveAt) <= Date.parse(input.currentCapturedAt),
    )
    .sort((a, b) => Date.parse(a.effectiveAt) - Date.parse(b.effectiveAt));

  let totalDelta = 0;
  let cursorValue = input.baselineValue;

  for (const adj of relevant) {
    if (adj.oldMeterFinalValue < cursorValue) {
      return { ok: false, reason: `换表/修正记录 ${adj.id} 的旧表终值低于前序基线，需人工核查` };
    }
    totalDelta += adj.oldMeterFinalValue - cursorValue;
    cursorValue = adj.newMeterStartValue;
  }

  if (input.currentValue < cursorValue) {
    return {
      ok: false,
      reason: `当前读数 (${input.currentValue}) 低于有效基线 (${cursorValue}) 且缺少换表或归零依据`,
    };
  }
  totalDelta += input.currentValue - cursorValue;
  return { ok: true, delta: roundToPrecision(totalDelta, input.precision) };
}

function evaluateSingleTrigger(input: {
  trigger: PmTriggerRule;
  baseline: PmBaselineRecord;
  now: Date;
  timeZone: string;
  observations: readonly PmTrustedMetricObservation[];
  adjustments: readonly PmReadingAdjustmentRecord[];
}): PmTriggerEvaluation {
  const { trigger, baseline, now, timeZone } = input;
  if (trigger.metric === "calendar_months" || trigger.metric === "calendar_days") {
    const dueDate =
      trigger.metric === "calendar_months"
        ? addAnchoredMonthsInTimeZone(baseline.anchorAt, trigger.interval, timeZone)
        : addDaysInTimeZone(baseline.anchorAt, trigger.interval, timeZone);
    const advanceDate =
      trigger.metric === "calendar_months"
        ? addAnchoredMonthsInTimeZone(baseline.anchorAt, trigger.interval, timeZone, trigger.advanceLead)
        : addDaysInTimeZone(baseline.anchorAt, trigger.interval - trigger.advanceLead, timeZone);

    const remainingDays = Math.ceil((dueDate.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
    let status: PmObservationStatus = "normal";
    let note = `距到期尚余 ${remainingDays} 天`;
    if (now.getTime() > dueDate.getTime()) {
      status = "overdue";
      note = `已逾期 ${Math.max(1, Math.floor((now.getTime() - dueDate.getTime()) / (24 * 60 * 60 * 1000)))} 天`;
    } else if (now.getTime() === dueDate.getTime() || remainingDays <= 0) {
      status = "due";
      note = "今日到期";
    } else if (now.getTime() >= advanceDate.getTime()) {
      status = "upcoming";
      note = `已进入提前 ${trigger.advanceLead} 天提醒窗`;
    }

    return {
      metric: trigger.metric,
      unit: trigger.unit,
      interval: trigger.interval,
      advanceLead: trigger.advanceLead,
      status,
      baselineValue: null,
      currentValue: null,
      deltaValue: null,
      thresholdAt: dueDate.toISOString(),
      advanceAt: advanceDate.toISOString(),
      remaining: remainingDays,
      evidenceQuality: "trusted",
      note,
    };
  }

  const baseMetric = baseline.metrics.find(m => m.metric === trigger.metric && m.unit === trigger.unit);
  const obs = input.observations.find(o => o.metric === trigger.metric && o.unit === trigger.unit);

  if (!baseMetric) {
    return {
      metric: trigger.metric,
      unit: trigger.unit,
      interval: trigger.interval,
      advanceLead: trigger.advanceLead,
      status: "insufficient_evidence",
      baselineValue: null,
      currentValue: obs?.value ?? null,
      deltaValue: null,
      thresholdAt: null,
      advanceAt: null,
      remaining: null,
      evidenceQuality: "missing",
      note: `缺少 ${trigger.metric}(${trigger.unit}) 周期核定基线读数`,
    };
  }

  if (!obs) {
    return {
      metric: trigger.metric,
      unit: trigger.unit,
      interval: trigger.interval,
      advanceLead: trigger.advanceLead,
      status: "insufficient_evidence",
      baselineValue: baseMetric.value,
      currentValue: null,
      deltaValue: null,
      thresholdAt: null,
      advanceAt: null,
      remaining: null,
      evidenceQuality: "missing",
      note: `缺少当前可信 ${trigger.metric}(${trigger.unit}) 读数`,
    };
  }

  if (obs.stale) {
    return {
      metric: trigger.metric,
      unit: trigger.unit,
      interval: trigger.interval,
      advanceLead: trigger.advanceLead,
      status: "insufficient_evidence",
      baselineValue: baseMetric.value,
      currentValue: obs.value,
      deltaValue: null,
      thresholdAt: null,
      advanceAt: null,
      remaining: null,
      evidenceQuality: "stale",
      note: `当前 ${trigger.metric} 读数已过期（来源 ${obs.sourceRef}）`,
    };
  }

  const deltaResult = computeEffectiveMetricDelta({
    metric: trigger.metric,
    baselineValue: baseMetric.value,
    baselineCapturedAt: baseMetric.capturedAt,
    currentValue: obs.value,
    currentCapturedAt: obs.capturedAt,
    precision: trigger.precision,
    adjustments: input.adjustments,
  });

  if (!deltaResult.ok) {
    return {
      metric: trigger.metric,
      unit: trigger.unit,
      interval: trigger.interval,
      advanceLead: trigger.advanceLead,
      status: "insufficient_evidence",
      baselineValue: baseMetric.value,
      currentValue: obs.value,
      deltaValue: null,
      thresholdAt: null,
      advanceAt: null,
      remaining: null,
      evidenceQuality: "reversed_unexplained",
      note: deltaResult.reason,
    };
  }

  const delta = deltaResult.delta;
  const remaining = roundToPrecision(trigger.interval - delta, trigger.precision);
  let status: PmObservationStatus = "normal";
  let note = `累计增量 ${delta} ${trigger.unit}，距阈值还差 ${remaining} ${trigger.unit}`;
  if (delta > trigger.interval) {
    status = "overdue";
    note = `已超周期 ${roundToPrecision(delta - trigger.interval, trigger.precision)} ${trigger.unit}`;
  } else if (delta === trigger.interval) {
    status = "due";
    note = `已达到养护周期阈值 ${trigger.interval} ${trigger.unit}`;
  } else if (delta >= trigger.interval - trigger.advanceLead) {
    status = "upcoming";
    note = `已进入提前提醒阈值（剩余 ${remaining} ${trigger.unit}）`;
  }

  return {
    metric: trigger.metric,
    unit: trigger.unit,
    interval: trigger.interval,
    advanceLead: trigger.advanceLead,
    status,
    baselineValue: baseMetric.value,
    currentValue: obs.value,
    deltaValue: delta,
    thresholdAt: null,
    advanceAt: null,
    remaining,
    evidenceQuality: "trusted",
    note,
  };
}

/**
 * 评估单个养护项目对指定标的的当前观察状态（需求 §4.2）：
 * - 任一可信条件已到期/逾期 → 必须判到期/逾期，并把其余缺失项单列；
 * - 无到期条件但存在缺失/过期/无法解释倒退的必要读数 → 判“依据不足”，绝不判正常；
 * - 首次启用缺少历史验收基线 → 判“依据不足”且标记 missingBaseline=true。
 */
export function evaluateMaintenanceItemDue(input: {
  item: PmPlanItem;
  baseline: PmBaselineRecord | null;
  now: Date;
  timeZone: string;
  observations: readonly PmTrustedMetricObservation[];
  adjustments: readonly PmReadingAdjustmentRecord[];
}): PmItemDueResult {
  if (!input.baseline) {
    return {
      observationStatus: "insufficient_evidence",
      dueAt: null,
      evaluations: [],
      missingEvidenceReasons: ["缺少核定初始基线或历史验收记录，须先核定基线或安排首次检查"],
      missingBaseline: true,
    };
  }

  const evaluations = input.item.triggers.map(trigger =>
    evaluateSingleTrigger({
      trigger,
      baseline: input.baseline!,
      now: input.now,
      timeZone: input.timeZone,
      observations: input.observations,
      adjustments: input.adjustments,
    }),
  );

  const missingEvidenceReasons = evaluations
    .filter(e => e.status === "insufficient_evidence")
    .map(e => e.note);

  if (input.baseline.pendingReview) {
    missingEvidenceReasons.push(input.baseline.pendingReviewReason ?? "读数更正影响已验收基线，待人工复核");
  }

  const dueDates = evaluations
    .map(e => e.thresholdAt)
    .filter((v): v is string => typeof v === "string")
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const dueAt = dueDates[0] ?? null;

  let observationStatus: PmObservationStatus;
  if (evaluations.some(e => e.status === "overdue")) {
    observationStatus = "overdue";
  } else if (evaluations.some(e => e.status === "due")) {
    observationStatus = "due";
  } else if (evaluations.some(e => e.status === "insufficient_evidence")) {
    observationStatus = "insufficient_evidence";
  } else if (evaluations.some(e => e.status === "upcoming")) {
    observationStatus = "upcoming";
  } else {
    observationStatus = "normal";
  }

  return {
    observationStatus,
    dueAt,
    evaluations,
    missingEvidenceReasons,
    missingBaseline: false,
  };
}

/** 校验商业延期资格：强制安全/法定检验项目绝不允许延期绕过（需求 §4.4 & PM-A04）。 */
export function assertDeferralAllowed(input: {
  obligation: PmObligationRecord;
  plan: PmPlanRecord;
  deferredUntil: string;
  now: Date;
}): void {
  const effectiveMandatory = input.obligation.mandatory || input.plan.published?.fields.mandatory === true;
  if (effectiveMandatory) {
    throw new Error("强制安全或法定检验养护项目禁止通过延期规避");
  }
  const policy = input.plan.published?.fields.deferralPolicy;
  if (!policy?.allowed) {
    throw new Error("当前已发布养护计划未启用商业延期策略");
  }
  if (input.obligation.deferCount >= policy.maxDeferCount) {
    throw new Error(`已达到计划允许的最大延期次数（${policy.maxDeferCount} 次）`);
  }
  const baseMs = input.obligation.dueAt ? Date.parse(input.obligation.dueAt) : input.now.getTime();
  const targetMs = Date.parse(input.deferredUntil);
  if (!Number.isFinite(targetMs) || targetMs <= input.now.getTime()) {
    throw new Error("延期目标时间必须晚于当前时间");
  }
  const maxAllowedMs = baseMs + policy.maxDeferDays * 24 * 60 * 60 * 1000;
  if (targetMs > maxAllowedMs) {
    throw new Error(`延期目标时间超过计划上限（最多延期 ${policy.maxDeferDays} 天）`);
  }
}

/** 读数更正若回溯落在已验收基线之前或同一时刻，须标为待复核，不静默回退已验收状态（需求 §4.5 & PM-A03）。 */
export function findBaselinesAffectedByReadingCorrection(
  baselines: readonly PmBaselineRecord[],
  adjustment: Pick<PmReadingAdjustmentRecord, "targetType" | "targetId" | "metric" | "effectiveAt">,
): PmBaselineRecord[] {
  const effectiveMs = Date.parse(adjustment.effectiveAt);
  return baselines.filter(
    baseline =>
      baseline.targetType === adjustment.targetType
      && baseline.targetId === adjustment.targetId
      && baseline.sourceType === "acceptance"
      && Date.parse(baseline.anchorAt) >= effectiveMs
      && baseline.metrics.some(m => m.metric === adjustment.metric),
  );
}

/**
 * 将原租户级系统参数 fleetMaintenance / fleetCleaning 显式映射为空间预防养护草稿预览（PM-01）。
 * 绝不自动在各空间生效，须由空间获权人员预览、确认适用范围与缺失基线后再显式采用并发布。
 */
export function buildLegacyMaintenanceAdoptionDrafts(
  rules: SystemRulesConfig,
  input: {
    alreadyAdoptedMaintenancePlanId: string | null;
    alreadyAdoptedCleaningPlanId: string | null;
    systemRulesVersion: number | null;
  },
) {
  const maintenance = rules.fleet?.maintenance;
  const cleaning = rules.fleet?.cleaning;

  const maintenanceTriggers: PmTriggerRule[] = [];
  if (maintenance && maintenance.thresholdMileage > 0) {
    maintenanceTriggers.push({
      metric: "mileage",
      unit: PM_METRIC_UNITS.mileage,
      precision: 0,
      interval: maintenance.thresholdMileage,
      advanceLead: Math.min(maintenance.advanceKm ?? 0, Math.max(0, maintenance.thresholdMileage - 1)),
    });
  }
  if (maintenance && maintenance.thresholdMonths > 0) {
    maintenanceTriggers.push({
      metric: "calendar_months",
      unit: PM_METRIC_UNITS.calendar_months,
      precision: 0,
      interval: maintenance.thresholdMonths,
      advanceLead: Math.min(maintenance.advanceDays ?? 0, Math.max(0, maintenance.thresholdMonths * 28 - 1)),
    });
  }

  const maintenanceDraft: PmPlanFields | null = maintenanceTriggers.length
    ? {
        code: "LEGACY-FLEET-MAINT",
        name: "车辆周期保养计划（源自旧系统参数）",
        description: "从租户旧参数 fleetMaintenance 显式采用生成，须核定单车基线后发布生效。",
        scope: { scopeType: "category", targetIds: [], locationIds: [] },
        mandatory: false,
        deferralPolicy: { allowed: true, maxDeferDays: 15, maxDeferCount: 1 },
        autoSchedulePolicy: { enabled: false, createControl: false, assigneeStrategy: "unassigned" },
        items: [
          {
            id: "pm_item_legacy_maint",
            code: "PERIODIC-MAINT",
            name: "里程/周期例行保养",
            workOrderType: "repair",
            mandatory: false,
            triggers: maintenanceTriggers,
            acceptanceStandard: "完成常规保养检查、机油/滤芯或三电检查并记录当前里程读数。",
            requiredEvidence: true,
            expectedParts: [],
          },
        ],
      }
    : null;

  const cleaningTriggers: PmTriggerRule[] = [];
  if (cleaning && cleaning.thresholdCount > 0) {
    cleaningTriggers.push({
      metric: "rental_count",
      unit: PM_METRIC_UNITS.rental_count,
      precision: 0,
      interval: cleaning.thresholdCount,
      advanceLead: Math.min(cleaning.advanceCount ?? 0, Math.max(0, cleaning.thresholdCount - 1)),
    });
  }
  if (cleaning && cleaning.thresholdDays > 0) {
    cleaningTriggers.push({
      metric: "calendar_days",
      unit: PM_METRIC_UNITS.calendar_days,
      precision: 0,
      interval: cleaning.thresholdDays,
      advanceLead: Math.min(cleaning.advanceDays ?? 0, Math.max(0, cleaning.thresholdDays - 1)),
    });
  }

  const cleaningDraft: PmPlanFields | null = cleaningTriggers.length
    ? {
        code: "LEGACY-FLEET-CLEAN",
        name: "深度清洁周期计划（源自旧系统参数）",
        description: "从租户旧参数 fleetCleaning 显式采用生成，须核定资产基线后发布生效。",
        scope: { scopeType: "category", targetIds: [], locationIds: [] },
        mandatory: false,
        deferralPolicy: { allowed: true, maxDeferDays: 7, maxDeferCount: 1 },
        autoSchedulePolicy: { enabled: false, createControl: false, assigneeStrategy: "unassigned" },
        items: [
          {
            id: "pm_item_legacy_clean",
            code: "DEEP-CLEAN",
            name: "周期深度清洁与消杀",
            workOrderType: "cleaning",
            mandatory: false,
            triggers: cleaningTriggers,
            acceptanceStandard: "完成内外清洁、消毒与异味检查，验收合格后推进清洁周期基线。",
            requiredEvidence: false,
            expectedParts: [],
          },
        ],
      }
    : null;

  return [
    {
      legacySource: "fleetMaintenance" as const,
      available: Boolean(maintenanceDraft),
      systemRulesVersion: input.systemRulesVersion,
      alreadyAdoptedPlanId: input.alreadyAdoptedMaintenancePlanId,
      summary: maintenance
        ? `每 ${maintenance.thresholdMileage} km 或每 ${maintenance.thresholdMonths} 个月（提前 ${maintenance.advanceKm} km / ${maintenance.advanceDays} 天提醒）`
        : "未配置旧车辆保养参数",
      draftFields: maintenanceDraft,
    },
    {
      legacySource: "fleetCleaning" as const,
      available: Boolean(cleaningDraft),
      systemRulesVersion: input.systemRulesVersion,
      alreadyAdoptedPlanId: input.alreadyAdoptedCleaningPlanId,
      summary: cleaning
        ? `每 ${cleaning.thresholdCount} 次出租或每 ${cleaning.thresholdDays} 天（提前 ${cleaning.advanceCount} 次 / ${cleaning.advanceDays} 天提醒）`
        : "未配置旧清洁参数",
      draftFields: cleaningDraft,
    },
  ];
}
