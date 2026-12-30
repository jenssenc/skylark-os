/** 人工排程的试算与正式派单共用一次裁定。正式写入在串行化事务中重读人车和原单，
 * 已出发路线不能靠预计回仓释放，运输排班也不代替订单库存、服务容量或实收。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { ACTIVE_ASSIGNMENTS } from "./allocation-policy";
import { assetControlPeriod } from "./asset-control-policy";
import { matchesRentalCategoryCode } from "./category-identity";
import { evaluateDeliveryServiceArea } from "./client-delivery-service-area";
import { readAssetControls } from "./postgres-asset-control-read";
import { readAssetTransfers } from "./postgres-asset-transfer-read";
import { dispatchCalendar } from "./postgres-dispatch-calendar";
import { checkDispatchInventory, type DispatchCargo } from "./postgres-dispatch-inventory";
import { isLocalDelivery, readDispatchLoads } from "./postgres-dispatch-occupancy";
import { dispatchOrders, dispatchPeriod, localDispatchOrigin } from "./postgres-dispatch-source";
import { dispatchClock, dispatchResourceVersion, readDispatchRoute, routeConflict, type StoredRoute } from "./postgres-dispatch-storage";
import { readRentalFulfillmentAdmission } from "./postgres-fulfillment-admission";
import { requestFingerprint } from "./postgres-idempotency";
import { readWaitlistAssetHolds } from "./postgres-waitlist-matching";
import { checkDriver, type DispatchActor, type DispatchServices, type DispatchTx } from "./transport-dispatch-access";
import { dispatchLoad, requireDispatchGoods } from "./transport-dispatch-load";
import type { DispatchAssessment, DispatchAssignment, DispatchCancellation, DispatchDecision, DispatchPlan, DispatchPreview } from "./transport-dispatch";

/** 同一租户下同一人员或同一运力即使跨空间也不能重叠，只给出冲突类型。
 * 排程按半开区间；已经出发且超时、或中途异常的在途任务，必须等到真实交接。 */
async function checkOccupancy(tx: DispatchTx, actor: DispatchActor, plan: DispatchPlan, end: string, departing: boolean) {
  const { tenantId, workspaceId } = actor;
  const [conflict] = await tx.$queryRaw<{ driver: boolean; capacity: boolean }[]>(sql`
    SELECT "driverId"=${plan.driverId} AS driver,"capacityId"=${plan.capacityId} AS capacity
    FROM rental_dispatch_routes
    WHERE "tenantId"=${tenantId} AND "isCurrent" AND ("workspaceId"<>${workspaceId} OR "routeId"<>${plan.routeId})
      AND state NOT IN ('cancelled','completed','declined') AND ("driverId"=${plan.driverId} OR "capacityId"=${plan.capacityId})
      AND ("startsAt"<${new Date(end)} AND "endsAt">${new Date(plan.startsAt)} OR state='incident'
        OR state IN ('en_route','in_review','returning') AND (${departing} OR "endsAt"<=clock_timestamp())) LIMIT 1`);
  if (conflict) throw new ConflictException(conflict.driver ? "人员在该时段已有任务或尚未回仓" : "运力在该时段已占用或尚未回仓");

  // 同一交接只准有一份有效排程。分批收回后才按原单剩余实物继续安排；
  // 指定的服务发生项也不能再被相反方向复用。
  const sources = plan.stops.map(({ source }) => sql`(${source.orderId}::text,${source.direction}::text,${source.occurrenceId}::text)`);
  const busy = await tx.$queryRaw<{ stop: number }[]>(sql`
    SELECT s.stop FROM (VALUES ${join(sources)}) AS wanted(id,direction,occurrence)
    JOIN rental_dispatch_stops s ON s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderId"=wanted.id
    JOIN rental_dispatch_routes r ON r."tenantId"=s."tenantId" AND r."workspaceId"=s."workspaceId" AND r."routeId"=s."routeId"
      AND r."planRevision"=s."planRevision" AND r."isCurrent"
    JOIN rental_dispatch_routes p ON p."tenantId"=s."tenantId" AND p."workspaceId"=s."workspaceId" AND p."routeId"=s."routeId"
      AND p.revision=s."planRevision"
    WHERE r."routeId"<>${plan.routeId} AND r.state NOT IN ('cancelled','declined')
      AND (s.direction=wanted.direction AND r.state<>'completed'
        OR wanted.occurrence IS NOT NULL AND (p.body#>'{command,plan,stops}')->(s.stop-1)#>>'{source,occurrenceId}'=wanted.occurrence)
    LIMIT 1`);
  if (busy.length) throw new ConflictException("本次原交接或服务发生项已有调度任务，请沿原任务核对");
}

