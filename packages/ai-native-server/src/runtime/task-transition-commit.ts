/** Both hosts derive the same Task/Run CAS and event from their own locked facts.
 * Only the internal adapters below touch a transaction; projections cannot commit. */
import { prismaRuntime } from '@rental-os/platform-server/prisma-runtime';
import { randomUUID } from 'node:crypto';
import type { AiTaskRunnerLease } from '@rental-os/platform-server/ai-runtime';
import type { Prisma, AiTaskStatus } from '@prisma/client';
import { z } from 'zod';
import { AI_TASK_DRAFT_VERSION, AI_TASK_STATUSES_DRAFT, AI_TASK_TRANSITION_REASONS_DRAFT, type AiTaskEventDraft,
  type AiTaskTransitionRequestDraft, type AiStepStatusDraft, type AiStepStateDraft, type AiTaskTransitionDecisionDraft } from '@rental-os/platform-contracts/ai-task';
import { AiTaskRepositoryError } from '../task-errors';
import type { TaskPersistenceRepository } from './task-persistence.repository';
import { evaluateAiTaskTransitionDraft, evaluateAiTaskAdmissionTransitionDraft, type AiTaskTransitionStateDraft } from './task-transition-draft';

function commandSchema() {
  const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
  const revision = z.number().int().min(1).max(4294967294);
  const leaseSchema = z.object({
    runId: id, holderId: id, revision,
    fencingToken: z.string().regex(/^[1-9][0-9]{0,19}$/u)
  }).strict();
  return z.object({
    taskId: id, expectedRevision: revision,
    to: z.enum(AI_TASK_STATUSES_DRAFT), reason: z.enum(AI_TASK_TRANSITION_REASONS_DRAFT), lease: leaseSchema.optional()
  }).strict().refine(value => value.to === "cancel_requested" ? value.lease === undefined : value.lease !== undefined);
}
export const taskTransitionCommandSchema = commandSchema();
export const taskTransitionSelect = Object.freeze({
  id: true, scopeId: true, status: true, revision: true, contractVersion: true,
  eventCursor: true, cancelRequestedAt: true
} satisfies Prisma.AiTaskSelect);
const stepSelect = Object.freeze({ id: true, runId: true, sequence: true, revision: true, actionId: true, requestFingerprint: true,
  status: true, effect: true } satisfies Prisma.AiStepSelect);
const maxCursor = 18446744073709551615n;
const conflict = () => new AiTaskRepositoryError("AI_REVISION_CONFLICT");
export class AiTaskTransitionResultUnknownError extends Error {
  readonly code = 'AI_RESULT_UNKNOWN';
  readonly retryable = false;
  readonly nextAction = 'reconcile';
  constructor() { super('AI_RESULT_UNKNOWN'); }
}

export type TaskTransitionCommand = z.infer<typeof taskTransitionCommandSchema>;

// 租约到期只允许收回持有权。调用方须在同一事务核清步骤、用量和收据，失败时一并回滚。
export async function retireExpiredLease(tx: Prisma.TransactionClient, run: Pick<Prisma.AiRunGetPayload<{}>, 'id' | 'scopeId'
  | 'taskId' | 'revision' | 'status' | 'leaseOwnerId' | 'leaseExpiresAt' | 'fencingToken'>, now: Date) {
  if (!run.leaseOwnerId || !run.leaseExpiresAt || run.leaseExpiresAt > now) throw conflict();
  const retired = await tx.aiRun.updateMany({ where: { scopeId: run.scopeId, taskId: run.taskId, id: run.id,
    revision: run.revision, status: run.status, leaseOwnerId: run.leaseOwnerId, leaseExpiresAt: run.leaseExpiresAt,
    fencingToken: run.fencingToken }, data: { leaseOwnerId: null, leaseExpiresAt: null, revision: { increment: 1 } } });
  if (retired.count !== 1) throw conflict();
}

/** Only for an owner-controlled transition under the Task lock. Acquire and release
 * the sole idle Run inside this transaction, never hand its lease to an executor. */
