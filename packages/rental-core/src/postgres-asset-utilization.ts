/** 同一原事务内读取经营期间。权限、地点和原订单可见性随请求复核，只向经营台提供时间及来源键。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import type { CompositionMemberSource } from "./fixed-compositions";
import { assertAssetProfileAuthority } from "./postgres-asset-operating-profile";
import { ASSET_ACCOUNTING_VIEW } from "./asset-accounting-period";
import { RENTAL_REVENUE_VIEW } from "./order-rent-basis";
import { AssetOperatingProfileEventSchema } from "./asset-operating-profile";
import { assertLotAuthority } from "./postgres-operating-lots";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import { readAssetControls } from "./postgres-asset-control-read";
import { readAssetTransfers } from "./postgres-asset-transfer-read";
import { assetControlPeriod } from "./asset-control-policy";
import { calculateAssetUtilization, type AssetUtilizationTarget, type AssetUtilizationWindow } from "./asset-utilization";
import { UtilizationHistory, readAssetTimeline, type AssetSiteChange } from "./asset-utilization-history";
import { readUtilizationPossession, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { utilizationExitSource, type UtilizationExitAccess } from "./postgres-asset-utilization-exit";
import { readStockUtilization, readLotUtilization } from "./postgres-asset-utilization-stock";
import { postgresUtc } from "./postgres-utc";

interface Access {
  assetWhere: (id: string) => Promise<Prisma.RentalAssetWhereInput>;
  orderWhere: () => Prisma.RentalOrderWhereInput;
  workWhere: () => Prisma.RentalWorkOrderWhereInput;
  lot: (id: string) => Promise<CompositionMemberSource>;
}
const denied = () => new ForbiddenException("资产经营时间需要当前资产、地点和原订单读取范围");

/** 查询和经营期间共用，tx 必须是原宿主已经进入的事务。调用者提供精确时区边界及观察时间。 */
export async function readAssetUtilization<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  tenantId: string, target: AssetUtilizationTarget, window: AssetUtilizationWindow, access: Access) {
  const identity = structuredClone(contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined;
  const workspaceId = contacts.getRequestWorkspaceId(), locations = structuredClone(contacts.getRequestLocationIds());
  const dataScope = contacts.getRequestDataScope(), orders = access.orderWhere();
  const allowed = (code: string) => identity?.permissions?.some(item => item === code || item === "*");
  if (!workspaceId || !tenantId || !identity?.userId || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
    || identity.isSaasAdmin || !["staff", "operator"].includes(identity.audience ?? "") || !dataScope || identity.dataScope !== dataScope
    || dataScope === "organization" && !locations?.length
    || !Array.isArray(identity.permissions) || !allowed(ASSET_ACCOUNTING_VIEW) || !allowed("rental-os:order:view")
    || !(allowed("rental-core:asset:view") || allowed("rental-core:asset:manage"))
    || dataScope === "own" && target.kind === "stock" || locations && (!locations.length
      || target.kind !== "lot" && target.locationId && !locations.includes(target.locationId))) throw denied();
  const current = async () => {
    if (identity.userId !== contacts.getRequestUserId() || !isDeepStrictEqual(identity, contacts.getRequestIdentity())
      || dataScope !== contacts.getRequestDataScope() || !isDeepStrictEqual(orders, access.orderWhere())
      || !isDeepStrictEqual(locations, contacts.getRequestLocationIds()) || contacts.getRequestWorkspaceId() !== workspaceId
      || await contacts.resolveWorkspaceId(tx, tenantId) !== workspaceId) throw denied();
  };
  // 与经营期间保持相同的办理人和交接两端地点范围。
  const scope: UtilizationSourceScope = {
    tenantId, workspaceId, locations, orders,
    assertExit(row) {
      if (dataScope === "own" && row.createdBy !== identity.userId) throw denied();
      if (locations && (!locations.includes(row.locationId)
        || row.targetLocationId && !locations.includes(row.targetLocationId))) throw denied();
    }
  };
  if (target.kind === "asset") assertAssetProfileAuthority(identity, tenantId, workspaceId);
  if (target.kind === "lot") assertLotAuthority(identity, tenantId, workspaceId);
  await requireRentalIndustryEntitlement(contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
  await current();
  const history = new UtilizationHistory(window);
  if (history.asOf > Date.now()) throw new BadRequestException("不能在未来观察经营期间");
  let unit: string;
  if (target.kind === "asset") {
    unit = await serialized(tx, scope, target, history, access, !!allowed("rental-core:maintenance:view"));
  } else if (target.kind === "lot") {
    const lot = await access.lot(target.lotId);
    if (lot.id !== target.lotId || lot.kind !== "lot" || locations && !locations.includes(lot.locationId)) throw denied();
    await readLotUtilization(tx, scope, lot, history, allowed(RENTAL_REVENUE_VIEW) ? access.lot : undefined);
    unit = lot.unit;
  } else unit = await readStockUtilization(tx, scope, target, history);
  if (!unit) throw new ConflictException("经营对象缺少计量单位");
  const result = calculateAssetUtilization(target, unit, window, history.facts, history.gaps);
  await current();
  return result;
}

async function serialized(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope,
  target: Extract<AssetUtilizationTarget, { kind: "asset" }>, history: UtilizationHistory, access: Access, workVisible: boolean) {
  const { tenantId, workspaceId, locations } = scope, { assetId, locationId } = target;
  const asset = await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId, id: assetId,
    AND: [await access.assetWhere(assetId)] }, select: { status: true, locationId: true, updatedAt: true,
    itemGroup: { select: { tenantId: true, workspaceId: true, unit: true, inventoryMode: true } } } });
  if (!asset || asset.itemGroup.tenantId !== tenantId || asset.itemGroup.workspaceId !== workspaceId
    || asset.itemGroup.inventoryMode !== "SERIALIZED" || locations && !locations.includes(asset.locationId))
    throw new NotFoundException("单件资产不在当前范围");
  if (locationId && locationId !== asset.locationId && !await tx.rentalFulfillmentLocation.findFirst({
    where: { id: locationId, tenantId, workspaceId }, select: { id: true }
  })) throw new NotFoundException("当前经营空间内没有此历史地点");
  const asOf = new Date(history.asOf);
  // 本次可见的档案和修订须相符。记录晚于截至时点时，取当时已登记的最近修订，不能倒套后来的启用更正。
  const [revision] = await tx.$queryRaw<{ revision: number; body: unknown; createdAt: Date; linked: boolean }[]>(sql`
    SELECT e.revision,e.body,e."createdAt",
      (CASE WHEN p."updatedAt"<=${postgresUtc(asOf)} THEN p.revision=e.revision AND p.body=e.body->'after' AND p."updatedAt"=e."createdAt"
        ELSE p.revision>e.revision END AND CASE WHEN e.revision=1 THEN e.body->'before'='null'::jsonb
        ELSE e.body->'before'=previous.body->'after' AND previous."createdAt"<=e."createdAt" END) AS linked
    FROM rental_asset_operating_profiles p
    LEFT JOIN LATERAL (SELECT revision,body,"createdAt","tenantId","workspaceId","assetId" FROM rental_asset_operating_profile_events
      WHERE "tenantId"=p."tenantId" AND "workspaceId"=p."workspaceId" AND "assetId"=p."assetId"
        AND "createdAt"<=${postgresUtc(asOf)} ORDER BY revision DESC LIMIT 1) e ON true
    LEFT JOIN rental_asset_operating_profile_events previous ON previous."tenantId"=e."tenantId"
      AND previous."workspaceId"=e."workspaceId" AND previous."assetId"=e."assetId" AND previous.revision=e.revision-1
    WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."assetId"=${assetId}
      AND (p."updatedAt"<=${postgresUtc(asOf)} OR e.revision IS NOT NULL)`);
  const event = revision && AssetOperatingProfileEventSchema.safeParse(revision.body).data;
  const profile = event?.after, before = event?.before;
  if (revision && (!profile || profile.assetId !== assetId || profile.tenantId !== tenantId || profile.workspaceId !== workspaceId
    || !revision.linked || revision.revision !== profile.revision || Date.parse(profile.recordedAt) !== revision.createdAt.getTime()
    || profile.revision > 1 && (!before || before.revision !== profile.revision - 1 || before.assetId !== assetId
      || before.tenantId !== tenantId || before.workspaceId !== workspaceId)
    || profile.activatedAt && Date.parse(profile.activatedAt) > revision.createdAt.getTime()))
    throw new ConflictException("资产启用依据与原修订不一致");
  const states = await tx.rentalAssetStatusHistory.findMany({ where: { tenantId, workspaceId, assetId, createdAt: { lte: asOf } },
    select: { id: true, source: true, sourceId: true, fromStatus: true, toStatus: true, createdAt: true, operator: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 10001 });
  if (states.length > 10000) throw new ServiceUnavailableException("单件状态历史超过读取上限");
  // 旧自动配货的分配行不带 assignedAt，且保存订单会重建行。只用该单唯一的原资产预留事件兜底。
  const reservedAt = new Map<string, number>();
  for (const state of states) {
    if (state.toStatus === "RESERVED" && state.source === "order" && state.sourceId)
      reservedAt.set(state.sourceId, reservedAt.has(state.sourceId) ? NaN : state.createdAt.getTime());
  }
  const exits = await tx.$queryRaw<Array<UtilizationExitAccess & { exitId: string; assetHistoryId: string; handedOverAt: Date;
    recordedAt: Date; recordedBy: string; verified: boolean }>>(sql`
    SELECT d."exitId",d."assetHistoryId",d."handedOverAt",d."recordedAt",d."recordedBy",x.id IS NOT NULL AS verified,
      x."createdBy",x."locationId",x."targetLocationId"
    ${utilizationExitSource}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."assetId"=${assetId}
      AND d."recordedAt"<=${postgresUtc(asOf)} LIMIT 2`);
  const exit = exits[0];
  const retired = states.filter(row => row.source === "disposition" && row.toStatus === "DISABLED");
  if (exit?.verified) scope.assertExit(exit);
  // 早期状态历史按事务的默认时刻落库。双方按原件键和操作人核对，终点只取实际交接时刻。
  const provenExit = exit?.verified && exits.length === 1 && exit.handedOverAt <= exit.recordedAt && retired.length === 1
    && retired[0].id === exit.assetHistoryId && retired[0].sourceId === exit.exitId && retired[0].operator === exit.recordedBy
    && (retired[0].fromStatus === "AVAILABLE" || retired[0].fromStatus === "DISABLED");
  if (!provenExit && (exit || retired.length)) history.gap("source_conflict");
  const sites: AssetSiteChange[] = [];
  if (provenExit) sites.push({ at: exit.handedOverAt.getTime(), locationId: exit.locationId, sourceId: exit.assetHistoryId });
  const transfers = await readAssetTransfers(tx, tenantId, workspaceId, [assetId]);
  for (const row of transfers) {
    const at = Date.parse(row.dispatchedAt);
    if (at >= history.end) continue;
    if (locations && (!locations.includes(row.fromLocationId) || !locations.includes(row.toLocationId))) throw denied();
    const ended = row.endedAt ? Date.parse(row.endedAt) : history.end;
    sites.push({ at, locationId: row.fromLocationId, sourceId: row.id });
    if (row.endedAt) sites.push({ at: ended, fromLocationId: row.fromLocationId,
      locationId: row.status === "received" ? row.toLocationId : row.fromLocationId, sourceId: row.id });
    history.add("transit", row.id, row.fromLocationId, at, ended);
  }
  const controls = await readAssetControls(tx, tenantId, workspaceId, [assetId]);
  for (const row of controls) {
    if (!Number.isFinite(Date.parse(row.createdAt)) || !row.locationId) {
      history.gap("source_conflict");
      continue;
    }
    const period = assetControlPeriod(row);
    if (Date.parse(row.createdAt) >= history.end) continue;
    if (locations && !locations.includes(row.locationId)) throw denied();
    sites.push({ sourceId: row.id, locationId: row.locationId, at: Date.parse(row.createdAt) });
    if (!period) continue;
    history.add("control", row.id, row.locationId, Date.parse(period.startAt), Date.parse(period.endAt));
  }
  await readMaintenance(tx, scope, assetId, history, sites, workVisible ? access.workWhere() : undefined);
  const orders = await readUtilizationPossession(tx, scope, { assetId, reservedAt }, history, sites);
  // 未点选历史门店时仍受成员的地点范围限制。今天的保管地点不能证明过去的归属。
  const selected = locationId ? [locationId] : locations;
  readAssetTimeline(history, states, sites, profile?.activatedAt ? Date.parse(profile.activatedAt) : null,
    provenExit ? exit.handedOverAt.getTime() : null, selected && new Set(selected), orders, asset.updatedAt <= asOf ? asset : undefined);
  return asset.itemGroup.unit;
}