type LoadingPeriod = { orderId: string; start: number; end: number };

async function checkAssets(tx: DispatchTx, actor: DispatchActor, loading: Map<string, LoadingPeriod>) {
  if (!loading.size) return;
  const { tenantId, workspaceId } = actor, ids = [...loading.keys()];
  const now = new Date(await dispatchClock(tx));
  if ((await readWaitlistAssetHolds(tx, tenantId, workspaceId, ids, now)).length)
    throw new ConflictException("送出实物仍有未解除的原工单或归还处置");
  const controls = await readAssetControls(tx, tenantId, workspaceId, ids, true);
  if (controls.some(row => {
    const period = assetControlPeriod(row);
    return period && Date.parse(period.startAt) < loading.get(row.assetId)!.end;
  })) throw new ConflictException("送出实物存在管控，请回原订单核对");
  if ((await readAssetTransfers(tx, tenantId, workspaceId, ids, true)).length)
    throw new ConflictException("送出实物仍在调拨途中，请回原订单核对");
  // 配货时核的是原租期。实际装车可能更早，同一单件的前单周转也须覆盖。
  const assigned = await tx.rentalAllocation.findMany({
    where: { assetId: { in: ids }, status: { in: ACTIVE_ASSIGNMENTS }, order: { tenantId, workspaceId } },
    select: { assetId: true, orderId: true, status: true,
      order: { select: { startAt: true, effectiveEndAt: true, endAt: true, ruleSnapshot: true, fulfillmentMode: true } } }
  });
  const otherLoads = await readDispatchLoads(tx, tenantId, workspaceId, assigned.flatMap(row =>
    row.assetId && loading.get(row.assetId)?.orderId !== row.orderId && isLocalDelivery(row.order.fulfillmentMode) ? [row.orderId] : []));
  for (const row of assigned) {
    const own = row.assetId && loading.get(row.assetId);
    if (!own || row.orderId === own.orderId) continue;
    const other = dispatchPeriod(row.order);
    const load = otherLoads.get(row.orderId);
    if (other && load && load.startAt < other.startAt) other.startAt = load.startAt;
    if (!other || row.status === "picked_up" || load?.departed || Date.parse(other.startAt) < own.end && Date.parse(other.endAt) > own.start)
      throw new ConflictException("实际装车至归还周转期间与其他单件分配冲突或缺少已归还依据");
  }
}

