/** 人工排程的修订与当前占用。写入由同一经营事务串行核当版，执行只追加原排程的事件。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql, join, empty } from "@prisma/client/runtime/library";
import { requestFingerprint } from "./postgres-idempotency";
import { checkDriver, resourceAuthority, type DispatchActor, type DispatchServices, type DispatchTx } from "./transport-dispatch-access";
import { DISPATCH_EXECUTE, DISPATCH_MANAGE, dispatchCommand, dispatchResourceRecord, type DispatchCommand, type DispatchList, type DispatchPage,
  type DispatchResourceList, type DispatchResourcePage,
  type DispatchPlan, type DispatchPreview, type DispatchResourceKey, type DispatchResourceVersion, type DispatchRoute } from "./transport-dispatch";

export const routeConflict = () => new ConflictException("路线或运力修订已变化，请核对原排程");
const broken = () => new ServiceUnavailableException("运输原件及修订依据不完整，请核对原操作");
export async function dispatchClock(tx: DispatchTx) {
  const [row] = await tx.$queryRaw<{ at: Date }[]>(sql`SELECT clock_timestamp()::timestamptz(3) AS at`);
  return row.at.toISOString();
}

type ResourceRow = { id: string; body: unknown; revision: number; locationId: string; digest: string };
function readResource(actor: DispatchActor, kind: DispatchResourceKey["kind"], row: ResourceRow) {
  actor.site(row.locationId);
  const body = dispatchResourceRecord.safeParse(row.body).data;
  if (!body || body.revision !== row.revision || body.resource.kind !== kind || body.resource.id !== row.id
    || body.resource.locationId !== row.locationId || requestFingerprint([actor.tenantId, actor.workspaceId, body]) !== row.digest)
    throw broken();
  return body;
}

export async function dispatchResourceVersion(tx: DispatchTx, actor: DispatchActor, key: DispatchResourceKey) {
  const { tenantId, workspaceId } = actor;
  const [row] = await tx.$queryRaw<ResourceRow[]>(sql`
    SELECT id,body,revision,"locationId",digest FROM rental_dispatch_resources
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND kind=${key.kind} AND id=${key.id}
      ${key.revision ? sql`AND revision=${key.revision}` : empty} ORDER BY revision DESC LIMIT 1`);
  if (row) return readResource(actor, key.kind, row);
}

/** 地点在首次核定后不可改。每个资源取最新修订，再按编号翻页，不逐行重读履历。 */
export async function listDispatchResources(tx: DispatchTx, actor: DispatchActor, query: DispatchResourceList): Promise<DispatchResourcePage> {
  resourceAuthority(actor);
  actor.site(query.locationId);
  const rows = await tx.$queryRaw<ResourceRow[]>(sql`SELECT DISTINCT ON (id) id,body,revision,"locationId",digest
    FROM rental_dispatch_resources WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
      AND "locationId"=${query.locationId} AND kind=${query.kind} ${query.after ? sql`AND id>${query.after}` : empty}
    ORDER BY id,revision DESC LIMIT 51`);
  return { rows: rows.slice(0, 50).map(row => {
    const { resource, revision, recordedAt } = readResource(actor, query.kind, row);
    return { id: resource.id, name: resource.name, enabled: resource.enabled, revision, recordedAt };
  }), nextAfter: rows.length > 50 ? rows[49].id : null };
}

export async function saveDispatchResource(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: Extract<DispatchCommand, { action: "resource" }>, recordedAt: string) {
  resourceAuthority(actor);
  const { tenantId, workspaceId } = actor;
  const { resource, expectedRevision, operationId, reason } = input;
  const { kind, id, locationId } = resource;
  actor.site(locationId);
  const before = await dispatchResourceVersion(tx, actor, { kind, id });
  if ((before?.revision ?? 0) !== expectedRevision || expectedRevision >= 2147483647
    || before && before.resource.locationId !== locationId) throw routeConflict();
  const site = await tx.rentalFulfillmentLocation.findFirst({ where: { tenantId, workspaceId, id: locationId }, select: { status: true } });
  if (!site || resource.enabled && site.status !== "enabled") throw new ConflictException("排班地点尚未启用");
  const shifts = [...resource.shifts].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  if (shifts.some((row, i) => Date.parse(row.startAt) >= Date.parse(row.endAt) || i > 0 && Date.parse(row.startAt) < Date.parse(shifts[i-1].endAt)))
    throw new ConflictException("班次结束须晚于开始，各时段不能重叠");
  if (resource.kind === "driver") {
    if (resource.qualifications.some(row => Date.parse(row.validFrom) >= Date.parse(row.validUntil)))
      throw new ConflictException("人员资质有效期无效");
    if (!before || resource.enabled) await checkDriver(tx, actor, services, id, [locationId], []);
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
    || !dispatchCommand.safeParse(body.command).success || body.command.action === "resource" || body.operationId !== body.command.operationId
    || body.command.expectedRevision + 1 !== row.revision || (body.command.action === "assign") !== (row.revision === row.planRevision)
    || body.command.action !== "assign" && body.command.routeId !== row.routeId
    || !dispatchCommand.safeParse(original.command).success || original.command.action !== "assign" || !original.preview) throw broken();
  const { plan } = original.command, preview = original.preview;
  if (plan.routeId !== row.routeId || plan.locationId !== row.locationId || plan.driverId !== row.driverId
    || plan.capacityId !== row.capacityId || Date.parse(plan.startsAt) !== row.startsAt.getTime()
    || Date.parse(preview.endsAt) !== row.endsAt.getTime() || original.command.planHash !== preview.planHash
    || body.stop < 1 || body.stop > plan.stops.length + 1) throw broken();
  return { ...body, plan, preview };
}

