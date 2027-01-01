/** Public persistence of the original Task/Run and result facts. The host must
 * supply current action/source authorities and a strict transaction participant. */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { isStrictAiTaskTransactionBoundary, type AiTaskTransactionAuthority, type AiTaskTransactionBoundary } from './task-transactions';
import { TaskPersistenceRepository } from './runtime/task-persistence.repository';
import { TaskCreationPersistenceRepository, type AiTaskCreationAuthority,
  type AiTaskCreationReceiptAuthority } from './runtime/task-creation-persistence.repository';
import { AiTaskResultRepository, type AiTaskResultProjection, type AiTaskResultSourceAuthority } from './runtime/runner/ai-task-result.repository';
import { AiTaskRepositoryError } from './task-errors';

export type { AiTaskRepositoryAuthority, AiTaskRepositoryOperation } from './runtime/task-persistence.repository';
export type { AiTaskCreationAuthority, AiTaskCreationReceiptAuthority, AiTaskResultProjection, AiTaskResultSourceAuthority };
export { aiTaskAssignmentCreationKey } from './runtime/task-creation-persistence.repository';
/** Direct scene participants inherit the selected AI body's protected view. */
export { bindAiBodyStorageTransaction, createAiBodyStorageDatabase } from './runtime/privacy/prisma-ai-body-storage';
export { AI_RETENTION_POLICY, retentionDeadline } from './privacy/retention-policy';
export { PrismaSubscriptionBudgetReader } from './runtime/budget/prisma-subscription-budget-reader';
type Database = ConstructorParameters<typeof TaskPersistenceRepository>[0] & ConstructorParameters<typeof TaskCreationPersistenceRepository>[0]
  & ConstructorParameters<typeof AiTaskResultRepository>[0];
type Authority = AiTaskTransactionAuthority<Prisma.TransactionClient>;

/** Result-only participant for a bound request/worker. It reuses the original
 * access and artifact readers without fabricating unused creation authority. */
export function createPublicAiTaskResultReader(input: {
  db: ConstructorParameters<typeof AiTaskResultRepository>[0] & ConstructorParameters<typeof TaskPersistenceRepository>[0];
  actions: ConstructorParameters<typeof TaskPersistenceRepository>[1];
  transactions: AiTaskTransactionBoundary<Prisma.TransactionClient>;
  resultSources?: AiTaskResultSourceAuthority; clock?: () => Date;
}): Pick<ReturnType<typeof createPublicAiTaskPersistence>, 'readResult' | 'readRunResults'> {
  if (!isStrictAiTaskTransactionBoundary(input?.transactions)) throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  const clock = input.clock ?? (() => new Date());
  const tasks = new TaskPersistenceRepository(input.db, input.actions, clock, input.transactions);
  const results = new AiTaskResultRepository(input.db, tasks, clock, input.resultSources);
  return Object.freeze({ readResult: (value: unknown) => results.read(value),
    readRunResults: (value: unknown) => results.readRunResults(value) });
}

/** The application binds its real request or worker authority per operation.
 * Creation/source checks must use the same transaction or already held authority;
 * callers must not put a second writer or a model call behind those ports. */
export function createPublicAiTaskPersistence(input: {
  db: Database;
  actions: ConstructorParameters<typeof TaskPersistenceRepository>[1];
  creation: AiTaskCreationAuthority;
  creationReceipt: AiTaskCreationReceiptAuthority;
  transactions: AiTaskTransactionBoundary<Prisma.TransactionClient>;
  /** Applied to every body on this reader. Mandatory for CRM renewal and
   * for model steps with an original source manifest, even without citations. */
  resultSources?: AiTaskResultSourceAuthority;
  clock?: () => Date;
  newId?: () => string;
}) {
  if (typeof input?.db?.$transaction !== 'function' || typeof input.creation?.resolve !== 'function'
    || typeof input.creationReceipt?.resolve !== 'function') throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  const { db, actions, creation, creationReceipt } = input, clock = input.clock ?? (() => new Date());
  const boundary = input.transactions;
  if (!isStrictAiTaskTransactionBoundary(boundary))
    throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  const tasks = new TaskPersistenceRepository(db, actions, clock, boundary);
  const create = new TaskCreationPersistenceRepository(db, creation, clock, input.newId ?? randomUUID, boundary, undefined, true);
  const receipts = TaskCreationPersistenceRepository.originalReceiptReader(db, creationReceipt, boundary, clock);
  const results = new AiTaskResultRepository(db, tasks, clock, input.resultSources);
  const once = <T>(authority: Authority, work: () => Promise<T>) => boundary.withAiTaskTransactionAuthority(authority, work);
  return Object.freeze({
    create: (authority: Authority, command: unknown) => once(authority, () => create.create(command)),
    readCreation: receipts.readCreation,
    readMetadata: (taskId: string) => tasks.readMetadata(taskId),
    claimRun: (authority: Authority, command: unknown) => once(authority, () => tasks.claimRun(command)),
    claimRecoveryRun: (authority: Authority, command: unknown) => once(authority, () => tasks.claimRecoveryRun(command)),
    assertRecoveryRun: (lease: unknown) => tasks.assertRecoveryRun(lease),
    releaseRun: (authority: Authority, command: unknown) => once(authority, () => tasks.releaseRun(command)),
    readResult: (command: unknown) => results.read(command),
    readRunResults: (command: unknown) => results.readRunResults(command)
  });
}
