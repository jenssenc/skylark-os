/** Optional original-ledger participant for TaskGoalVerificationReader.
 * The reader supplies verified membership and owns common unresolved-effect
 * checks. This source reauthorizes each member on that Native, verifies original
 * Gateway receipts and resource charges, and never prices, settles or dispatches. */
import type { Prisma } from '@prisma/client';
import { isGatewayConfig } from '@rental-os/platform-server/ai-gateway';
import type { AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import type { TaskDeliveryEvidence, TaskDeliveryEvidenceSource } from './runtime/task-goal-verification.reader';
import { readOriginalTaskResourceUsageOn } from './collaboration-resource-budget';
import { readFinalGatewayUsage } from './runtime/task-unresolved-effects';
import { aiTaskAccessFromContext } from './runtime/task-owner-access';
import { AiTaskRepositoryError } from './task-errors';

type Tx = Prisma.TransactionClient;
type Context = Parameters<TaskDeliveryEvidenceSource['readOn']>[1];
const taskSelect = { id: true, scopeId: true, scopeKind: true, revision: true, eventCursor: true, status: true,
  ownerKind: true, ownerId: true, audience: true, sceneCode: true, sceneVersion: true, archivedAt: true } as const;
const runSelect = { id: true, scopeId: true, taskId: true, sequence: true, actorKind: true, actorId: true,
  status: true, leaseOwnerId: true, leaseExpiresAt: true } as const;
type Task = Prisma.AiTaskGetPayload<{ select: typeof taskSelect }>;
type Run = Prisma.AiRunGetPayload<{ select: typeof runSelect }>;
type Gateway = NonNullable<TaskDeliveryEvidence['gateway']>;
type Resources = NonNullable<TaskDeliveryEvidence['resources']>;
const limits = Object.freeze({ members: 32, runs: 800, invocations: 256 });
const terminal = new Set(['SUCCEEDED', 'PARTIALLY_SUCCEEDED', 'FAILED', 'CANCELLED']);
const resources = ['steps', 'calls', 'active_ms', 'output_bytes'] as const;
const identifier = (value: unknown): value is string => typeof value === 'string'
  && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(value);
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const changed = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
const watermark = (row: Task) => [row.id, row.scopeId, row.revision, String(row.eventCursor), row.status,
  row.ownerKind, row.ownerId, row.audience, row.sceneCode, row.sceneVersion];

/** The callback is a live, host-owned original result/accounting read authority,
 * e.g. bound.readActionOn(native, taskId, 'read_step_terminal'). Membership is
 * never permission. Missing authority or old context grants no single-task or
 * zero-call fallback. This factory adds no HTTP route or default Core policy. */
export function createPublicTaskDeliveryEvidenceSource(input: {
  readAuthorityOn(transaction: Tx, taskId: string, operation: 'read_step_terminal'): Promise<AiExecutionContext>;
  clock?: () => Date;
}): TaskDeliveryEvidenceSource {
  if (typeof input?.readAuthorityOn !== 'function') throw unavailable();
  const clock = input.clock ?? (() => new Date()), readAuthorityOn = input.readAuthorityOn.bind(input);
  return Object.freeze<TaskDeliveryEvidenceSource>({ async readOn(tx, context) {
    if (!tx || '$transaction' in tx) throw unavailable();
    const check = () => { if (context.signal.aborted) throw unavailable(); };
    check();
    const basis = structuredClone({ scopeId: context.scopeId, task: context.task, access: context.access,
      memberTaskIds: context.memberTaskIds, collaboration: context.collaboration, resourceOriginRunId: context.resourceOriginRunId });
    const ids = basis.memberTaskIds;
    if (!identifier(basis.scopeId) || !Array.isArray(ids) || !ids.length || ids.length > limits.members
      || ids.some(id => !identifier(id)) || new Set(ids).size !== ids.length || !ids.includes(basis.task.taskId)
      || basis.collaboration === undefined || basis.collaboration === null && (ids.length !== 1 || ids[0] !== basis.task.taskId)) return null;
    const taskIds = [...ids].sort(), snapshots = new Map<string, Task>();
    const authorize = async (taskId: string) => {
      check();
      const current = aiTaskAccessFromContext(await readAuthorityOn(tx, taskId, 'read_step_terminal'), taskId, clock());
      check();
      if (current.bindingKey !== basis.access.bindingKey) throw denied();
      const task = await tx.aiTask.findFirst({ where: { ...current.where, scopeId: basis.scopeId }, select: taskSelect });
      check();
      if (!task || task.id !== taskId || task.archivedAt !== null || task.scopeId !== basis.scopeId || task.scopeKind !== current.scope.kind
        || task.ownerKind !== current.actorKind || task.ownerId !== current.actorId || task.audience !== current.audience) throw denied();
      if (taskId === basis.task.taskId && (task.revision !== basis.task.revision || String(task.eventCursor) !== basis.task.cursor
        || task.status.toLowerCase() !== basis.task.status || task.sceneCode !== basis.task.sceneCode
        || task.sceneVersion !== basis.task.sceneVersion)) throw changed();
      const previous = snapshots.get(taskId);
      if (previous && hash(watermark(previous)) !== hash(watermark(task))) throw changed();
      snapshots.set(taskId, task);
    };
    const membership = async () => {
      check();
      const original = basis.collaboration;
      if (original === null) {
        if (await tx.aiCollaboration.findFirst({ where: { scopeId: basis.scopeId, rootTaskId: basis.task.taskId }, select: { id: true } })) throw changed();
      } else {
        if (!original || !identifier(original.id) || !Number.isSafeInteger(original.revision) || original.revision < 1
          || !Number.isSafeInteger(original.planRevision) || original.planRevision < 1) throw unavailable();
        const row = await tx.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId: basis.scopeId, id: original.id } } });
        if (!row || row.id !== original.id || row.scopeId !== basis.scopeId || row.rootTaskId !== basis.task.taskId
          || row.ownerId !== basis.access.actorId || row.revision !== original.revision || row.planRevision !== original.planRevision) throw changed();
      }
      check();
    };
    await authorize(basis.task.taskId);
    // Workspace billing has a different original receipt contract. Do not
    // infer financial settlement from an unsupported scope or missing adapter.
    if (basis.access.scope.kind === 'WORKSPACE') return null;
    await membership();
    for (const taskId of taskIds) if (taskId !== basis.task.taskId) await authorize(taskId);
    const runs = await tx.aiRun.findMany({ where: { scopeId: basis.scopeId, taskId: { in: taskIds } }, select: runSelect,
      orderBy: [{ taskId: 'asc' }, { sequence: 'asc' }], take: limits.runs + 1 });
    check();
    if (runs.length > limits.runs || new Set(runs.map(run => run.id)).size !== runs.length
      || runs.some(run => run.scopeId !== basis.scopeId || !taskIds.includes(run.taskId)
        || run.actorKind !== snapshots.get(run.taskId)?.ownerKind || run.actorId !== snapshots.get(run.taskId)?.ownerId)
      || taskIds.some(taskId => {
        const original = runs.filter(run => run.taskId === taskId);
        return !original.length || original.some((run, index) => run.sequence !== index + 1);
      })) return null;
    const readContext = { ...basis, memberTaskIds: taskIds };
    // Each independent ledger can be unavailable without erasing separately
    // authorized Core criteria. The outer reader still owns result ACL/expiry.
    const gateway = await readGateway(tx, readContext, snapshots, runs);
    check();
    const usage = await readResources(tx, readContext, runs);
    check();
    await membership();
    for (const taskId of taskIds) await authorize(taskId);
    const pending = gateway?.status === 'pending_unknown' || gateway?.status === 'unsettled'
      || usage?.usage.some(row => row.reserved > 0 || row.pending > 0)
      || [...snapshots.values()].some(task => !terminal.has(task.status))
      || runs.some(run => !terminal.has(run.status) || run.leaseOwnerId !== null || run.leaseExpiresAt !== null);
    return { scopeId: basis.scopeId, taskId: basis.task.taskId, revision: basis.task.revision, cursor: basis.task.cursor,
      collaborationPlanRevision: basis.collaboration?.planRevision ?? null, gateway, resources: usage,
      // This is only the ledgers' known hold. The original reader additionally
      // checks all covered Tasks with aiTaskHasUnresolvedEffects, once per pass.
      operations: gateway && usage ? { taskIds, state: pending ? 'pending' : 'clear', unknownKeys: [] } : null };
  } });
}

