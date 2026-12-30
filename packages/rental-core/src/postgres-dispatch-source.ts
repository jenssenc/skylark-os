/** 三种运输原件的当前授权读取。只将必要的分配项与原时窗提交排程，联系方式和原文件保留在原单。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { returnBatchKey } from "./postgres-asset-possession";
import { bufferedRentalPeriod } from "./occupancy";
import { requestFingerprint } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { assertAssetTransferAuthority } from "./postgres-asset-transfers";
import { decodeAssetTransfer, transferEvidence, verifyTransferReceipts, type AssetTransferRow } from "./postgres-asset-transfer-read";
import { shipmentBillingStage } from "./carrier-shipment";
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES, RENTAL_SERVICE_EXECUTION_STATUSES, type RentalRuleConfig } from "./contracts";
import { extensionRequestKey, occurrenceIdOf, serviceReservationKey } from "./service-occurrence";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchItem, DispatchLocal, DispatchOrigin, DispatchSource } from "./transport-dispatch";

const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const buffers = z.object({ fulfillment: z.object({ pickupBufferMinutes: z.number().int().nonnegative().optional(),
  returnBufferMinutes: z.number().int().nonnegative().optional() }).optional() });
const occurrenceSource = z.discriminatedUnion("origin", [
  z.object({ origin: z.literal("order") }),
  z.object({ origin: z.literal("extension"), extensionId: id }),
  z.object({ origin: z.literal("exchange"), exchangeId: id })
]);
const service = z.object({ occurrenceId: z.string().min(1), serviceId: id, workspaceId: id, serviceName: z.string().min(1),
  serviceType: z.literal("delivery"), serviceVersion: z.string().min(1), scheduledStartAt: instant, scheduledEndAt: instant,
  serviceLocationId: id, quantity: z.number().int().positive(), capacityQuantity: z.number().int().nonnegative(),
  requiresCapacity: z.boolean(), reservationKey: z.string().optional(), executionStatus: z.enum(RENTAL_SERVICE_EXECUTION_STATUSES).default("not_started"),
  actualStartAt: instant.optional(), actualEndAt: instant.optional(), executedQuantity: z.number().int().nonnegative().default(0) });
const address = z.object({ province: z.string().trim().min(1), city: z.string().trim().min(1), district: z.string().optional(),
  detail: z.string().trim().min(1), recipient: z.string().trim().min(1), phone: z.string().trim().min(1) });
const serviceTerms = service.omit({ executionStatus: true, executedQuantity: true, actualStartAt: true, actualEndAt: true });

/** 交付本身会改变原单状态、预占和服务进度。单独核对交接时的原约定，避免拿改变后的状态反推派单。 */
export function dispatchAppointment(source: DispatchLocal, mode: string, pickup: string, returned: string | null | undefined,
  endpoint: string, destination: unknown, occurrence: unknown) {
  const item = source.occurrenceId === null ? undefined : serviceTerms.safeParse(occurrence).data;
  if (!Number.isFinite(Date.parse(endpoint)) || !address.safeParse(destination).success
    || source.occurrenceId !== null && item?.occurrenceId !== source.occurrenceId) return;
  return requestFingerprint({ source, mode, pickup, returned: returned ?? pickup, endpoint: Date.parse(endpoint), destination, item });
}
export const dispatchMetadata = z.object({ reservationId: id.optional(), locationId: id.optional(),
  pickupReceipt: allocationPickupReceiptSchema.optional(), exchangeId: id.optional(),
  returnReceipt: z.object({ batchId: returnBatchKey, sourceAllocationId: id, orderLineId: id,
    returnedAt: instant, quantity: z.number().int().positive() }).optional() });
const notVisible = () => new NotFoundException("当前范围未找到运输原件");

