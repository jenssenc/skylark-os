/** Server-only preparation resource definition and original receipt ports.
 * A definition is NOT an executable plan, input authorization or dispatch grant.
 * It names the original resource origin; current inputs still authorize the plan.
 */
export type { AiTaskPreparationDefinition, AiTaskPreparationTicket, AiTaskPreparationResources } from '@rental-os/platform-server/ai-runtime';
import type { AiTaskExecutionLease, AiTaskExecutionPolicy, AiTaskExecutionSettlementRequest, AiTaskExecutionChargeEvidence } from '../task-execution-budget.ports';

export { taskPreparationDefinitionSchema } from '@rental-os/ai-native-server/task-runner-resources';
export type { AiTaskControlResourceOrigin } from './task-run-plan.repository';

export interface AiTaskPreparationPolicySource {
  resourcePolicy(taskId: string, lease: AiTaskExecutionLease, originalOnly: boolean): Promise<AiTaskExecutionPolicy | null>;
}
export interface AiTaskPreparationEvidenceSource {
  read(input: AiTaskExecutionSettlementRequest, reconcile: boolean): Promise<AiTaskExecutionChargeEvidence>;
}