async function readGateway(tx: Tx, context: Omit<Context, 'signal'> & { memberTaskIds: string[] },
  tasks: ReadonlyMap<string, Task>, runs: Run[]): Promise<Gateway | null> {
  const { scopeId, access, memberTaskIds: taskIds } = context, { kind: scopeKind, tenantId } = access.scope;
  if (scopeKind !== 'TENANT' && scopeKind !== 'PLATFORM') return null;
  const invocations = await tx.aiGatewayInvocation.findMany({ where: { scopeId, taskId: { in: taskIds } },
    orderBy: { id: 'asc' }, take: limits.invocations + 1 });
  const reservations = await tx.aiBudgetReservation.findMany({ where: { OR: [
    { runId: { in: runs.map(run => run.id) } }, { accountingReceipts: { some: { scopeId, taskId: { in: taskIds } } } }
  ] }, orderBy: { id: 'asc' }, take: limits.invocations + 1 });
  if (invocations.length > limits.invocations || reservations.length > limits.invocations
    || invocations.length !== reservations.length || new Set(invocations.map(row => row.callId)).size !== invocations.length
    || new Set(reservations.map(row => row.callId)).size !== reservations.length) return null;
  const evidence = [], byCall = new Map(reservations.map(row => [row.callId, row]));
  let status: Gateway['status'] = invocations.length ? 'settled' : 'not_applicable_zero_calls';
  for (const invocation of invocations) {
    const row = byCall.get(invocation.callId), task = tasks.get(invocation.taskId), run = runs.find(run => run.id === invocation.runId);
    if (!row || !task || !run || invocation.scopeId !== scopeId || run.taskId !== task.id || invocation.actorId !== task.ownerId
      || row.scopeId !== scopeId || row.scopeKind !== scopeKind || row.tenantId !== tenantId || row.workspaceId !== null
      || row.runId !== run.id || row.stepId !== invocation.stepId || row.actionId !== invocation.actionId
      || row.actorId !== invocation.actorId || row.requestId !== invocation.callId || row.idempotencyKey !== invocation.callId
      || row.sceneCode !== invocation.sceneCode || invocation.sceneCode !== task.sceneCode
      || !isGatewayConfig(invocation.configuration) || hash(invocation.configuration) !== invocation.configurationHash
      || (scopeKind === 'TENANT' ? !('tenantId' in invocation.configuration) || invocation.configuration.tenantId !== tenantId
        : 'tenantId' in invocation.configuration || invocation.configuration.configurationScope.kind !== 'platform')
      || row.configurationHash !== invocation.configurationHash || row.configRevision !== invocation.configuration.configRevision
      || row.priceVersion !== invocation.priceVersion) return null;
    let state: 'settled' | 'released' | 'pending';
    if (row.status === 'settled' || row.status === 'released') {
      const final = await readFinalGatewayUsage(tx, invocation, scopeKind, tenantId, row);
      if (!final || final.status !== row.status) return null;
      state = final.status;
    } else {
      if (row.status !== 'reserved' && row.status !== 'pending_reconciliation'
        || row.status === 'reserved' && !['not_dispatched', 'dispatched'].includes(row.dispatchState)
        || row.status === 'pending_reconciliation' && row.dispatchState !== 'unknown'
        || row.actualTokens !== null || row.actualCalls !== null || row.actualMoney !== null) return null;
      state = 'pending';
      if (row.status === 'pending_reconciliation') status = 'pending_unknown';
      else if (status !== 'pending_unknown') status = 'unsettled';
    }
    evidence.push([invocation.id, invocation.callId, row.id, state]);
  }
  // Zero is observed only after complete bounded reads of both registrations
  // and their original reservation associations. A missing match is not zero.
  return { taskIds, invocationCount: invocations.length,
    status,
    evidenceRef: 'original-task-gateway:' + hash({ scopeId, task: context.task, collaboration: context.collaboration,
      members: [...tasks.values()].map(watermark).sort((a, b) => String(a[0]).localeCompare(String(b[0]))), evidence }) };
}

