/** 联合经营只在同一次受权观察中比较原履约地点和型号。受影响整单可同时关联多个缺件，金额不能跨行相加。 */
// 原生候补 SDK 沿公开声明消费这些投影，不能将核算引擎和整型分摊编入小程序。
import type { AssetPayback, AssetPeriodTarget, AssetTimeSummary } from "@rental-os/rental-core";
import type { RentalCurrency } from "./contracts";
import type { AssetReportTaxBasis } from "./asset-accounting-tax";
import type { WaitlistPeriod } from "./waitlist";

export interface WaitlistModelKey { locationId: string; itemGroupId: string }
export interface WaitlistInsightQuery extends WaitlistPeriod {
  /** 仅允许对本次已核需求中的原地点、型号下钻。重复读取时连同预览版本核对可导出范围。 */
  compare?: WaitlistModelKey[];
  exportVersion?: string;
}
export interface WaitlistSalePlan {
  observedAt: string; sameQueue: boolean;
  originalLocationId: string; locationId: string; returnLocationId: string;
  originalStartAt: string; originalEndAt: string; startAt: string; endAt: string;
  requested: Array<{ lineId: string; itemGroupId: string; quantity: number }>;
  selected: Array<{ itemGroupId: string; quantity: number }>;
  /** 只读原观察中的拆配份额。不能逐行还原的旧记录留空。 */
  allocations: Array<{ lineId: string; itemGroupId: string; quantity: number }> | null;
  deposit: number;
}
export interface WaitlistModelImpact extends WaitlistModelKey {
  intentIds: string[]; affectedIntentIds: string[]; waitingIntentIds: string[]; affectedQuoteIds: string[];
  registered: number; converted: number; conversionRate: number | null;
  active: number; paused: number; expired: number; cancelled: number;
  /** 未恢复的缺量只采纳仍有效且末次查货明确缺该池的原始数量。 */
  waitingMissingQuantity: number | null; inconclusive: number; recovered: number;
  instantSearches: number; instantShortages: number;
  affectedOrders: number; cancelledOrders: number; cashOrders: number;
  intentOrders: number; instantOrders: number; original: number; substitute: number; reschedule: number; location: number;
}
export interface WaitlistAssetResult {
  target: AssetPeriodTarget; label: string; currency: RentalCurrency;
  taxBasis: AssetReportTaxBasis;
  rent: number | null; maintenance: number | null; expense: number | null; contribution: number | null;
  netCash: number | null; afterDepreciation: number | null;
  payback: AssetPayback | null; gaps: string[];
}
export interface WaitlistOperatingView extends WaitlistModelKey {
  /** 时间按精确区间核对。贡献沿原月度账，禁止将部分月份整月记入或自行按天分摊。 */
  startAt: string; endAt: string; time: AssetTimeSummary[];
  financeFromMonth: string | null; financeThroughMonth: string | null;
  gaps: string[]; assets: WaitlistAssetResult[];
  totals: Array<Pick<WaitlistAssetResult, "currency" | "taxBasis" | "rent" | "maintenance" | "expense" | "contribution" | "netCash" | "afterDepreciation">
    & { targets: number; incomplete: number; covered: number; uncovered: number; paybackPending: number }>;
}
export interface WaitlistModelAnalysis {
  models: WaitlistModelImpact[];
  operating: WaitlistOperatingView[];
  businessMonthStart: string;
  previewToken: string;
  canExport: boolean;
}
