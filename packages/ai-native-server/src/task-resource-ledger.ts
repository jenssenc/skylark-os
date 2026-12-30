/** Public Task cumulative accounting. Reuses the original charge rows and
 * lease/CAS rules; model financial accounting remains in the separate ledger. */
import { isStrictAiTaskTransactionBoundary } from './task-transactions';
import { AiTaskExecutionBudgetError, type AiTaskExecutionPolicySource } from './runtime/task-execution-budget.ports';
import { TaskExecutionBudgetRepository } from './runtime/runner/task-execution-budget.repository';

export { AiTaskExecutionBudgetError, AiTaskExecutionPreReservationLimitError, isRecoveryTimeLease } from './runtime/task-execution-budget.ports';
export type { AiTaskExecutionBudgetPort, AiTaskExecutionLease, AiTaskExecutionChargeRequest,
  AiTaskExecutionEvidenceSource, AiTaskExecutionPolicySource, AiTaskExecutionChargeEvidence,
  AiTaskExecutionBudgetSnapshot, AiTaskExecutionChargeReceipt, AiTaskExecutionChargeTarget,
  AiTaskExecutionCounters, AiTaskExecutionMutation, AiTaskExecutionResource,
  AiTaskExecutionPolicy, AiTaskExecutionSettlementRequest } from './runtime/task-execution-budget.ports';
export type { AiTaskExecutionScopeSource } from './runtime/runner/task-execution-budget.repository';

/** Counter evidence is scoped to the original Step. A matching ID is not a dispatch grant. */
export { taskModelCountChargeId, isTaskModelCountCharge, taskStepChargesValid, reconcileTaskModelCountCharge }
  from './runtime/runner/task-model-count-charge';

type Repository = ConstructorParameters<typeof TaskExecutionBudgetRepository>;
type Boundary = import('./task-transactions').AiTaskTransactionBoundary<import('@prisma/client').Prisma.TransactionClient>;

/** Independent hosts keep their original current scope, policy and transaction
 * boundary. Only checked ledger operations leave this factory: no repository,
 * raw writer, collaboration binding or public read-observation capability does.
 * Recovery time always carries the original Run into the host participant. */
export function createIndependentAiTaskResourceLedger(input: {
  db: Repository[0];
  scopes: Repository[1];
  policies: Repository[2];
  evidence?: Repository[3];
  transactions: Pick<Boundary, 'withAiTaskTransaction'>;
  clock?: () => Date;
  /** Original host mode, independent of whether the boundary is registered as
   * strict. The public factory below always validates strict custody itself. */
  nativeScope?: boolean;
}) {
  if (typeof input?.transactions?.withAiTaskTransaction !== 'function')
    throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
  const repository = new TaskExecutionBudgetRepository(input.db, input.scopes, input.policies,
    input.evidence, input.clock ?? (() => new Date()), input.transactions,
    input.nativeScope ?? false, 'independent');
  return Object.freeze({
    initialize: repository.initialize.bind(repository),
    load: repository.load.bind(repository),
    reserve: repository.reserve.bind(repository),
    reserveStep: repository.reserveStep.bind(repository),
    reserveRecoveryTime: repository.reserveRecoveryTime.bind(repository),
    record: repository.record.bind(repository),
    reconcile: repository.reconcile.bind(repository),
    markUnknown: repository.markUnknown.bind(repository),
    rotateRunTime<T>(request: Parameters<TaskExecutionBudgetRepository['rotateRunTime']>[0], participant: {
      close: Parameters<TaskExecutionBudgetRepository['rotateRunTime']>[1]['close'];
      open(...args: Parameters<Parameters<TaskExecutionBudgetRepository['rotateRunTime']>[1]['open']>): Promise<T>;
    }, recoveryTime = false) {
      return repository.rotateRunTime(request, {
        close: typeof participant?.close === 'function' ? participant.close.bind(participant) : participant?.close,
        open: typeof participant?.open === 'function' ? participant.open.bind(participant) : participant?.open,
      }, recoveryTime);
    },
    finalizeReleasedRunTime(request: Parameters<TaskExecutionBudgetRepository['finalizeReleasedRunTime']>[0],
      participant: Pick<Parameters<TaskExecutionBudgetRepository['finalizeReleasedRunTime']>[1], 'measure' | 'verify'>) {
      return repository.finalizeReleasedRunTime(request, {
        measure: typeof participant?.measure === 'function' ? participant.measure.bind(participant) : participant?.measure,
        verify: typeof participant?.verify === 'function' ? participant.verify.bind(participant) : participant?.verify,
      });
    },
  });
}

export function createPublicAiTaskResourceLedger(input: {
  db: Repository[0];
  /** Use the supplied Native inside writes. `settle` and `settle_released_run`
   * use current original-result authority; only `write` admits new work. */
  scopes: Repository[1];
  policies: Required<AiTaskExecutionPolicySource>;
  evidence: NonNullable<Repository[3]>;
  transactions: Boundary;
  collaborationBudget?: object;
  clock?: () => Date;
}) {
  if (!isStrictAiTaskTransactionBoundary(input?.transactions) || typeof input.evidence?.read !== 'function'
    || typeof input.policies?.resolveReconciliation !== 'function')
    throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
  const repository = new TaskExecutionBudgetRepository(input.db, input.scopes, input.policies,
    input.evidence, input.clock ?? (() => new Date()), input.transactions, true);
  if (input.collaborationBudget) repository.bindCollaborationBudget(input.collaborationBudget);
  return repository;
}