async function readMaintenance(tx: RentalCoreFactTransaction, { tenantId, workspaceId }: UtilizationSourceScope,
  assetId: string, history: UtilizationHistory, sites: AssetSiteChange[], visibility?: Prisma.RentalWorkOrderWhereInput) {
  const scope = { tenantId, workspaceId, assetId, createdAt: { lt: new Date(history.end) } };
  const works = visibility ? await tx.rentalWorkOrder.findMany({ where: { ...scope, AND: [visibility] },
    select: { id: true, locationId: true, createdAt: true, status: true, startedAt: true, reviewedAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 10001 }) : [];
  if (works.length > 10000) throw new ServiceUnavailableException("养护历史超过读取上限");
  if (!visibility || Object.keys(visibility).length) {
    // 对已授权的单件只查覆盖是否完整。受限工单不返回原键、地点或时间，也不能把隐去的养护当作闲置。
    const hidden = await tx.rentalWorkOrder.findFirst({ where: { ...scope,
      ...(works.length && { id: { notIn: works.map(work => work.id) } }),
      AND: [
        { OR: [{ startedAt: { lt: new Date(history.end) } }, { startedAt: null, status: { notIn: ["pending", "cancelled"] } }] },
        { OR: [{ status: { notIn: ["completed", "cancelled"] } }, { reviewedAt: null }, { reviewedAt: { gt: new Date(history.start) } }] }
      ] }, select: { assetId: true } });
    if (hidden) history.gap("scope_limited");
  }
  for (const work of works) {
    sites.push({ sourceId: work.id, locationId: work.locationId, at: work.createdAt.getTime() });
    // 管控可提前开工单，待处理不代表实物已开始养护。隔离起点由原状态历史单独提供。
    if (!work.startedAt) {
      if (work.status !== "pending" && work.status !== "cancelled")
        history.gap("history_missing", work.createdAt.getTime(), work.reviewedAt?.getTime(), work.id);
      continue;
    }
    if (work.startedAt.getTime() >= history.end) continue;
    const until = work.status === "completed" || work.status === "cancelled" ? work.reviewedAt?.getTime() : history.end;
    if (until === undefined) history.gap("history_missing", work.startedAt.getTime(), history.end, work.id);
    else history.add("maintenance", work.id, work.locationId, work.startedAt.getTime(), until);
  }
}
