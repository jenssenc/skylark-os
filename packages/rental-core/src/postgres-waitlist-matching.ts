/** 候补在原库存事务内核对连续租期和未释放份额。周转和交接只解释占用，原预占峰值仍须独立满足。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { ACTIVE_ASSIGNMENTS, allocationConflict, type AssignmentOccupancy } from "./allocation-policy";
import { assetValidityError } from "./asset-validity";
import { carrierBillableWindow, carrierShipmentInventoryMutationBlocked } from "./carrier-shipment";
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES, RentalAssetStatus, type RentalAsset, type RentalCarrierShipmentEventType,
  type RentalItemGroup, type RentalOrder, type RentalRuleConfig } from "./contracts";
import { readRentalCategoryCode } from "./category-identity";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { bufferedRentalPeriod, reservedRentalPeriod } from "./occupancy";
import { isLocalDelivery, outgoingDispatchForOrder, readDispatchLoads } from "./postgres-dispatch-occupancy";
import { postgresUtc } from "./postgres-utc";
import { cleaningNamespace } from "./work-order-cleaning";
import { listCleaningProgress } from "./postgres-work-order-cleaning";
import { preventivePoolHolds } from "./postgres-preventive-lot";
import type { readAssetControlReservations } from "./postgres-asset-control-read";
import type { WaitlistEquipmentReview } from "./waitlist-matching-compatibility";

export type WaitlistWindow = Pick<RentalOrder, "startAt" | "endAt" | "ruleSnapshot" | "fulfillmentLocationId" | "returnLocationId">
  & { categoryCode: string; timeZone: string; reviewEquipment?: WaitlistEquipmentReview;
    fulfillmentMode?: RentalOrder["fulfillmentMode"]; blockedAssets?: ReadonlySet<string> };
export type WaitlistStockRead = WaitlistWindow & { additional?: WaitlistWindow[]; consumableIds?: string[]; stockIds?: string[] };
export type WaitlistHold = { locationId: string; turnaround: boolean; partialCleaning: boolean };
type Asset = Pick<RentalAsset, "id" | "itemGroupId" | "locationId" | "status">;
type Assignment = {
  id: string; assetId: string; orderId: string; status: string; locationId: string | null; returnLocationId: string;
  startAt: Date | null; endAt: Date | null; fulfilled: boolean; fulfillmentMode: string; rule: RentalRuleConfig;
};

/** 复核硬条件实际消费的目录版本。仅在本次原库存事务内复用已读行，原报价和当前权限仍逐份核。 */
export function waitlistMatchingCatalog(tenantId: string, workspaceId: string, groups: ReadonlyMap<string, RentalItemGroup>) {
  type Group = Pick<RentalItemGroup, "id" | "tenantId" | "categoryCode" | "inventoryMode" | "unit" | "status" | "attributes" | "updatedAt">
    & { bundleComponents: Array<Pick<RentalItemGroup["bundleComponents"][number],
      "itemGroupId" | "quantity" | "optional" | "substitutionGroup">> };
  const projection = (group: Group) => {
    if (!group.attributes || typeof group.attributes !== "object" || Array.isArray(group.attributes)
      || !Array.isArray(group.bundleComponents)) throw new ServiceUnavailableException("候补匹配的型号属性或组成无法核实");
    const { __itemGroupMedia, ...attributes } = group.attributes;
    return { id: group.id, tenantId: group.tenantId, categoryCode: readRentalCategoryCode(group.categoryCode),
      inventoryMode: group.inventoryMode.toLowerCase(), unit: group.unit, status: group.status, attributes, updatedAt: group.updatedAt,
      bundleComponents: group.bundleComponents.map(part => ({ itemGroupId: part.itemGroupId, quantity: part.quantity,
        optional: Boolean(part.optional), substitutionGroup: part.substitutionGroup ?? null }))
        .sort((a, b) => a.itemGroupId < b.itemGroupId ? -1 : a.itemGroupId > b.itemGroupId ? 1 : 0) };
  };
  const hashes = new Map<string, string>();
  const observed = new WeakMap<object, Map<string, string>>();
  return async (tx: Pick<RentalCoreFactTransaction, "$queryRaw">, required: readonly string[]) => {
    if (!required.length || new Set(required).size !== required.length)
      throw new ServiceUnavailableException("候补匹配目录复核范围无效");
    const current = observed.get(tx) ?? new Map<string, string>();
    const pending: string[] = [];
    for (const id of required) {
      if (!hashes.has(id)) {
        const group = groups.get(id);
        if (!group || group.tenantId !== tenantId) throw new ConflictException("候补匹配的原型号已变化");
        hashes.set(id, requestFingerprint(projection(group)));
      }
      const prior = current.get(id);
      if (prior === undefined) pending.push(id);
      else if (prior !== hashes.get(id)) throw new ConflictException("候补匹配的型号规格已变化，请重新查货");
    }
    // 替代方案及原套装来源可以超过单份报价的型号数。分批读全原依据，不能截掉原型号或其备选件。
    for (let offset = 0; offset < pending.length; offset += 100) {
      const batch = pending.slice(offset, offset + 100);
      const rows = await tx.$queryRaw<Array<Omit<Group, "updatedAt"> & { updatedAt: Date }>>(sql`
        SELECT g.id,g."tenantId",g."categoryCode",g."inventoryMode",g.unit,g.status,
          g.attributes-'__itemGroupMedia' AS attributes,g."updatedAt",
          coalesce(jsonb_agg(jsonb_build_object('itemGroupId',c."componentItemGroupId",'quantity',c.quantity,
            'optional',c.optional,'substitutionGroup',c."substitutionGroup")) FILTER (WHERE c.id IS NOT NULL),'[]'::jsonb) AS "bundleComponents"
        FROM rental_item_groups g LEFT JOIN rental_bundle_components c ON c."bundleItemGroupId"=g.id
        WHERE g."tenantId"=${tenantId} AND g."workspaceId"=${workspaceId}
          AND g.id IN (${join(batch)}) GROUP BY g.id ORDER BY g.id`);
      if (rows.length !== batch.length || new Set(rows.map(row => row.id)).size !== rows.length)
        throw new ConflictException("候补匹配的原型号来源已变化");
      for (const row of rows) {
        const hash = requestFingerprint(projection({ ...row, updatedAt: row.updatedAt.toISOString() }));
        if (hash !== hashes.get(row.id)) throw new ConflictException("候补匹配的型号规格已变化，请重新查货");
        current.set(row.id, hash);
      }
    }
    observed.set(tx, current);
  };
}

