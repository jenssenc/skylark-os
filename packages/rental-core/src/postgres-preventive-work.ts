/** 周期待办不可代替工单。只把同一地点、同一实物、同种作业的逐项目来源交给原事务。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { requestFingerprint } from "./postgres-idempotency";
import { readAssetControls } from "./postgres-asset-control-read";
import { assertAssetsNotExited } from "./postgres-asset-exit-facts";
import { authorizedPlan, lostPlan, planVersions } from "./postgres-preventive-plans";
import { assertPreventiveInspectionAccess, preventiveAccess, type PreventiveActor, type PreventiveServices } from "./preventive-maintenance-access";
import type { PreventiveBaseline, PreventiveDue, PreventivePlan, PreventiveProject, PreventiveVersion } from "./preventive-maintenance";
import type { PreventiveExecution, PreventiveResult, PreventiveWorkView } from "./preventive-execution";

type Tx = Prisma.TransactionClient;
type Arrange = Extract<PreventiveExecution, { action: "arrange" }>;
type ActionBody = { cycleId: string; revision: number; operationId: string; workOrderId: string; controlId: string | null;
  recordedAt: string; recordedBy: string; result: PreventiveResult | null; baseline: PreventiveBaseline | null;
  reason: string; submissionHash: string | null; submittedAt: string | null;
  files: { id: string; checksum: string; uploadedBy: string; uploadScene: string }[] };
interface Cycle {
  planId: string; planRevision: number; projectId: string; cycleId: string; targetId: string; locationId: string; generation: number;
  observation: PreventiveDue; digest: string; event: ActionBody | null; eventHash: string | null; eventRevision: number | null;
  workOrderId: string | null; controlId: string | null; action: string | null;
}
export interface PreventiveTask extends Cycle { project: PreventiveProject; version: PreventiveVersion }

async function loadCycles(tx: Tx, actor: PreventiveActor, query: { ids: string[]; readOnly?: boolean } | { workOrderId: string }) {
  const { tenantId, workspaceId } = actor;
  const forWork = "workOrderId" in query;
  const rows = await tx.$queryRaw<Cycle[]>(sql`SELECT c."planId",c."planRevision",c."projectId",c."cycleId",c."targetId",
      c."locationId",c.generation,c.observation,c.digest,a.body AS event,a.digest AS "eventHash",a.revision AS "eventRevision",
      a.action,a."workOrderId",a."controlId"
    FROM rental_preventive_cycles c LEFT JOIN LATERAL (
      SELECT * FROM rental_preventive_actions e WHERE e."tenantId"=c."tenantId" AND e."workspaceId"=c."workspaceId"
        AND e."cycleId"=c."cycleId" ${forWork ? sql`AND e."workOrderId"=${query.workOrderId}` : sql``}
        ORDER BY e.revision DESC LIMIT 1
    ) a ON true WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c.kind='asset'
      AND c."cycleId" IN (${forWork ? sql`SELECT "cycleId" FROM rental_preventive_actions WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND "workOrderId"=${query.workOrderId}` : join(query.ids)})
    ORDER BY c."cycleId" LIMIT 33 ${forWork || query.readOnly ? sql`` : sql`FOR UPDATE OF c`}`);
  if (!rows.length || rows.length > 32 || !forWork && rows.length !== query.ids.length) throw lostPlan();
  for (const row of rows) {
    actor.site(row.locationId);
    const { observation, event } = row;
    if (!observation?.target || requestFingerprint(observation) !== row.digest || observation.generation !== row.generation
      || !["due", "overdue"].includes(observation.phase) || !observation.baseline
      || observation.target.kind !== "asset" || observation.target.id !== row.targetId || observation.target.locationId !== row.locationId
      || observation.target.quantity !== 1 || observation.projectId !== row.projectId || observation.cycleId !== row.cycleId
      || row.cycleId !== requestFingerprint([tenantId, workspaceId, row.planId, row.projectId, "asset", row.targetId, row.generation])
      || event && (requestFingerprint(event) !== row.eventHash || event.cycleId !== row.cycleId || event.revision !== row.eventRevision
        || event.workOrderId !== row.workOrderId || event.controlId !== row.controlId || (event.result?.decision ?? "arrange") !== row.action)
      || !event && row.eventRevision !== null) throw new ServiceUnavailableException("养护待办的对象、进度或原依据不一致");
  }
  return rows;
}

async function resolveProjects(tx: Tx, actor: PreventiveActor, services: PreventiveServices, rows: Cycle[], arranging: boolean) {
  const versions = new Map<string, PreventiveVersion>();
  const tasks: PreventiveTask[] = [];
  for (const row of rows) {
    const key = row.planId + ":" + row.planRevision;
    let version = versions.get(key);
    if (!version) {
      const stored = await planVersions(tx, actor, row.planId, row.planRevision);
      if (!stored || stored.latest.action !== "activate" || stored.latest.plan.locationId !== row.locationId) throw lostPlan();
      version = stored.latest;
      await authorizedPlan(tx, services, actor, version.plan);
      if (arranging) {
        const current = await planVersions(tx, actor, row.planId);
        if (!current?.active) throw new ConflictException("已停用的计划不能新增工单");
      }
      versions.set(key, version);
    }
    const project = version.plan.projects.find(item => item.id === row.projectId);
    if (!project) throw lostPlan();
    tasks.push({ ...row, project, version });
  }
  return tasks;
}

export async function automaticSource(tx: Tx, actor: PreventiveActor, services: PreventiveServices, cycleId: string) {
  const rows = await loadCycles(tx, actor, { ids: [cycleId], readOnly: true });
  const [task] = await resolveProjects(tx, actor, services, rows, false);
  return task;
}

export function verifyPendingTask(task: PreventiveTask, due?: PreventiveDue) {
  if (!due || due.cycleId !== task.cycleId || due.pendingRevision !== task.planRevision || !["due", "overdue"].includes(due.phase)
    || due.target.itemGroupId !== task.observation.target.itemGroupId || due.target.unit !== task.observation.target.unit
    || !isDeepStrictEqual(due.baseline, task.observation.baseline)) throw lostPlan();
}

// 合并安排只重读选中实物的历史，保留待办创建时的项目与采用版本。
export function taskPlan(version: PreventiveVersion, assetId: string): PreventivePlan {
  return { ...version.plan, target: { kind: "asset", assetId },
    baselines: version.plan.baselines.filter(row => row.targetId === assetId) };
}

export async function arrangeTasks(tx: Tx, actor: PreventiveActor, services: PreventiveServices, input: Arrange,
  verifyDue: (tasks: PreventiveTask[]) => Promise<void>) {
  if (!actor.allowed("rental-core:maintenance:manage")) throw new ForbiddenException("养护安排须有原工单处理权限");
  const selected = new Map(input.cycles.map(row => [row.cycleId, row]));
  if (selected.size !== input.cycles.length) throw new BadRequestException("养护周期不可重复安排");
  const rows = await loadCycles(tx, actor, { ids: [...selected.keys()] });
  const tasks = await resolveProjects(tx, actor, services, rows, true);
  const { locationId, project, observation } = tasks[0];
  const { assetId, operationId, reason, control } = input, { tenantId, workspaceId } = actor;
  const sources = await preventiveAccess(services, tx, actor, { locationId, target: { kind: "asset", assetId } });
  const previous = new Set<string>();
  for (const task of tasks) {
    const expected = selected.get(task.cycleId)!;
    if (task.planId !== expected.planId || task.planRevision !== expected.planRevision || (task.eventRevision ?? 0) !== expected.expectedRevision
      || task.targetId !== assetId || task.locationId !== locationId || task.observation.target.itemGroupId !== observation.target.itemGroupId
      || task.project.workType !== project.workType || task.action === "passed") throw lostPlan();
    if (task.workOrderId) previous.add(task.workOrderId);
  }
  if (previous.size) {
    const cancelled = await tx.rentalWorkOrder.count({ where: { tenantId, workspaceId, locationId, assetId,
      id: { in: [...previous] }, status: "cancelled", AND: [sources.workWhere()] } });
    if (cancelled !== previous.size) throw new ConflictException("该周期已有原工单，请核对原执行进度");
  }
  await assertAssetsNotExited(tx, tenantId, workspaceId, [assetId]);
  await verifyDue(tasks);
  if (tasks.some(task => task.version.plan.assigneeId && task.version.plan.assigneeId !== input.assigneeId))
    throw new ConflictException("请按原计划负责人安排，负责人不同的项目请分开办理");
  const assigneeId = input.assigneeId ?? undefined;
  const core = services.primary.core;
  let workOrderId: string, controlId: string | null = null;
  if (control) {
    if (control.startAt && (control.emergency || tasks.some(task => task.project.mandatory)))
      throw new BadRequestException("紧急管控或已到期的强制项目须立即办理");
    const original = await core.createAssetControl(tenantId, { assetId, operationId, reason, typeCode: control.typeCode,
      expectedRevision: 0, assigneeId, startAt: control.startAt ?? undefined, plannedEndAt: control.plannedEndAt ?? undefined,
      ...(control.emergency && { confirmed: true as const }) }, control.emergency, tx);
    if (original.policy.revision !== control.revision || original.policy.workOrderType !== project.workType
      || !original.workOrderId || !original.policy.blocksRental || !original.policy.releaseRequiresAcceptance
      || original.locationId !== locationId || original.itemGroupId !== observation.target.itemGroupId)
      throw new ConflictException("管控版本、实物或原工单验收要求不匹配");
    workOrderId = original.workOrderId;
    controlId = original.id;
  } else {
    const work = await core.createWorkOrder(tenantId, { assetId, operationId, reason, assigneeId, type: project.workType }, actor.actorId, tx);
    if (work.locationId !== locationId || work.itemGroupId !== observation.target.itemGroupId || work.assetId !== assetId) throw lostPlan();
    workOrderId = work.id;
  }
  return { tasks, workOrderId, controlId };
}

export async function readPreventiveWork(tx: Tx, actor: PreventiveActor, services: PreventiveServices, workOrderId: string) {
  const { tenantId, workspaceId } = actor;
  const source = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
  const work = await tx.rentalWorkOrder.findFirst({ where: { tenantId, workspaceId, id: workOrderId, AND: [source.workWhere()] } });
  if (!work?.assetId || work.orderId || work.dispositionId || work.quantity !== 1) throw new NotFoundException("原工单不在养护范围");
  await preventiveAccess(services, tx, actor, { locationId: work.locationId, target: { kind: "asset", assetId: work.assetId } });
  const tasks = await resolveProjects(tx, actor, services, await loadCycles(tx, actor, { workOrderId }), false);
  const controlId = tasks[0].controlId;
  if (tasks.some(task => task.targetId !== work.assetId || task.project.workType !== work.type || task.locationId !== work.locationId
    || task.observation.target.itemGroupId !== work.itemGroupId || task.controlId !== controlId || !task.event)) throw lostPlan();
  if (controlId) {
    const linked = await readAssetControls(tx, tenantId, workspaceId, [work.assetId], work.status === "pending_review");
    if (!linked.some(row => row.id === controlId && row.workOrderId === workOrderId && row.policy.releaseRequiresAcceptance)) throw lostPlan();
  }
  let submitter: string | null = null, submissionHash: string | null = null;
  if (work.status === "pending_review" && work.submittedAt) {
    const logs = await tx.operationLog.findMany({ where: { tenantId, workspaceId, action: "rental.work_order.submit",
      AND: [{ detail: { path: ["workOrderId"], equals: workOrderId } },
        { detail: { path: ["submittedAt"], equals: work.submittedAt.toISOString() } }] }, select: { id: true, userId: true }, take: 2 });
    if (logs.length === 1 && logs[0].userId) {
      submitter = logs[0].userId;
      submissionHash = requestFingerprint([logs[0], work.id, work.assigneeId, work.submittedAt.toISOString(), work.result, work.attachments]);
    }
  }
  // 项目结果可能带原检查编号。转派或撤回订单范围后须再次核原检查读取权限。
  const references = tasks.flatMap(task => task.event?.result?.inspection ? [task.event.result.inspection.id] : []);
  await assertPreventiveInspectionAccess(tx, actor, references, source);
  const view: PreventiveWorkView = { workOrderId, status: work.status, controlId, submissionHash,
    projects: tasks.map(({ planId, planRevision, cycleId, project, event }) => ({ planId, planRevision, cycleId, project,
      revision: event!.revision, result: event!.result, recordedAt: event!.recordedAt, recordedBy: event!.recordedBy })) };
  return { view, work, tasks, submitter };
}

export async function recordPreventiveActions(tx: Tx, actor: PreventiveActor, actions: ActionBody[]) {
  const rows = actions.map(body => ({ body, digest: requestFingerprint(body) }));
  const count = await tx.$executeRaw(sql`INSERT INTO rental_preventive_actions
    ("tenantId","workspaceId","cycleId",revision,action,"workOrderId","controlId","operationId","recordedBy","recordedAt","completedCycleId",body,digest)
    SELECT ${actor.tenantId},${actor.workspaceId},body->>'cycleId',(body->>'revision')::integer,
      COALESCE(body#>>'{result,decision}','arrange'),body->>'workOrderId',body->>'controlId',body->>'operationId',
      body->>'recordedBy',(body->>'recordedAt')::timestamptz,CASE WHEN body#>>'{result,decision}'='passed' THEN body->>'cycleId' END,
      body,digest FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(body jsonb,digest text)`);
  if (count !== rows.length) throw lostPlan();
}
