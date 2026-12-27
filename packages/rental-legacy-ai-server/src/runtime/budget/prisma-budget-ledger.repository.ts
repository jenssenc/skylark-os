/** The original ledger owns reservation, accounting and idempotency. Rental
 * additionally locks and checks GUI control in that same dispatch transaction. */
import { hasRentalBusinessTenantFence } from '@rental-os/rental-core/postgres-business-fence';
import { HostBudgetLedgerRepository, BudgetError, type BudgetLedgerDatabase,
  type HostBudgetLedgerHooks, type BudgetDispatchCheck } from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';
import { assertOriginalGuiStepDispatchIn } from '../task-gui-step-guard';
import { AiTaskRepositoryError } from '../task-persistence.repository';

export { readOriginalBudgetRecord, type BudgetLedgerDatabase }
  from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';
export type BudgetLedgerTransactionHooks = HostBudgetLedgerHooks;

const assertRentalDispatch: BudgetDispatchCheck = async (tx, current) => {
  const { scope, stepId, runId } = current.association;
  if (hasRentalBusinessTenantFence() && scope.kind === 'workspace') {
    const step = await tx.aiStep.findFirst({ where: { id: stepId, runId, scopeId: current.scopeId }, select: { taskId: true } });
    const task = step && await tx.aiTask.findFirst({ where: { id: step.taskId, scopeId: current.scopeId, ownerId: current.actorId,
      scopeKind: 'WORKSPACE', scope: { is: { kind: 'WORKSPACE', tenantId: scope.tenantId, workspaceId: scope.workspaceId } } },
      select: { id: true, scopeId: true, ownerKind: true, audience: true } });
    if (!task) throw new BudgetError('FORBIDDEN');
    if (task.ownerKind === 'USER' && task.audience === 'OPERATOR') {
      // The original ledger's dispatch stamp is the handoff to the
      // provider. Compare control before committing that stamp, while
      // the same Task lock also excludes a concurrent control change.
      try { await assertOriginalGuiStepDispatchIn(tx, task, scope.tenantId, current.actorId); }
      catch (error) {
        if (error instanceof AiTaskRepositoryError && error.code === 'AI_ACCESS_DENIED') throw new BudgetError('FORBIDDEN');
        throw error;
      }
    }
  }
};

export class PrismaBudgetLedgerRepository extends HostBudgetLedgerRepository {
  constructor(db: BudgetLedgerDatabase, hooks: BudgetLedgerTransactionHooks, clock?: () => Date) {
    super(db, hooks, assertRentalDispatch, clock);
  }
}
