/** 同一原事务内读取经营期间。权限、地点和原订单可见性随请求复核，只向经营台提供时间及来源键。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import type { LotRead, LotSourceReader } from "./postgres-asset-utilization-lot";
import { verifiedLotHistory } from "./postgres-asset-utilization-lineage";
import { utilizationReads, collectUtilization, type UtilizationRead } from "./postgres-asset-utilization-batch";
import { assertAssetProfileAuthority } from "./postgres-asset-operating-profile";
import { ASSET_ACCOUNTING_VIEW } from "./asset-accounting-period";
import { RENTAL_REVENUE_VIEW } from "./order-rent-basis";
import { AssetOperatingProfileEventSchema } from "./asset-operating-profile";
import { assertLotAuthority } from "./postgres-operating-lots";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import { decodeAssetControl, type AssetControlRow } from "./postgres-asset-control-read";
import { decodeAssetTransfer, type AssetTransferRow } from "./postgres-asset-transfer-read";
import { assetControlPeriod } from "./asset-control-policy";
import type { AssetUtilization, AssetUtilizationQuery } from "./asset-utilization";
import { UtilizationHistory, readAssetTimeline, type AssetSiteChange, type AssetStateEntry } from "./asset-utilization-history";
import { readAssetPossessions, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { utilizationExitSource, type UtilizationExitAccess } from "./postgres-asset-utilization-exit";
import { readStockUtilization, readLotUtilization } from "./postgres-asset-utilization-stock";
import { postgresUtc } from "./postgres-utc";

interface Access {
  assetWhere: (ids: string[]) => Promise<Prisma.RentalAssetWhereInput>;
  orderWhere: () => Prisma.RentalOrderWhereInput;
  workWhere: () => Prisma.RentalWorkOrderWhereInput;
  lot: LotSourceReader;
}
const denied = () => new ForbiddenException("资产经营时间需要当前资产、地点和原订单读取范围");

/** 查询和经营期间共用，tx 必须是原宿主已经进入的事务。调用者提供精确时区边界及观察时间。 */
export async function readAssetUtilizationBatch<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  tenantId: string, queries: readonly AssetUtilizationQuery[], asOf: string, access: Access) {
  const identity = structuredClone(contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined;
  const workspaceId = contacts.getRequestWorkspaceId(), locations = structuredClone(contacts.getRequestLocationIds());
  const dataScope = contacts.getRequestDataScope(), orders = access.orderWhere();
  const allowed = (code: string) => identity?.permissions?.some(item => item === code || item === "*");
  if (!workspaceId || !tenantId || !identity?.userId || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
    || identity.isSaasAdmin || !["staff", "operator"].includes(identity.audience ?? "") || !dataScope || identity.dataScope !== dataScope
    || dataScope === "organization" && !locations?.length
    || !Array.isArray(identity.permissions) || !allowed(ASSET_ACCOUNTING_VIEW) || !allowed("rental-os:order:view")
    || !(allowed("rental-core:asset:view") || allowed("rental-core:asset:manage"))
    || locations && !locations.length || queries.some(target => dataScope === "own" && target.kind === "stock"
      || locations && target.kind !== "lot" && target.locationId && !locations.includes(target.locationId))) throw denied();
  const current = async () => {
    if (identity.userId !== contacts.getRequestUserId() || !isDeepStrictEqual(identity, contacts.getRequestIdentity())
      || dataScope !== contacts.getRequestDataScope() || !isDeepStrictEqual(orders, access.orderWhere())
      || !isDeepStrictEqual(locations, contacts.getRequestLocationIds()) || contacts.getRequestWorkspaceId() !== workspaceId
      || await contacts.resolveWorkspaceId(tx, tenantId) !== workspaceId) throw denied();
  };
  // 普通订单列表可以按取还任一端查单。经营期间的时长和来源须同时满足两端地点及原订单范围。
  const scope: UtilizationSourceScope = {
    tenantId, workspaceId, locations,
    orders: locations ? { AND: [orders, { fulfillmentLocationId: { in: locations } },
      { OR: [{ returnLocationId: null }, { returnLocationId: { in: locations } }] }] } : orders,
    assertExit(row) {
      if (dataScope === "own" && row.createdBy !== identity.userId) throw denied();
      if (locations && (!locations.includes(row.locationId)
        || row.targetLocationId && !locations.includes(row.targetLocationId))) throw denied();
    }
  };
  if (queries.some(row => row.kind === "asset")) assertAssetProfileAuthority(identity, tenantId, workspaceId);
  if (queries.some(row => row.kind === "lot")) assertLotAuthority(identity, tenantId, workspaceId);
  await requireRentalIndustryEntitlement(contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
  await current();
  const reads = utilizationReads(queries, asOf);
  if (reads.some(read => read.history.asOf > Date.now())) throw new BadRequestException("不能在未来观察经营期间");
  const result: AssetUtilization[] = [];
  const assets = new Map<string, AssetRead[]>();
  const lots = new Map<string, (LotRead & { read: UtilizationRead })[]>();
  for (const read of reads) {
    const { target, history } = read;
    if (target.kind === "stock") {
      collectUtilization(read, await readStockUtilization(tx, scope, target, history), result);
    } else if (target.kind === "asset") {
      const key = JSON.stringify([history.start, history.end, target.locationId]);
      const batch = assets.get(key) ?? [];
      batch.push({ ...read, assetId: target.assetId, locationId: target.locationId, sites: [] });
      assets.set(key, batch);
    } else {
      const lot = await access.lot(target.lotId);
      if (lot.id !== target.lotId || lot.tenantId !== tenantId || lot.workspaceId !== workspaceId
        || locations && !locations.includes(lot.locationId)) throw denied();
      const key = JSON.stringify([history.start, history.end, lot.itemGroupId, lot.locationId, lot.currency, lot.unit]);
      const batch = lots.get(key) ?? [];
      batch.push({ lot, read, history, until: Math.min(history.end, lot.effectiveTo ? Date.parse(lot.effectiveTo) : Infinity) });
      lots.set(key, batch);
    }
  }
  for (const items of assets.values()) {
    for (let i = 0; i < items.length; i += 30) {
      await serialized(tx, scope, items.slice(i, i + 30), access, !!allowed("rental-core:maintenance:view"), result);
    }
  }
  if (lots.size) {
    const unique = new Map([...lots.values()].flat().map(({ lot }) => [lot.id, lot]));
    const verified = await verifiedLotHistory(tx, scope, [...unique.values()]);
    for (const batch of lots.values()) {
      const active = batch.filter(({ lot, history, until }) => {
        if (!verified.has(lot.id)) history.gap("source_conflict", history.start, history.end, lot.id);
        else if (Date.parse(lot.recordedAt) > history.asOf) history.gap("history_missing");
        else return Date.parse(lot.effectiveFrom) < until && until > history.start;
        return false;
      });
      if (active.length) await readLotUtilization(tx, scope, active, allowed(RENTAL_REVENUE_VIEW) ? access.lot : undefined);
      for (const { read, lot } of batch) collectUtilization(read, lot.unit, result);
    }
  }
  await current();
  return result;
}

type AssetRead = UtilizationRead & { assetId: string; locationId?: string; sites: AssetSiteChange[] };

function byAsset<T extends { assetId: string }>(rows: T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.assetId) ?? [];
    group.push(row);
    groups.set(row.assetId, group);
  }
  return groups;
}

