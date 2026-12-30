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
import { postgresUtc } from "./postgres-utc";
import { cleaningNamespace } from "./work-order-cleaning";
import type { readAssetControlReservations } from "./postgres-asset-control-read";
import type { WaitlistEquipmentReview } from "./waitlist-matching-compatibility";

export type WaitlistWindow = Pick<RentalOrder, "startAt" | "endAt" | "ruleSnapshot" | "fulfillmentLocationId" | "returnLocationId">
  & { categoryCode: string; timeZone: string; reviewEquipment?: WaitlistEquipmentReview };
export type WaitlistStockRead = WaitlistWindow & { additional?: WaitlistWindow[]; consumableIds?: string[]; stockIds?: string[] };
export type WaitlistHold = { locationId: string; turnaround: boolean; partialCleaning: boolean };
type Asset = Pick<RentalAsset, "id" | "itemGroupId" | "locationId" | "status">;
type Assignment = {
  id: string; assetId: string; orderId: string; status: string; locationId: string | null; returnLocationId: string;
  startAt: Date | null; endAt: Date | null; fulfilled: boolean; carrier: boolean; rule: RentalRuleConfig;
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

/** 余额已扣除隔离。部分恢复须同时有原清洁提交收据及缓冲结束后的释放流水，只读取核对结论。 */
export async function readWaitlistBalances(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, locationId: string, ids: string[], at: Date) {
  if (!ids.length) return [];
  type Balance = WaitlistHold & { tenantId: string; workspaceId: string; itemGroupId: string;
    onHandQuantity: number; maintenanceQuantity: number; verified: boolean };
  const scope = sql`"tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "locationId"=${locationId}
    AND "itemGroupId" IN (${join(ids)})`;
  const rows = await tx.$queryRaw<Balance[]>(sql`
    WITH balances AS (
      SELECT "tenantId","workspaceId","itemGroupId","locationId","onHandQuantity","maintenanceQuantity"
      FROM rental_stock_balances WHERE ${scope}
    ), held AS (
      SELECT "itemGroupId",sum(quantity::bigint-"restoredQuantity") AS remaining,
        bool_or("receivedAt"<=${postgresUtc(at)} AND "bufferUntil">${postgresUtc(at)}) AS turnaround,
        bool_or("restoredQuantity">0) AS "partialCleaning",
        bool_and("bufferUntil">="receivedAt" AND "restoredQuantity">=0 AND "restoredQuantity"<quantity
          AND CASE WHEN "restoredQuantity"=0 THEN true ELSE "restoredQuantity"=(
            SELECT coalesce(sum(-l."maintenanceDelta"::bigint),0) FROM rental_stock_ledger_entries l
            JOIN rental_order_idempotency_records c ON c."tenantId"=l."tenantId" AND c."workspaceId"=l."workspaceId"
              AND c."orderId"=d."orderId" AND c.action=${cleaningNamespace} AND c.status='succeeded'
              AND c."idempotencyKey"=l."operationId"
              AND c.response#>>'{request,source,workOrderId}'=c.response#>>'{receipt,workOrderId}'
              AND c.response->'request' @> jsonb_build_object('action','restore',
                'input',jsonb_build_object('operationId',l."operationId",'quantity',-l."maintenanceDelta"::bigint),
                'source',jsonb_build_object('tenantId',d."tenantId",'workspaceId',d."workspaceId",'orderId',d."orderId",
                  'dispositionId',d.id,'locationId',d."locationId",'itemGroupId',d."itemGroupId",'quantity',d.quantity,
                  'returnBatchKey',d."returnBatchKey",'inspectionId',d."inspectionId",
                  'receivedAt',to_char(d."receivedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'bufferUntil',to_char(d."bufferUntil",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
              AND c.response->'receipt' @> jsonb_build_object(
                'status','committed','action','restore','dispositionId',d.id,'stockLedgerEntryId',l.id,
                'operationId',l."operationId",'quantity',-l."maintenanceDelta"::bigint,
                'bufferUntil',to_char(d."bufferUntil",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'recordedAt',to_char(l."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
              AND jsonb_typeof(c.response#>'{receipt,acceptedQuantity}')='number'
              AND jsonb_typeof(c.response#>'{receipt,restoredQuantity}')='number'
              AND c.response#>'{receipt,acceptedQuantity}' BETWEEN c.response#>'{receipt,restoredQuantity}' AND to_jsonb(d.quantity)
              AND c.response#>'{receipt,restoredQuantity}' BETWEEN to_jsonb(-l."maintenanceDelta"::bigint) AND to_jsonb(d."restoredQuantity")
            JOIN rental_work_orders w ON w.id=c.response#>>'{receipt,workOrderId}' AND w.type='cleaning'
              AND w."tenantId"=d."tenantId" AND w."workspaceId"=d."workspaceId" AND w."dispositionId"=d.id
              AND w."orderId"=d."orderId" AND w."inspectionId" IS NOT DISTINCT FROM d."inspectionId"
              AND w."assetId" IS NULL AND w."itemGroupId"=d."itemGroupId" AND w."locationId"=d."locationId"
              AND w.quantity=d.quantity AND w.quantity>1
            WHERE l."tenantId"=d."tenantId" AND l."workspaceId"=d."workspaceId" AND l."sourceDispositionId"=d.id
              AND l."itemGroupId"=d."itemGroupId" AND l."locationId"=d."locationId" AND l."sourceOrderId"=d."orderId"
              AND l."sourceInspectionId" IS NOT DISTINCT FROM d."inspectionId" AND l."batchNo"=d."returnBatchKey"
              AND l."entryKind"='single' AND l."operationType"='maintenance_release' AND l."maintenanceDelta"<0
              AND l."idempotencyKey"=('disposition:' || d.id || ':maintenance-release:' || l."operationId")
              AND l."quantityDelta"=0 AND l."onHandBefore"=l."onHandAfter" AND l."maintenanceQuantity" BETWEEN 0 AND l."onHandAfter"
              AND l."createdAt" BETWEEN d."bufferUntil" AND ${postgresUtc(at)}
          ) END) AS valid
      FROM rental_stock_dispositions d WHERE ${scope} AND "assetId" IS NULL AND status IN ('blocked','buffered')
      GROUP BY "itemGroupId"
    )
    SELECT b.*,coalesce(h.turnaround,false) AS turnaround,coalesce(h."partialCleaning",false) AS "partialCleaning",
      (b."itemGroupId" IS NOT NULL AND b."maintenanceQuantity" BETWEEN 0 AND b."onHandQuantity"
      AND (h."itemGroupId" IS NULL
      OR h.valid AND h.remaining<=b."maintenanceQuantity")) AS verified
    FROM balances b FULL JOIN held h ON b."itemGroupId"=h."itemGroupId"`);
  if (rows.some(row => !row.verified)) throw new ServiceUnavailableException("隔离库存与未恢复的归还处置不一致");
  return rows;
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

/** 同一取货店的一批方案共用原预占。按双方冻结缓冲筛半开区间，耗材、在租、承运和异常行留给原规则核对。 */
export async function readWaitlistReservations(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, locationId: string, groups: string[], batch: WaitlistStockRead, at: Date, limit: number) {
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
async function waitlistInTransit(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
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

export async function readWaitlistCapacity(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string,
  batch: WaitlistStockRead, assets: Asset[], controls: Awaited<ReturnType<typeof readAssetControlReservations>>,
  carrierOrders: string[], now: Date, limit: number) {
  const windows = [batch, ...batch.additional ?? []];
  // 同一件可能跨店归还后再借，须看这件的前后单，不能只读本店的订单。只取分配及原预占时窗，不投影客户资料。
  const assignments = assets.length ? await tx.$queryRaw<Assignment[]>(sql`
    SELECT a.id,a."assetId",a."orderId",a.status,r."locationId",coalesce(o."returnLocationId",o."fulfillmentLocationId") AS "returnLocationId",
      r."startAt",r."endAt",r.status='fulfilled' AS fulfilled,o."fulfillmentMode"='carrier_shipping' AS carrier,
      ${occupancyRule} AS rule
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    LEFT JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderId"=o.id AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=a."itemGroupId"
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
      AND r.status IN ('soft','confirmed','fulfilled') AND r.quantity>r."releasedQuantity" AND r."releasedQuantity">=0 AND a.quantity=1
      AND (r.status='soft')=(r."expiresAt" IS NOT NULL)
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      AND a."assetId" IN (${join(assets.map(asset => asset.id))}) AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})
    ORDER BY a.id LIMIT ${limit + 1}`) : [];
  if (assignments.length > limit) throw new ServiceUnavailableException("候补单件配货超过读取上限");
  // 数量库存沿本店预占取承运单，单件还要包括从别店发出、约定在本店归还的在途前单。
  const inTransit = await waitlistInTransit(tx, tenantId, workspaceId,
    [...carrierOrders, ...assignments.filter(row => row.carrier).map(row => row.orderId)], now);
  const occupancy = new Map<string, AssignmentOccupancy[]>();
  function add(row: AssignmentOccupancy) {
    const rows = occupancy.get(row.assetId);
    if (rows) rows.push(row);
    else occupancy.set(row.assetId, [row]);
  }
  for (const [index, row] of assignments.entries()) {
    if (!row.locationId || !row.returnLocationId || !row.startAt || !row.endAt || !(row.startAt < row.endAt)
      || row.status === "picked_up" && !row.fulfilled || assignments[index - 1]?.id === row.id)
      throw new ServiceUnavailableException("候补单件分配缺少唯一有效的原预占");
    // 存量换入件仍可能留作 locked。原预占已履约时，同样须等待实物归还。
    checkBuffers(row.rule);
    const period = reservedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(),
      row.fulfilled ? "FULFILLED" : "CONFIRMED", row.rule, now);
    add({ ...period, assetId: row.assetId, orderId: row.orderId, status: row.fulfilled ? "picked_up" : row.status,
      locationId: row.locationId, returnLocationId: row.returnLocationId });
  }
  for (const control of controls) {
    const assetId = control.assetIds[0];
    add({ assetId, orderId: "control:" + assetId, status: "asset_control", startAt: control.startAt, endAt: control.endAt });
  }
  // 同一批只读一次连续可排实物的必要属性。按各方案的归还地点、时区、实际租期复核证照和附件。
  const continuous = new Map<string, Asset[]>();
  const fields = new Set<string>(), ids = new Set<string>();
  const equipmentGroups = new Set<string>();
  const selections = windows.map(window => {
    const period = bufferedRentalPeriod(window.startAt, window.endAt, window.ruleSnapshot);
    const key = JSON.stringify([period.startAt, period.endAt, window.fulfillmentLocationId, window.returnLocationId ?? window.fulfillmentLocationId]);
    let rows = continuous.get(key);
    if (!rows) {
      const request = { ...window, allocations: [] };
      // 同店、同状态且无占用时，原冲突规则的输入等价。任一有单或管控的实物仍逐件核前后衔接。
      const unassigned = new Map<RentalAssetStatus, boolean>();
      rows = assets.filter(asset => {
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
  return { capacity, additional, inTransit };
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