// 原预占和单件前后单只消费这两项冻结分钟数。历史未填写沿原规则按零，坏值不能吞掉占用。
const occupancyRule = sql`jsonb_build_object('fulfillment',jsonb_build_object(
  'pickupBufferMinutes',o."ruleSnapshot"#>'{fulfillment,pickupBufferMinutes}',
  'returnBufferMinutes',o."ruleSnapshot"#>'{fulfillment,returnBufferMinutes}'))`;

function checkBuffers(rule: RentalRuleConfig) {
  const { pickupBufferMinutes, returnBufferMinutes } = rule.fulfillment;
  for (const minutes of [pickupBufferMinutes, returnBufferMinutes]) {
    if (minutes != null && (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 43200))
      throw new ServiceUnavailableException("候补原预占的取还缓冲无效");
  }
}

/** 对外只说明查货依据待核，不透出其他订单、工单、流水或经办人。 */
export class WaitlistCleaningUnverified extends ServiceUnavailableException {
  constructor() { super("部分库存的清洁验收或实际恢复依据待核实"); }
}

/** 原读口逐修订核验收、已释放和两项余量，校验原请求指纹、实际入账时刻和最终处置状态。 */
async function verifyCleaningReleases(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  locationId: string, pools: readonly { itemGroupId: string; cleaningIds: string[] }[]) {
  const scope = { tenantId, workspaceId };
  const expected = new Map<string, string>();
  for (const pool of pools) for (const id of pool.cleaningIds) {
    if (!id || expected.has(id)) throw new WaitlistCleaningUnverified();
    expected.set(id, pool.itemGroupId);
  }
  const ids = [...expected.keys()];
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200);
    const where = { ...scope, locationId, assetId: null, itemGroupId: { in: [...new Set(batch.map(id => expected.get(id)!))] } };
    const works = await tx.rentalWorkOrder.findMany({ where: { ...where, type: "cleaning", dispositionId: { in: batch } } });
    if (works.length !== batch.length || works.some(row => !row.dispositionId || expected.get(row.dispositionId) !== row.itemGroupId))
      throw new WaitlistCleaningUnverified();
    const progress = await listCleaningProgress(tx, scope, works, where).catch(error => {
      if (error instanceof ServiceUnavailableException) throw new WaitlistCleaningUnverified();
      throw error;
    });
    if (works.some(row => !progress.get(row.id)?.restoredQuantity)) throw new WaitlistCleaningUnverified();
  }
}

