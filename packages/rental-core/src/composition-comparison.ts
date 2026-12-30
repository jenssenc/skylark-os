/**
 * 固定组合换件前后经营效果对比与拆套独租/共同出租经营贡献分析纯领域模块（REX-ALC-01 / 04 / 06）。
 * 1. 拆套独租与共同出租六类贡献（buildSplitKitContribution）：
 *    - 分别归集：有证据的成员独立出租、部分成员同单出租、全部成员同单且足量共同持有、
 *      全部成员累计出现但从未共同持有、同单含非本组合设备的混合订单（显式标记跨切维度，严禁与主分类相加）
 *      以及证据不足或无法归属的订单；
 *    - 父组合与成员绝不双计，原单总额绝不在各成员重复累加，待核金额按指标/币种/税口径/原因严格分列。
 * 2. 换件前后经营效果对比（buildCompositionSwapComparison）：
 *    - 支持比较任意两个可比组合版本，展示有效经营天数、可信覆盖天数、成员换入/换出/数量调整、
 *      按原币种与税口径的同口径差额及不等长期间的每 30 天折算可比口径；
 *    - 明确披露不等长、过短区间、跨币种、税口径差异、历史缺口及非因果边界，严禁将前后变化直接归因于换件收益。
 */
import { roundRatio, sumMoney } from "./money";
import type {
  CompositionAccountingGroup,
  CompositionFulfillmentOrder,
  CompositionMemberChange,
  CompositionMoneyComparison,
  CompositionRevisionOperatingSummary,
  CompositionSplitKitCategory,
  CompositionSplitKitContributionCurrency,
  CompositionSplitKitContributionGroup,
  CompositionTaxBasis,
  CompositionUnassignedMetricBucket,
} from "./composition-accounting";
import { compareCompositionMoney } from "./composition-accounting";

function sumOpt(values: readonly number[]): number | null {
  return values.length ? sumMoney([...values]) : null;
}

function roundMoney2(value: number): number {
  return Math.round(value * 100) / 100;
}

const SPLIT_KIT_NOTES: Record<CompositionSplitKitCategory, string> = {
  verified_solo_member_rental:
    "仅单一组合成员在本订单内有可核出租或交接记录；金额仅汇总该成员份额，不重复计入整单其他设备。",
  partial_members_same_order:
    "同一订单包含多名但非全部组合成员；仅汇总本组合相关成员份额，不自动等同整套交易。",
  all_members_full_qty_co_held:
    "同一订单全部必要成员形成持续时长大于零的足量共同持有；原履约单未登记组合身份，仍区别于明确整套交付。",
  all_members_cumulative_never_co_held:
    "同一订单虽累计出现全部成员，但各成员持有区间从未同时足量重合（如先借后还再借其他件）。",
  mixed_order_with_non_composition_items:
    "跨维度观察：同单同时包含组合成员与其他非本组合设备（与上方主分类存在重叠，汇总时请勿跨类重复相加）。",
  incomplete_or_unassigned:
    "包含交接冲突、证据不完整、实领不足或整单缺交接凭据的订单，对应待核金额已按指标与币种分列。",
};

function primaryCategoryOf(order: CompositionFulfillmentOrder): CompositionSplitKitCategory | null {
  if (order.classification === "cash_or_adjustment_only_historical") return null;
  if (
    order.classification === "explicit_whole_kit_handover"
    || order.classification === "same_pickup_batch_co_held_sufficient_qty"
    || order.classification === "multi_pickup_co_held_sufficient_qty"
  ) {
    return "all_members_full_qty_co_held";
  }
  if (order.classification === "cumulative_all_members_never_co_held") {
    return "all_members_cumulative_never_co_held";
  }
  if (order.classification === "partial_members_same_order") {
    return "partial_members_same_order";
  }
  if (order.classification === "solo_member_rental") {
    return "verified_solo_member_rental";
  }
  return "incomplete_or_unassigned";
}