export async function dispatchOrders(tx: DispatchTx, actor: DispatchActor, orderIds: readonly string[]) {
  if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("调度须具备原订单查看权限");
  const { tenantId, workspaceId } = actor;
  const ids = [...new Set(orderIds)];
  const rows = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids }, AND: [actor.orderWhere] },
    select: { id: true, createdAt: true, status: true, categoryCode: true, fulfillmentMode: true, fulfillmentLocationId: true, returnLocationId: true,
      fulfillmentLocationName: true, returnLocationName: true,
      startAt: true, effectiveEndAt: true, endAt: true, ruleSnapshot: true, serviceSnapshots: true, deliveryAddressSnapshot: true,
      allocations: { orderBy: { id: "asc" }, select: { id: true, status: true, orderLineId: true, itemGroupId: true,
        quantity: true, assetId: true, metadata: true,
        asset: { select: { tenantId: true, workspaceId: true, itemGroupId: true, locationId: true, status: true } } } },
      reservations: { where: { tenantId, workspaceId }, orderBy: { id: "asc" }, select: { id: true, status: true, quantity: true,
        releasedQuantity: true, itemGroupId: true, locationId: true, orderLineId: true,
        itemGroup: { select: { tenantId: true, workspaceId: true, inventoryMode: true } } } },
      lines: { select: { id: true }, orderBy: { id: "asc" } },
      idempotencyRecords: { where: { tenantId, workspaceId, action: "rental.order.create", status: "succeeded" },
        select: { idempotencyKey: true, response: true } },
      stockDispositions: { where: { tenantId, workspaceId }, select: { id: true, dedupeKey: true, returnBatchKey: true,
        itemGroupId: true, assetId: true, quantity: true, locationId: true, receivedAt: true, inspectionId: true } },
      serviceReservations: { where: { tenantId, workspaceId }, select: { id: true, idempotencyKey: true, status: true, quantity: true,
        confirmedAt: true, expiresAt: true, usedAt: true, releasedAt: true,
        serviceId: true, capacity: { select: { id: true, tenantId: true, workspaceId: true, serviceId: true, status: true,
          locationId: true, windowStart: true, windowEnd: true, usedQuantity: true, reservedQuantity: true, totalCapacity: true } } } }
    } });
  if (rows.length !== ids.length) throw notVisible();
  for (const row of rows) {
    actor.site(row.fulfillmentLocationId);
    if (row.returnLocationId) actor.site(row.returnLocationId);
    if (row.reservations.some(({ itemGroup }) => itemGroup.tenantId !== tenantId || itemGroup.workspaceId !== workspaceId)
      || row.allocations.some(({ asset }) => asset && (asset.tenantId !== tenantId || asset.workspaceId !== workspaceId))) throw notVisible();
  }
  return new Map(rows.map(row => [row.id, row]));
}
export type DispatchOrder = Awaited<ReturnType<typeof dispatchOrders>> extends Map<string, infer T> ? T : never;