/** 余额已扣隔离。只核本池未结处置和最近一次分批释放的原件，不把验收数或恢复数再次加进库存。 */
export async function readWaitlistBalances(tx: RentalCoreFactTransaction,
  tenantId: string, workspaceId: string, locationId: string, ids: string[], at: Date) {
  if (!ids.length) return [];
  type Balance = WaitlistHold & { tenantId: string; workspaceId: string; itemGroupId: string;
    onHandQuantity: number; maintenanceQuantity: number; verified: boolean; cleaningIds: string[]; traced: boolean; returnHeld: bigint };
  const rows = await tx.$queryRaw<Balance[]>(sql`
    WITH pools AS (
      SELECT ${tenantId}::text AS "tenantId",${workspaceId}::text AS "workspaceId",${locationId}::text AS "locationId",
        unnest(ARRAY[${join([...new Set(ids)])}]::text[]) AS "itemGroupId"
    ), active AS (
      SELECT d.id,d."itemGroupId",d.quantity,d."restoredQuantity",d."receivedAt",d."bufferUntil",d."restoredAt"
      FROM pools p JOIN rental_stock_dispositions d USING ("tenantId","workspaceId","locationId","itemGroupId")
      WHERE d."assetId" IS NULL AND d.status IN ('blocked','buffered')
    ), held AS (
      SELECT "itemGroupId",sum(quantity::bigint-"restoredQuantity") AS remaining,
        bool_or("bufferUntil">${postgresUtc(at)}) AS turnaround, bool_or("restoredQuantity">0) AS "partialCleaning",
        bool_and("receivedAt"<=${postgresUtc(at)} AND "bufferUntil">="receivedAt" AND "restoredAt" IS NULL
          AND "restoredQuantity">=0 AND "restoredQuantity"<quantity) AS valid
      FROM active GROUP BY "itemGroupId"
    ), targets AS (
      SELECT a."itemGroupId",a.id FROM active a WHERE a."restoredQuantity">0 OR EXISTS (
        SELECT 1 FROM rental_stock_ledger_entries l WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
          AND l."sourceDispositionId"=a.id AND l."operationType"='maintenance_release')
      UNION
      -- 处置恢复后已不在隔离集合。两端分别取证，兼顾末笔流水缺失和流水找不到原处置，保留同刻全部来源。
      SELECT b."itemGroupId",closed.id FROM pools b CROSS JOIN LATERAL (
        SELECT d.id FROM rental_stock_dispositions d
        WHERE d."tenantId"=b."tenantId" AND d."workspaceId"=b."workspaceId" AND d."locationId"=b."locationId"
          AND d."itemGroupId"=b."itemGroupId" AND d."assetId" IS NULL AND d.status='restored' AND d.quantity>1
          AND EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."workspaceId"=d."workspaceId"
            AND w."tenantId"=d."tenantId" AND w."dispositionId"=d.id AND w.type='cleaning')
        ORDER BY d."restoredAt" DESC NULLS FIRST FETCH FIRST 1 ROW WITH TIES
      ) closed
      UNION
      SELECT b."itemGroupId",last_release."sourceDispositionId" FROM pools b CROSS JOIN LATERAL (
        SELECT l."sourceDispositionId" FROM rental_stock_ledger_entries l
        WHERE l."tenantId"=b."tenantId" AND l."workspaceId"=b."workspaceId" AND l."locationId"=b."locationId"
          AND l."itemGroupId"=b."itemGroupId" AND l."operationType"='maintenance_release'
          AND NOT starts_with(l."idempotencyKey",'preventive:')
          AND l."idempotencyKey" IS DISTINCT FROM ('disposition:' || l."sourceDispositionId" || ':maintenance-release')
        ORDER BY l."createdAt" DESC FETCH FIRST 1 ROW WITH TIES
      ) last_release
    ), releases AS (
      SELECT t."itemGroupId",t.id,d."restoredQuantity",l."maintenanceDelta",l."maintenanceQuantity",
        l."onHandBefore",lag(l."onHandAfter") OVER pool AS prior_hand,lag(l."maintenanceQuantity") OVER pool AS prior_held,
        lag(l."maintenanceQuantity") OVER (PARTITION BY t.id,l."createdAt" ORDER BY c.response#>'{receipt,revision}') AS prior_revision_held,
        l."idempotencyKey"=('disposition:' || d.id || ':maintenance-release') AS whole,
        (d."bufferUntil">=d."receivedAt" AND d."restoredQuantity" BETWEEN 1 AND d.quantity
          AND (d.status IN ('blocked','buffered','written_off') AND d."restoredQuantity"<d.quantity
            OR d.status='restored' AND d."restoredQuantity"=d.quantity AND d."restoredAt" BETWEEN d."bufferUntil" AND ${postgresUtc(at)})
          AND l."locationId"=d."locationId" AND l."itemGroupId"=d."itemGroupId" AND l."sourceOrderId"=d."orderId"
          AND l."sourceInspectionId" IS NOT DISTINCT FROM d."inspectionId" AND l."batchNo"=d."returnBatchKey"
          AND l."entryKind"='single' AND l."quantityDelta"=0 AND l."maintenanceDelta"<0 AND l."onHandBefore"=l."onHandAfter"
          AND l."maintenanceQuantity">=0 AND l."maintenanceQuantity"::bigint-l."maintenanceDelta"<=l."onHandBefore"
          AND CASE WHEN l."idempotencyKey"=('disposition:' || d.id || ':maintenance-release') THEN
            -- 旧整批恢复按处置实办时刻核对，旧流水可能取事务起点，且不得与分批原件混用。
            d.status='restored' AND -l."maintenanceDelta"::bigint=d.quantity AND d."restoredBy"=l.operator
            AND NOT EXISTS (SELECT 1 FROM rental_order_idempotency_records r WHERE r."tenantId"=d."tenantId"
              AND r."workspaceId"=d."workspaceId" AND r."orderId"=d."orderId" AND r.action=${cleaningNamespace}
              AND r.response#>>'{request,source,dispositionId}'=d.id AND r.response#>>'{receipt,status}'='committed')
          ELSE c.id IS NOT NULL AND jsonb_typeof(c.response#>'{receipt,revision}')='number'
            AND l."createdAt" BETWEEN d."bufferUntil" AND ${postgresUtc(at)}
            AND l."idempotencyKey"=('disposition:' || d.id || ':maintenance-release:' || l."operationId") END) IS TRUE AS valid
      FROM targets t LEFT JOIN rental_stock_dispositions d ON d.id=t.id AND d."tenantId"=${tenantId}
        AND d."workspaceId"=${workspaceId} AND d."locationId"=${locationId} AND d."itemGroupId"=t."itemGroupId" AND d."assetId" IS NULL
      LEFT JOIN rental_stock_ledger_entries l ON l."tenantId"=d."tenantId" AND l."workspaceId"=d."workspaceId"
        AND l."sourceDispositionId"=d.id AND l."operationType"='maintenance_release'
      LEFT JOIN rental_order_idempotency_records c ON c."tenantId"=d."tenantId" AND c."workspaceId"=d."workspaceId"
        AND c."orderId"=d."orderId" AND c.action=${cleaningNamespace} AND c."idempotencyKey"=l."operationId" AND c.status='succeeded'
        AND c.response#>>'{receipt,status}'='committed' AND c.response#>>'{receipt,action}'='restore'
        AND c.response#>>'{receipt,stockLedgerEntryId}'=l.id
      WINDOW pool AS (PARTITION BY t."itemGroupId",l."createdAt" ORDER BY l."maintenanceQuantity" DESC)
    ), reconciled AS (
      SELECT "itemGroupId",id,bool_or(whole) AS whole,
        -- 同刻先核同池前后像能否唯一相接，再核同处置的释放顺序与工单修订一致。
        bool_and(valid AND (prior_held IS NULL OR (prior_hand="onHandBefore" AND prior_held="maintenanceQuantity"::bigint-"maintenanceDelta"))
          AND (prior_revision_held IS NULL OR prior_revision_held>"maintenanceQuantity"))
          AND sum(-"maintenanceDelta"::bigint)="restoredQuantity" AS valid
      FROM releases GROUP BY "itemGroupId",id,"restoredQuantity"
    ), proofs AS (
      SELECT "itemGroupId",bool_and(valid IS TRUE) AS traced,array_agg(id) FILTER (WHERE NOT whole) AS ids
      FROM reconciled GROUP BY "itemGroupId"
    )
    SELECT q.*,b."onHandQuantity",b."maintenanceQuantity",coalesce(h.remaining,0)::bigint AS "returnHeld",
      coalesce(h.turnaround,false) AS turnaround,coalesce(h."partialCleaning",false) AS "partialCleaning",
      (b."itemGroupId" IS NOT NULL AND b."maintenanceQuantity" BETWEEN 0 AND b."onHandQuantity"
        AND (h."itemGroupId" IS NULL OR h.valid AND h.remaining<=b."maintenanceQuantity")) AS verified,
      coalesce(p.ids,ARRAY[]::text[]) AS "cleaningIds",coalesce(p.traced,true) AS traced
    FROM pools q LEFT JOIN rental_stock_balances b USING ("tenantId","workspaceId","locationId","itemGroupId")
    LEFT JOIN held h ON h."itemGroupId"=q."itemGroupId"
    LEFT JOIN proofs p ON p."itemGroupId"=q."itemGroupId"
    -- 从未建账的池沿原库存规则处理；有处置或释放却丢失余额的池必须留待核对。
    WHERE b.id IS NOT NULL OR h."itemGroupId" IS NOT NULL OR p."itemGroupId" IS NOT NULL`);
  if (rows.some(row => !row.verified)) throw new ServiceUnavailableException("隔离库存与未恢复的归还处置不一致");
  if (rows.some(row => !row.traced)) throw new WaitlistCleaningUnverified();
  const preventive = await preventivePoolHolds(tx, { tenantId, workspaceId }, locationId, ids, true);
  if (preventive.size) {
    const pools = new Map(rows.map(row => [row.itemGroupId, row]));
    for (const [id, quantity] of preventive) {
      const pool = pools.get(id);
      if (!pool || quantity + Number(pool.returnHeld) > pool.maintenanceQuantity)
        throw new ServiceUnavailableException("养护与归还的原隔离份额无法核对");
    }
  }
  await verifyCleaningReleases(tx, tenantId, workspaceId, locationId, rows);
  return rows.map(({ cleaningIds, traced, returnHeld, ...balance }) => balance);
}