function estimateOrderHoldingMillis(order: CompositionFulfillmentOrder): bigint {
  // 优先取真实足量共持或领取至截止/归还时间差，缺少完整时间依据时返回 0n 不编造时长。
  const coHeld = BigInt(order.coHeldFullQtyMillisInMonth);
  if (order.pickupStartAt && order.returnEndAt) {
    const a = Date.parse(order.pickupStartAt);
    const b = Date.parse(order.returnEndAt);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) return BigInt(b - a);
  }
  if (order.pickupStartAt && order.observationCutoffAt) {
    const a = Date.parse(order.pickupStartAt);
    const b = Date.parse(order.observationCutoffAt);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) return BigInt(b - a);
  }
  return coHeld;
}

/**
 * 构建拆套独租与共同出租六类经营贡献分析。
 * - 每一笔金额仅按订单内涉及的组合成员份额归集一次，严禁把原单总额重复计入每个成员；
 * - 仅资金变化的历史订单不计入出租订单数，保留于履约明细与待核统计中；
 * - 分类 5（同单含非本组合设备）显式标记 isCrossCutDimension = true。
 */
export function buildSplitKitContribution(
  orders: readonly CompositionFulfillmentOrder[],
  taxBasisByMember?: ReadonlyMap<string, CompositionTaxBasis>,
): CompositionSplitKitContributionGroup[] {
  type BucketAcc = {
    category: CompositionSplitKitCategory;
    isCrossCutDimension: boolean;
    orderIds: string[];
    coHeldMillis: bigint;
    holdingMillis: bigint;
    currencies: Map<string, {
      currency: string | null;
      taxBasis: CompositionTaxBasis;
      confirmedRents: number[];
      attributedRents: number[];
      received: number[];
      refunded: number[];
      voided: number[];
      netCash: number[];
      unassigned: Map<string, {
        metric: CompositionUnassignedMetricBucket["metric"];
        currency: string | null;
        taxBasis: CompositionTaxBasis;
        reason: string;
        count: number;
        amounts: number[];
      }>;
    }>;
  };

  const categories: Array<{ category: CompositionSplitKitCategory; isCrossCut: boolean }> = [
    { category: "verified_solo_member_rental", isCrossCut: false },
    { category: "partial_members_same_order", isCrossCut: false },
    { category: "all_members_full_qty_co_held", isCrossCut: false },
    { category: "all_members_cumulative_never_co_held", isCrossCut: false },
    { category: "mixed_order_with_non_composition_items", isCrossCut: true },
    { category: "incomplete_or_unassigned", isCrossCut: false },
  ];

  const buckets = new Map<CompositionSplitKitCategory, BucketAcc>();
  for (const item of categories) {
    buckets.set(item.category, {
      category: item.category,
      isCrossCutDimension: item.isCrossCut,
      orderIds: [],
      coHeldMillis: 0n,
      holdingMillis: 0n,
      currencies: new Map(),
    });
  }

  const addOrderToBucket = (bucket: BucketAcc, order: CompositionFulfillmentOrder) => {
    bucket.orderIds.push(order.orderId);
    bucket.coHeldMillis += BigInt(order.coHeldFullQtyMillisInMonth);
    bucket.holdingMillis += estimateOrderHoldingMillis(order);

    for (const member of order.members) {
      const mKey = `${member.kind}:${member.id}`;
      const taxBasis: CompositionTaxBasis = taxBasisByMember?.get(mKey) ?? "unspecified";
      const curKey = JSON.stringify([order.currency ?? "", taxBasis]);
      let curAcc = bucket.currencies.get(curKey);
      if (!curAcc) {
        curAcc = {
          currency: order.currency,
          taxBasis,
          confirmedRents: [],
          attributedRents: [],
          received: [],
          refunded: [],
          voided: [],
          netCash: [],
          unassigned: new Map(),
        };
        bucket.currencies.set(curKey, curAcc);
      }
      if (member.currentMonthRent !== null) curAcc.confirmedRents.push(member.currentMonthRent);
      if (member.currentMonthAttributedRent !== null) curAcc.attributedRents.push(member.currentMonthAttributedRent);
      if (member.currentMonthReceived !== null) curAcc.received.push(member.currentMonthReceived);
      if (member.currentMonthRefunded !== null) curAcc.refunded.push(member.currentMonthRefunded);
      if (member.currentMonthVoided !== null) curAcc.voided.push(member.currentMonthVoided);
      if (member.currentMonthNetCash !== null) curAcc.netCash.push(member.currentMonthNetCash);

      for (const u of member.windowUnassignedByMetric) {
        const uk = JSON.stringify([u.metric, u.currency ?? "", u.taxBasis, u.reason]);
        let ub = curAcc.unassigned.get(uk);
        if (!ub) {
          ub = {
            metric: u.metric,
            currency: u.currency,
            taxBasis: u.taxBasis,
            reason: u.reason,
            count: 0,
            amounts: [],
          };
          curAcc.unassigned.set(uk, ub);
        }
        ub.count += u.count;
        if (u.amount !== null) ub.amounts.push(u.amount);
      }
      if (member.currentMonthUnassignedRent !== null && member.windowUnassignedByMetric.every(u => u.metric !== "rent")) {
        const uk = JSON.stringify(["rent", order.currency ?? "", taxBasis, member.partialLotFinancialUnassigned ? "partial_quantity" : "unassigned"]);
        let ub = curAcc.unassigned.get(uk);
        if (!ub) {
          ub = {
            metric: "rent",
            currency: order.currency,
            taxBasis,
            reason: member.partialLotFinancialUnassigned ? "partial_quantity" : "unassigned",
            count: 0,
            amounts: [],
          };
          curAcc.unassigned.set(uk, ub);
        }
        ub.count += 1;
        ub.amounts.push(member.currentMonthUnassignedRent);
      }
    }
  };

  for (const order of orders) {
    const primary = primaryCategoryOf(order);
    if (!primary) continue;
    addOrderToBucket(buckets.get(primary)!, order);
    if (order.hasNonCompositionLines) {
      addOrderToBucket(buckets.get("mixed_order_with_non_composition_items")!, order);
    }
  }

  return categories.map(({ category }) => {
    const acc = buckets.get(category)!;
    const currencies: CompositionSplitKitContributionCurrency[] = [...acc.currencies.values()]
      .sort((a, b) => (a.currency ?? "").localeCompare(b.currency ?? "") || a.taxBasis.localeCompare(b.taxBasis))
      .map(c => ({
        currency: c.currency,
        taxBasis: c.taxBasis,
        confirmedRent: sumOpt(c.confirmedRents),
        attributedRent: sumOpt(c.attributedRents),
        receivedCash: sumOpt(c.received),
        refundedCash: sumOpt(c.refunded),
        voidedCash: sumOpt(c.voided),
        netCash: sumOpt(c.netCash),
        unassignedByMetric: [...c.unassigned.values()]
          .map(u => ({
            metric: u.metric,
            currency: u.currency,
            taxBasis: u.taxBasis,
            reason: u.reason,
            count: u.count,
            amount: sumOpt(u.amounts),
          }))
          .sort((a, b) => a.metric.localeCompare(b.metric) || a.reason.localeCompare(b.reason)),
      }));
    return {
      category,
      isCrossCutDimension: acc.isCrossCutDimension,
      orderCount: acc.orderIds.length,
      observedCoHeldMillis: acc.coHeldMillis.toString(),
      observedHoldingMillis: acc.holdingMillis.toString(),
      orderIds: acc.orderIds,
      currencies,
      attributionNote: SPLIT_KIT_NOTES[category],
    };
  });
}

