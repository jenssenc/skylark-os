/** 原承运里程碑、在途占用与计租窗口规则；事件写入、当前授权及库存事务由原调用者处理。 */
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES, type RentalCarrierShipmentEventType, type RentalOrder, type RentalOrderListQuery, type RentalOrderPage } from "./contracts";

export interface CarrierShipmentTimelineFact {
  type: RentalCarrierShipmentEventType;
  occurredAt: string | Date;
}

export interface CarrierShipmentEventAttempt {
  mode: string;
  orderStatus: string;
  eventType: RentalCarrierShipmentEventType;
  occurredAt: string | Date;
  events: CarrierShipmentTimelineFact[];
  now?: string | Date;
}

const timestamp = (value: string | Date) => value instanceof Date ? value.getTime() : Date.parse(value);

interface ShipmentPageEvent {
  orderId: string;
  type: string;
  occurredAt: Date;
  trackingNumber: string;
  carrierName: string;
  hasEvidence: boolean;
}

type ShipmentBillingStage = NonNullable<RentalOrderPage["shipments"]>[number]["billingStage"];

/** 只比对同一方向的两端。返程可另选承运商，也可沿用去程单号。 */
function sameParcel(start: ShipmentPageEvent, end: ShipmentPageEvent) {
  return start.carrierName === end.carrierName && start.trackingNumber === end.trackingNumber && start.occurredAt <= end.occurredAt;
}

/** 按整单核对原签收、交寄凭证和实际起租时间，缺失或冲突时留待核实。 */
export function shipmentBillingStage(events: readonly ShipmentPageEvent[], actualRentalStartAt?: string): ShipmentBillingStage {
  const milestones = new Map<string, ShipmentPageEvent>();
  for (const event of events) {
    if (event.orderId !== events[0].orderId || !event.hasEvidence || !event.carrierName?.trim() || !event.trackingNumber?.trim()
      || !Number.isFinite(event.occurredAt.getTime()) || milestones.has(event.type)
      || !RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.some(type => type === event.type)) return;
    milestones.set(event.type, event);
  }
  const dispatch = milestones.get("outbound_dispatched");
  if (!dispatch) return;
  if (!actualRentalStartAt) return events.length === 1 ? "awaiting_signature" : undefined;
  const signed = milestones.get("customer_signed");
  if (!signed || !sameParcel(dispatch, signed) || signed.occurredAt.getTime() !== timestamp(actualRentalStartAt)) return;
  const handoff = milestones.get("customer_handoff"), received = milestones.get("warehouse_received");
  if (!handoff) return received ? undefined : "started";
  if (received && !sameParcel(handoff, received)) return;
  return carrierBillableWindow({ signedAt: signed.occurredAt, handoffAt: handoff.occurredAt }) ? "stopped" : undefined;
}

/** 与 queryOrders 的订单字段匹配一致。仅命中运单号时，同单其它号码不出现在结果中。 */
function matchesOrder(order: RentalOrder, keyword: string) {
  return [order.orderNo, order.customerName, order.payerSubjectCustomerId, order.membershipSnapshot?.corporateCustomerName]
    .some(value => value?.includes(keyword)) || order.lines.some(line => line.itemGroupName.includes(keyword));
}

