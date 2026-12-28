/** 经营台按一个对象层级、授权范围和期间口径查询。分页仅切明细，导出以原预览核对完整结果。 */
import { z } from "zod";
import { periodMonth, type AssetPeriodAmounts, type AssetPeriodTarget } from "./asset-accounting-period";
import { assetProfileId } from "./asset-operating-profile";

export const ASSET_REPORT_BASES = ["current", "closed", "adjusted", "recorded"] as const;
export const assetReportFilter = z.object({
  kind: z.enum(["asset", "lot"]), fromMonth: periodMonth, throughMonth: periodMonth, basis: z.enum(ASSET_REPORT_BASES),
  locationId: assetProfileId.optional(), itemGroupId: assetProfileId.optional(), targetId: assetProfileId.optional(),
  gap: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/u).optional()
}).strict();
export type AssetReportFilter = z.infer<typeof assetReportFilter>;
export interface AssetReportQuery extends AssetReportFilter { page?: number; pageSize?: number }
export interface AssetReportRow {
  target: AssetPeriodTarget; label: string; locationId: string; itemGroupId: string; month: string;
  currency: string; taxBasis: "tax_included" | "unspecified" | "mixed"; version: number | null;
  amounts: AssetPeriodAmounts; gaps: string[]; pending: number; observedAt: string;
}
export interface AssetReport {
  filter: AssetReportFilter; startAt: string; endAt: string; observedAt: string; timeZone: string;
  previewToken: string; canExport: boolean; page: number; pageSize: number; total: number;
  rows: AssetReportRow[]; gaps: { code: string; count: number }[];
  groups: { currency: string; taxBasis: AssetReportRow["taxBasis"]; targets: number; periods: number;
    incomplete: number; amounts: AssetPeriodAmounts }[];
}
