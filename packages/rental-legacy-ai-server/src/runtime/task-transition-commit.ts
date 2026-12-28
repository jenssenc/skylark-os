/** Keep Rental's original transaction, current owner check and checkpoint evidence.
 * The public projection computes predicates and event fields but performs no writes. */
import type { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { taskTransitionProjection, type AiTaskTransitionStateDraft } from '@rental-os/ai-native-server/task-transitions';
import type { AiTaskTransitionRequestDraft, AiTaskTransitionDecisionDraft } from '@rental-os/platform-contracts/ai-task';
import { AiTaskRepositoryError } from '../task-errors';
import type { TaskPersistenceRepository } from './task-persistence.repository';

export const taskTransitionCommandSchema = taskTransitionProjection.commandSchema();
export const taskTransitionSelect = taskTransitionProjection.taskSelect;
const conflict = () => new AiTaskRepositoryError("AI_REVISION_CONFLICT");
export class AiTaskTransitionResultUnknownError extends Error {
  readonly code = 'AI_RESULT_UNKNOWN';
  readonly retryable = false;
  readonly nextAction = 'reconcile';
  constructor() { super('AI_RESULT_UNKNOWN'); }
}

export type TaskTransitionCommand = z.infer<typeof taskTransitionCommandSchema>;
type Access = Awaited<ReturnType<TaskPersistenceRepository['resolveAccess']>>;
type Task = Prisma.AiTaskGetPayload<{ select: typeof taskTransitionSelect }>;
type Checkpoint = {
  decide(state: AiTaskTransitionStateDraft, request: AiTaskTransitionRequestDraft): AiTaskTransitionDecisionDraft;
  payload(runRevision: number | null): Prisma.InputJsonObject;
};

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