/** 对获权当页的倒序事件，先核整单计租，再按方向、号码、日期和最新状态投影。 */
export function shipmentPageEvents(
  rows: readonly ShipmentPageEvent[],
  direction: NonNullable<RentalOrderListQuery["shipment"]>,
  window: RentalOrderPage["shipmentWindow"],
  orders: readonly RentalOrder[],
  filters: Pick<RentalOrderListQuery, "shipmentStatus" | "keyword"> = {}
) {
  const byOrder = new Map<string, ShipmentPageEvent[]>();
  for (const event of rows) {
    const events = byOrder.get(event.orderId) ?? [];
    events.push(event);
    byOrder.set(event.orderId, events);
  }
  const keyword = filters.keyword?.trim();
  const trackingOnly = new Set<string>();
  const stages = new Map<string, ShipmentBillingStage>();
  for (const order of orders) {
    if (keyword && !matchesOrder(order, keyword)) trackingOnly.add(order.id);
    stages.set(order.id, shipmentBillingStage(byOrder.get(order.id) ?? [], order.actualRentalStartAt));
  }
  const period = window && { from: Date.parse(window.from), before: Date.parse(window.before) };
  const matches = new Map<string, boolean>();
  const shipments: NonNullable<RentalOrderPage["shipments"]> = [];
  for (const { orderId, type, occurredAt, trackingNumber, carrierName } of rows) {
    if (!stages.has(orderId)) continue;
    const eventType = RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.find(value => value === type);
    if (!eventType) continue;
    const side = eventType === "customer_handoff" || eventType === "warehouse_received" ? "return" : "outbound";
    if (direction !== "all" && side !== direction) continue;
    if (keyword && trackingOnly.has(orderId) && !trackingNumber.includes(keyword)) continue;
    if (period || filters.shipmentStatus) {
      const key = JSON.stringify([orderId, side, trackingNumber]);
      if (!matches.has(key)) matches.set(key, (!filters.shipmentStatus || eventType === filters.shipmentStatus)
        && (!period || occurredAt.getTime() >= period.from && occurredAt.getTime() < period.before));
      if (!matches.get(key)) continue;
    }
    const billingStage = stages.get(orderId);
    shipments.push({ orderId, type: eventType, occurredAt: occurredAt.toISOString(), carrierName, trackingNumber,
      ...(billingStage ? { billingStage } : {}) });
  }
  return shipments;
}

/** 签收和仓库验收分别与取还检查/库存事务原子落库，不允许从普通时间线入口预写。 */
export function canRecordCarrierShipmentEventDirectly(type: RentalCarrierShipmentEventType): boolean {
  return type === "outbound_dispatched" || type === "customer_handoff";
}

/** 在运单已发出、仓库尚未实物验收期间，订单继续占用库存，禁止任何释放/改配写入。 */
export function carrierShipmentInventoryMutationBlocked(events: Array<{ type: string }>): boolean {
  return events.some((event) => event.type === "outbound_dispatched")
    && !events.some((event) => event.type === "warehouse_received");
}

/**
 * After shifting a shipped rental to its real signature time, ensure its locked assets do not
 * consume the last units promised to later, not-yet-allocated orders.
 */
export function carrierSerializedCapacityConflict(input: {
  eligibleAssetIds: string[];
  currentOrderAssetIds: string[];
  overlappingReservations: Array<{ quantity: number; assetIds?: string[] }>;
}): boolean {
  const committedElsewhere = new Set(input.currentOrderAssetIds);
  let unassignedDemand = 0;
  for (const reservation of input.overlappingReservations) {
    const assigned = new Set(reservation.assetIds ?? []);
    for (const assetId of assigned) {
      if (committedElsewhere.has(assetId)) return true;
      committedElsewhere.add(assetId);
    }
    unassignedDemand += Math.max(0, reservation.quantity - assigned.size);
  }
  const alternatives = input.eligibleAssetIds.filter((assetId) => !committedElsewhere.has(assetId)).length;
  return alternatives < unassignedDemand;
}

export interface CarrierRentalOrderWindow {
  fulfillmentMode: string;
  startAt: string | Date;
  endAt: string | Date;
  effectiveEndAt?: string | Date | null;
  actualRentalStartAt?: string | Date | null;
  carrierRentalDueAt?: string | Date | null;
}

/** 所有逾期、资源占用和续租入口共用的当前归还时点。 */
export function rentalOrderDueAt(order: CarrierRentalOrderWindow): string {
  if (order.fulfillmentMode === "carrier_shipping") {
    if (order.carrierRentalDueAt) {
      const dueAt = timestamp(order.carrierRentalDueAt);
      if (Number.isFinite(dueAt)) return new Date(dueAt).toISOString();
    }
    if (order.actualRentalStartAt) {
      const actualStart = timestamp(order.actualRentalStartAt);
      const bookedStart = timestamp(order.startAt);
      const bookedDue = timestamp(order.effectiveEndAt ?? order.endAt);
      if (Number.isFinite(actualStart) && Number.isFinite(bookedStart) && Number.isFinite(bookedDue) && bookedDue > bookedStart) {
        return new Date(actualStart + bookedDue - bookedStart).toISOString();
      }
    }
  }
  const fallback = timestamp(order.effectiveEndAt ?? order.endAt);
  if (!Number.isFinite(fallback)) throw new Error("订单约定归还时间无效，需人工核对");
  return new Date(fallback).toISOString();
}