async function serialized(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope, items: AssetRead[],
  access: Access, workVisible: boolean, result: AssetUtilization[]) {
  const { tenantId, workspaceId, locations } = scope, { locationId, history: window } = items[0];
  const ids = items.map(row => row.assetId);
  const rows = await tx.rentalAsset.findMany({ where: { tenantId, workspaceId, id: { in: ids },
    AND: [await access.assetWhere(ids)] }, select: { id: true, status: true, locationId: true, updatedAt: true,
    itemGroup: { select: { tenantId: true, workspaceId: true, unit: true, inventoryMode: true } } } });
  const assets = new Map(rows.map(row => [row.id, row]));
  if (ids.some(id => !assets.has(id)) || rows.some(asset => asset.itemGroup.tenantId !== tenantId
    || asset.itemGroup.workspaceId !== workspaceId || asset.itemGroup.inventoryMode !== "SERIALIZED"
    || locations && !locations.includes(asset.locationId))) throw new NotFoundException("单件资产不在当前范围");
  if (locationId && rows.some(asset => locationId !== asset.locationId) && !await tx.rentalFulfillmentLocation.findFirst({
    where: { id: locationId, tenantId, workspaceId }, select: { id: true }
  })) throw new NotFoundException("当前经营空间内没有此历史地点");
  const asOf = new Date(window.asOf);
  // 本次可见的档案和修订须相符。记录晚于截至时点时，取当时已登记的最近修订，不能倒套后来的启用更正。
  const revisions = await tx.$queryRaw<{ assetId: string; revision: number; body: unknown; createdAt: Date; linked: boolean }[]>(sql`
    SELECT p."assetId",e.revision,e.body,e."createdAt",
      (CASE WHEN p."updatedAt"<=${postgresUtc(asOf)} THEN p.revision=e.revision AND p.body=e.body->'after' AND p."updatedAt"=e."createdAt"
        ELSE p.revision>e.revision END AND CASE WHEN e.revision=1 THEN e.body->'before'='null'::jsonb
        ELSE e.body->'before'=previous.body->'after' AND previous."createdAt"<=e."createdAt" END) AS linked
    FROM rental_asset_operating_profiles p
    LEFT JOIN LATERAL (SELECT revision,body,"createdAt","tenantId","workspaceId","assetId" FROM rental_asset_operating_profile_events
      WHERE "tenantId"=p."tenantId" AND "workspaceId"=p."workspaceId" AND "assetId"=p."assetId"
        AND "createdAt"<=${postgresUtc(asOf)} ORDER BY revision DESC LIMIT 1) e ON true
    LEFT JOIN rental_asset_operating_profile_events previous ON previous."tenantId"=e."tenantId"
      AND previous."workspaceId"=e."workspaceId" AND previous."assetId"=e."assetId" AND previous.revision=e.revision-1
    WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."assetId" IN (${join(ids)})
      AND (p."updatedAt"<=${postgresUtc(asOf)} OR e.revision IS NOT NULL)`);
  const profiles = new Map(revisions.map(row => [row.assetId, row]));
  // 各件单独找期初、期末及登记处置。一个成员的边界不得截断另一件的状态链。
  const start = postgresUtc(new Date(window.start)), end = postgresUtc(new Date(window.end));
  const statusRows = await tx.$queryRaw<Array<AssetStateEntry & { assetId: string; operator: string }>>(sql`
    WITH states AS NOT MATERIALIZED (
      SELECT id,"assetId",source,"sourceId","createdAt","fromStatus","toStatus",operator FROM rental_asset_status_history
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId" IN (${join(ids)}) AND "createdAt"<=${postgresUtc(asOf)}
    ), bounds AS (
      SELECT "assetId",min("createdAt") AS first_at, max("createdAt") FILTER (WHERE "createdAt"<${start}) AS opening,
        min("createdAt") FILTER (WHERE "createdAt">=${end}) AS closing FROM states GROUP BY "assetId"
    )
    SELECT id,"assetId",source,"sourceId","createdAt",upper("fromStatus"::text) AS "fromStatus",upper("toStatus"::text) AS "toStatus",operator
    FROM states JOIN bounds USING ("assetId") WHERE source='onboarding' OR (source='disposition' AND "toStatus"='disabled')
      OR "createdAt"=first_at OR "createdAt" BETWEEN coalesce(opening,${start}) AND coalesce(closing,${postgresUtc(asOf)})
    ORDER BY "assetId","createdAt",id LIMIT 10001`);
  if (statusRows.length > 10000) throw new ServiceUnavailableException("单件状态历史超过读取上限");
  const histories = byAsset(statusRows);
  // 交接行和状态行同时缺失时，仍须从原退出单发现缺口。失配只反馈本件依据冲突。
  type Exit = UtilizationExitAccess & { assetId: string; exitId: string; assetHistoryId: string; handedOverAt: Date;
    recordedAt: Date; recordedBy: string; verified: true };
  const exitRows = await tx.$queryRaw<Array<Exit | { assetId: string; verified: false }>>(sql`
    SELECT d."assetId",d."exitId",d."assetHistoryId",d."handedOverAt",d."recordedAt",d."recordedBy",x.id IS NOT NULL AS verified,
      x."createdBy",x."locationId",x."targetLocationId"
    ${utilizationExitSource}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."assetId" IN (${join(ids)})
      AND d."recordedAt"<=${postgresUtc(asOf)}
    UNION ALL
    SELECT x."targetId",NULL,NULL,NULL,NULL,NULL,false,NULL,NULL,NULL FROM rental_asset_exits x
    WHERE x."tenantId"=${tenantId} AND x."workspaceId"=${workspaceId} AND x.kind='asset'
      AND x.status='disposed' AND x."targetId" IN (${join(ids)})
      AND NOT EXISTS (SELECT 1 FROM rental_asset_exit_dispositions d WHERE d."tenantId"=x."tenantId"
        AND d."workspaceId"=x."workspaceId" AND d."assetId"=x."targetId" AND d."exitId"=x.id)
    LIMIT 10001`);
  if (exitRows.length > 10000) throw new ServiceUnavailableException("单件退出历史超过读取上限");
  const handovers = byAsset(exitRows);
  const transfers = await readTransfers(tx, scope, ids, window);
  const controls = await tx.$queryRaw<Array<AssetControlRow & { createdAt: Date }>>(sql`
    WITH controls AS NOT MATERIALIZED (
      SELECT id,"tenantId","workspaceId","assetId",status,"startAt","endedAt","blocksRental","workOrderId",revision,body,"createdAt",NULL AS conflicts
      FROM rental_asset_controls WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId" IN (${join(ids)})
        AND "createdAt"<${end}
    ), opening AS (
      SELECT "assetId",max("createdAt") AS at FROM controls WHERE "createdAt"<${start} GROUP BY "assetId"
    ) SELECT c.* FROM controls c LEFT JOIN opening USING ("assetId")
    WHERE c."endedAt" IS NULL OR c."endedAt">${start} OR c."createdAt">=coalesce(opening.at,${start})
    ORDER BY c."createdAt",c.id LIMIT 10001`);
  if (controls.length > 10000) throw new ServiceUnavailableException("单件管控历史超过读取上限");
  const restrictions = byAsset(controls);
  const orders = await readAssetPossessions(tx, scope, items);
  await readMaintenance(tx, scope, items, workVisible ? access.workWhere() : undefined);
  const selected = locationId ? [locationId] : locations;
  const authorized = selected && new Set(selected);
  for (const [i, item] of items.entries()) {
    const { assetId, history, sites } = item;
    const asset = assets.get(assetId)!, revision = profiles.get(assetId);
    const states = histories.get(assetId) ?? [], exits = handovers.get(assetId) ?? [];
    const event = revision && AssetOperatingProfileEventSchema.safeParse(revision.body).data;
    const profile = event?.after, before = event?.before;
    if (revision && (!profile || profile.assetId !== assetId || profile.tenantId !== tenantId || profile.workspaceId !== workspaceId
      || !revision.linked || revision.revision !== profile.revision || Date.parse(profile.recordedAt) !== revision.createdAt.getTime()
      || profile.revision > 1 && (!before || before.revision !== profile.revision - 1 || before.assetId !== assetId
        || before.tenantId !== tenantId || before.workspaceId !== workspaceId)
      || profile.activatedAt && Date.parse(profile.activatedAt) > revision.createdAt.getTime()))
      throw new ConflictException("资产启用依据与原修订不一致");
    const exit = exits.find(row => row.verified);
    const retired = states.filter(row => row.source === "disposition" && row.toStatus === "DISABLED");
    if (exit) scope.assertExit(exit);
    // 早期状态历史按事务的默认时刻落库。双方按原件键和操作人核对，终点只取实际交接时刻。
    const provenExit = exit?.verified && exits.length === 1 && exit.handedOverAt <= exit.recordedAt && retired.length === 1
      && retired[0].id === exit.assetHistoryId && retired[0].sourceId === exit.exitId && retired[0].operator === exit.recordedBy
      && (retired[0].fromStatus === "AVAILABLE" || retired[0].fromStatus === "DISABLED");
    if (!provenExit && (exits.length || retired.length)) history.gap("source_conflict");
    if (provenExit) sites.push({ at: exit.handedOverAt.getTime(), locationId: exit.locationId, sourceId: exit.assetHistoryId });
    applyTransfers(scope, transfers.get(assetId) ?? [], history, sites);
    for (const control of restrictions.get(assetId) ?? []) {
      const row = decodeAssetControl(control);
      if (Date.parse(row.createdAt) !== control.createdAt.getTime() || !row.locationId) {
        history.gap("source_conflict");
        continue;
      }
      const period = assetControlPeriod(row);
      if (locations && !locations.includes(row.locationId)) throw denied();
      sites.push({ sourceId: row.id, locationId: row.locationId, at: Date.parse(row.createdAt) });
      if (!period) continue;
      history.add("control", row.id, row.locationId, Date.parse(period.startAt), Date.parse(period.endAt));
    }
    readAssetTimeline(history, states, sites, profile?.activatedAt ? Date.parse(profile.activatedAt) : null,
      provenExit ? exit.handedOverAt.getTime() : null, authorized, orders[i], asset.updatedAt <= asOf ? asset : undefined);
    collectUtilization(item, asset.itemGroup.unit, result);
  }
}