/** 原限制随实物，跨店历史仍须排除。只有同店同型号的实际归还处置才能说明本池正在周转。 */
export async function readWaitlistAssetHolds(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, assetIds: string[], at: Date) {
  if (!assetIds.length) return [];
  return tx.$queryRaw<Array<{ id: string; turnaround: boolean }>>(sql`
    SELECT a.id,coalesce(bool_or(d."locationId"=a."locationId" AND d."itemGroupId"=a."itemGroupId"
      AND d.quantity=1 AND d."restoredQuantity"=0 AND d."receivedAt"<=${postgresUtc(at)}
      AND d."bufferUntil">${postgresUtc(at)}),false) AS turnaround
    FROM rental_assets a LEFT JOIN rental_stock_dispositions d
      ON d."tenantId"=a."tenantId" AND d."workspaceId"=a."workspaceId" AND d."assetId"=a.id AND d.status IN ('blocked','buffered')
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a.id IN (${join(assetIds)})
      AND (a.status='inspection' OR d.id IS NOT NULL OR EXISTS (SELECT 1 FROM rental_work_orders w
        WHERE w."tenantId"=a."tenantId" AND w."workspaceId"=a."workspaceId" AND w."assetId"=a.id
          AND w.status IN ('pending','in_progress','pending_review')
          AND NOT EXISTS (SELECT 1 FROM rental_asset_controls c WHERE c."tenantId"=w."tenantId" AND c."workspaceId"=w."workspaceId"
            AND c."assetId"=a.id AND c."workOrderId"=w.id AND c.status='active')))
    GROUP BY a.id`);
}

