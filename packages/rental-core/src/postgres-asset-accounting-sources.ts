/** 核算的来源适配。只在调用者的业务事务内读取已获权原件，拒绝用用户可见的一部分推算整笔交易。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetOperatingProfileRepository } from "./postgres-asset-operating-profile";
import type { RentalOperatingLotRepository } from "./postgres-operating-lots";
import type { RentalReceiptCostRepository } from "./postgres-receipt-costs";
import type { RentalWorkOrderCostRepository } from "./postgres-work-order-costs";
import type { AssetPeriodCost, AssetPeriodEntry, AssetPeriodTarget } from "./asset-accounting-period";
import type { AssetAccounting } from "./asset-accounting";
import { costEntries, costKey, orderEntries, periodEntry, type Payment } from "./asset-accounting-ledger";
import type { ConfirmedRentCash } from "./confirmed-rent-cash";
import type { ReceiptCostFields, ReceiptCostRecord } from "./receipt-costs";
import { readExitHandovers } from "./postgres-asset-exit-storage";
import { businessDateKey } from "./business-day";
import { sumMoney } from "./money";
import { requestFingerprint } from "./postgres-idempotency";
import { LOT_RENT_METHOD } from "./order-rent-confirmation";
import { postgresUtc } from "./postgres-utc";

export interface AccountingSources<Tx extends RentalCoreFactTransaction> {
  profiles: RentalAssetOperatingProfileRepository<Tx>;
  lots: RentalOperatingLotRepository<Tx>;
  receipts: RentalReceiptCostRepository<Tx>;
  works: RentalWorkOrderCostRepository<Tx>;
  order(tx: Tx, tenant: string, id: string, zone: string, consume: (cash: ConfirmedRentCash) => void): Promise<AssetAccounting>;
}
export type AccountingScope = { tenantId: string; workspaceId: string; zone: string; actor: string; own: boolean;
  locations: readonly string[] | undefined; target: AssetPeriodTarget };
const invalid = () => new ServiceUnavailableException("原成本、交接或资金依据不一致，无法出具期间明细");
const forbidden = () => new ForbiddenException("经营核算缺少原对象或地点访问权限");

export async function accountingSources<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: AccountingScope,
  deps: AccountingSources<Tx>, lock: boolean, observedAt: string) {
  const { tenantId, workspaceId, zone, target, locations } = scope, { kind, id } = target;
  const gaps = new Set<string>(), entries: AssetPeriodEntry[] = [], revisions: string[] = [];
  const inheritedPayments: Payment[] = [];
  const costs = new Map<string, AssetPeriodCost>(), receipts = new Map<string, ReceiptCostRecord>();
  const receipt = async (client: Tx, claim: string) => {
    const cost = await deps.receipts.confirmedSource(client, tenantId, claim);
    if (cost) receipts.set(claim,cost);
    return cost;
  };
  const single = kind === "asset" ? await deps.profiles.accountingSource(tx, tenantId, id, lock) : null;
  const lot = kind === "lot" ? (await deps.lots.exitSource(tx, tenantId, id, lock)).source : null;
  const source = single?.member ?? lot;
  const currency = single ? single.profile.currency : lot?.currency;
  if (!currency || !source) throw new ConflictException("请先在原经营档案明确币种和生效期间");
  const { itemGroupId, label, unit, quantity, effectiveFrom } = source;
  const locationId = "target" in source ? source.target.locationId : source.locationId;
  if (locations && !locations.includes(locationId)) throw forbidden();
  const owner = single ? single.profile.ownerKind : lot?.ownerKind;
  if (!owner || owner === "unknown" || single?.profile.source === "unknown") gaps.add("ownership_missing");
  const activatedAt = single ? single.profile.activatedAt : effectiveFrom;
  let exitedAt: string | null = null;
  if (!activatedAt) gaps.add("activation_missing");
  revisions.push(requestFingerprint(single ?? lot));
  const add = (kind: AssetPeriodCost["kind"], cost: { id: string; revision: number; recordedAt: string },
    fields: ReceiptCostFields, capital: number, expense: number, taxBasis: AssetPeriodCost["taxBasis"]) => {
    for (const classification of ["capital", "expense"] as const) {
      if (!fields.allocations.some(row => row.classification === classification)) continue;
      const ref = { kind, classification, id: cost.id, revision: cost.revision };
      const key = costKey(ref), previous = costs.get(key);
      const amount = sumMoney([previous?.amount ?? 0, classification === "capital" ? capital : expense]);
      costs.set(key, { ...ref, amount, serviceFrom: fields.serviceFrom, serviceTo: fields.serviceTo, taxBasis,
        recordedAt: cost.recordedAt, paid: null, outstanding: amount });
    }
    revisions.push(requestFingerprint(cost));
  };
  if (single) {
    const row = await deps.profiles.acquisitionCost(tenantId, id, receipt, tx);
    if (row.status !== "confirmed") gaps.add("acquisition_" + row.status);
    else {
      const cost = receipts.get(row.claimId);
      if (!cost || row.currency !== currency) throw invalid();
      add("receipt", cost, cost.fields, row.capital, row.expense, "unspecified");
    }
    // 分摊给另一件的工单也须按原工单及全体目标复核，不能只查本件名下的维修。
    const workRows = await tx.$queryRaw<{ id: string }[]>(sql`SELECT w.id FROM rental_work_orders w
      LEFT JOIN rental_work_order_costs c ON c.id=w.id AND c."tenantId"=w."tenantId" AND c."workspaceId"=w."workspaceId"
      WHERE w."tenantId"=${tenantId} AND w."workspaceId"=${workspaceId} AND
        ((w."assetId"=${id} AND (w."reviewedAt" IS NOT NULL OR c.id IS NOT NULL)) OR
        c.body->'shares' @> jsonb_build_array(jsonb_build_object('assetId',${id}::text))) ORDER BY w.id LIMIT 501`);
    if (workRows.length > 500) throw new ConflictException("工单数量超出本次完整核对上限");
    for (const work of workRows) {
      const cost = await deps.works.accountingSource(tx, tenantId, work.id);
      if (!cost) { gaps.add("work_cost_pending"); continue; }
      const share = cost.shares?.find(item => item.assetId === id);
      if (cost.fields.currency !== currency || (cost.shares ? !share : cost.source.assetId !== id)) throw invalid();
      const amount = (key: "capital" | "expense") => share?.[key] ?? cost.fields.classification.allocations.find(row=>row.classification===key)?.amount ?? 0;
      add("work_order", cost, cost.fields.classification, amount("capital"), amount("expense"),
        cost.fields.lines.every(line=>line.includedTax !== null) ? "tax_included" : "unspecified");
    }
  } else if (lot) {
    const basis = await deps.lots.costs(tenantId, id, lot.target.revision, receipt, tx);
    const inherited = await deps.lots.accountingHandover(tx, tenantId, basis, zone, lock, receipt);
    inheritedPayments.push(...inherited.inheritedPayments);
    revisions.push(...inherited.revisions);
    for (const code of inherited.gaps) gaps.add(code);
    exitedAt = basis.effectiveTo;
    for (const portion of basis.rows) {
      const cost = receipts.get(portion.claimId);
      if (!cost || portion.capital === null || portion.expense === null) { gaps.add("acquisition_pending"); continue; }
      add("receipt", cost, cost.fields, portion.capital, portion.expense, "unspecified");
    }
    // 只提示同期同池仍有未映射交接，绝不将其金额或订单身份计到该批次。
    const missing = await tx.$queryRaw<{ missing: boolean }[]>(sql`SELECT EXISTS(
      SELECT 1 FROM rental_orders o JOIN rental_allocations a ON a."orderId"=o.id
      JOIN rental_reservations r ON r."orderId"=o.id AND r."orderLineId"=a."orderLineId" AND r."tenantId"=o."tenantId"
        AND r."workspaceId"=o."workspaceId" AND r."itemGroupId"=a."itemGroupId" AND r."locationId"=${locationId}
      WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND a."itemGroupId"=${itemGroupId}
        AND a."assetId" IS NULL AND a.status IN ('picked_up','returned') AND o."updatedAt">=${postgresUtc(new Date(effectiveFrom))}
        AND (${exitedAt === null} OR o."createdAt"<${postgresUtc(exitedAt ? new Date(exitedAt) : null)})
        AND NOT EXISTS (SELECT 1 FROM rental_confirmed_rent x WHERE x."tenantId"=o."tenantId" AND x."workspaceId"=o."workspaceId"
          AND x."orderId"=o.id AND x.body->>'method'=${LOT_RENT_METHOD} AND x.body->>'orderLineId'=a."orderLineId")
    ) AS missing`);
    if (missing[0]?.missing !== false) gaps.add("lot_order_unlinked");
  }
  const orders = single ? await tx.$queryRaw<{ id: string }[]>(sql`SELECT o.id FROM rental_orders o WHERE o."tenantId"=${tenantId}
      AND o."workspaceId"=${workspaceId} AND (EXISTS (SELECT 1 FROM rental_allocations a WHERE a."orderId"=o.id AND a."assetId"=${id})
        OR jsonb_path_exists(o.assignment, '$.history[*].before[*].assetId ? (@ == $id)', jsonb_build_object('id',${id}::text))
        OR jsonb_path_exists(o.assignment, '$.history[*].after[*].assetId ? (@ == $id)', jsonb_build_object('id',${id}::text))
        OR EXISTS (SELECT 1 FROM rental_confirmed_rent r WHERE r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
           AND r."orderId"=o.id AND r.body->>'method'<>${LOT_RENT_METHOD}
           AND r.body->'assets' @> jsonb_build_array(jsonb_build_object('assetId',${id}::text))))
      ORDER BY o.id LIMIT 501`)
    : await tx.$queryRaw<{ id: string }[]>(sql`SELECT DISTINCT r."orderId" AS id FROM rental_confirmed_rent r
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.body->>'method'=${LOT_RENT_METHOD}
        AND r.body->'assets' @> jsonb_build_array(jsonb_build_object('lotId',${id}::text)) ORDER BY id LIMIT 501`);
  if (orders.length > 500) throw new ConflictException("订单数量超出本次完整核对上限");
  for (const order of orders) {
    let funds: ConfirmedRentCash | undefined;
    const projection = await deps.order(tx, tenantId, order.id, zone, cash => { funds = cash; });
    if (!funds || projection.orderId !== order.id || projection.currency !== currency) throw invalid();
    revisions.push(requestFingerprint({ ...projection, observedAt: undefined }));
    entries.push(...orderEntries(projection, funds, single ? id : "lot:" + id, gaps));
  }
  // 拆并结束的是父批区间。实际退出另核原库存流水、连续余量和两端地点，不能把最后一笔日期套给整批。
  const restructuredAt = exitedAt;
  const exits = await readExitHandovers(tx, scope, observedAt);
  let remaining = quantity;
  const handovers = exits.map(({ exitId, revision, originalQuantity, quantity: count, remainingQuantity, handedOverAt, recordedAt, record, cash }) => {
    if (restructuredAt || originalQuantity !== quantity || count > remaining || remaining - count !== remainingQuantity
      || record.source.currency !== currency || record.source.itemGroupId !== itemGroupId || record.source.unit !== unit
      || activatedAt && Date.parse(handedOverAt) < Date.parse(activatedAt)) throw invalid();
    remaining = remainingQuantity;
    revisions.push(requestFingerprint({ record, cash }));
    if (!remaining) exitedAt = handedOverAt;
    // 撤回纠正原收款归属，实际退款留在退款日。原办理的登记时间仍独立展示，不能冲掉退款前的首次回本。
    const payments = cash.map(item => periodEntry(zone, "disposal", exitId, item.id, String(item.revision), "disposal",
      item.action === "receive" ? item.amount : -item.amount, item.effectiveAt, item.recordedAt));
    entries.push(...payments);
    return { exitId, revision, quantity: count, remainingQuantity, handedOverAt, recordedAt,
      date: businessDateKey(handedOverAt, zone), type: record.fields.type, sale: record.fields.sale, payments };
  });
  if (lot && !restructuredAt && lot.remainingQuantity !== remaining) throw invalid();
  for (const row of costs.values()) entries.push(...costEntries(row, zone));
  return { currency, itemGroupId, locationId, label, owner, unit, quantity, activatedAt, exitedAt, entries, inheritedPayments,
    handovers, restructuredAt, gaps, revisions, costs: [...costs.values()] };
}
