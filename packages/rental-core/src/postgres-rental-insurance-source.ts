/** 在调用方已核的原订单事务读取投保标的和风险提示。版本覆盖订单、分配、检查及冻结服务，保留数量型身份。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { insuranceHash, insuranceSubject, insuranceTime } from "./rental-insurance";
import type { InsuranceOrderSource, InsuranceScope } from "./rental-insurance-ports";
import { requestFingerprint as hash } from "./postgres-idempotency";

export const insuranceOrderSource = z.object({ tenantId: id, workspaceId: id, orderId: id, orderNo: z.string().min(1),
  orderVersion: insuranceTime, sourceVersion: insuranceHash, currency: z.string().min(1), categoryCode: z.string().min(1),
  customerId: id, customerType: z.string().min(1), locationIds: z.array(id).min(1), startAt: insuranceTime, endAt: insuranceTime,
  status: z.string().min(1), subjects: z.array(insuranceSubject).max(2000),
  subjectStates: z.array(z.object({ kind: z.enum(["allocation", "order_line"]), id, status: z.string() }).strict()).max(2000),
  incidents: z.array(z.object({ inspectionId: id, exceptionIndex: z.number().int().nonnegative(),
    allocationId: id.nullable(), incidentAt: insuranceTime.nullable(), discoveredAt: insuranceTime }).strict()).max(2000) }).strict();

export async function readInsuranceOrderSource(tx: Prisma.TransactionClient, scope: InsuranceScope): Promise<InsuranceOrderSource> {
  const { tenantId, workspaceId, orderId } = scope;
  const order = await tx.rentalOrder.findFirst({ where: { tenantId, workspaceId, id: orderId },
    select: { orderNo: true, currency: true, categoryCode: true, customerId: true, customerType: true, startAt: true, endAt: true,
      effectiveEndAt: true, carrierRentalDueAt: true, fulfillmentLocationId: true, returnLocationId: true, status: true,
      updatedAt: true, serviceSnapshots: true, membershipSnapshot: true } });
  if (!order) throw new NotFoundException("原保险订单不在当前范围");
  const lines = await tx.rentalOrderLine.findMany({ where: { orderId }, orderBy: { id: "asc" }, take: 2001,
    select: { id: true, itemGroupId: true, quantity: true } });
  const allocations = await tx.rentalAllocation.findMany({ where: { orderId }, orderBy: { id: "asc" }, take: 2001,
    select: { id: true, orderLineId: true, itemGroupId: true, assetId: true, quantity: true, status: true, metadata: true } });
  const inspections = await tx.$queryRaw<Array<{ id: string; revision: number; createdAt: Date; exceptions: unknown }>>(sql`
    SELECT id,revision,"createdAt",CASE WHEN jsonb_typeof(exceptions)='array' THEN CASE WHEN jsonb_array_length(exceptions)<=50
      THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('allocationId',e.value->'allocationId','incidentAt',e.value->'incidentAt') ORDER BY e.ordinality)
        FROM jsonb_array_elements(exceptions) WITH ORDINALITY e(value,ordinality)), '[]'::jsonb) END END AS exceptions
    FROM rental_inspection_records WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
    ORDER BY "createdAt",id LIMIT 501`);
  if (lines.length + allocations.length > 2000 || inspections.length > 500 || !order.customerId)
    throw new ConflictException("原保险标的或主体依据缺失、超过核验范围");
  const byLine = new Map(lines.map(line => [line.id, line]));
  const subjects = lines.map(line => ({ kind: "order_line" as const, allocationId: null, orderLineId: line.id,
    itemGroupId: line.itemGroupId, assetId: null, quantity: line.quantity }));
  const assigned = allocations.map(allocation => {
    const line = byLine.get(allocation.orderLineId);
    // 换货可沿同一订单行产生不同型号的真实分配，冻结实际标的而非套回当前行型号。
    if (!line || allocation.assetId && allocation.quantity !== 1)
      throw new ConflictException("原投保分配与订单行不可核对");
    return { kind: "allocation" as const, allocationId: allocation.id, orderLineId: line.id,
      itemGroupId: allocation.itemGroupId, assetId: allocation.assetId, quantity: allocation.quantity };
  });
  const incidents: InsuranceOrderSource["incidents"] = [];
  for (const inspection of inspections) {
    if (!Array.isArray(inspection.exceptions) || inspection.exceptions.length > 50)
      throw new ConflictException("原检查异常依据不可核对");
    for (const [exceptionIndex, value] of inspection.exceptions.entries()) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConflictException("原检查异常格式不可核对");
      const entry = value as { allocationId?: unknown; incidentAt?: unknown };
      const allocationId = entry.allocationId == null ? null : id.parse(entry.allocationId);
      const incidentAt = entry.incidentAt == null ? null : insuranceTime.parse(entry.incidentAt);
      incidents.push({ inspectionId: inspection.id, exceptionIndex, allocationId, incidentAt,
        discoveredAt: inspection.createdAt.toISOString() });
    }
  }
  const version = hash([scope, { ...order, startAt: order.startAt.toISOString(), endAt: order.endAt.toISOString(),
    effectiveEndAt: order.effectiveEndAt?.toISOString(), carrierRentalDueAt: order.carrierRentalDueAt?.toISOString(),
    updatedAt: order.updatedAt.toISOString() }, lines, allocations,
    inspections.map(item => ({ ...item, createdAt: item.createdAt.toISOString() }))]);
  return insuranceOrderSource.parse({ ...scope, orderNo: order.orderNo, orderVersion: order.updatedAt.toISOString(),
    sourceVersion: version, currency: order.currency, categoryCode: order.categoryCode,
    customerId: order.customerId, customerType: order.customerType,
    locationIds: [...new Set([order.fulfillmentLocationId, order.returnLocationId].filter((value): value is string => !!value))],
    startAt: order.startAt.toISOString(), endAt: (order.carrierRentalDueAt ?? order.effectiveEndAt ?? order.endAt).toISOString(),
    status: order.status, subjects: [...subjects, ...assigned],
    subjectStates: [...lines.map(line => ({ kind: "order_line", id: line.id, status: order.status })),
      ...allocations.map(allocation => ({ kind: "allocation", id: allocation.id, status: allocation.status }))], incidents });
}