export interface CompositionSwapMetricDelta {
  raw: CompositionMoneyComparison;
  baseAmount: number | null;
  targetAmount: number | null;
  /** 按每 30 天折算的可比速率（仅当两侧有效经营天数均 >= 1 天且金额可比时计算）。 */
  per30DayBase: number | null;
  per30DayTarget: number | null;
  per30DayDelta: number | null;
}

export interface CompositionSwapCurrencyComparison {
  currency: string;
  taxBasis: CompositionTaxBasis;
  rent: CompositionSwapMetricDelta;
  maintenanceExpense: CompositionSwapMetricDelta;
  otherExpense: CompositionSwapMetricDelta;
  contribution: CompositionSwapMetricDelta;
  afterDepreciation: CompositionSwapMetricDelta;
  received: CompositionSwapMetricDelta;
  refunded: CompositionSwapMetricDelta;
  netCash: CompositionSwapMetricDelta;
  capitalConfirmed: CompositionSwapMetricDelta;
  capitalPaid: CompositionSwapMetricDelta;
  disposalNetReceived: CompositionSwapMetricDelta;
}

export interface CompositionSwapComparison {
  baseRevision: number;
  targetRevision: number;
  baseLabel: string;
  targetLabel: string;
  baseDays: number;
  targetDays: number;
  baseTrustedDays: number;
  targetTrustedDays: number;
  equalDuration: boolean;
  durationRatio: number | null;
  memberChanges: CompositionMemberChange[];
  fulfillmentDelta: {
    comparable: boolean;
    baseDistinctOrders: number;
    targetDistinctOrders: number;
    baseCoHeldOrders: number;
    targetCoHeldOrders: number;
    baseCoHeldMillis: string;
    targetCoHeldMillis: string;
    baseCoHeldHoursPer30Days: number | null;
    targetCoHeldHoursPer30Days: number | null;
    baseSoloOrders: number;
    targetSoloOrders: number;
    basePartialOrders: number;
    targetPartialOrders: number;
    baseNeverCoHeldOrders: number;
    targetNeverCoHeldOrders: number;
  };
  currencies: CompositionSwapCurrencyComparison[];
  comparabilityWarnings: string[];
  nonCausalityNote: string;
}