/** 首次客户签收将预约时长平移到真实起租时点；仅能在尚未起租时调用。 */
export function shiftedCarrierDueAt(order: CarrierRentalOrderWindow, actualStartAt: string | Date): string | undefined {
  const actualStart = timestamp(actualStartAt);
  const bookedStart = timestamp(order.startAt);
  const bookedDue = timestamp(order.effectiveEndAt ?? order.endAt);
  if (order.fulfillmentMode !== "carrier_shipping" || order.actualRentalStartAt || !Number.isFinite(actualStart)
    || !Number.isFinite(bookedStart) || !Number.isFinite(bookedDue) || bookedDue <= bookedStart) return undefined;
  return new Date(actualStart + bookedDue - bookedStart).toISOString();
}

/**
 * SHIP-01：纯时间线闸门。记录事件前检查订单状态与前序里程碑，避免用乱序/重复时间
 * 自动起租、止租或提前释放在途资源。
 */
export function carrierShipmentEventError(input: CarrierShipmentEventAttempt): string | undefined {
  if (input.mode !== "carrier_shipping") return "只有承运寄送订单可以登记承运里程碑";
  const occurredAt = timestamp(input.occurredAt);
  const now = timestamp(input.now ?? new Date());
  if (!Number.isFinite(occurredAt)) return "里程碑发生时间无效";
  if (!Number.isFinite(now) || occurredAt > now) return "里程碑发生时间不能晚于当前时间";

  const events = [...input.events].sort((a, b) => timestamp(a.occurredAt) - timestamp(b.occurredAt));
  if (events.some((row) => !Number.isFinite(timestamp(row.occurredAt)))) return "已有承运时间线包含无效时间，必须先人工核对";
  const first = (type: RentalCarrierShipmentEventType) => events.find((row) => row.type === type);
  const duplicate = (type: RentalCarrierShipmentEventType) => events.some((row) => row.type === type);

  if (input.eventType === "outbound_dispatched") {
    if (input.orderStatus !== "ready_for_pickup") return "只有已完成配货、待交承运商的订单才能登记发出";
    if (events.length || duplicate("outbound_dispatched")) return "运单发出只能登记一次，且必须是首个承运里程碑";
    return undefined;
  }

  const dispatched = first("outbound_dispatched");
  if (!dispatched) return "缺少已登记的出库发运运单";
  const dispatchedAt = timestamp(dispatched.occurredAt);
  if (occurredAt < dispatchedAt) return "里程碑时间不能早于运单发出时间";

  if (input.eventType === "customer_signed") {
    if (input.orderStatus !== "ready_for_pickup") return "只有待领取订单可以登记客户签收";
    if (duplicate("customer_signed")) return "客户签收只能登记一次";
    return undefined;
  }

  const signed = first("customer_signed");
  if (!signed) return "缺少已核实的客户签收时间，不能登记交寄或仓库验收";
  const signedAt = timestamp(signed.occurredAt);
  if (occurredAt < signedAt) return "后续里程碑时间不能早于客户签收时间";

  if (input.eventType === "customer_handoff") {
    if (input.orderStatus !== "renting") return "只有租赁中的订单可以登记客户交寄";
    if (duplicate("customer_handoff")) return "客户交寄只能登记一次";
    // 与计租、仓库验收和结算共用同一时间窗，避免留下永远无法确认止租的交寄事件。
    if (!carrierBillableWindow({ signedAt: signed.occurredAt, handoffAt: input.occurredAt }))
      return "客户退回揽收时间必须晚于签收时间";
    return undefined;
  }

  const handoff = first("customer_handoff");
  if (!handoff) return "缺少已核实的客户交寄与揽收凭证";
  if (input.orderStatus !== "renting") return "仓库验收只能发生在订单实物归还前";
  if (occurredAt < timestamp(handoff.occurredAt)) return "仓库验收时间不能早于客户交寄时间";
  if (duplicate("warehouse_received")) return "仓库验收只能登记一次";
  return undefined;
}

/** 客户交寄后承运时延不计租；仍未签收前也不开始计租。 */
export function carrierBillableWindow(input: {
  signedAt: string | Date;
  handoffAt: string | Date;
}): { startAt: string; endAt: string } | undefined {
  const startMs = timestamp(input.signedAt);
  const endMs = timestamp(input.handoffAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return undefined;
  return { startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString() };
}
