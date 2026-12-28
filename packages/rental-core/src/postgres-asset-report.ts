/** 经营汇总只读同一事务的原档案。先固定全部获权对象，再按对象复用期间核算，不能按当页推算合计。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql, join } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { assetReportFilter, type AssetReport, type AssetReportFilter, type AssetReportRow } from "./asset-accounting-report";
import { ASSET_PERIOD_METRICS, type AssetPeriodAmounts, type AssetPeriodView } from "./asset-accounting-period";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { periodTotals } from "./asset-accounting-ledger";
import { requestFingerprint } from "./postgres-idempotency";
import type { AccountingScope } from "./postgres-asset-accounting-sources";
import { sumMoney } from "./money";

const pageNumber = z.coerce.number().int().positive();
const list = assetReportFilter.extend({ page: pageNumber.max(100000).optional(), pageSize: pageNumber.max(100).optional() });
const download = assetReportFilter.extend({ previewToken: z.string().regex(/^[0-9a-f]{64}$/u) });
export function parseReport(value: unknown, exporting: boolean) {
  const input = (exporting ? download : list).safeParse(value);
  if (!input.success) throw new BadRequestException("请核对经营汇总范围和版本");
  const { page = 1, pageSize = 20, previewToken, ...filter } = input.data as z.infer<typeof list> & { previewToken?: string };
  const { fromMonth, throughMonth } = filter;
  const months: string[] = [];
  for (let month = fromMonth; month <= throughMonth && months.length <= 60; month = addAccountingMonths(month, 1)) months.push(month);
  if (!months.length || months.length > 60) throw new BadRequestException("经营汇总须按起止顺序选择一至六十个月");
  return { filter, page, pageSize, previewToken, months };
}

type Scope = Omit<AccountingScope,"target">;
export async function reportTargets(tx: RentalCoreFactTransaction, scope: Scope, filter: AssetReportFilter) {
  const { tenantId, workspaceId, locations, actor, own } = scope;
  const { kind, targetId, itemGroupId, locationId } = filter;
  if (locationId && locations && !locations.includes(locationId)) throw new ForbiddenException("地点超出当前核对范围");
  if (locations && !locations.length) return [];
  const where = sql`a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId}
    ${targetId ? sql`AND a.id=${targetId}` : sql``}
    ${itemGroupId ? sql`AND a."itemGroupId"=${itemGroupId}` : sql``}
    ${locationId ? sql`AND a."locationId"=${locationId}` : locations ? sql`AND a."locationId" IN (${join(locations)})` : sql``}`;
  // 拆并前后成本来自同一接收份额。跨批次只汇当前叶批次，原批次按其自身编号单独查。
  const query = kind === "lot" ? sql`SELECT a.id FROM rental_operating_lots a WHERE ${where}
    ${targetId ? sql`` : sql`AND a."effectiveTo" IS NULL`}
    ${own ? sql`AND a."createdBy"=${actor}` : sql``}`
    : sql`SELECT a.id FROM rental_assets a JOIN rental_asset_operating_profiles p ON p."tenantId"=a."tenantId"
      AND p."workspaceId"=a."workspaceId" AND p."assetId"=a.id WHERE ${where}
      ${own ? sql`AND EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=a."tenantId" AND w."workspaceId"=a."workspaceId"
        AND w."assetId"=a.id AND (w."createdBy"=${actor} OR w."assigneeId"=${actor}))` : sql``}`;
  const ids = await tx.$queryRaw<{ id: string }[]>(sql`${query} ORDER BY a.id LIMIT 101`);
  if (ids.length > 100) throw new ConflictException("一次最多核对一百个经营对象，请按地点、型号或具体对象缩小范围");
  return ids.map(({ id }) => ({ kind, id }));
}

export function reportRow(view: AssetPeriodView, basis: AssetReportFilter["basis"]): AssetReportRow {
  const { target, label, itemGroupId, locationId, month, currency, pendingAdjustment } = view;
  const snapshot = basis === "closed" ? view.closed : basis === "adjusted" ? view.adjusted ?? view.closed : view.current;
  const entries = basis === "recorded" ? view.recorded : snapshot?.entries ?? [];
  const amounts = basis === "recorded" || !snapshot ? periodTotals(entries, !!view.depreciation) : snapshot.amounts;
  const gaps = new Set(snapshot?.gaps ?? ["not_closed"]);
  if (pendingAdjustment.length) gaps.add("adjustment_pending");
  // 只使用原修订的税依据。订单或历史成本缺少同版依据时保留未指定。
  const bases = new Set(entries.filter(row => row.source !== "depreciation").map(row => view.costs.find(cost =>
    cost.kind === row.source && cost.id === row.sourceId && String(cost.revision) === row.revision)?.taxBasis ?? "unspecified"));
  const taxBasis = bases.size > 1 ? "mixed" : bases.has("tax_included") ? "tax_included" : "unspecified";
  return { target,label,itemGroupId,locationId,month,currency,taxBasis,version: snapshot?.version ?? null,amounts,
    gaps: [...gaps].sort(),pending: pendingAdjustment.length,observedAt: snapshot?.observedAt ?? view.observedAt };
}

function totals(rows: AssetReportRow[]) {
  const amounts = {} as AssetPeriodAmounts;
  for (const key of [...ASSET_PERIOD_METRICS,"netCash","contribution","afterDepreciation"] as const) {
    const values = rows.flatMap(row => row.amounts[key] ?? []);
    amounts[key] = values.length ? sumMoney(values) : null;
  }
  return amounts;
}
export function reportResult(scope: Scope, input: ReturnType<typeof parseReport>, all: AssetReportRow[], versions: string[],
  canExport: boolean, observedAt: string): AssetReport {
  const { filter, page, pageSize } = input;
  const counts = new Map<string,number>(), groups = new Map<string,AssetReportRow[]>();
  for (const row of all) for (const code of row.gaps) counts.set(code, (counts.get(code) ?? 0)+1);
  const rows = all.filter(row => !filter.gap || (filter.gap === "any" ? row.gaps.length > 0 : row.gaps.includes(filter.gap)));
  for (const row of rows) {
    const key = JSON.stringify([row.currency,row.taxBasis]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key,group);
  }
  const timeZone = scope.zone, startAt = periodInstant(filter.fromMonth, timeZone);
  const endAt = periodInstant(addAccountingMonths(filter.throughMonth,1), timeZone);
  const previewToken = requestFingerprint({ scope, filter, versions });
  if (input.previewToken && previewToken !== input.previewToken) throw new ConflictException("经营汇总范围或来源已变化，请重新核对");
  return { filter,startAt,endAt,timeZone,observedAt,previewToken,canExport,page,pageSize: input.previewToken ? rows.length : pageSize,
    total: rows.length, rows: input.previewToken ? rows : rows.slice((page-1)*pageSize,page*pageSize),
    gaps: [...counts].map(([code,count]) => ({ code,count })),
    groups: [...groups.values()].map(group => ({ currency: group[0].currency,taxBasis: group[0].taxBasis,
      periods: group.length,targets: new Set(group.map(row => row.target.id)).size,
      incomplete: group.filter(row => row.gaps.length > 0).length,amounts: totals(group) })) };
}