function buildSwapMetricDelta(
  baseVal: number | null | undefined,
  targetVal: number | null | undefined,
  baseDays: number,
  targetDays: number,
): CompositionSwapMetricDelta {
  const raw = compareCompositionMoney(baseVal, targetVal);
  const b = baseVal ?? null;
  const t = targetVal ?? null;
  const canNormalize = baseDays >= 1 && targetDays >= 1;
  const per30DayBase = canNormalize && b !== null ? roundMoney2((b / baseDays) * 30) : null;
  const per30DayTarget = canNormalize && t !== null ? roundMoney2((t / targetDays) * 30) : null;
  const per30DayDelta =
    per30DayBase !== null && per30DayTarget !== null
      ? sumMoney([per30DayTarget, -per30DayBase])
      : null;
  return {
    raw,
    baseAmount: b,
    targetAmount: t,
    per30DayBase,
    per30DayTarget,
    per30DayDelta,
  };
}

function diffRevisionMemberKeys(
  base: CompositionRevisionOperatingSummary,
  target: CompositionRevisionOperatingSummary,
): CompositionMemberChange[] {
  const prevMap = new Map(base.memberKeys.map(m => [`${m.kind}:${m.id}`, m]));
  const nextMap = new Map(target.memberKeys.map(m => [`${m.kind}:${m.id}`, m]));
  const changes: CompositionMemberChange[] = [];
  for (const [k, item] of nextMap) {
    const prev = prevMap.get(k);
    if (!prev) {
      changes.push({
        kind: item.kind,
        id: item.id,
        label: item.label,
        unit: item.unit,
        change: "added",
        previousQuantity: null,
        currentQuantity: item.quantity,
      });
    } else if (prev.quantity !== item.quantity) {
      changes.push({
        kind: item.kind,
        id: item.id,
        label: item.label,
        unit: item.unit,
        change: "quantity_changed",
        previousQuantity: prev.quantity,
        currentQuantity: item.quantity,
      });
    } else {
      changes.push({
        kind: item.kind,
        id: item.id,
        label: item.label,
        unit: item.unit,
        change: "retained",
        previousQuantity: prev.quantity,
        currentQuantity: item.quantity,
      });
    }
  }
  for (const [k, item] of prevMap) {
    if (!nextMap.has(k)) {
      changes.push({
        kind: item.kind,
        id: item.id,
        label: item.label,
        unit: item.unit,
        change: "removed",
        previousQuantity: item.quantity,
        currentQuantity: null,
      });
    }
  }
  return changes;
}

