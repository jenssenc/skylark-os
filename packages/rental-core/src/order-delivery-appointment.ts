/** 普通配送改约复用原订单与服务报价规则。只产生同一服务承诺的新时地依据，原费用和交接保持原件。 */
import { ConflictException } from "@nestjs/common";
import { requestFingerprint } from "./postgres-idempotency";
import { serviceReservationKey, occurrenceIdOf } from "./service-occurrence";
import type { RentalDeliveryAddressSnapshot, RentalOrder, RentalOrderChange, RentalQuoteServiceSnapshot,
  RentalQuoteSnapshotV1 } from "./contracts";

export const DELIVERY_APPOINTMENT_PREPARE = "rental.order.delivery-appointment.prepare";
export const DELIVERY_APPOINTMENT_APPLY = "rental.order.delivery-appointment.apply";
export const deliveryAppointmentRequestKey = (changeId: string) => `delivery-appointment:${changeId}`;

export function deliveryAppointmentSnapshot(order: RentalOrder) {
  return structuredClone({ startAt: order.startAt, endAt: order.endAt, effectiveEndAt: order.effectiveEndAt ?? order.endAt,
    deliveryAddressSnapshot: order.deliveryAddressSnapshot ?? null, serviceSnapshots: order.serviceSnapshots ?? [],
    finalPayableAmount: order.finalPayableAmount, updatedAt: order.updatedAt });
}
export type DeliveryAppointmentSnapshot = ReturnType<typeof deliveryAppointmentSnapshot>;
export interface OrderDeliveryAppointmentPlan {
  changeId: string;
  originalQuoteId: string;
  previousChangeId: string | null;
  sourceHash: string;
  before: DeliveryAppointmentSnapshot;
  deliveryAddressSnapshot?: RentalDeliveryAddressSnapshot;
  serviceSnapshots: NonNullable<RentalOrder["serviceSnapshots"]>;
  changedOccurrenceIds: string[];
  expiresAt: string;
  hash: string;
}