export async function holdIdleTaskRun(tx: Prisma.TransactionClient, scopeId: string, taskId: string, ownerId: string,
  status: 'QUEUED' | 'RUNNING', until: Date): Promise<AiTaskRunnerLease> {
  const [run, extra] = await tx.aiRun.findMany({ where: { scopeId, taskId }, take: 2 });
  if (!run || extra || run.sequence !== 1 || run.actorKind !== 'USER' || run.actorId !== ownerId
    || run.status !== status || run.leaseOwnerId || run.leaseExpiresAt || run.endedAt
    || (run.status === 'RUNNING') !== !!run.startedAt) throw conflict();
  const holderId = randomUUID();
  const acquired = await tx.aiRun.updateMany({ where: { scopeId, taskId, id: run.id, status: run.status,
    revision: run.revision, fencingToken: run.fencingToken, leaseOwnerId: null, leaseExpiresAt: null },
    data: { leaseOwnerId: holderId, leaseExpiresAt: until, revision: { increment: 1 }, fencingToken: { increment: 1 } } });
  if (acquired.count !== 1) throw conflict();
  return { taskId, runId: run.id, holderId, revision: run.revision + 1, expiresAt: until.toISOString(),
    fencingToken: run.fencingToken.plus(1).toFixed(0) };
}

export async function releaseIdleTaskRun(tx: Prisma.TransactionClient, scopeId: string, lease: AiTaskRunnerLease, revision: number, now: Date) {
  const released = await tx.aiRun.updateMany({ where: { scopeId, taskId: lease.taskId, id: lease.runId, revision,
    leaseOwnerId: lease.holderId, leaseExpiresAt: { gt: now }, fencingToken: lease.fencingToken },
    data: { leaseOwnerId: null, leaseExpiresAt: null, revision: { increment: 1 } } });
  if (released.count !== 1) throw conflict();
}

type Access = Awaited<ReturnType<TaskPersistenceRepository['resolveAccess']>>;
type Task = Prisma.AiTaskGetPayload<{ select: typeof taskTransitionSelect }>;
type Step = Prisma.AiStepGetPayload<{ select: typeof stepSelect }>;
type Checkpoint = {
  decide(state: AiTaskTransitionStateDraft, request: AiTaskTransitionRequestDraft): AiTaskTransitionDecisionDraft;
  payload(runRevision: number | null): Prisma.InputJsonObject;
};

function reservation(task: Task, input: TaskTransitionCommand, where: Prisma.AiTaskWhereInput) {
  if (task.contractVersion !== AI_TASK_DRAFT_VERSION || !AI_TASK_STATUSES_DRAFT.some(status => status === task.status.toLowerCase()))
    throw new AiTaskRepositoryError('AI_INVALID_INPUT');
  if (task.revision !== input.expectedRevision || task.eventCursor < 0n || task.eventCursor >= maxCursor) throw conflict();
  return {
    task: {
      where: { ...where, scopeId: task.scopeId, revision: task.revision, eventCursor: task.eventCursor, status: task.status },
      data: { revision: { increment: 1 }, eventCursor: { increment: 1n } }
    },
    steps: { where: { scopeId: task.scopeId, taskId: task.id }, select: stepSelect,
      orderBy: [{ runId: 'asc' }, { sequence: 'asc' }], take: 1001 } satisfies Prisma.AiStepFindManyArgs
  };
}

function admissionQuery(task: Task, rows: Step[], input: TaskTransitionCommand) {
  // Only a persisted original charge under this Task lock may explain a
  // PENDING admission whose reply was lost. This witness is server-read,
  // not a command field, effect receipt, cleanup ticket or execution grant.
  const pending = input.to === 'waiting_external' && input.lease
    ? rows.filter(row => row.runId === input.lease!.runId && row.status === 'PENDING' && row.effect === 'NONE') : [];
  if (!pending.length) return null;
  const query = { where: {
    scopeId: task.scopeId, taskId: task.id, runId: input.lease!.runId, amount: { gt: 0n },
    status: { in: ['RESERVED', 'UNKNOWN'] }, resource: { in: ['STEPS', 'ACTIVE_MS', 'OUTPUT_BYTES'] },
    OR: pending.map(row => ({ stepId: row.id, actionId: row.actionId, stepFingerprint: row.requestFingerprint }))
  }, select: { stepId: true, actionId: true } } satisfies Prisma.AiTaskExecutionChargeFindFirstArgs;
  return { query, match: (row: { stepId: string | null; actionId: string | null }) =>
    pending.find(step => step.id === row.stepId && step.actionId === row.actionId) };
}

