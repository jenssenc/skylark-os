/** 候补在原库存事务内逐件核对连续租期。只返回各型号可连续交付的上限，原预占峰值仍须独立满足。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { ACTIVE_ASSIGNMENTS, allocationConflict, type AssignmentOccupancy } from "./allocation-policy";
import { assetValidityError } from "./asset-validity";
import { carrierBillableWindow, carrierShipmentInventoryMutationBlocked } from "./carrier-shipment";
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES, RentalAssetStatus, type RentalAsset, type RentalCarrierShipmentEventType,
  type RentalOrder, type RentalRuleConfig } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { reservedRentalPeriod } from "./occupancy";
import type { readAssetControlReservations } from "./postgres-asset-control-read";
import type { WaitlistEquipmentReview } from "./waitlist-matching-compatibility";

export type WaitlistWindow = Pick<RentalOrder, "startAt" | "endAt" | "ruleSnapshot" | "fulfillmentLocationId" | "returnLocationId">
  & { categoryCode: string; timeZone: string; reviewEquipment?: WaitlistEquipmentReview };
type Asset = Pick<RentalAsset, "id" | "itemGroupId" | "locationId" | "status">;
type Assignment = {
  id: string; assetId: string; orderId: string; status: string; locationId: string | null; returnLocationId: string;
  startAt: Date | null; endAt: Date | null; fulfilled: boolean; carrier: boolean; rule: RentalRuleConfig;
};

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

/** 与配货共用原有效期判定。只查当前可连续交付的单件，证照原值不进入库存快照。 */
async function invalidDocuments(tx: Pick<RentalCoreFactTransaction, "$queryRaw">, tenantId: string, workspaceId: string,
  window: WaitlistWindow, assets: Asset[]) {
  const invalid = new Set<string>();
  if (!assets.length || !["vehicle", "construction"].includes(window.categoryCode)) return invalid;
  const rows = await tx.$queryRaw<Array<{ id: string; inspectionExpiry: unknown; insuranceExpiry: unknown }>>(sql`
    SELECT id,attributes->'inspectionExpiry' AS "inspectionExpiry",attributes->'insuranceExpiry' AS "insuranceExpiry"
    FROM rental_assets WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "locationId"=${window.fulfillmentLocationId}
      AND id IN (${join(assets.map(row => row.id))}) AND (attributes ? 'inspectionExpiry' OR attributes ? 'insuranceExpiry')`);
  for (const row of rows) {
    if (assetValidityError(window.categoryCode, row, window.endAt, window.timeZone)) invalid.add(row.id);
  }
  return invalid;
}

export async function readWaitlistCapacity(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string,
  window: WaitlistWindow, assets: Asset[], controls: Awaited<ReturnType<typeof readAssetControlReservations>>,
  carrierOrders: string[], now: Date, limit: number) {
  const confirmed = new Map<string, number>(), planned = new Map<string, number>(), qualified = new Map<string, number>();
  // 同一件可能跨店归还后再借，须看这件的前后单，不能只读本店的订单。只取分配及原预占时窗，不投影客户资料。
  const assignments = assets.length ? await tx.$queryRaw<Assignment[]>(sql`
    SELECT a.id,a."assetId",a."orderId",a.status,r."locationId",coalesce(o."returnLocationId",o."fulfillmentLocationId") AS "returnLocationId",
      r."startAt",r."endAt",r.status='fulfilled' AS fulfilled,o."fulfillmentMode"='carrier_shipping' AS carrier,
      jsonb_build_object('fulfillment',o."ruleSnapshot"->'fulfillment') AS rule
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    LEFT JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderId"=o.id AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=a."itemGroupId"
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
      AND r.status IN ('soft','confirmed','fulfilled') AND r.quantity>r."releasedQuantity" AND a.quantity=1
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
    if (!row.locationId || !row.returnLocationId || !row.startAt || !row.endAt || row.startAt >= row.endAt
      || row.status === "picked_up" && !row.fulfilled || assignments[index - 1]?.id === row.id)
      throw new ServiceUnavailableException("候补单件分配缺少唯一有效的原预占");
    // 存量换入件仍可能留作 locked。原预占已履约时，同样须等待实物归还。
    const period = reservedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(),
      row.fulfilled ? "FULFILLED" : "CONFIRMED", row.rule, now);
    add({ ...period, assetId: row.assetId, orderId: row.orderId, status: row.fulfilled ? "picked_up" : row.status,
      locationId: row.locationId, returnLocationId: row.returnLocationId });
  }
  for (const control of controls) {
    const assetId = control.assetIds[0];
    add({ assetId, orderId: "control:" + assetId, status: "asset_control", startAt: control.startAt, endAt: control.endAt });
  }
  const request = { ...window, allocations: [] };
  const continuous = assets.filter(asset => !allocationConflict(request, asset, occupancy.get(asset.id) ?? [], now.getTime()));
  const invalid = await invalidDocuments(tx, tenantId, workspaceId, window, continuous);
  const eligibleUnits: Asset[] = [];
  for (const asset of continuous) {
    const id = asset.itemGroupId;
    const eligible = !invalid.has(asset.id);
    if (eligible) planned.set(id, (planned.get(id) ?? 0) + 1);
    if (asset.status === RentalAssetStatus.Rented || occupancy.get(asset.id)?.some(row =>
      row.status === "picked_up" || inTransit.has(row.orderId))) continue;
    confirmed.set(id, (confirmed.get(id) ?? 0) + 1);
    if (!eligible) continue;
    qualified.set(id, (qualified.get(id) ?? 0) + 1);
    if (window.reviewEquipment?.required.has(id)) eligibleUnits.push(asset);
  }
  // 只把原能力实际使用的覆盖项交给本次判定。库存快照与客户方案均不携带单件编号和属性。
  const review = window.reviewEquipment;
  let equipment: ReturnType<WaitlistEquipmentReview["verify"]> | undefined;
  if (review && eligibleUnits.length && [...review.required].every(([id, quantity]) => (qualified.get(id) ?? 0) >= quantity)) {
    const rows = review.assetFields.length ? await tx.$queryRaw<Array<{ id: string; attributes: Record<string, unknown> }>>(sql`
      SELECT a.id,jsonb_object_agg(field.code,a.attributes->field.code) AS attributes
      FROM rental_assets a CROSS JOIN unnest(ARRAY[${join([...review.assetFields])}]::text[]) field(code)
      WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."locationId"=${window.fulfillmentLocationId}
        AND a.id IN (${join(eligibleUnits.map(row => row.id))}) AND a.attributes ? field.code GROUP BY a.id`) : [];
    const overrides = new Map(rows.map(row => [row.id, row.attributes]));
    equipment = review.verify(eligibleUnits.map(({ id, itemGroupId }) => ({ id, itemGroupId, attributes: overrides.get(id) ?? {} })));
  }
  return { capacity: { confirmed, planned, qualified, equipment }, inTransit };
}