/** 严谨对比任意两个组合版本的换件前后经营表现（支持不等长期间折算与可比性告警，明确非因果边界）。 */
export function buildCompositionSwapComparison(
  base: CompositionRevisionOperatingSummary,
  target: CompositionRevisionOperatingSummary,
): CompositionSwapComparison {
  const baseDays = base.effectiveOperatingDays;
  const targetDays = target.effectiveOperatingDays;
  const equalDuration = Math.abs(baseDays - targetDays) <= 0.5;
  const durationRatio = baseDays > 0 ? roundRatio(targetDays / baseDays) : null;

  const warnings: string[] = [];
  if (!equalDuration) warnings.push("unequal_operating_duration");
  if (baseDays < 7 || targetDays < 7) warnings.push("short_observation_window");
  if (base.gaps.length > 0 || target.gaps.length > 0) warnings.push("missing_history_or_gaps");
  if (base.unassignedCount > 0 || target.unassignedCount > 0) warnings.push("unassigned_entries_present");
  if (base.fulfillment.handoverStatus !== "loaded" || target.fulfillment.handoverStatus !== "loaded") {
    warnings.push("handover_coverage_limited");
  }

  const baseCurrencies = new Set(base.groups.map(g => g.currency));
  const targetCurrencies = new Set(target.groups.map(g => g.currency));
  const allCurrencies = new Set([...baseCurrencies, ...targetCurrencies]);
  if (allCurrencies.size > 1 || baseCurrencies.size !== targetCurrencies.size || [...baseCurrencies].some(c => !targetCurrencies.has(c))) {
    warnings.push("currency_scope_differs");
  }

  const baseTaxBases = new Set(base.groups.map(g => g.taxBasis));
  const targetTaxBases = new Set(target.groups.map(g => g.taxBasis));
  if (baseTaxBases.size !== targetTaxBases.size || [...baseTaxBases].some(tb => !targetTaxBases.has(tb))) {
    warnings.push("tax_basis_scope_differs");
  }

  const groupMap = new Map<string, { currency: string; taxBasis: CompositionTaxBasis; base?: CompositionAccountingGroup; target?: CompositionAccountingGroup }>();
  for (const g of base.groups) {
    const k = `${g.currency}/${g.taxBasis}`;
    groupMap.set(k, { currency: g.currency, taxBasis: g.taxBasis, base: g });
  }
  for (const g of target.groups) {
    const k = `${g.currency}/${g.taxBasis}`;
    const existing = groupMap.get(k);
    if (existing) existing.target = g;
    else groupMap.set(k, { currency: g.currency, taxBasis: g.taxBasis, target: g });
  }

  const currencies: CompositionSwapCurrencyComparison[] = [...groupMap.values()]
    .sort((a, b) => a.currency.localeCompare(b.currency) || a.taxBasis.localeCompare(b.taxBasis))
    .map(({ currency, taxBasis, base: bg, target: tg }) => ({
      currency,
      taxBasis,
      rent: buildSwapMetricDelta(bg?.amounts.rent, tg?.amounts.rent, baseDays, targetDays),
      maintenanceExpense: buildSwapMetricDelta(bg?.expenseBreakdown.maintenanceExpense, tg?.expenseBreakdown.maintenanceExpense, baseDays, targetDays),
      otherExpense: buildSwapMetricDelta(bg?.expenseBreakdown.otherExpense, tg?.expenseBreakdown.otherExpense, baseDays, targetDays),
      contribution: buildSwapMetricDelta(bg?.amounts.contribution, tg?.amounts.contribution, baseDays, targetDays),
      afterDepreciation: buildSwapMetricDelta(bg?.amounts.afterDepreciation, tg?.amounts.afterDepreciation, baseDays, targetDays),
      received: buildSwapMetricDelta(bg?.amounts.received, tg?.amounts.received, baseDays, targetDays),
      refunded: buildSwapMetricDelta(bg?.amounts.refunded, tg?.amounts.refunded, baseDays, targetDays),
      netCash: buildSwapMetricDelta(bg?.amounts.netCash, tg?.amounts.netCash, baseDays, targetDays),
      capitalConfirmed: buildSwapMetricDelta(bg?.amounts.capital, tg?.amounts.capital, baseDays, targetDays),
      capitalPaid: buildSwapMetricDelta(bg?.amounts.capitalPaid, tg?.amounts.capitalPaid, baseDays, targetDays),
      disposalNetReceived: buildSwapMetricDelta(bg?.amounts.disposal, tg?.amounts.disposal, baseDays, targetDays),
    }));

  const baseCoHeldHoursPer30Days =
    baseDays >= 1 && base.fulfillment.handoverStatus === "loaded"
      ? roundMoney2((Number(BigInt(base.fulfillment.coHeldDurationMillis)) / 3_600_000 / baseDays) * 30)
      : null;
  const targetCoHeldHoursPer30Days =
    targetDays >= 1 && target.fulfillment.handoverStatus === "loaded"
      ? roundMoney2((Number(BigInt(target.fulfillment.coHeldDurationMillis)) / 3_600_000 / targetDays) * 30)
      : null;

  return {
    baseRevision: base.revision,
    targetRevision: target.revision,
    baseLabel: base.label,
    targetLabel: target.label,
    baseDays,
    targetDays,
    baseTrustedDays: base.trustedCoverageDays,
    targetTrustedDays: target.trustedCoverageDays,
    equalDuration,
    durationRatio,
    memberChanges: diffRevisionMemberKeys(base, target),
    fulfillmentDelta: {
      comparable: base.fulfillment.handoverStatus === "loaded" && target.fulfillment.handoverStatus === "loaded",
      baseDistinctOrders: base.fulfillment.distinctRentalOrderCount,
      targetDistinctOrders: target.fulfillment.distinctRentalOrderCount,
      baseCoHeldOrders: base.fulfillment.coHeldOrderCount,
      targetCoHeldOrders: target.fulfillment.coHeldOrderCount,
      baseCoHeldMillis: base.fulfillment.coHeldDurationMillis,
      targetCoHeldMillis: target.fulfillment.coHeldDurationMillis,
      baseCoHeldHoursPer30Days,
      targetCoHeldHoursPer30Days,
      baseSoloOrders: base.fulfillment.soloRentalOrderCount,
      targetSoloOrders: target.fulfillment.soloRentalOrderCount,
      basePartialOrders: base.fulfillment.partialMembersOrderCount,
      targetPartialOrders: target.fulfillment.partialMembersOrderCount,
      baseNeverCoHeldOrders: base.fulfillment.cumulativeNeverCoHeldCount,
      targetNeverCoHeldOrders: target.fulfillment.cumulativeNeverCoHeldCount,
    },
    currencies,
    comparabilityWarnings: warnings,
    nonCausalityNote:
      "换件前后对比仅客观展示不同组合版本有效期间的真实经营与履约变化，不将观察到的增减直接解释为更换某一成员所创造的因果收益。",
  };
}