// Name the result so declaration emit keeps the default Prisma arguments on
// @prisma/client instead of importing the selected host's runtime/library.
type TransitionProjection = {
  run: Prisma.AiRunUpdateManyArgs | undefined;
  change: Required<Pick<Prisma.AiTaskUpdateManyArgs, 'where' | 'data'>>;
  audit: Omit<Prisma.AiTaskEventUncheckedCreateInput, 'payload'> & { payload: Prisma.InputJsonObject };
  event: Extract<AiTaskEventDraft, { type: 'task.transition' }>;
  runRevision: number | null;
};

function project(task: Task, rows: Step[], command: TaskTransitionCommand, settleCancellation: boolean,
  current: Pick<Access, 'where' | 'actorId' | 'actorKind' | 'now'>, admittedStep?: Step,
  checkpoint?: Pick<Checkpoint, 'decide'>): TransitionProjection {
  const input = { ...command };
  const occurredAt = current.now.toISOString();
  const state: AiTaskTransitionStateDraft = {
    contractVersion: AI_TASK_DRAFT_VERSION, taskId: task.id, revision: task.revision,
    status: task.status.toLowerCase() as AiTaskTransitionStateDraft["status"],
    steps: rows.map(row => ({
      stepId: row.id, runId: row.runId, sequence: row.sequence, revision: row.revision, actionId: row.actionId,
      outcome: { status: row.status.toLowerCase() as AiStepStatusDraft, effect: row.effect.toLowerCase() as AiStepStateDraft["outcome"]["effect"] }
    }))
  };
  // Runner counters describe this run, while task completion covers all
  // persistent runs. A failed successor cannot erase completed ancestors.
  if (!settleCancellation && input.to === 'failed' && input.reason === 'execution_failed'
    && rows.some(row => row.status === 'SUCCEEDED') && !rows.every(row => row.status === 'SUCCEEDED')) {
    input.to = 'partially_succeeded';
    input.reason = 'completed';
  }
  if (settleCancellation) {
    if (task.status !== 'CANCEL_REQUESTED') throw new AiTaskRepositoryError('AI_INVALID_INPUT');
    if (rows.some(row => row.effect === 'COMMITTED')) {
      input.to = rows.every(row => row.status === 'SUCCEEDED') ? 'succeeded' : 'partially_succeeded';
    }
  }
  const request: AiTaskTransitionRequestDraft = {
    contractVersion: AI_TASK_DRAFT_VERSION, taskId: task.id, expectedRevision: task.revision,
    to: input.to, reason: input.reason, occurredAt,
    initiator: input.lease ? { kind: "worker", id: input.lease.holderId } : { kind: current.actorKind === "AUTOMATION" ? "system" : "user", id: current.actorId }
  };
  const decision = checkpoint ? checkpoint.decide(state, request) : admittedStep ? evaluateAiTaskAdmissionTransitionDraft(state, request, {
    stepId: admittedStep.id, runId: admittedStep.runId, stepRevision: admittedStep.revision, actionId: admittedStep.actionId
  }) : evaluateAiTaskTransitionDraft(state, request);
  if (!decision.allowed) throw new AiTaskRepositoryError("AI_INVALID_INPUT");
  let run: Prisma.AiRunUpdateManyArgs | undefined;
  if (input.lease) {
    const lease = input.lease;
    const terminal = ['succeeded', 'partially_succeeded', 'failed', 'cancelled'].includes(input.to);
    // Aggregate completion includes older runs. Close only the held run,
    // deriving its outcome from its own steps rather than copying a
    // partially-successful task onto a failed or successful successor.
    const runSteps = rows.filter(row => row.runId === lease.runId);
    const runStatus: AiTaskStatus = input.to === 'cancelled' ? 'CANCELLED'
      : input.to === 'succeeded' || (runSteps.length > 0 && runSteps.every(row => row.status === 'SUCCEEDED')) ? 'SUCCEEDED'
        : runSteps.some(row => row.status === 'SUCCEEDED') ? 'PARTIALLY_SUCCEEDED'
          : input.reason === 'cancel_settled' ? 'CANCELLED' : 'FAILED';
    run = {
      where: {
        id: lease.runId, scopeId: task.scopeId, taskId: task.id, revision: lease.revision,
        fencingToken: new prismaRuntime.Decimal(lease.fencingToken), leaseOwnerId: lease.holderId,
        leaseExpiresAt: { gt: current.now }, actorKind: current.actorKind, actorId: current.actorId,
        status: { in: ["QUEUED", "RUNNING"] }
      },
      // Activation/finalization belongs to this task+run transaction,
      // not lease acquisition/release. A resume must preserve the original
      // start time; old missing timestamps are not fabricated as history.
      data: { revision: { increment: 1 },
        ...(terminal ? { status: runStatus, endedAt: current.now }
          : input.to === 'running' ? { status: 'RUNNING' as const,
            ...(task.status === 'QUEUED' ? { startedAt: current.now } : {}) } : {}) }
    };
  }
  const change = {
    where: { ...current.where, scopeId: task.scopeId, revision: decision.nextRevision, eventCursor: task.eventCursor + 1n, status: task.status },
    data: {
      status: input.to.toUpperCase() as AiTaskStatus,
      ...(input.to === "cancel_requested" ? { cancelRequestedAt: current.now } : {})
    }
  };
  const event: AiTaskEventDraft = {
    contractVersion: AI_TASK_DRAFT_VERSION, taskId: task.id, cursor: (task.eventCursor + 1n).toString(),
    taskRevision: decision.nextRevision, occurredAt, type: "task.transition",
    data: { from: state.status, to: input.to, reason: input.reason }
  };
  const audit = {
    scopeId: task.scopeId, taskId: task.id, cursor: task.eventCursor + 1n,
    taskRevision: decision.nextRevision, type: event.type, occurredAt: current.now,
    // The initiator belongs to the audit envelope, not the wire payload.
    payload: { data: event.data, initiator: { ...request.initiator, actorKind: current.actorKind, actorId: current.actorId } }
  };
  return { run, change, audit, event, runRevision: input.lease ? input.lease.revision + 1 : null };
}