export function dispatchPeriod(order: Pick<DispatchOrder, "startAt" | "endAt" | "effectiveEndAt" | "ruleSnapshot">) {
  const rule = buffers.safeParse(order.ruleSnapshot).data;
  const end = order.effectiveEndAt ?? order.endAt;
  if (!rule || !(end > order.startAt)) return;
  try {
    return bufferedRentalPeriod(order.startAt.toISOString(), end.toISOString(), rule as RentalRuleConfig);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

function serviceBasis(actor: DispatchActor, order: DispatchOrder, source: DispatchLocal, gaps: string[]) {
  const rows = order.serviceSnapshots ?? [];
  if (!Array.isArray(rows)) throw new ConflictException("原服务发生项缺少可核清单");
  const options = new Map<string, z.infer<typeof service>>();
  const keys = new Set<string>();
  const issued = order.idempotencyRecords.length === 1 ? order.idempotencyRecords[0] : undefined;
  const orderKey = issued && z.object({ orderId: z.literal(order.id) }).safeParse(issued.response).success
    ? issued.idempotencyKey : undefined;
  // 编号从每一批原服务的零号开始，非配送与已取消项也占原序号。续租、换货各用自己的请求键。
  const counters = new Map<string, number>();
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.serviceType !== "string") {
      gaps.push("原服务发生项缺少有效类型"); continue;
    }
    const basis = occurrenceSource.safeParse(value).data;
    const owner = basis?.origin === "extension" ? basis.extensionId : basis?.origin === "exchange" ? basis.exchangeId : order.id;
    const batch = JSON.stringify([basis?.origin, owner]);
    const index = counters.get(batch) ?? 0;
    counters.set(batch, index + 1);
    if (value.serviceType !== "delivery" || value.executionStatus === "cancelled") continue;
    const item = service.safeParse(value).data;
    if (!item || !basis || item.workspaceId !== actor.workspaceId || options.has(item.occurrenceId)
      || item.occurrenceId !== occurrenceIdOf(basis.origin, owner, item.serviceId, index)
      || Date.parse(item.scheduledStartAt) >= Date.parse(item.scheduledEndAt)) {
      gaps.push("原配送服务编号、时间窗或经营空间待核"); continue;
    }
    actor.site(item.serviceLocationId);
    const requestKey = basis.origin === "extension" ? extensionRequestKey(owner) : basis.origin === "exchange" ? `exchange:${owner}` : orderKey;
    if (item.requiresCapacity ? !requestKey || item.reservationKey !== serviceReservationKey(requestKey, item) || keys.has(item.reservationKey)
      : item.reservationKey !== undefined) gaps.push("原配送服务与容量收据未能逐项对应");
    if (item.reservationKey) keys.add(item.reservationKey);
    options.set(item.occurrenceId, item);
  }
  const chosen = source.occurrenceId === null ? undefined : options.get(source.occurrenceId);
  // 已经办结的送货服务只留作原件。回收若没有独立的待履约服务，仍以原订单的归还约定为准。
  const requiresSelection = [...options.values()].some(item => item.executionStatus !== "completed" || source.direction === "outbound"
    || item.executedQuantity !== item.quantity || !item.actualEndAt);
  if (!chosen && (requiresSelection || source.occurrenceId !== null)) gaps.push("须指定原单当前有效的配送发生项");
  if (chosen && (!["not_started", "in_progress"].includes(chosen.executionStatus) || chosen.executedQuantity >= chosen.quantity
    || chosen.actualEndAt || (chosen.executionStatus === "in_progress") !== !!chosen.actualStartAt
    || chosen.executionStatus === "not_started" && chosen.executedQuantity > 0))
    gaps.push("配送发生项已结束或状态待核");
  const receipts = chosen?.requiresCapacity ? order.serviceReservations.filter(row => row.idempotencyKey === chosen.reservationKey) : [];
  const reservation = receipts.length === 1 ? receipts[0] : undefined;
  if (chosen?.requiresCapacity) {
    const capacity = reservation && reservation.capacity;
    if (!reservation || !capacity || reservation.status !== "confirmed" || reservation.serviceId !== chosen.serviceId
      || !reservation.confirmedAt || reservation.expiresAt || reservation.releasedAt || reservation.usedAt
      || reservation.quantity !== chosen.quantity || reservation.quantity !== chosen.capacityQuantity
      || capacity.tenantId !== actor.tenantId || capacity.workspaceId !== actor.workspaceId || capacity.serviceId !== chosen.serviceId
      || capacity.status !== "enabled" || capacity.locationId !== chosen.serviceLocationId
      || capacity.windowStart.getTime() > Date.parse(chosen.scheduledStartAt) || capacity.windowEnd.getTime() < Date.parse(chosen.scheduledEndAt)
      || capacity.reservedQuantity < 0 || capacity.usedQuantity < reservation.quantity
      || capacity.reservedQuantity + capacity.usedQuantity > capacity.totalCapacity) gaps.push("原配送服务容量未确认、已变更或不覆盖本次时段");
  }
  const occurrences = [...options.values()].map(item => ({ occurrenceId: item.occurrenceId, serviceId: item.serviceId,
    name: item.serviceName, quantity: item.quantity, executionStatus: item.executionStatus,
    startAt: item.scheduledStartAt, endAt: item.scheduledEndAt, locationId: item.serviceLocationId }));
  return { occurrences, chosen, reservation };
}