// 调度传入已含装车和周转的区间，候补传入原租期和冻结缓冲，均只扩展一次。
type ReservationWindow = Pick<WaitlistWindow, "startAt" | "endAt"> & { ruleSnapshot?: RentalRuleConfig };
type ReservationBatch = ReservationWindow & { additional?: ReservationWindow[]; consumableIds?: string[] };

/** 同一取货店的一批方案共用原预占。按双方冻结缓冲筛半开区间，耗材、在租、承运和异常行留给原规则核对。 */
export async function readWaitlistReservations(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, locationId: string, groups: string[], batch: ReservationBatch, at: Date, limit: number) {
  // 同一时段换型、相邻改期只筛一次原预占。保留不连续窗口间的空档，单份报价仍用自己的冻结缓冲。
  const periods = [batch, ...batch.additional ?? []].map(row => bufferedRentalPeriod(row.startAt, row.endAt, row.ruleSnapshot))
    .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  const spans: typeof periods = [];
  for (const period of periods) {
    const last = spans.at(-1);
    if (!last || Date.parse(period.startAt) > Date.parse(last.endAt)) spans.push(period);
    else if (Date.parse(period.endAt) > Date.parse(last.endAt)) last.endAt = period.endAt;
  }
  const windows = join(spans.map(row => sql`(${postgresUtc(new Date(row.startAt))},${postgresUtc(new Date(row.endAt))})`));
  const consumables = batch.consumableIds ?? groups;
  type Reservation = {
    tenantId: string; workspaceId: string; locationId: string; itemGroupId: string; quantity: number; releasedQuantity: number;
    startAt: Date; endAt: Date; status: string; validExpiry: boolean;
    order: { id: string; tenantId: string; workspaceId: string; fulfillmentMode: string; ruleSnapshot: RentalRuleConfig };
  };
  // 旧行缺省缓冲为零。仅对确定可转成分钟的数字下推，避免异常原件被折成零分钟或被过滤。
  const rows = await tx.$queryRaw<Reservation[]>(sql`
    SELECT r."tenantId",r."workspaceId",r."itemGroupId",r."locationId",r.quantity,r."releasedQuantity",
      r."startAt",r."endAt",upper(r.status::text) AS status,(r.status='soft')=(r."expiresAt" IS NOT NULL) AS "validExpiry",
      jsonb_build_object('id',o.id,'tenantId',o."tenantId",'workspaceId',o."workspaceId",'fulfillmentMode',o."fulfillmentMode",
        'ruleSnapshot',${occupancyRule}) AS "order"
    FROM rental_reservations r LEFT JOIN rental_orders o ON o.id=r."orderId"
      AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
    CROSS JOIN LATERAL (SELECT coalesce(o."ruleSnapshot"#>>'{fulfillment,pickupBufferMinutes}','0') AS prep,
      coalesce(o."ruleSnapshot"#>>'{fulfillment,returnBufferMinutes}','0') AS turnaround) buffer
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."locationId"=${locationId}
      AND r."itemGroupId" IN (${join(groups)}) AND r.status IN ('soft','confirmed','fulfilled')
      AND (r.status<>'soft' OR r."expiresAt" IS NULL OR r."expiresAt">=${postgresUtc(at)})
      AND (o.id IS NULL OR o."fulfillmentMode"='carrier_shipping' OR r.status='fulfilled'
        OR (r.status='confirmed' AND o."fulfillmentMode" IN ('delivery','onsite_delivery') AND ${outgoingDispatchForOrder})
        OR ${consumables.length ? sql`r."itemGroupId" IN (${join(consumables)})` : sql`false`}
        OR r.quantity<=0 OR r."releasedQuantity" NOT BETWEEN 0 AND r.quantity OR r."endAt"<=r."startAt"
        OR CASE WHEN buffer.prep ~ '^[0-9]{1,5}$' AND buffer.turnaround ~ '^[0-9]{1,5}$'
          THEN EXISTS (SELECT 1 FROM (VALUES ${windows}) AS w(lo,hi)
            WHERE r."startAt"<w.hi+make_interval(mins => buffer.prep::int)
              AND r."endAt">w.lo-make_interval(mins => buffer.turnaround::int))
          ELSE true END)
    ORDER BY r.id LIMIT ${limit + 1}`);
  for (const row of rows) {
    // 只有原软预占有期限。残留的旧截止不能释放已确认或已交接的实物。
    if (!row.validExpiry || !row.order.id || !(row.startAt < row.endAt))
      throw new ServiceUnavailableException("候补预占与原订单或期限不一致");
    // 快照随后会取未释放数量。坏账不能经零下限变成新的可租容量。
    if (!Number.isSafeInteger(row.quantity) || row.quantity <= 0 || !Number.isSafeInteger(row.releasedQuantity)
      || row.releasedQuantity < 0 || row.releasedQuantity > row.quantity)
      throw new ServiceUnavailableException("候补预占的原数量与释放数量不一致");
    checkBuffers(row.order.ruleSnapshot);
  }
  return rows;
}

