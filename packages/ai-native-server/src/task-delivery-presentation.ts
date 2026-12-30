/** Whitelist one original delivery read for the shared admin presentation.
 * Original observation owns current ACL, membership and both ledgers. This
 * adapter performs no dispatch, ledger write, extra read or automatic retry. */
import { AI_TASK_DELIVERY_VIEW_VERSION, isAiTaskDeliveryView,
  type AiTaskDeliveryViewDraft } from '@rental-os/platform-contracts/ai-task-delivery';
import { isAiTaskGoalVerificationRead, type AiTaskGoalVerificationReadDraft } from '@rental-os/platform-contracts/ai-goal-verification';
import type { createPublicTaskObservation, TaskDeliveryObservation } from './task-observation';
import { AiTaskRepositoryError } from './task-errors';

/** Apply only to the host's current-authorized observation. A display contract
 * cannot turn caller-supplied data into original business or financial proof. */
export function projectPublicTaskDeliveryView(observed: TaskDeliveryObservation): AiTaskDeliveryViewDraft {
  try {
    const original = structuredClone(observed);
    if (original.deliveryVersion !== 'agent-task-delivery-1') throw new Error();
    if (!Array.isArray(original.unresolvedUnknownOperationKeys) || !Array.isArray(original.pendingStepIds)
      || original.operations === 'clear' && (original.unresolvedUnknownOperationKeys.length || original.pendingStepIds.length)) throw new Error();
    const ledger = original.axes.ledgerSettlement;
    const unavailable = original.coverage === 'unavailable' || original.operations === 'unavailable'
      || ledger.gatewayFinancialStatus === 'unavailable' || ledger.taskResourceStatus === 'missing';
    // Keep financial and resource states separate. Confirmation is withheld
    // when coverage or original operations are not fully known, without
    // recalculating usage, replacing evidence or publishing internal locators.
    const status = unavailable ? 'unavailable' : original.coverage === 'complete'
      && original.operations === 'clear' && ledger.status === 'settled' ? 'settled' : 'pending';
    const view: AiTaskDeliveryViewDraft = { deliveryViewVersion: AI_TASK_DELIVERY_VIEW_VERSION,
      verification: original.verification, overallStatus: original.overallStatus,
      businessCompletion: original.axes.businessCompletion.status, coverage: original.coverage, operations: original.operations,
      accounting: { status, gateway: ledger.gatewayFinancialStatus, resources: ledger.taskResourceStatus } };
    if (!isAiTaskDeliveryView(view, original.verification.plans.task.taskId)) throw new Error();
    return view;
  } catch {
    throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  }
}

/** A trusted server composition supplies the original public observation.
 * The wrapper consumes its delivery method once and projects the same result;
 * it adds no route, permission, member discovery or fallback to another ledger. */
export function createPublicTaskDeliveryView(source: Pick<ReturnType<typeof createPublicTaskObservation>, 'delivery'>) {
  if (typeof source?.delivery !== 'function') throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  const read = source.delivery.bind(source);
  return Object.freeze({ async delivery(query: AiTaskGoalVerificationReadDraft, signal?: AbortSignal) {
    if (!isAiTaskGoalVerificationRead(query)) throw new AiTaskRepositoryError('AI_INVALID_INPUT');
    const taskId = query.taskId;
    if (signal?.aborted) throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
    const original = await read({ taskId }, signal);
    if (signal?.aborted) throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
    const view = projectPublicTaskDeliveryView(original);
    if (view.verification.plans.task.taskId !== taskId) throw new AiTaskRepositoryError('AI_REVISION_CONFLICT');
    return view;
  } });
}