/** 分次归还把已收份额拆成新分配，原行保留剩余量。只累计同一领取原件且有独立实收的拆行。 */
function splitReceipts(order: DispatchOrder) {
  const stock = new Map(order.stockDispositions.map(row => [row.dedupeKey, row]));
  const portions = new Map<string, { pickup: z.infer<typeof allocationPickupReceiptSchema>; reservationId: string;
    itemGroupId: string; quantity: number; receipts: string[] }>();
  const invalid = new Set<string>();
  for (const row of order.allocations) {
    if (row.status !== "returned" || row.assetId) continue;
    const meta = dispatchMetadata.safeParse(row.metadata).data;
    const pickup = meta?.pickupReceipt, returned = meta?.returnReceipt;
    if (!pickup || pickup.sourceAllocationId === row.id) continue;
    const sourceId = pickup.sourceAllocationId;
    const received = returned && meta.reservationId && stock.get(`${returned.batchId}:${meta.reservationId}:${row.id}`);
    if (!returned || !received || !row.itemGroupId || !meta.reservationId || !Number.isSafeInteger(row.quantity) || row.quantity < 1
      || returned.sourceAllocationId !== sourceId || returned.orderLineId !== row.orderLineId || returned.quantity !== row.quantity
      || returned.batchId !== received.returnBatchKey || received.quantity !== row.quantity || received.assetId
      || received.locationId !== (order.returnLocationId ?? order.fulfillmentLocationId) || received.itemGroupId !== row.itemGroupId
      || Date.parse(returned.returnedAt) < Date.parse(pickup.pickedUpAt) || received.receivedAt.getTime() < Date.parse(returned.returnedAt)) {
      invalid.add(sourceId);
      continue;
    }
    const previous = portions.get(sourceId) ?? { pickup, reservationId: meta.reservationId,
      itemGroupId: row.itemGroupId, quantity: 0, receipts: [] };
    if (!isDeepStrictEqual(previous.pickup, pickup) || previous.reservationId !== meta.reservationId
      || previous.itemGroupId !== row.itemGroupId || pickup.orderLineId !== row.orderLineId) invalid.add(sourceId);
    previous.quantity += row.quantity;
    previous.receipts.push(received.id);
    portions.set(sourceId, previous);
  }
  return { portions, invalid };
}

function allocatedGoods(order: DispatchOrder, outbound: boolean, gaps: string[]) {
  const items: DispatchItem[] = [], assets = new Set<string>(), lines = new Set(order.lines.map(line => line.id));
  const split = outbound ? undefined : splitReceipts(order);
  const receivedIds: string[] = [];
  const reservations = new Map(order.reservations.filter(r => r.status === (outbound ? "CONFIRMED" : "FULFILLED"))
    .map(r => [r.id, { ...r, left: r.quantity - r.releasedQuantity }]));
  // 原整单配货有些行没有 metadata，仅在同一原行与型号精确命中一份预占时按旧口径回读。
  const unique = new Map<string, string | null>();
  for (const row of reservations.values()) {
    if (row.quantity < 1 || row.releasedQuantity < 0 || row.left < 0 || !lines.has(row.orderLineId)) gaps.push("原预占数量或订单行待核");
    const key = JSON.stringify([row.orderLineId, row.itemGroupId]);
    unique.set(key, unique.has(key) ? null : row.id);
  }
  for (const row of order.allocations) {
    if (row.status === "returned" || row.status === "released" || !outbound && row.status === "consumed") continue;
    const meta = dispatchMetadata.safeParse(row.metadata ?? {}).data;
    const groupId = row.itemGroupId ?? row.asset?.itemGroupId;
    const key = meta?.reservationId ?? unique.get(JSON.stringify([row.orderLineId, groupId]));
    const held = key && reservations.get(key);
    if (!meta || !held || !lines.has(row.orderLineId) || held.orderLineId !== row.orderLineId || held.itemGroupId !== groupId
      || (held.itemGroup.inventoryMode === "SERIALIZED") !== !!row.assetId
      || row.assetId && (row.asset?.itemGroupId !== groupId || row.asset?.locationId !== held.locationId)
      || held.locationId !== order.fulfillmentLocationId || meta.locationId && meta.locationId !== held.locationId
      || meta.returnReceipt || row.quantity < 1 || row.quantity > held.left || row.assetId && (row.quantity !== 1 || assets.has(row.assetId))) {
      gaps.push("已配实物与原预占的数量、型号或地点不符"); continue;
    }
    const receipt = meta.pickupReceipt;
    if (outbound) {
      if (!["locked", "allocated"].includes(row.status) || receipt) gaps.push("原配货尚未锁定");
      if (row.asset && !["RESERVED", "AVAILABLE"].includes(row.asset.status)) gaps.push("已配单件当前不可装载，请核对原实物状态");
    } else {
      const portion = split?.portions.get(row.id);
      if (!(row.status === "picked_up" || row.status === "locked" && meta.exchangeId) || !receipt
        || receipt.sourceAllocationId !== row.id || receipt.orderLineId !== row.orderLineId
        || Date.parse(receipt.pickedUpAt) < order.createdAt.getTime() || Date.parse(receipt.recordedAt) > Date.now()
        || (meta.exchangeId ? receipt.basis !== "exchange" || receipt.batchId !== meta.exchangeId
          : receipt.basis !== "direct_handover" && receipt.basis !== "inspection")) {
        gaps.push("回收缺少原领取或换入凭据");
      } else if (split?.invalid.has(row.id) || receipt.quantity !== row.quantity + (portion?.quantity ?? 0)
        || portion && (row.assetId || portion.reservationId !== held.id || portion.itemGroupId !== held.itemGroupId
          || !isDeepStrictEqual(portion.pickup, receipt))) {
        gaps.push("分批实收与原领取、尚待回收的数量或来源不符");
      } else if (portion) receivedIds.push(...portion.receipts);
    }
    held.left -= row.quantity;
    if (row.assetId) assets.add(row.assetId);
    items.push({ allocationId: row.id, orderLineId: row.orderLineId, itemGroupId: held.itemGroupId, assetId: row.assetId, quantity: row.quantity });
  }
  if (!items.length || [...reservations.values()].some(row => row.left !== 0)) gaps.push("原配货或仍在客户处的数量待核");
  return { items, receivedIds };
}