/** No Client, authority or permit. A projection is neither a receipt nor a grant. */
export const taskTransitionProjection = Object.freeze({
  commandSchema, taskSelect: taskTransitionSelect, reservation, admissionQuery, project
});

export async function lockTaskTransition(tx: Prisma.TransactionClient, initial: Access, task: Task,
  input: TaskTransitionCommand, beforeWrite: () => void) {
  const { task: reservation, steps } = taskTransitionProjection.reservation(task, input, initial.where);
  beforeWrite();
  const reserved = await tx.aiTask.updateMany(reservation);
  if (reserved.count !== 1) throw conflict();
  return tx.aiStep.findMany(steps);
}

export async function recordTaskTransition(tx: Prisma.TransactionClient, initial: Access, task: Task,
  rows: Awaited<ReturnType<typeof lockTaskTransition>>, input: TaskTransitionCommand, settleCancellation: boolean,
  revalidate: () => Promise<Access>, checkpoint?: Checkpoint) {
  const evidence = taskTransitionProjection.admissionQuery(task, rows, input);
  const charge = evidence && await tx.aiTaskExecutionCharge.findFirst(evidence.query);
  const admittedStep = charge ? evidence.match(charge) : undefined;
  // Reauthorize after awaited reads/lock acquisition, before any status/event commit.
  const current = await revalidate();
  if (initial.bindingKey !== current.bindingKey) throw new AiTaskRepositoryError("AI_ACCESS_DENIED");
  const { run, change, audit, event, runRevision } = taskTransitionProjection.project(
    task, rows, input, settleCancellation, current, admittedStep, checkpoint);
  if (run && (await tx.aiRun.updateMany(run)).count !== 1) throw conflict();
  if ((await tx.aiTask.updateMany(change)).count !== 1) throw conflict();
  await tx.aiTaskEvent.create({ data: { ...audit, payload: {
    ...audit.payload, ...(checkpoint ? checkpoint.payload(runRevision) : {})
  } }, select: { cursor: true } });
  return { event, runRevision };
}
