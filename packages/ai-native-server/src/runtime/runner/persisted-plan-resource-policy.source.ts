import type { TaskPersistenceRepository } from '../task-persistence.repository';
import type { Prisma } from '@prisma/client';
import type { AiTaskExecutionLease, AiTaskExecutionPolicy, AiTaskExecutionPolicySource } from '../task-execution-budget.ports';
import { AiTaskExecutionBudgetError } from '../task-execution-budget.ports';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { consumeOriginalTaskRunPlanObservation, consumeOriginalTaskRunAccountingObservation, type TaskRunPlanRepository } from './task-run-plan.repository';
import type { AiTaskRunnerPlan, AiTaskRunnerTaskMetadata } from '@rental-os/platform-server/ai-runtime';

/** Preparation, execution and historical reads use the same immutable resource origin.
 * Lease changes and ordinary task revisions never renew the limits. */
export function savedPlanResourcePolicy(taskId: string, plan: Pick<AiTaskRunnerPlan, 'runId' | 'steps' | 'limits'>): AiTaskExecutionPolicy {
  const { maxSteps, maxCalls, maxTotalMs, maxOutputBytes } = plan.limits;
  if ([maxSteps, maxCalls, maxTotalMs, maxOutputBytes].some(value => !Number.isSafeInteger(value) || value <= 0))
    throw new AiTaskExecutionBudgetError('AI_RUN_LIMIT');
  const stable = { version: 'saved-plan-resource-1', taskId, runId: plan.runId, steps: plan.steps, limits: plan.limits };
  return { version: stable.version, fingerprint: requestFingerprint(stable), limits: {
    steps: BigInt(maxSteps), calls: BigInt(maxCalls), active_ms: BigInt(maxTotalMs), output_bytes: BigInt(maxOutputBytes) } };
}

/** Independent readers retain preparation -> metadata -> plan/origin. Project
 * only those ports: a same-named observation method cannot opt the host into a
 * public Native or expose the public readInTransaction capability. */
export function createIndependentTaskResourcePolicy(
  tasks: Pick<TaskPersistenceRepository, 'readMetadata'>,
  plans: Pick<TaskRunPlanRepository, 'resolve'> & Partial<Pick<TaskRunPlanRepository, 'resourceOrigin'>>,
  preparation?: import('./task-run-preparation.ports').AiTaskPreparationPolicySource,
) {
  if (typeof tasks?.readMetadata !== 'function' || typeof plans?.resolve !== 'function')
    throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
  const source = new PersistedPlanResourcePolicySource(tasks, {
    resolve: (...args) => plans.resolve(...args),
    ...(plans.resourceOrigin ? { resourceOrigin: (...args: Parameters<TaskRunPlanRepository['resourceOrigin']>) => plans.resourceOrigin!(...args) } : {}),
  }, preparation);
  return Object.freeze({ resolve: source.resolve.bind(source), resolveReconciliation: source.resolveReconciliation.bind(source) });
}

/** New reservations require today's execution policy. Original accounting
 * reads the immutable saved bounds under current task/lease authorization.
 * Neither mode grants permission; recovery cannot mint a fresh allowance.
 */
export class PersistedPlanResourcePolicySource implements AiTaskExecutionPolicySource {
  private readonly workPlan?: ReturnType<typeof consumeOriginalTaskRunPlanObservation>;
  private readonly accountingPlan?: ReturnType<typeof consumeOriginalTaskRunAccountingObservation>;
  constructor(private readonly tasks: Pick<TaskPersistenceRepository, 'readMetadata'>,
    private readonly plans: Pick<TaskRunPlanRepository, 'resolve'> & Partial<Pick<TaskRunPlanRepository, 'resourceOrigin' | 'withRunObservation'>>,
    private readonly preparation?: import('./task-run-preparation.ports').AiTaskPreparationPolicySource,
    /** Only the strict resource factory supplies these original participants. */
    private readonly native?: {
      metadata(taskId: string, transaction: Prisma.TransactionClient): ReturnType<TaskPersistenceRepository['readMetadata']>;
      preparation(taskId: string, lease: AiTaskExecutionLease, originalOnly: boolean,
        transaction: Prisma.TransactionClient): ReturnType<import('./task-run-preparation.ports').AiTaskPreparationPolicySource['resourcePolicy']>;
      planObservation?: object;
      accountingPlanObservation?: object;
    }) {
    if (typeof tasks?.readMetadata !== 'function' || typeof plans?.resolve !== 'function') {
      throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    }
    if (native && (typeof native.metadata !== 'function' || typeof native.preparation !== 'function'
      || typeof plans.withRunObservation !== 'function' || typeof plans.resourceOrigin !== 'function'))
      throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    if (native?.planObservation) this.workPlan = consumeOriginalTaskRunPlanObservation(native.planObservation, plans);
    if (native?.accountingPlanObservation) this.accountingPlan = consumeOriginalTaskRunAccountingObservation(native.accountingPlanObservation, plans);
  }