export function localDispatchOrigin(actor: DispatchActor, order: DispatchOrder, source: DispatchLocal) {
  if (source.orderId !== order.id || !["delivery", "onsite_delivery"].includes(order.fulfillmentMode)) throw notVisible();
  const gaps: string[] = [], outbound = source.direction === "outbound";
  const place = outbound ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId;
  const endpoint = (outbound ? order.startAt : order.effectiveEndAt ?? order.endAt).toISOString();
  if (order.status !== (outbound ? "READY_FOR_PICKUP" : "RENTING")) gaps.push(outbound ? "原订单尚不可装载" : "原订单当前不可上门回收");
  const { occurrences, chosen, reservation } = serviceBasis(actor, order, source, gaps);
  if (chosen && chosen.serviceLocationId !== place) gaps.push("服务发生项地点与原交接地点不符");
  const destination = address.safeParse(order.deliveryAddressSnapshot).data;
  if (!destination) gaps.push("原配送目的地及联系人待核");
  const { items, receivedIds } = allocatedGoods(order, outbound, gaps);
  const period = dispatchPeriod(order);
  if (outbound && !period) gaps.push("原订单占用时段或周转缓冲待核");
  // 原履约方式只有约定时点时保留单点。不得把整段租期当成任意可送达时段。
  const windowStart = chosen?.scheduledStartAt ?? endpoint, windowEnd = chosen?.scheduledEndAt ?? endpoint;
  const sourceHash = requestFingerprint({ tenantId: actor.tenantId, workspaceId: actor.workspaceId, source, place, endpoint,
    mode: order.fulfillmentMode, category: order.categoryCode, address: order.deliveryAddressSnapshot, service: chosen ?? null,
    reservationId: reservation?.id, capacityId: reservation?.capacity.id, period, items, receivedIds, reservations: order.reservations,
    fulfillmentLocationId: order.fulfillmentLocationId, returnLocationId: order.returnLocationId ?? order.fulfillmentLocationId,
    allocations: order.allocations.map(({ asset: _currentAsset, ...allocation }) => allocation), status: order.status });
  const origin: DispatchOrigin = { source, sourceHash, status: order.status.toLowerCase(), windowStart, windowEnd,
    local: { locationId: place, mode: order.fulfillmentMode, categoryCode: order.categoryCode, appointmentAt: endpoint,
      hasDestination: !!destination },
    locationIds: [...new Set([order.fulfillmentLocationId, order.returnLocationId ?? order.fulfillmentLocationId])],
    items, occurrences, events: [], gaps: [...new Set(gaps)] };
  const appointmentHash = dispatchAppointment(source, order.fulfillmentMode, order.fulfillmentLocationId, order.returnLocationId,
    endpoint, order.deliveryAddressSnapshot, chosen);
  return { origin, destination, place, reservation, period, appointmentHash };
}