/** 发出后至仓库实收前，客户尚未签收或已交寄也不能依靠计划结束时刻承诺这批实物。 */
export async function readCarrierInTransit(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, orderIds: string[], now: Date) {
  const pending = new Set<string>();
  if (!orderIds.length) return pending;
  const orders = [...new Set(orderIds)];
  // 同批核实客户签收、交寄和仓库验收的先后关系。只投影凭据是否存在，不读取运单号和附件内容。
  type Event = { orderId: string; type: RentalCarrierShipmentEventType; occurredAt: Date; actualRentalStartAt: Date | null;
    hasEvidence: boolean };
  type WithoutEvent = { orderId: string; type: null; actualRentalStartAt: Date | null };
  const rows = await tx.$queryRaw<Array<Event | WithoutEvent>>(sql`
    SELECT o.id AS "orderId",e.type,e."occurredAt",o."actualRentalStartAt",
      EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e."evidenceFileAssetIds")='array'
        THEN e."evidenceFileAssetIds" END) AS proof(value)
        WHERE jsonb_typeof(proof.value)='string' AND proof.value #>> '{}' ~ '[^[:space:]]') AS "hasEvidence"
    FROM rental_orders o LEFT JOIN rental_carrier_shipment_events e ON o.id=e."orderId"
      AND o."tenantId"=e."tenantId" AND o."workspaceId"=e."workspaceId"
      AND e.type IN (${join([...RENTAL_CARRIER_SHIPMENT_EVENT_TYPES])})
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id IN (${join(orders)})
      AND o."fulfillmentMode"='carrier_shipping'
    LIMIT ${orders.length * RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.length + 1}`);
  const byOrder = new Map<string, Event[]>();
  for (const row of rows) {
    // 未发出的预约可以没有里程碑。原单已起租却缺整条交接链时，不能据此放回可交付池。
    if (row.type === null) {
      if (row.actualRentalStartAt) throw new ServiceUnavailableException("承运实际起租缺少原签收依据");
      byOrder.set(row.orderId, []);
      continue;
    }
    const events = byOrder.get(row.orderId) ?? [];
    if (!row.hasEvidence || row.occurredAt > now) throw new ServiceUnavailableException("承运交接时间或凭据无法核对");
    if (events.some(event => event.type === row.type)) throw new ServiceUnavailableException("承运出入库依据重复");
    events.push(row);
    byOrder.set(row.orderId, events);
  }
  if (byOrder.size !== orders.length) throw new ServiceUnavailableException("承运原单与库存范围不一致");
  for (const [id, events] of byOrder) {
    if (!events.length) continue;
    const sent = events.find(event => event.type === "outbound_dispatched");
    const signed = events.find(event => event.type === "customer_signed")?.occurredAt;
    const handoff = events.find(event => event.type === "customer_handoff")?.occurredAt;
    const received = events.find(event => event.type === "warehouse_received")?.occurredAt;
    if (!sent || signed?.getTime() !== sent.actualRentalStartAt?.getTime() || signed && signed < sent.occurredAt
      || handoff && (!signed || !carrierBillableWindow({ signedAt: signed, handoffAt: handoff }))
      || received && (!handoff || received < handoff)) throw new ServiceUnavailableException("承运出入库交接依据不完整");
    if (carrierShipmentInventoryMutationBlocked(events)) pending.add(id);
  }
  return pending;
}

type SupplyReservation = { order: { id: string; fulfillmentMode: string }; status: string; quantity: number; releasedQuantity: number };

