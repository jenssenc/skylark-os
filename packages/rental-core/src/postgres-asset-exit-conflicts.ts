/** 在原库存锁下读取冲突。阻断与导航分开裁定，原单无权时仅返回阻断类别。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { AssetExitConflict, AssetExitRecord } from "./asset-exit";
import type { AssetExitSubject } from "./postgres-asset-exit-facts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { ActiveReservationRow } from "./postgres-core-facts";
import { ASSET_CONTROL_READ_CODES } from "./asset-controls";
import { ASSET_TRANSFER_READ_CODES } from "./asset-transfers";
import { COMPOSITION_READ_CODES, compositionMemberPeak } from "./fixed-compositions";
import { ASSET_CONTROL_UNRELEASED_END } from "./asset-control-policy";
import { peakReservedQuantity } from "./occupancy";
import { readAssetTransfers } from "./postgres-asset-transfer-read";
import { readAssetControls } from "./postgres-asset-control-read";
import { linkedExitOrders } from "./postgres-asset-exit-orders";
import { postgresUtc } from "./postgres-utc";

export interface ExitConflictReads<Tx extends RentalCoreFactTransaction> {
  reservations(tenantId: string, tx: Tx): Promise<ActiveReservationRow[]>;
  orderWhere(): Prisma.RentalOrderWhereInput;
  workWhere(): Prisma.RentalWorkOrderWhereInput;
  dispositionWhere(): Prisma.RentalStockDispositionWhereInput;
  compositionAccess(tx: Tx, tenantId: string, id: string): Promise<boolean>;
}
interface Access {
  has(codes: readonly string[]): boolean;
  includes(locationId: string): boolean;
}
type ConflictCode = AssetExitConflict["code"];
const conflictLabels: Record<ConflictCode, string> = {
  source_changed: "原资产或批次依据已变化", ownership: "权属、授权或币种待核", expired: "审批已过期", quantity: "数量不足",
  in_use: "仍在使用", reservation: "存在预约占用", handover: "交接未完成", work_order: "养护未结束", control: "存在管控",
  in_transit: "调拨在途", deposit: "保证金待核", composition: "固定组合占用", disposition: "归还处置未完成", exited: "原对象已结束"
};

/** 补录冲突具备时点性。收据只保留原因，原业务引用须随当前详情重新授权。 */
export function exitConflictMessage(conflicts: AssetExitConflict[], handover: boolean) {
  const reasons = [...new Set(conflicts.map(row => conflictLabels[row.code]))];
  const when = handover ? "实际交接时点至今" : "审批复核时";
  return `${when}存在冲突（${reasons.join("、")}），请核对原业务和办理时点`;
}

