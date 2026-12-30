/** Rental compatibility entry. All repositories and business participants share
 * this one public transaction boundary; deployment selection stays in the adapter. */
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { AiTaskRepositoryError } from '../task-errors';
import type { AiTaskTransactionReference } from '../task-transactions';
import type { Prisma } from '@prisma/client';
import { hasRentalBusinessTenantFence } from '@rental-os/rental-core/postgres-business-fence';
import { createAiTaskTransactionBoundary, type AiTaskTransactionAuthority as PublicAuthority } from '../task-transactions';
export type { AiTaskTransactionReference } from '../task-transactions';
export { holdAiTaskDeploymentAdmission } from './rental-adapters/task-deployment-admission';
export type AiTaskTransactionAuthority = PublicAuthority<Prisma.TransactionClient>;

export const rentalTaskTransactions = createAiTaskTransactionBoundary<Prisma.TransactionClient>({ isRequired: hasRentalBusinessTenantFence });
export const { withAiTaskTransactionAuthority, withAiTaskTransaction, withHeldAiTaskTransaction,
  hasAiTaskTransactionAuthority } = rentalTaskTransactions;

/** Capture immutable execution identities for the selected host. Re-read in the
 * original transaction before commit. The resource repository separately checks
 * the live lease, its owner, fence, deadline and the original time charge. */
export async function readOriginalRecoveryOrigin(
  reader: Partial<Pick<Prisma.TransactionClient, 'aiRun' | 'aiStep' | 'aiTaskRunPlan'>>,
  task: { id: string; scopeId: string },
  actor: { kind: 'USER'; id: string } | { kind: 'CUSTOMER'; id: string; toolCode: string; toolVersion: string }
) {
  if (typeof reader.aiRun?.findMany !== 'function' || typeof reader.aiStep?.findMany !== 'function'
    || typeof reader.aiTaskRunPlan?.findMany !== 'function') throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  const where = { scopeId: task.scopeId, taskId: task.id };
  const runs = await reader.aiRun.findMany({ where, orderBy: { sequence: 'asc' }, take: 1001,
    select: { id: true, taskId: true, scopeId: true, sequence: true, actorKind: true, actorId: true,
      resourceOriginRunId: true, inputReceiptId: true } });
  const steps = await reader.aiStep.findMany({ where, orderBy: { id: 'asc' }, take: 1001,
    select: { id: true, taskId: true, scopeId: true, runId: true, actionId: true, requestFingerprint: true,
      inputRef: true, toolCode: true, toolVersion: true, sequence: true } });
  const plans = await reader.aiTaskRunPlan.findMany({ where, orderBy: { runId: 'asc' }, take: 1001,
    select: { taskId: true, scopeId: true, runId: true, planHash: true } });
  const runIds = new Set(runs.map(run => run.id));
  if (!runs.length || runs.length > 1000 || steps.length > 1000 || plans.length > 1000
    || runs.some(run => run.scopeId !== task.scopeId || run.taskId !== task.id || run.actorKind !== actor.kind || run.actorId !== actor.id)
    || steps.some(step => step.scopeId !== task.scopeId || step.taskId !== task.id || !runIds.has(step.runId)
      || actor.kind === 'CUSTOMER' && (step.toolCode !== actor.toolCode || step.toolVersion !== actor.toolVersion))
    || plans.some(plan => plan.scopeId !== task.scopeId || plan.taskId !== task.id || !runIds.has(plan.runId)))
    throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
  const planned = new Set(plans.map(plan => plan.runId));
  return {
    fingerprint: requestFingerprint(JSON.parse(JSON.stringify({ runs, steps, plans }))),
    accepts: (ref: AiTaskTransactionReference) => (ref.kind === 'task' || ref.kind === 'task_control')
      && ref.taskId === task.id && (ref.kind === 'task' || ref.operation === undefined
        && typeof ref.recoveryRunId === 'string' && planned.has(ref.recoveryRunId))
  };
}