export async function readDispatchOrigin(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, source: DispatchSource): Promise<DispatchOrigin> {
  const { tenantId, workspaceId } = actor;
  if (source.kind === "transfer") {
    assertAssetTransferAuthority(getRentalHumanRequestIdentity(), tenantId, workspaceId, "read");
    const visibility = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
    const asset = await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId, id: source.assetId,
      AND: [await visibility.assetWhere(source.assetId)] }, select: { id: true } });
    if (!asset) throw notVisible();
    const [row] = await tx.$queryRaw<AssetTransferRow[]>(sql`SELECT t.*, ${transferEvidence} AS linked FROM rental_asset_transfers t
      WHERE t."tenantId"=${tenantId} AND t."workspaceId"=${workspaceId} AND t."assetId"=${asset.id} AND t.id=${source.transferId}`);
    if (!row) throw notVisible();
    const transfer = decodeAssetTransfer(row);
    actor.site(transfer.fromLocationId); actor.site(transfer.toLocationId);
    if (!row.linked) throw new ConflictException("调拨发运或到达的原交接依据不完整");
    const receipts = await verifyTransferReceipts(tx, tenantId, workspaceId, [transfer]);
    const events = receipts.sort((a, b) => a.revision - b.revision).map(({ id, revision }) => ({ id,
      type: revision === 1 ? "dispatch" : transfer.status === "received" ? "receive" : "return_to_source",
      occurredAt: revision === 1 ? transfer.dispatchedAt : transfer.endedAt!, verified: true }));
    const { assetId, itemGroupId, fromLocationId, toLocationId, revision } = transfer;
    return { source, sourceHash: requestFingerprint([transfer, events]), locationIds: [fromLocationId, toLocationId],
      transfer: { assetId, itemGroupId, fromLocationId, toLocationId, revision },
      status: transfer.status, windowStart: transfer.dispatchedAt, windowEnd: transfer.plannedArrivalAt ?? null,
      items: [], occurrences: [], events, gaps: [] };
  }
  if (source.kind === "local") {
    const orders = await dispatchOrders(tx, actor, [source.orderId]);
    return localDispatchOrigin(actor, orders.get(source.orderId)!, source).origin;
  }
  if (!actor.allowed("rental-os:order:view")) throw notVisible();
  const order = await tx.rentalOrder.findFirst({ where: { id: source.orderId, tenantId, workspaceId, fulfillmentMode: "carrier_shipping",
    AND: [actor.orderWhere] }, select: { status: true, fulfillmentLocationId: true, returnLocationId: true, actualRentalStartAt: true,
      carrierShipmentEvents: { where: { tenantId, workspaceId }, orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
        select: { id: true, orderId: true, type: true, occurredAt: true, evidenceFileAssetIds: true, trackingNumber: true, carrierName: true } } } });
  if (!order) throw notVisible();
  const locationIds = [...new Set([order.fulfillmentLocationId, order.returnLocationId ?? order.fulfillmentLocationId])];
  locationIds.forEach(actor.site);
  const rows = order.carrierShipmentEvents.map(row => ({ ...row, hasEvidence: !!row.trackingNumber.trim() && !!row.carrierName.trim()
    && z.array(id).min(1).max(50).safeParse(row.evidenceFileAssetIds).success }));
  const stage = shipmentBillingStage(rows, order.actualRentalStartAt?.toISOString());
  const parcels: NonNullable<DispatchOrigin["carrier"]>["parcels"] = [];
  for (const row of rows) {
    const direction = row.type === "customer_handoff" || row.type === "warehouse_received" ? "collection" : "outbound";
    const parcel = parcels.find(item => item.direction === direction && item.trackingNumber === row.trackingNumber
      && item.carrierName === row.carrierName);
    if (parcel) parcel.eventIds.push(row.id);
    else parcels.push({ direction, trackingNumber: row.trackingNumber, carrierName: row.carrierName, eventIds: [row.id] });
  }
  const verified = !!stage && new Set(parcels.map(item => item.direction)).size === parcels.length
    && rows.length <= RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.length && rows.every(row => row.hasEvidence
    && RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.some(type => type === row.type) && row.occurredAt.getTime() <= Date.now());
  return { source, sourceHash: requestFingerprint({ tenantId, workspaceId, source, locationIds, orderStatus: order.status,
    actualStart: order.actualRentalStartAt?.toISOString(),
    rows: rows.map(row => ({ ...row, occurredAt: row.occurredAt.toISOString() })) }), locationIds,
    carrier: { orderStatus: order.status.toLowerCase(), parcels },
    status: verified ? stage! : "unknown", windowStart: null, windowEnd: null, occurrences: [], items: [],
    events: rows.map(row => ({ id: row.id, type: row.type, occurredAt: row.occurredAt.toISOString(), verified })),
    gaps: verified ? [] : ["原承运单、里程碑或凭证不完整，请核对原单"] };
}