  async resolve(taskId: string, presented: AiTaskExecutionLease) {
    return this.read(taskId, presented, false);
  }

  /** Original resource bounds only, never a source for initialize/reserve. */
  async resolveReconciliation(taskId: string, presented: AiTaskExecutionLease) {
    return this.read(taskId, presented, true);
  }

  /** Supplied Native already belongs to the original strict participant. No
   * root fallback is permitted after a failed/expired Native observation. */
  readInTransaction(taskId: string, lease: AiTaskExecutionLease, reconciliation: boolean, transaction: Prisma.TransactionClient): Promise<AiTaskExecutionPolicy> {
    if (!this.native || !transaction || '$transaction' in transaction) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    return this.read(taskId, lease, reconciliation, transaction);
  }

  private async read(taskId: string, presented: AiTaskExecutionLease, reconciliation: boolean, transaction?: Prisma.TransactionClient): Promise<AiTaskExecutionPolicy> {
    const lease = structuredClone(presented);
    if (!lease || lease.taskId !== taskId) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    if (this.native && !transaction) return this.plans.withRunObservation!({ ...lease, expiresAt: '' }, tx => {
      if (!tx) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      return this.readInTransaction(taskId, lease, reconciliation, tx);
    });
    const prepared = transaction && this.native
      ? await this.native.preparation(taskId, { ...lease, expiresAt: '' } as AiTaskExecutionLease, reconciliation, transaction)
      : await this.preparation?.resourcePolicy(taskId, { ...lease, expiresAt: '' } as AiTaskExecutionLease, reconciliation);
    if (prepared) return prepared;
    const metadata = structuredClone(await (transaction && this.native ? this.native.metadata(taskId, transaction) : this.tasks.readMetadata(taskId)));
    if (metadata.taskId !== taskId) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    const observedLease = { ...lease, expiresAt: '' };
    const observe = async (native?: Prisma.TransactionClient) => {
      // Preparation and metadata retain their own authority and original order.
      // Work and the original empty-deadline accounting projection have
      // independent ports. Neither carries authority from preparation/metadata.
      const reader = reconciliation
        ? !('purpose' in lease && lease.purpose === 'recovery_only') ? this.accountingPlan : undefined
        : this.workPlan;
      const grouped = reader && native ? await reader(observedLease, native, metadata as AiTaskRunnerTaskMetadata) : undefined;
      const current = grouped?.plan ?? structuredClone(await this.plans.resolve(metadata as AiTaskRunnerTaskMetadata,
        observedLease, reconciliation, reconciliation, native));
      if (current.taskId !== taskId || current.runId !== lease.runId) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      const plan = grouped?.origin ?? (this.plans.resourceOrigin ? await this.plans.resourceOrigin(current, observedLease, reconciliation, native) : current);
      return savedPlanResourcePolicy(taskId, plan);
    };
    // Preparation -> metadata -> plan/origin retain their original order.
    // The selected work group owns its entry/exit authority; all other checks
    // stay in place. Legacy suppliers retain independent root observations.
    if (transaction) return observe(transaction);
    return this.plans.withRunObservation ? this.plans.withRunObservation(observedLease, observe) : observe();
  }
}