/** 原配货与容量仍由订单域写入。确认时以固定顺序锁住所选原单和服务依据，避免到提交前被撤回。 */
export async function holdDispatchSources(tx: DispatchTx, actor: DispatchActor, orderIds: string[], receiptIds: string[]) {
  const { tenantId, workspaceId } = actor;
  const orders = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_orders
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id IN (${join(orderIds)}) ORDER BY id FOR SHARE`);
  if (orders.length !== orderIds.length) throw routeConflict();
  if (!receiptIds.length) return;
  const receipts = await tx.$queryRaw<{ id: string }[]>(sql`SELECT r.id FROM rental_service_reservations r
    JOIN rental_service_capacities c ON c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId" AND c.id=r."capacityId"
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.id IN (${join(receiptIds)})
    ORDER BY c.id,r.id FOR SHARE OF r,c`);
  if (receipts.length !== receiptIds.length) throw routeConflict();
}

export async function assessDispatch(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: DispatchAssessment | DispatchAssignment, executing?: StoredRoute) {
  const { plan, expectedRevision } = input;
  const { tenantId, workspaceId } = actor;
  actor.site(plan.locationId);
  const current = executing ?? await readDispatchRoute(tx, actor, plan.routeId);
  if ((current?.revision ?? 0) !== expectedRevision || expectedRevision >= 2147483647
    || current && (current.plan.locationId !== plan.locationId || !["assigned", "accepted", "declined"].includes(current.state)))
    throw routeConflict();
  const driver = await dispatchResourceVersion(tx, actor, { kind: "driver", id: plan.driverId });
  const capacity = await dispatchResourceVersion(tx, actor, { kind: "capacity", id: plan.capacityId });
  if (driver?.resource.kind !== "driver" || driver.revision !== plan.driverRevision
    || capacity?.resource.kind !== "capacity" || capacity.revision !== plan.capacityRevision) throw routeConflict();
  const { visits, ...journey } = dispatchLoad(plan, driver.resource, capacity.resource);
  const orderIds = plan.stops.map(item => item.source.orderId);
  const orders = await dispatchOrders(tx, actor, orderIds);
  const { definition, categoryVersionId, adoptionRevision } = await services.foundation.categories.forWorkspace(tenantId, workspaceId, tx);
  const category = definition.code;
  if (![driver.resource, capacity.resource].every(resource => resource.categories.some(code => matchesRentalCategoryCode(code, category))))
    throw new ConflictException("人员或运力未核定本次货类");
  const calendar = await dispatchCalendar(tx, actor, category, visits);
  const sites = new Set([plan.locationId]);
  const capabilities = new Set<"return" | "delivery">();
  const outbound = new Map<string, LoadingPeriod>();
  const cargo = new Map<string, DispatchCargo>();
  const manifest: NonNullable<DispatchPreview["manifest"]> = [];
  const receipts: string[] = [];
  const claimed = new Map<string, number>();
  for (const [index, stop] of plan.stops.entries()) {
    const order = orders.get(stop.source.orderId)!;
    const { origin, destination, place, reservation, period, appointmentHash } = localDispatchOrigin(actor, order, stop.source);
    if (origin.gaps.length) throw new ConflictException(`第${index + 1}站：${origin.gaps[0]}`);
    if (origin.sourceHash !== stop.sourceHash || place !== plan.locationId || !destination || !appointmentHash
      || !matchesRentalCategoryCode(order.categoryCode, category) || !calendar.fulfillment.enabledModes.includes(order.fulfillmentMode))
      throw new ConflictException(`第${index + 1}站原单、地点或履约方式已变化，请重查来源`);
    const send = stop.source.direction === "outbound";
    requireDispatchGoods(stop.goods, origin.items, send);
    if (reservation) {
      const { capacity, quantity } = reservation;
      const total = (claimed.get(capacity.id) ?? 0) + quantity;
      if (total > capacity.usedQuantity) throw new ConflictException("本路线的原配送服务合计超过已确认容量");
      claimed.set(capacity.id, total);
      receipts.push(reservation.id);
    }
    capabilities.add(send ? "delivery" : "return");
    origin.locationIds.forEach(id => sites.add(id));
    const visit = visits[index + 1];
    if (!origin.windowStart || !origin.windowEnd || visit.from < Date.parse(origin.windowStart)
      || (stop.source.occurrenceId ? visit.to > Date.parse(origin.windowEnd) : visit.from !== Date.parse(origin.windowEnd)))
      throw new ConflictException(`第${index + 1}站与原预约时点或配送服务时段不符`);
    const items = new Map(origin.items.map(item => [item.allocationId, item]));
    manifest.push({ orderId: order.id, orderStatus: origin.status, appointmentHash, windowStart: origin.windowStart, windowEnd: origin.windowEnd,
      items: stop.goods.map(({ allocationId, quantity }) => {
        const original = items.get(allocationId)!;
        return { ...original, quantity, sourceQuantity: original.quantity };
      }) });
    if (!evaluateDeliveryServiceArea(calendar.fulfillment.deliveryServiceArea, destination).allowed
      || ![driver.resource, capacity.resource].every(resource => evaluateDeliveryServiceArea({ mode: "allowlist", areas: resource.areas }, destination).allowed))
      throw new ConflictException(`第${index + 1}站超出门店、人员或运力服务区域`);
    if (!send) continue;
    if (!period) throw new ConflictException("缺少本次送出实物的原占用时段");
    const start = Math.min(Date.parse(plan.startsAt), Date.parse(period.startAt));
    const end = Math.max(visit.to, Date.parse(period.endAt));
    cargo.set(order.id, { order, items: origin.items, period: { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() } });
    for (const item of origin.items) {
      if (!item.assetId) continue;
      if (outbound.has(item.assetId)) throw new ConflictException("同一实物在多个订单重复装载");
      outbound.set(item.assetId, { orderId: order.id, start, end });
    }
  }
  await checkDriver(tx, actor, services, plan.driverId, sites, orderIds);
  await readRentalFulfillmentAdmission(tx, tenantId, workspaceId, [...capabilities].map(capability => ({ locationId: plan.locationId, capability })));
  const writing = !!executing || "action" in input;
  if (writing) await holdDispatchSources(tx, actor, orderIds, receipts);
  await checkDispatchInventory(tx, actor, services, plan.locationId, cargo, writing);
  await checkAssets(tx, actor, outbound);
  await checkOccupancy(tx, actor, plan, journey.endsAt, executing?.state === "accepted");
  if (!executing && Date.parse(plan.startsAt) < Date.parse(await dispatchClock(tx))) throw new ConflictException("计划装车时点已过，请重新排程");
  // 对比装车前的实际版本。接单、出发本身不改变原派单时的来源或原计划修订。
  const planHash = requestFingerprint({ tenantId, workspaceId, plan, version: executing?.planRevision ?? expectedRevision + 1,
    categoryVersionId, adoptionRevision, calendar, journey, driver, capacity, manifest });
  return { current, preview: { planHash, timeZone: calendar.timeZone, manifest, ...journey } };
}

export async function prepareAssignment(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  command: DispatchAssignment): Promise<StoredRoute> {
  const { plan, operationId, expectedRevision } = command;
  const { preview, current: previous } = await assessDispatch(tx, actor, services, command);
  if (preview.planHash !== command.planHash) throw new ConflictException("试排与当前依据不符，请重新核对排程");
  const revision = expectedRevision + 1, recordedAt = await dispatchClock(tx);
  return { routeId: plan.routeId, revision, planRevision: revision, state: "assigned", stop: 1, plan, preview,
    createdBy: previous?.createdBy ?? actor.userId, recordedBy: actor.userId, recordedAt, occurredAt: recordedAt,
    command, operationId, originReceipts: [] };
}

export async function prepareDecision(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, current: StoredRoute,
  command: DispatchDecision | DispatchCancellation): Promise<StoredRoute> {
  const { action, expectedRevision, occurredAt, operationId } = command;
  if (action !== "cancel" && current.plan.driverId !== actor.userId) throw new ForbiddenException("仅本次获派人员可以接单或拒单");
  if (current.revision !== expectedRevision || expectedRevision >= 2147483647 || (action === "cancel"
    ? !["assigned", "accepted", "declined"].includes(current.state) : current.state !== "assigned")) throw routeConflict();
  const recordedAt = await dispatchClock(tx);
  if (Date.parse(occurredAt) < Date.parse(current.occurredAt) || Date.parse(occurredAt) > Date.parse(recordedAt))
    throw new ConflictException("办理时点须在原派单事件与本次实际登记之间");
  if (action === "accept") {
    const { preview } = await assessDispatch(tx, actor, services, { plan: current.plan, expectedRevision }, current);
    if (preview.planHash !== current.preview.planHash) throw new ConflictException("原排程依据已变更，请重新派单");
    const first = current.plan.stops[0];
    if (Date.parse(recordedAt) + (current.plan.loadingMinutes + first.travelMinutes) * 60000 > Date.parse(first.arrivalAt))
      throw new ConflictException("已无法留足首站装车和行驶时间，请重新派单");
  }
  return { ...current, revision: expectedRevision + 1, recordedBy: actor.userId, command, operationId, recordedAt, occurredAt,
    state: action === "cancel" ? "cancelled" : action === "accept" ? "accepted" : "declined" };
}