/** 候补和装车都按分配对应的原预占取时段。按订单合并本店数量池和单件跨店履历，分别批读装车和承运。 */
export async function readSupplyAssignments(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, assetIds: string[], reservations: readonly SupplyReservation[], now: Date, limit: number,
  replanned?: ReadonlySet<string>) {
  // 同一件可能跨店归还后再借，须看这件的前后单，不能只读本店的订单。只取分配及原预占时窗，不投影客户资料。
  const assignments = assetIds.length ? await tx.$queryRaw<Assignment[]>(sql`
    SELECT a.id,a."assetId",a."orderId",
      -- 原归还入口将旧版锁定的换入件视为已交接，同样必须核到已履约的原预占。
      CASE WHEN a.status='locked' AND nullif(a.metadata->>'exchangeId','') IS NOT NULL THEN 'picked_up' ELSE a.status END AS status,
      r."locationId",coalesce(o."returnLocationId",o."fulfillmentLocationId") AS "returnLocationId",
      r."startAt",r."endAt",r.status='fulfilled' AS fulfilled,o."fulfillmentMode",
      ${occupancyRule} AS rule
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    -- 旧单件分配可缺型号。沿原归还口径用该实物核对同单同行的唯一预占，套装父行不能代替实际组件。
    LEFT JOIN rental_assets unit ON unit.id=a."assetId" AND unit."tenantId"=o."tenantId" AND unit."workspaceId"=o."workspaceId"
    LEFT JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderId"=o.id AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=unit."itemGroupId"
      AND (a."itemGroupId" IS NULL OR r."itemGroupId"=a."itemGroupId")
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
      AND r.status IN ('soft','confirmed','fulfilled') AND r.quantity>r."releasedQuantity" AND r."releasedQuantity">=0 AND a.quantity=1
      AND (r.status='soft')=(r."expiresAt" IS NOT NULL)
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      AND a."assetId" IN (${join(assetIds)}) AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})
    ORDER BY a.id LIMIT ${limit + 1}`) : [];
  if (assignments.length > limit) throw new ServiceUnavailableException("单件配货超过读取上限");
  const local = new Set<string>(), shipping = new Set<string>();
  for (const { order, quantity, releasedQuantity, status } of reservations) {
    if (quantity === releasedQuantity) continue;
    if (order.fulfillmentMode === "carrier_shipping") shipping.add(order.id);
    else if (status === "CONFIRMED" && isLocalDelivery(order.fulfillmentMode)) local.add(order.id);
  }
  for (const row of assignments) {
    if (row.fulfillmentMode === "carrier_shipping") shipping.add(row.orderId);
    else if (!row.fulfilled && isLocalDelivery(row.fulfillmentMode)) local.add(row.orderId);
  }
  // 本次重新核定的送出订单使用新排程，旧版装车起点不得再次扩展本次原预占。
  if (replanned) for (const id of replanned) local.delete(id);
  const loads = await readDispatchLoads(tx, tenantId, workspaceId, [...local]);
  const inTransit = await readCarrierInTransit(tx, tenantId, workspaceId, [...shipping], now);
  const occupancy = new Map<string, AssignmentOccupancy[]>();
  for (const [index, row] of assignments.entries()) {
    if (!row.locationId || !row.returnLocationId || !row.startAt || !row.endAt || !(row.startAt < row.endAt)
      || row.status === "picked_up" && !row.fulfilled || assignments[index - 1]?.id === row.id)
      throw new ServiceUnavailableException("单件分配缺少唯一有效的原预占");
    checkBuffers(row.rule);
    const period = reservedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(),
      row.fulfilled ? "FULFILLED" : "CONFIRMED", row.rule, now, loads.get(row.orderId));
    const rows = occupancy.get(row.assetId) ?? [];
    rows.push({ ...period, assetId: row.assetId, orderId: row.orderId, status: row.fulfilled ? "picked_up" : row.status,
      locationId: row.locationId, returnLocationId: row.returnLocationId });
    occupancy.set(row.assetId, rows);
  }
  return { occupancy, loads, inTransit };
}