export async function visibleDispatchOrderIds(tx: DispatchTx, actor: DispatchActor, ids: string[]) {
  if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("缺少原订单查看权限");
  const visible = new Set<string>();
  for (let start = 0; start < ids.length; start += 500) {
    const rows = await tx.rentalOrder.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
      id: { in: ids.slice(start, start + 500) }, AND: [actor.orderWhere] },
      select: { id: true, fulfillmentLocationId: true, returnLocationId: true } });
    for (const row of rows) if (!actor.locations || actor.locations.includes(row.fulfillmentLocationId)
      && (!row.returnLocationId || actor.locations.includes(row.returnLocationId))) visible.add(row.id);
  }
  return visible;
}

async function routeOrdersVisible(tx: DispatchTx, actor: DispatchActor, plans: DispatchPlan[]) {
  const ids = [...new Set(plans.flatMap(plan => plan.stops.map(stop => stop.source.orderId)))];
  const visible = await visibleDispatchOrderIds(tx, actor, ids);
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

/** 已核整条路线权限后，只取本次派单下的交接修订。计划原件已在当前路线核过，避免逐站重复读取。 */
export async function dispatchHandovers(tx: DispatchTx, actor: DispatchActor, route: StoredRoute) {
  const { tenantId, workspaceId } = actor;
  const rows = await tx.$queryRaw<Pick<Row, "revision" | "body" | "digest">[]>(sql`
    SELECT revision,body,digest FROM rental_dispatch_routes
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "routeId"=${route.routeId}
      AND "planRevision"=${route.planRevision} AND revision<=${route.revision} AND body#>>'{command,action}'='handover'
    ORDER BY revision LIMIT 101`);
  if (rows.length > route.plan.stops.length) throw broken();
  return rows.map(({ revision, body, digest }, index) => {
    const command = dispatchCommand.safeParse(body.command).data;
    if (requestFingerprint([tenantId, workspaceId, body]) !== digest || body.revision !== revision
      || body.routeId !== route.routeId || body.planRevision !== route.planRevision || command?.action !== "handover"
      || command.routeId !== route.routeId || command.expectedRevision !== revision - 1 || command.stop !== index + 1
      || command.occurredAt !== body.occurredAt || body.operationId !== command.operationId || body.stop !== index + 2) throw broken();
    return command;
  });
}

export async function listDispatchRoutes(tx: DispatchTx, actor: DispatchActor, query: DispatchList): Promise<DispatchPage> {
  actor.site(query.locationId);
  const canManage = actor.allowed(DISPATCH_MANAGE), canExecute = actor.allowed(DISPATCH_EXECUTE);
  if (!actor.allowed("rental-os:order:view") || !canManage && !canExecute) throw new ForbiddenException("缺少当前调度或原订单权限");
  const owner = canManage && !actor.own ? empty : sql`AND (
    ${canExecute} AND r."driverId"=${actor.userId} OR ${canManage} AND r."createdBy"=${actor.userId})`;
  const source = query.orderId ? sql`AND EXISTS (SELECT 1 FROM rental_dispatch_stops s
    WHERE s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s."routeId"=r."routeId"
      AND s."planRevision"=r."planRevision" AND s."orderId"=${query.orderId})` : empty;
  // 原订单权限按整条路线复核。续页只返回已获权的末行，不能把无权查看的路线号用作游标。
  const rows: DispatchPage["rows"] = [];
  let after = query.after;
  for (;;) {
    const batch: Row[] = await tx.$queryRaw<Row[]>(sql`${routeRows} WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
      AND r."isCurrent" AND r."locationId"=${query.locationId} ${owner} ${source}
      ${query.state ? sql`AND r.state=${query.state}` : empty} ${after ? sql`AND r."routeId">${after}` : empty}
      ORDER BY r."routeId" LIMIT 51`);
    const page = batch.map(row => decodeRoute(row, actor));
    const visible = await routeOrdersVisible(tx, actor, page.map(row => row.plan));
    for (const { plan, createdBy, routeId, revision, state, stop, recordedAt } of page) {
      actor.route(plan, createdBy);
      if (!visible(plan)) continue;
      if (query.orderId && !plan.stops.some(item => item.source.orderId === query.orderId)) throw broken();
      if (rows.length === 50) return { rows, nextAfter: rows[49].routeId };
      rows.push({ routeId, revision, state, stop, recordedAt });
    }
    if (batch.length < 51) return { rows, nextAfter: null };
    after = batch[50].routeId;
  }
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
