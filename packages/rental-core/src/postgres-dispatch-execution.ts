/** 自营路线按获派人和当前修订逐站登记。租赁交付、计租及库存始终取原订单和仓库结果。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { assessDispatch, holdDispatchSources } from "./postgres-dispatch-admission";
import { collectionSignature, verifyDispatchHandover, type HandoverCheck } from "./postgres-dispatch-handover";
import { dispatchOrders, localDispatchOrigin } from "./postgres-dispatch-source";
import { dispatchClock, dispatchHandovers, routeConflict, type StoredRoute } from "./postgres-dispatch-storage";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import { requireDispatchGoods } from "./transport-dispatch-load";
import type { DispatchExecution, DispatchPreview } from "./transport-dispatch";

type Manifest = NonNullable<DispatchPreview["manifest"]>;

function loadManifest(route: StoredRoute) {
  const manifest = route.preview.manifest;
  if (!manifest || manifest.length !== route.plan.stops.length) throw new ConflictException("须按原单重新核定装载及回收清单");
  for (const [index, entry] of manifest.entries()) {
    const stop = route.plan.stops[index];
    if (entry.orderId !== stop.source.orderId || entry.items.some(item => !(item.sourceQuantity >= item.quantity))) throw routeConflict();
    requireDispatchGoods(stop.goods, entry.items, true);
  }
  return manifest;
}

async function depart(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, current: StoredRoute,
  command: Extract<DispatchExecution, { action: "depart" }>, manifest: Manifest) {
  const { plan, state, preview } = current;
  if (state !== "accepted" || current.stop !== 1) throw routeConflict();
  const due = plan.stops[0];
  const departure = Date.parse(command.occurredAt);
  if (departure < Date.parse(preview.legs[0].departAt) || departure + due.travelMinutes * 60000 > Date.parse(due.arrivalAt))
    throw new ConflictException("实际出发未覆盖装车或首站行驶缓冲，请重新核对排程");
  const outbound = manifest.flatMap((entry, index) => plan.stops[index].source.direction === "outbound" ? entry.items : []);
  requireDispatchGoods(command.loaded, outbound, true);
  const checked = await assessDispatch(tx, actor, services, { plan, expectedRevision: current.revision }, current);
  if (checked.preview.planHash !== preview.planHash || !isDeepStrictEqual(checked.preview.manifest, manifest))
    throw new ConflictException("派单后原单、物品或人车依据已变化，须重新核定");
}

async function receiveCollection(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, route: StoredRoute,
  command: Extract<DispatchExecution, { action: "handover" }>) {
  const { source, sourceHash } = route.plan.stops[command.stop - 1];
  const orders = await dispatchOrders(tx, actor, [source.orderId]);
  const order = orders.get(source.orderId)!;
  const { origin, reservation } = localDispatchOrigin(actor, order, source);
  if (origin.gaps.length || origin.sourceHash !== sourceHash) throw new ConflictException("原回收约定、可交回份额或实物已变化，请核对原单");
  await holdDispatchSources(tx, actor, [source.orderId], reservation ? [reservation.id] : []);
  return collectionSignature(tx, actor, services, order, command.operationId, command.reference);
}

async function warehouse(tx: DispatchTx, actor: DispatchActor, route: StoredRoute, manifest: Manifest,
  command: Extract<DispatchExecution, { action: "warehouse" }>) {
  if (route.state !== "returning" || route.stop !== manifest.length + 1) throw routeConflict();
  const handovers = await dispatchHandovers(tx, actor, route);
  if (handovers.length !== manifest.length) throw new ConflictException("原站点交接不完整");
  const collections = handovers.filter(row => route.plan.stops[row.stop - 1].source.direction === "collection");
  // 单站可直接提供原归还操作号。多站须逐单给出原键，绝不按数组位置猜测归属。
  const refs = command.returns ?? (collections.length === 1 ? [{ stop: collections[0].stop, reference: command.reference }] : []);
  const byStop = new Map(refs.map(row => [row.stop, row.reference]));
  if (refs.length !== collections.length || byStop.size !== collections.length)
    throw new ConflictException("请按回收站点逐单核对原仓库接收操作号");
  const checks = collections.map((received): HandoverCheck => {
    const entry = manifest[received.stop - 1], reference = byStop.get(received.stop);
    if (!reference) throw new ConflictException("缺少本次回收对应的原归还操作号");
    requireDispatchGoods(received.goods, entry.items, true);
    return { source: route.plan.stops[received.stop - 1].source, appointmentHash: entry.appointmentHash, items: entry.items, reference,
      from: Date.parse(route.occurredAt), to: Date.parse(command.occurredAt) };
  });
  return verifyDispatchHandover(tx, actor, "return", route.plan.locationId, checks);
}

export async function prepareDispatchExecution(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  current: StoredRoute, command: DispatchExecution): Promise<StoredRoute> {
  if (current.plan.driverId !== actor.userId) throw new ForbiddenException("仅当前获派人员可以登记运输交接");
  const { expectedRevision, occurredAt, operationId } = command;
  if (current.revision !== expectedRevision || expectedRevision >= 2147483647) throw routeConflict();
  const recordedAt = await dispatchClock(tx);
  if (Date.parse(occurredAt) < Date.parse(current.occurredAt) || Date.parse(occurredAt) > Date.parse(recordedAt))
    throw new ConflictException("实际发生时点须在上次事件与当前登记时点之间");
  const manifest = loadManifest(current);
  const next: StoredRoute = { ...current, revision: expectedRevision + 1, recordedBy: actor.userId,
    command, operationId, recordedAt, occurredAt, originReceipts: [] };
  switch (command.action) {
    case "depart":
      await depart(tx, actor, services, current, command, manifest);
      next.state = "en_route";
      break;
    case "arrive":
      if (current.state !== "en_route" || command.stop !== current.stop || command.stop > manifest.length) throw routeConflict();
      next.state = "in_review";
      break;
    case "handover": {
      if (current.state !== "in_review" || command.stop !== current.stop || current.command.action !== "arrive") throw routeConflict();
      const entry = manifest[command.stop - 1], stop = current.plan.stops[command.stop - 1];
      requireDispatchGoods(command.goods, entry.items, true);
      if (stop.source.direction === "outbound") {
        next.originReceipts = await verifyDispatchHandover(tx, actor, "pickup", current.plan.locationId, [{
          source: stop.source, appointmentHash: entry.appointmentHash, reference: command.reference, items: entry.items,
          from: Date.parse(current.occurredAt), to: Date.parse(occurredAt) }]);
      } else {
        next.originReceipts = [await receiveCollection(tx, actor, services, current, command)];
      }
      next.stop++;
      next.state = next.stop > manifest.length ? "returning" : "en_route";
      break;
    }
    case "warehouse":
      next.originReceipts = await warehouse(tx, actor, current, manifest, command);
      next.state = "completed";
      break;
  }
  return next;
}
