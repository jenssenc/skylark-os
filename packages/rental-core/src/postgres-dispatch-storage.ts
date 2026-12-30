/** 人工排程的修订与当前占用。写入由同一经营事务串行核当版，执行只追加原排程的事件。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql, join, empty } from "@prisma/client/runtime/library";
import { requestFingerprint } from "./postgres-idempotency";
import { checkDriver, resourceAuthority, type DispatchActor, type DispatchServices, type DispatchTx } from "./transport-dispatch-access";
import { DISPATCH_MANAGE, dispatchCommand, dispatchResource, type DispatchCommand, type DispatchList, type DispatchPage,
  type DispatchPlan, type DispatchPreview, type DispatchResourceKey, type DispatchResourceVersion, type DispatchRoute } from "./transport-dispatch";

export const routeConflict = () => new ConflictException("路线或运力修订已变化，请核对原排程");
const broken = () => new ServiceUnavailableException("运输原件及修订依据不完整，请核对原操作");
export async function dispatchClock(tx: DispatchTx) {
  const [row] = await tx.$queryRaw<{ at: Date }[]>(sql`SELECT clock_timestamp()::timestamptz(3) AS at`);
  return row.at.toISOString();
}

export async function dispatchResourceVersion(tx: DispatchTx, actor: DispatchActor, key: DispatchResourceKey) {
  const { tenantId, workspaceId } = actor;
  const [row] = await tx.$queryRaw<{ body: DispatchResourceVersion; revision: number; locationId: string; digest: string }[]>(sql`
    SELECT body,revision,"locationId",digest FROM rental_dispatch_resources
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND kind=${key.kind} AND id=${key.id}
      ${key.revision ? sql`AND revision=${key.revision}` : empty} ORDER BY revision DESC LIMIT 1`);
  if (!row) return;
  actor.site(row.locationId);
  const resource = dispatchResource.safeParse(row.body?.resource).data;
  if (!resource || row.body.revision !== row.revision || resource.kind !== key.kind || resource.id !== key.id
    || resource.locationId !== row.locationId || requestFingerprint([tenantId, workspaceId, row.body]) !== row.digest) throw broken();
  return row.body;
}

export async function saveDispatchResource(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: Extract<DispatchCommand, { action: "resource" }>, recordedAt: string) {
  resourceAuthority(actor);
  const { tenantId, workspaceId } = actor;
  const { resource, expectedRevision, operationId, reason } = input;
  const { kind, id, locationId } = resource;
  actor.site(locationId);
  const before = await dispatchResourceVersion(tx, actor, { kind, id });
  if ((before?.revision ?? 0) !== expectedRevision || before && before.resource.locationId !== locationId) throw routeConflict();
  const site = await tx.rentalFulfillmentLocation.findFirst({ where: { tenantId, workspaceId, id: locationId }, select: { status: true } });
  if (!site || resource.enabled && site.status !== "enabled") throw new ConflictException("排班地点尚未启用");
  const shifts = [...resource.shifts].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  if (shifts.some((row, i) => Date.parse(row.startAt) >= Date.parse(row.endAt) || i > 0 && Date.parse(row.startAt) < Date.parse(shifts[i-1].endAt)))
    throw new ConflictException("班次结束须晚于开始，各时段不能重叠");
  if (resource.kind === "driver") {
    if (resource.qualifications.some(row => Date.parse(row.validFrom) >= Date.parse(row.validUntil)))
      throw new ConflictException("人员资质有效期无效");
    if (resource.enabled) await checkDriver(tx, actor, services, id, [locationId], []);
  } else if (resource.position.locationId !== locationId || Date.parse(resource.position.observedAt) > Date.parse(recordedAt)) {
    throw new ConflictException("核定运力须有当前出发地点的实际位置依据");
  }
  const revision = expectedRevision + 1;
  const body: DispatchResourceVersion = { resource, revision, recordedBy: actor.userId, recordedAt, operationId, reason };
  await tx.$executeRaw(sql`INSERT INTO rental_dispatch_resources ("tenantId","workspaceId",kind,id,revision,"locationId",body,digest)
    VALUES (${tenantId},${workspaceId},${kind},${id},${revision},${locationId},${JSON.stringify(body)}::jsonb,
      ${requestFingerprint([tenantId, workspaceId, body])})`);
  return { id, revision };
}

type Entry = Omit<DispatchRoute, "plan" | "preview"> & { preview?: DispatchPreview; planRevision: number };
type Row = { routeId: string; revision: number; planRevision: number; state: DispatchRoute["state"]; createdBy: string;
  locationId: string; driverId: string; capacityId: string; startsAt: Date; endsAt: Date; body: Entry; digest: string;
  original: Entry; originalHash: string };
export type StoredRoute = DispatchRoute & { planRevision: number };
const routeRows = sql`SELECT r.*,p.body AS original,p.digest AS "originalHash" FROM rental_dispatch_routes r
  JOIN rental_dispatch_routes p ON p."tenantId"=r."tenantId" AND p."workspaceId"=r."workspaceId"
    AND p."routeId"=r."routeId" AND p.revision=r."planRevision"`;
function decodeRoute(row: Row, actor: DispatchActor): StoredRoute {
  const { body, original } = row, { tenantId, workspaceId } = actor;
  if (!body || !original || requestFingerprint([tenantId, workspaceId, body]) !== row.digest
    || requestFingerprint([tenantId, workspaceId, original]) !== row.originalHash || body.routeId !== row.routeId
    || body.revision !== row.revision || body.planRevision !== row.planRevision || original.revision !== row.planRevision
    || original.routeId !== row.routeId || body.state !== row.state || body.createdBy !== row.createdBy
    || !dispatchCommand.safeParse(body.command).success || body.operationId !== body.command.operationId
    || body.command.expectedRevision + 1 !== row.revision || original.command.action !== "assign" || !original.preview) throw broken();
  const { plan } = original.command, preview = original.preview;
  if (plan.routeId !== row.routeId || plan.locationId !== row.locationId || plan.driverId !== row.driverId
    || plan.capacityId !== row.capacityId || Date.parse(plan.startsAt) !== row.startsAt.getTime()
    || Date.parse(preview.endsAt) !== row.endsAt.getTime() || original.command.planHash !== preview.planHash
    || body.stop < 1 || body.stop > plan.stops.length + 1) throw broken();
  return { ...body, plan, preview };
}

export async function routeOrdersVisible(tx: DispatchTx, actor: DispatchActor, plans: DispatchPlan[]) {
  if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("缺少原订单查看权限");
  const ids = [...new Set(plans.flatMap(plan => plan.stops.map(stop => stop.source.orderId)))];
  const visible = new Set<string>();
  for (let start = 0; start < ids.length; start += 500) {
    const rows = await tx.rentalOrder.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
      id: { in: ids.slice(start, start + 500) }, AND: [actor.orderWhere] },
      select: { id: true, fulfillmentLocationId: true, returnLocationId: true } });
    for (const row of rows) if (!actor.locations || actor.locations.includes(row.fulfillmentLocationId)
      && (!row.returnLocationId || actor.locations.includes(row.returnLocationId))) visible.add(row.id);
  }
  return (plan: DispatchPlan) => plan.stops.every(stop => visible.has(stop.source.orderId));
}

export async function readDispatchRoute(tx: DispatchTx, actor: DispatchActor, routeId: string, revision?: number) {
  const [row] = await tx.$queryRaw<Row[]>(sql`${routeRows} WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
    AND r."routeId"=${routeId} AND ${revision ? sql`r.revision=${revision}` : sql`r."isCurrent"`}`);
  if (!row) return;
  const route = decodeRoute(row, actor);
  actor.route(route.plan, route.createdBy);
  if (!(await routeOrdersVisible(tx, actor, [route.plan]))(route.plan)) throw new NotFoundException("路线包含当前范围以外的原件");
  return route;
}

export async function listDispatchRoutes(tx: DispatchTx, actor: DispatchActor, query: DispatchList): Promise<DispatchPage> {
  actor.site(query.locationId);
  const rows = await tx.$queryRaw<Row[]>(sql`${routeRows} WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
    AND r."isCurrent" AND r."locationId"=${query.locationId}
    ${query.state ? sql`AND r.state=${query.state}` : empty} ${query.after ? sql`AND r."routeId">${query.after}` : empty}
    ${!actor.allowed(DISPATCH_MANAGE) ? sql`AND r."driverId"=${actor.userId}` : actor.own
      ? sql`AND (r."driverId"=${actor.userId} OR r."createdBy"=${actor.userId})` : empty}
    ORDER BY r."routeId" LIMIT 51`);
  const page = rows.slice(0, 50).map(row => decodeRoute(row, actor));
  const visible = await routeOrdersVisible(tx, actor, page.map(row => row.plan));
  return { rows: page.filter(row => visible(row.plan)).map(({ routeId, revision, state, stop, recordedAt }) =>
    ({ routeId, revision, state, stop, recordedAt })), nextAfter: rows.length > 50 ? rows[49].routeId : null };
}

export async function appendDispatchRoute(tx: DispatchTx, actor: DispatchActor, route: StoredRoute) {
  const { tenantId, workspaceId } = actor;
  const { plan, preview, ...event } = route;
  const { routeId, revision, state, createdBy, planRevision } = event;
  const assignment = event.command.action === "assign";
  const body: Entry = assignment ? { ...event, preview } : event;
  if (revision > 1) {
    const closed = await tx.$executeRaw(sql`UPDATE rental_dispatch_routes SET "isCurrent"=false
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "routeId"=${routeId}
        AND revision=${revision - 1} AND "isCurrent"`);
    if (closed !== 1) throw routeConflict();
  }
  await tx.$executeRaw(sql`INSERT INTO rental_dispatch_routes ("tenantId","workspaceId","routeId",revision,"planRevision",
      "locationId","driverId","capacityId","createdBy","startsAt","endsAt",state,body,digest)
    VALUES (${tenantId},${workspaceId},${routeId},${revision},${planRevision},${plan.locationId},${plan.driverId},${plan.capacityId},
      ${createdBy},${new Date(plan.startsAt)},${new Date(preview.endsAt)},${state},${JSON.stringify(body)}::jsonb,
      ${requestFingerprint([tenantId, workspaceId, body])})`);
  if (assignment) {
    const values = plan.stops.map(({ source }, index) => sql`(${tenantId},${workspaceId},${routeId},${planRevision},
      ${index + 1},${source.orderId},${source.direction})`);
    await tx.$executeRaw(sql`INSERT INTO rental_dispatch_stops ("tenantId","workspaceId","routeId","planRevision",stop,"orderId",direction)
      VALUES ${join(values)}`);
  }
}