/** 新安排不得顺带重新定价。原报价可能早已消费和过期，只作为原费用及商品的历史依据。 */
export function assertDeliveryAppointmentOrder(order: RentalOrder, workspaceId: string, original: RentalQuoteSnapshotV1,
  changes: RentalOrderChange[], hasExtensions: boolean) {
  const equal = (a: unknown, b: unknown) => requestFingerprint(a) === requestFingerprint(b);
  const amounts = (value: RentalOrder | RentalQuoteSnapshotV1) => [value.rentalAmount, value.serviceAmount, value.fulfillmentAmount,
    value.discountAmount, value.couponAmount, value.payableAmount, value.depositAmount, value.preAuthAmount, value.taxRate ?? 0];
  const lines = (rows: Array<{ itemGroupId?: string; pricingGroupId?: string; quantity: number }>) => rows.map(row =>
    [row.itemGroupId ?? null, row.pricingGroupId ?? null, row.quantity]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (!["delivery", "onsite_delivery"].includes(order.fulfillmentMode)
    || !["reserved", "ready_for_pickup"].includes(order.status) || order.actualRentalStartAt || order.completedAt
    || order.cancelledAt || order.noShowAt || hasExtensions || order.feeReviews?.length
    || changes.some(row => row.status !== "applied" || row.type !== "delivery_appointment")
    || order.lines.some(row => (row.cancelledQuantity ?? 0) > 0)
    || order.allocations.some(row => !["pre_assigned", "locked", "allocated", "released"].includes(row.status))
    || !order.reservations.length || order.reservations.some(row => row.releasedQuantity !== 0 || !["confirmed", "fulfilled"].includes(row.status))
    || order.adjustmentAmount !== 0 || order.finalPayableAmount !== order.payableAmount
    || original.tenantId !== order.tenantId || original.id !== order.quoteId || original.consumedOrderId !== order.id || !original.consumedAt
    || original.sourceSnapshot?.workspaceId !== workspaceId || original.categoryCode !== order.categoryCode
    || !order.currency || original.currency !== order.currency
    || original.request.customerId !== order.customerId || original.request.customerType !== order.customerType
    || original.request.fulfillmentMode !== order.fulfillmentMode || original.request.fulfillmentLocationId !== order.fulfillmentLocationId
    || (original.request.returnLocationId ?? original.request.fulfillmentLocationId) !== (order.returnLocationId ?? order.fulfillmentLocationId)
    || Date.parse(original.request.startAt) !== Date.parse(order.startAt)
    || Date.parse(original.request.endAt) !== Date.parse(order.effectiveEndAt ?? order.endAt)
    || !equal(amounts(original), amounts(order)) || amounts(order).some(value => !Number.isFinite(value) || value < 0)
    || !equal(lines(original.request.lines), lines(order.lines))
    || !equal(original.ruleSnapshot, order.ruleSnapshot))
    throw new ConflictException("配送更正须为未交付且原商品、租期、预占与费用完整的普通原单；租期、商品或费用变更须另走原业务");
  const rows = order.serviceSnapshots ?? [];
  if (rows.length !== (original.serviceSnapshots?.length ?? 0)
    || rows.some((row, index) => row.origin !== "order" || row.occurrenceId !== occurrenceIdOf("order", order.id, row.serviceId, index)
      || (row.executionStatus ?? "not_started") !== "not_started" || (row.executedQuantity ?? 0) !== 0
      || row.actualStartAt || row.actualEndAt || row.executionSegments?.length || row.cancelledQuantity
      || row.refundStatus && row.refundStatus !== "none"
      || !sameDeliveryServicePrice(original.serviceSnapshots![index], row)))
    throw new ConflictException("原服务已履行、取消或缺少逐项价格和发生项依据，不能用配送更正覆盖");
}

/** 比较原服务逐项费用与条款；营业及适用性继续由当次原服务报价裁定。 */
export function sameDeliveryServicePrice(a: RentalQuoteServiceSnapshot, b: RentalQuoteServiceSnapshot) {
  const basis = (row: RentalQuoteServiceSnapshot) => ({ serviceId: row.serviceId, workspaceId: row.workspaceId,
    serviceType: row.serviceType, serviceVersion: row.serviceVersion, billingUnit: row.billingUnit,
    selectionMode: row.selectionMode, requiredByRule: row.requiredByRule, mandatoryRuleHit: row.mandatoryRuleHit ?? null,
    unitPrice: row.unitPrice, quantity: row.quantity, billingUnits: row.billingUnits, amount: row.amount,
    coverageLimit: row.coverageLimit ?? null, deductible: row.deductible ?? null,
    applicableItemGroupIds: row.applicableItemGroupIds === undefined ? null : [...row.applicableItemGroupIds].sort(),
    termsVersion: row.termsVersion, terms: row.terms, insuredDisplayable: row.insuredDisplayable,
    insuranceProviderStatus: row.insuranceProviderStatus ?? null, insuranceProviderName: row.insuranceProviderName ?? null,
    requiresCapacity: row.requiresCapacity, capacityQuantity: row.capacityQuantity });
  return !!a && !!b && requestFingerprint(basis(a)) === requestFingerprint(basis(b));
}

export function plannedDeliveryOccurrences(order: RentalOrder, resolved: RentalQuoteServiceSnapshot[], changeId: string, recordedBy: string) {
  const previous = order.serviceSnapshots ?? [];
  if (previous.length !== resolved.length) throw new ConflictException("本次更正不能新增、移除或合并原服务");
  const changedOccurrenceIds: string[] = [];
  const serviceSnapshots = previous.map((row, index) => {
    const next = resolved[index];
    if (!row.occurrenceId || !sameDeliveryServicePrice(row, next) || !next.eligibility?.every(value => value.passed))
      throw new ConflictException("服务价格、条款、份数或资格依据已变化；本入口不支持重算差价，请保留原约重新核对");
    if (Date.parse(row.scheduledStartAt) === Date.parse(next.scheduledStartAt)
      && Date.parse(row.scheduledEndAt) === Date.parse(next.scheduledEndAt)
      && row.serviceLocationId === next.serviceLocationId) return structuredClone(row);
    if (row.serviceType !== "delivery") throw new ConflictException("此入口只能更正原配送服务的预约，不改变其他服务承诺");
    changedOccurrenceIds.push(row.occurrenceId);
    return { ...structuredClone(row), scheduledStartAt: next.scheduledStartAt, scheduledEndAt: next.scheduledEndAt,
      serviceLocationId: next.serviceLocationId, eligibility: structuredClone(next.eligibility), appointmentChangeId: changeId,
      reservationKey: next.requiresCapacity ? serviceReservationKey(deliveryAppointmentRequestKey(changeId), next) : undefined,
      customerConfirmationRecordedBy: recordedBy, customerConfirmationChannel: "admin_recorded" as const };
  });
  return { serviceSnapshots, changedOccurrenceIds };
}

export function deliveryAppointmentPlanHash(plan: Omit<OrderDeliveryAppointmentPlan, "hash" | "expiresAt">) {
  return requestFingerprint(plan);
}