async function readResources(tx: Tx, context: Omit<Context, 'signal'> & { memberTaskIds: string[] }, runs: Run[]): Promise<Resources | null> {
  if (!identifier(context.resourceOriginRunId)) return null;
  const totals = resources.map(resource => ({ resource, consumed: 0, reserved: 0, pending: 0 }));
  for (const taskId of context.memberTaskIds) {
    const runId = taskId === context.task.taskId ? context.resourceOriginRunId : runs.find(run => run.taskId === taskId && run.sequence === 1)?.id;
    if (!runId || !runs.some(run => run.id === runId && run.taskId === taskId && run.sequence === 1)) return null;
    const original = await readOriginalTaskResourceUsageOn(tx, { scopeId: context.scopeId, taskId, runId });
    if (!original || original.length !== resources.length || new Set(original.map(row => row.resource)).size !== resources.length) return null;
    for (const row of original) {
      const total = totals.find(total => total.resource === row.resource);
      if (!total) return null;
      for (const key of ['consumed', 'reserved', 'pending'] as const) {
        if (!Number.isSafeInteger(row[key]) || row[key] < 0 || !Number.isSafeInteger(total[key] + row[key])) return null;
        total[key] += row[key];
      }
    }
  }
  return { taskIds: context.memberTaskIds, usage: totals };
}