export async function inspectExitConflicts<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: ExitConflictReads<Tx>,
  record: AssetExitRecord, subject: AssetExitSubject, access: Access, at: string, lockOrders: boolean): Promise<AssetExitConflict[]> {
  const { tenantId, workspaceId, fields, source } = record;
  const { target, quantity } = fields;
  const { id, kind, locationId } = target;
  const { itemGroupId } = source;
  const current = subject.source;
  const result = new Map<string, AssetExitConflict>();
  const add = (code: ConflictCode, resource: AssetExitConflict["resource"] = null, sourceId: string | null = null) => {
    result.set(`${code}:${sourceId ?? ""}`, { code, resource: sourceId ? resource : null, sourceId });
  };
  if (current.target.revision !== target.revision || current.target.locationId !== locationId || current.itemGroupId !== itemGroupId
    || current.label !== source.label || current.unit !== source.unit || current.ownerKind !== source.ownerKind || current.ownerName !== source.ownerName
    || current.sourceReference !== source.sourceReference || !isDeepStrictEqual(current.acquisitionSources, source.acquisitionSources)
    || current.requiresOwnerAuthorization !== source.requiresOwnerAuthorization || current.quantity !== source.quantity
    || current.exitedQuantity !== source.exitedQuantity
    || current.currency !== source.currency || current.effectiveFrom !== source.effectiveFrom || Date.parse(current.effectiveFrom) > Date.parse(at))
    add("source_changed");
  if (subject.ended) add("exited");
  if (quantity > current.quantity - current.exitedQuantity) add("quantity");
  if (!subject.ownershipKnown || (fields.type === "return_to_owner"
    ? current.ownerKind !== "external" || current.ownerName !== fields.recipient
    : current.requiresOwnerAuthorization && !fields.ownerAuthorization)
    || (fields.sale && current.currency !== fields.sale.currency)) add("ownership");
  if (record.approval && Date.now() >= Date.parse(record.approval.validUntil)) add("expired");
  if (current.target.locationId !== locationId || current.itemGroupId !== itemGroupId) return [...result.values()];

  const scope = { tenantId, workspaceId };
  const resource = kind === "asset" ? { assetId: id } : { assetId: null, itemGroupId, locationId };
  // 补录以实际交接为起点。交接后才结束的养护、归还隔离、调拨等同样与终止事实重叠。
  const since = new Date(at);
  const works = await tx.rentalWorkOrder.findMany({ where: { ...scope, ...resource, OR: [
    { status: { notIn: ["completed", "cancelled", "rejected"] } },
    { reviewedAt: { gt: since } }, { startedAt: { gt: since } }, { startedAt: { not: null }, updatedAt: { gt: since } }
  ] },
    select: { id: true }, take: 201 });
  const dispositions = await tx.rentalStockDisposition.findMany({ where: { ...scope, ...resource, OR: [
    { status: { notIn: ["restored", "written_off"] } }, { receivedAt: { gt: since } }, { restoredAt: { gt: since } },
    { status: "written_off", updatedAt: { gt: since } }
  ] },
    select: { id: true }, take: 201 });
  const workIds = works.length && access.has(["rental-core:maintenance:view"]) ? await tx.rentalWorkOrder.findMany({
    where: { ...scope, id: { in: works.map(row => row.id) }, AND: [reads.workWhere()] }, select: { id: true } }) : [];
  const dispositionIds = dispositions.length && access.has(["rental-core:maintenance:view", "rental-core:asset:view", "rental-core:asset:manage"])
    ? await tx.rentalStockDisposition.findMany({ where: { ...scope, id: { in: dispositions.map(row => row.id) }, AND: [reads.dispositionWhere()] },
        select: { id: true } }) : [];
  for (const row of works) add("work_order", "work_order", workIds.some(work => work.id === row.id) ? row.id : null);
  for (const row of dispositions) add("disposition", "disposition", dispositionIds.some(d => d.id === row.id) ? row.id : null);

  const members = await tx.$queryRaw<Array<{ compositionId: string; quantity: number; effectiveFrom: Date; effectiveTo: Date | null }>>(sql`
    SELECT "compositionId", quantity, "effectiveFrom", "effectiveTo"
    FROM rental_fixed_composition_members WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND kind=${kind}
      AND "memberId"=${id} AND ("effectiveTo" IS NULL OR "effectiveTo">${postgresUtc(since)}) LIMIT 201`);
  const peak = compositionMemberPeak(members.map(row => ({ quantity: row.quantity, effectiveFrom: row.effectiveFrom.toISOString(),
    effectiveTo: row.effectiveTo?.toISOString() ?? null })), at);
  if (members.length > 200 || peak > current.quantity - current.exitedQuantity - quantity) {
    for (const compositionId of new Set(members.map(member => member.compositionId))) {
      let visible = false;
      if (access.has(COMPOSITION_READ_CODES)) {
        try { visible = await reads.compositionAccess(tx, tenantId, compositionId); }
        catch (error) { if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error; }
      }
      add("composition", "composition", visible ? compositionId : null);
    }
  }

  const orderConflicts = new Map<string, Set<ConflictCode>>();
  const blockOrder = (orderId: string, code: ConflictCode) => {
    const reasons = orderConflicts.get(orderId) ?? new Set<ConflictCode>();
    reasons.add(code);
    orderConflicts.set(orderId, reasons);
  };
  // 目标单件已从剩余容量扣除，其管控与在途直接查原件，其余单件的限制仍计入占用峰值。
  const reservations = (await reads.reservations(tenantId, tx)).filter(row => row.itemGroupId === itemGroupId
    && row.locationId === locationId && row.quantity > 0 && (kind === "lot" || Date.parse(row.endAt) > since.getTime())
    && !(kind === "asset" && row.source === "asset_control" && row.assetIds?.includes(id)));
  if (kind === "asset") {
    const assets = await tx.rentalAsset.findMany({ where: { ...scope, locationId, itemGroupId }, select: { id: true, status: true } });
    const asset = assets.find(row => row.id === id);
    if (!asset) throw new ConflictException("原单件位置已变化");
    if (asset.status === "RENTED") add("in_use");
    if (asset.status === "RESERVED") add("reservation");
    if (asset.status === "INSPECTION") add("handover");
    if (asset.status === "MAINTENANCE" && !works.length && !dispositions.length) add("work_order");
    const transfers = await readAssetTransfers(tx, tenantId, workspaceId, [id], !lockOrders);
    for (const transfer of transfers) {
      if (transfer.endedAt && Date.parse(transfer.endedAt) <= since.getTime()) continue;
      add("in_transit", "transfer", access.has(ASSET_TRANSFER_READ_CODES)
        && access.includes(transfer.fromLocationId) && access.includes(transfer.toLocationId) ? transfer.id : null);
    }
    const controls = await readAssetControls(tx, tenantId, workspaceId, [id], !lockOrders);
    for (const control of controls) {
      if (control.status === "cancelled" || control.endedAt && Date.parse(control.endedAt) <= since.getTime()) continue;
      add("control", "control", access.has(ASSET_CONTROL_READ_CODES) && access.includes(control.locationId) ? control.id : null);
    }
    if (lockOrders) {
      const later = await tx.rentalAssetStatusHistory.findMany({ where: { ...scope, assetId: id, createdAt: { gt: since } },
        select: { source: true, sourceId: true }, take: 201 });
      for (const event of later) {
        if (event.source === "order" && event.sourceId) blockOrder(event.sourceId, "handover");
        else add("source_changed");
      }
    }
    const allocations = await tx.rentalAllocation.findMany({ where: { assetId: id, order: scope,
      status: { in: ["pre_assigned", "locked", "allocated", "picked_up"] } }, select: { orderId: true, status: true } });
    for (const allocation of allocations) blockOrder(allocation.orderId, allocation.status === "picked_up" ? "in_use" : "reservation");
    const remaining = assets.filter(row => row.id !== id && !["MAINTENANCE", "DISABLED"].includes(row.status)).length;
    const exceeds = peakReservedQuantity(reservations, at, ASSET_CONTROL_UNRELEASED_END) > remaining;
    if (exceeds) add("reservation");
    for (const row of reservations) if (row.orderId && (exceeds || row.assetIds?.includes(id))) blockOrder(row.orderId, "reservation");
  } else {
    // 库存池在交接后才补入或解除隔离的份额，不能抵消交接当时的缺口。
    if (lockOrders) {
      const shortfall = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_stock_ledger_entries
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "itemGroupId"=${itemGroupId}
          AND "locationId"=${locationId} AND "createdAt">${postgresUtc(since)}
          AND ("onHandBefore"-("maintenanceQuantity"-"maintenanceDelta")-"reservedQuantity"<${quantity}
            OR "onHandAfter"-"maintenanceQuantity"-"reservedQuantity"<${quantity}) LIMIT 1`);
      if (shortfall.length) add("quantity");
    }
    const balance = await tx.rentalStockBalance.findFirst({ where: { ...scope, itemGroupId, locationId },
      select: { onHandQuantity: true, maintenanceQuantity: true, reservedQuantity: true } });
    if (!balance || quantity > balance.onHandQuantity - balance.maintenanceQuantity) add("quantity");
    else if (balance.onHandQuantity - quantity - balance.maintenanceQuantity < Math.max(balance.reservedQuantity,
      reservations.reduce((sum, row) => sum + row.quantity, 0))) {
      add("reservation");
      for (const row of reservations) if (row.orderId) blockOrder(row.orderId, "reservation");
    }
  }

  for (const order of await linkedExitOrders(tx, record, lockOrders)) {
    if (order.deposit) blockOrder(order.id, "deposit");
    if (order.handover) blockOrder(order.id, "handover");
  }
  const visibleOrders = orderConflicts.size && access.has(["rental-os:order:view"]) ? await tx.rentalOrder.findMany({
    where: { ...scope, id: { in: [...orderConflicts.keys()] }, AND: [reads.orderWhere()] }, select: { id: true } }) : [];
  const visible = new Set(visibleOrders.map(row => row.id));
  for (const [orderId, codes] of orderConflicts) for (const code of codes) add(code, "order", visible.has(orderId) ? orderId : null);
  const conflicts = [...result.values()];
  const linked = new Set(conflicts.filter(row => row.sourceId).map(row => row.code));
  return conflicts.filter(row => row.sourceId || !linked.has(row.code));
}