/** 保留期初前最后一次交接和窗内在途。原调出、签收或退回的前后像一致才有地点切换依据。 */
async function readTransfers(tx: RentalCoreFactTransaction, { tenantId, workspaceId }: UtilizationSourceScope,
  ids: string[], history: UtilizationHistory) {
  const start = postgresUtc(new Date(history.start));
  const rows = await tx.$queryRaw<Array<AssetTransferRow & { linked: boolean }>>(sql`
    WITH transfers AS NOT MATERIALIZED (
      SELECT * FROM rental_asset_transfers WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "assetId" IN (${join(ids)}) AND "dispatchedAt"<${postgresUtc(new Date(history.end))}
    ), opening AS (
      SELECT "assetId",max("endedAt") AS at FROM transfers WHERE "endedAt"<${start} GROUP BY "assetId"
    )
    SELECT t.*, (sent.body->>'action'='dispatch' AND sent.body->>'transferId'=t.id
      AND sent."createdAt"=t."dispatchedAt" AND sent.body->'after'->>'status'='in_transit'
      AND CASE WHEN t.status='in_transit' THEN t.revision=1 AND sent.body->'after'=t.body
        ELSE t.revision=2 AND arrival.body->>'transferId'=t.id AND arrival."createdAt"=t."endedAt"
          AND arrival.body->>'action'=CASE WHEN t.status='received' THEN 'receive' ELSE 'return_to_source' END
          AND arrival.body->'before'=sent.body->'after' AND arrival.body->'after'=t.body
          AND (t.body - '{revision,status,endedAt,updatedAt}'::text[])=
              ((sent.body->'after') - '{revision,status,endedAt,updatedAt}'::text[]) END) AS linked
    FROM transfers t LEFT JOIN opening USING ("assetId")
    LEFT JOIN rental_asset_transfer_events sent ON sent."tenantId"=t."tenantId"
      AND sent."workspaceId"=t."workspaceId" AND sent."transferId"=t.id AND sent.revision=1
    LEFT JOIN rental_asset_transfer_events arrival ON arrival."tenantId"=t."tenantId"
      AND arrival."workspaceId"=t."workspaceId" AND arrival."transferId"=t.id AND arrival.revision=2
    WHERE t."endedAt" IS NULL OR t."endedAt">=coalesce(opening.at,${start})
    ORDER BY t."dispatchedAt",t.id LIMIT 10001`);
  if (rows.length > 10000) throw new ServiceUnavailableException("单件调拨历史超过读取上限");
  return byAsset(rows);
}