export async function readWaitlistCapacity(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string,
  batch: WaitlistStockRead, assets: Asset[], controls: Awaited<ReturnType<typeof readAssetControlReservations>>,
  reservations: readonly SupplyReservation[], now: Date, limit: number) {
  const windows = [batch, ...batch.additional ?? []];
  const { occupancy, loads, inTransit } = await readSupplyAssignments(tx, tenantId, workspaceId,
    assets.map(asset => asset.id), reservations, now, limit);
  for (const [id, load] of loads) if (load.departed) inTransit.add(id);
  for (const control of controls) {
    const assetId = control.assetIds[0];
    const rows = occupancy.get(assetId) ?? [];
    rows.push({ assetId, orderId: "control:" + assetId, status: "asset_control", startAt: control.startAt, endAt: control.endAt });
    occupancy.set(assetId, rows);
  }
  // 同一批只读一次连续可排实物的必要属性。按各方案的归还地点、时区、实际租期复核证照和附件。
  const continuous = new Map<string, Asset[]>();
  const fields = new Set<string>(), ids = new Set<string>();
  const equipmentGroups = new Set<string>();
  const selections = windows.map(window => {
    const period = bufferedRentalPeriod(window.startAt, window.endAt, window.ruleSnapshot);
    // 同一批次共用授权快照，但自取、配送和异店归还允许的合作实物可能不同。
    const key = JSON.stringify([period.startAt, period.endAt, window.fulfillmentLocationId,
      window.returnLocationId ?? window.fulfillmentLocationId, window.fulfillmentMode]);
    let rows = continuous.get(key);
    if (!rows) {
      const request = { ...window, allocations: [] };
      // 同店、同状态且无占用时，原冲突规则的输入等价。任一有单或管控的实物仍逐件核前后衔接。
      const unassigned = new Map<RentalAssetStatus, boolean>();
      rows = assets.filter(asset => {
        if (window.blockedAssets?.has(asset.id)) return false;
        const periods = occupancy.get(asset.id);
        if (periods || asset.locationId !== window.fulfillmentLocationId)
          return !allocationConflict(request, asset, periods ?? [], now.getTime());
        const prior = unassigned.get(asset.status);
        if (prior !== undefined) return prior;
        const available = !allocationConflict(request, asset, [], now.getTime());
        unassigned.set(asset.status, available);
        return available;
      });
      continuous.set(key, rows);
    }
    const documents = window.categoryCode === "vehicle" || window.categoryCode === "construction";
    if (documents) fields.add("inspectionExpiry");
    if (window.categoryCode === "vehicle") fields.add("insuranceExpiry");
    const review = window.reviewEquipment;
    if (review) for (const group of review.required.keys()) equipmentGroups.add(group);
    for (const field of review?.assetFields ?? []) fields.add(field);
    if (documents || review?.assetFields.length) for (const asset of rows) {
      if (documents || review?.required.has(asset.itemGroupId)) ids.add(asset.id);
    }
    return { rows, capacityKey: JSON.stringify([key, window.categoryCode, window.timeZone, window.endAt]) };
  });
  const rows = ids.size ? await tx.$queryRaw<Array<{ id: string; attributes: Record<string, unknown> }>>(sql`
    SELECT a.id,jsonb_object_agg(field.code,a.attributes->field.code) AS attributes
    FROM rental_assets a CROSS JOIN unnest(ARRAY[${join([...fields])}]::text[]) field(code)
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."locationId"=${batch.fulfillmentLocationId}
      AND a.id IN (${join([...ids])}) AND a.attributes ? field.code GROUP BY a.id`) : [];
  const attributes = new Map(rows.map(row => [row.id, row.attributes]));
  // 同地点同租期的替代方案可复用实物计数。附件关系、指定单件和硬条件依赖各自的整单，必须逐份核实。
  const counts = new Map<string, ReturnType<typeof windowCapacity>>();
  const [capacity, ...additional] = windows.map((window, i) => {
    const { rows, capacityKey } = selections[i];
    let totals = counts.get(capacityKey);
    if (!totals) {
      totals = windowCapacity(window, rows, attributes, occupancy, inTransit, equipmentGroups);
      counts.set(capacityKey, totals);
    }
    const { confirmed, planned, qualified, eligibleUnits, documentRejectedGroups } = totals;
    const review = window.reviewEquipment;
    let equipment: ReturnType<WaitlistEquipmentReview["verify"]> | undefined;
    if (review?.required.size && [...review.required].every(([id, quantity]) => (qualified.get(id) ?? 0) >= quantity)) {
      const fields = new Set(review.assetFields);
      const selected = [...review.required.keys()].flatMap(id => eligibleUnits.get(id) ?? []);
      equipment = review.verify(selected.map(({ id, itemGroupId }) => ({ id, itemGroupId,
        attributes: Object.fromEntries(Object.entries(attributes.get(id) ?? {}).filter(([key]) => fields.has(key))) })));
    }
    return { confirmed, planned, qualified, equipment, documentRejectedGroups };
  });
  return { capacity, additional, inTransit, loads };
}

function windowCapacity(window: WaitlistWindow, continuous: Asset[], attributes: Map<string, Record<string, unknown>>,
  occupancy: Map<string, AssignmentOccupancy[]>, inTransit: ReadonlySet<string>, equipmentGroups: ReadonlySet<string>) {
  const confirmed = new Map<string, number>(), planned = new Map<string, number>(), qualified = new Map<string, number>();
  const eligibleUnits = new Map<string, Asset[]>();
  const documentRejectedGroups = new Set<string>();
  for (const asset of continuous) {
    const id = asset.itemGroupId;
    const values = attributes.get(asset.id);
    const eligible = !values || !assetValidityError(window.categoryCode, values, window.endAt, window.timeZone);
    if (eligible) planned.set(id, (planned.get(id) ?? 0) + 1);
    if (asset.status === RentalAssetStatus.Rented || occupancy.get(asset.id)?.some(row =>
      row.status === "picked_up" || inTransit.has(row.orderId))) continue;
    confirmed.set(id, (confirmed.get(id) ?? 0) + 1);
    if (!eligible) {
      // 只保留本次原证照裁定的拒绝来源，覆盖租期的筛选仍沿原资格计数。
      documentRejectedGroups.add(id);
      continue;
    }
    qualified.set(id, (qualified.get(id) ?? 0) + 1);
    if (equipmentGroups.has(id)) {
      const units = eligibleUnits.get(id) ?? [];
      units.push(asset);
      eligibleUnits.set(id, units);
    }
  }
  return { confirmed, planned, qualified, eligibleUnits, documentRejectedGroups };
}
