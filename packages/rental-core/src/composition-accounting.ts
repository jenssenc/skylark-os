/** GET /api/rental/v1/fixed-compositions/{id}/accounting?revision=1&month=YYYY-MM&basis=current
 * revision 取原 register / revise 事件的 after.revision。close 只终止上一版，不新增一份经营金额。
 * 只汇总 groups。成员明细沿原期间及原凭证钻取，未归属的原笔金额不可计入组合。
 */
import { z } from "zod";
import { ASSET_REPORT_BASES } from "./asset-accounting-report";
import { periodMonth, type AssetPeriodAmounts, type AssetPeriodEntry } from "./asset-accounting-period";
import type { CompositionMemberSource } from "./fixed-compositions";

export const compositionAccountingQuery = z.object({
  revision: z.union([z.number(), z.string().regex(/^[1-9][0-9]{0,2}$/u).transform(Number)]).pipe(z.number().int().min(1).max(200)),
  month: periodMonth,
  basis: z.enum(ASSET_REPORT_BASES).default("current")
}).strict();
export type CompositionAccountingQuery = z.input<typeof compositionAccountingQuery>;
export const COMPOSITION_ACCOUNTING_GAPS = ["outside_interval", "partial_quantity", "source_changed", "source_conflict", "membership_unverified",
  "service_interval_unverified", "crosses_revision", "currency_missing", "not_closed", "adjustment_pending", "no_entries"] as const;
export type CompositionAccountingGap = typeof COMPOSITION_ACCOUNTING_GAPS[number];
export type CompositionTaxBasis = "tax_included" | "unspecified";
export interface CompositionAccountingEntry extends AssetPeriodEntry {
  taxBasis: CompositionTaxBasis;
}
export interface CompositionAccountingMember {
  /** 来源取当时冻结的单件或批次。quantity 是当版实际入组量，source.quantity 是原来源可用量。 */
  source: CompositionMemberSource;
  quantity: number;
  /** 单件经营档案尚未明确币种时省略，成员原件仍可追溯。 */
  currency?: string;
  periodVersion: number | null;
  observedAt: string | null;
  /** 本版成员与查询月的半开交集。登记月口径仍按每笔原发生时间或服务期核归属。 */
  interval: { startAt: string; endAt: string } | null;
  entries: CompositionAccountingEntry[];
  unassigned: { entry: CompositionAccountingEntry; reason: CompositionAccountingGap }[];
  /** 含原资产期间上报的缺口。无金额依据的缺项只显示原因。 */
  gaps: string[];
}
export interface CompositionAccountingView {
  id: string;
  revision: number;
  headRevision: number;
  label: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  recordedAt: string;
  month: string;
  basis: typeof ASSET_REPORT_BASES[number];
  startAt: string;
  endAt: string;
  timeZone: string;
  observedAt: string;
  members: CompositionAccountingMember[];
  groups: { currency: string; taxBasis: CompositionTaxBasis; amounts: AssetPeriodAmounts }[];
  gaps: string[];
}