function applyTransfers({ locations }: UtilizationSourceScope, rows: Array<AssetTransferRow & { linked: boolean }>,
  history: UtilizationHistory, sites: AssetSiteChange[]) {
  let lastEnd = -Infinity;
  for (const transfer of rows) {
    const row = decodeAssetTransfer(transfer);
    if (locations && (!locations.includes(row.fromLocationId) || !locations.includes(row.toLocationId))) throw denied();
    const at = transfer.dispatchedAt.getTime(), ended = transfer.endedAt?.getTime() ?? history.end;
    if (!transfer.linked) {
      history.gap("source_conflict", at, history.end, row.id);
      continue;
    }
    if (at < lastEnd) history.gap("source_conflict", at, Math.min(lastEnd, ended), row.id);
    lastEnd = Math.max(lastEnd, ended);
    sites.push({ at, locationId: row.fromLocationId, sourceId: row.id });
    if (transfer.endedAt) sites.push({ at: ended, fromLocationId: row.fromLocationId,
      locationId: row.status === "received" ? row.toLocationId : row.fromLocationId, sourceId: row.id });
    history.add("transit", row.id, row.fromLocationId, at, ended);
  }
}

async function readMaintenance(tx: RentalCoreFactTransaction, { tenantId, workspaceId }: UtilizationSourceScope,
  items: AssetRead[], visibility?: Prisma.RentalWorkOrderWhereInput) {
  const members = new Map(items.map(row => [row.assetId, row]));
  const { start, end } = items[0].history;
  const scope = { tenantId, workspaceId, assetId: { in: [...members.keys()] }, createdAt: { lt: new Date(end) } };
  // 各件分别取期初前最近的已授权地点，不能只用整批最后一张工单。相同时刻保留所有原件。
  const previous = visibility ? await tx.rentalWorkOrder.findMany({
    where: { ...scope, createdAt: { lt: new Date(start) }, AND: [visibility] },
    orderBy: [{ assetId: "asc" }, { createdAt: "desc" }], distinct: ["assetId"],
    select: { assetId: true, createdAt: true }, take: items.length }) : [];
  const works = visibility ? await tx.rentalWorkOrder.findMany({ where: { ...scope, AND: [visibility],
    OR: [{ createdAt: { gte: new Date(start) } }, ...previous.map(({ assetId, createdAt }) => ({ assetId, createdAt })),
      { status: { notIn: ["completed", "cancelled"] } }, { reviewedAt: null, startedAt: { not: null } },
      { reviewedAt: { gt: new Date(start) } }, { status: "completed", reviewedAt: null }] },
    select: { id: true, assetId: true, locationId: true, createdAt: true, status: true, startedAt: true, reviewedAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 10001 }) : [];
  if (works.length > 10000) throw new ServiceUnavailableException("养护历史超过读取上限");
  if (!visibility || Object.keys(visibility).length) {
    const hidden = await tx.rentalWorkOrder.findMany({ where: { ...scope,
      ...(works.length && { id: { notIn: works.map(work => work.id) } }),
      AND: [
        { OR: [{ startedAt: { lt: new Date(end) } }, { startedAt: null, status: { notIn: ["pending", "cancelled"] } }] },
        { OR: [{ status: { notIn: ["completed", "cancelled"] } }, { reviewedAt: null }, { reviewedAt: { gt: new Date(start) } }] }
      ] }, distinct: ["assetId"], select: { assetId: true }, take: items.length });
    for (const row of hidden) members.get(row.assetId!)!.history.gap("scope_limited");
  }
  for (const work of works) {
    const { history, sites } = members.get(work.assetId!)!;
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
