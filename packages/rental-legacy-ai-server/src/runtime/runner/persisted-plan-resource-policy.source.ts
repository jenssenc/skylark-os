/** Rental keeps its original independent reads and constructor. Shared policy
 * construction cannot select public read observations or renew original limits. */
import { createIndependentTaskResourcePolicy } from '@rental-os/ai-native-server/task-runner-resources';
import type { AiTaskExecutionPolicy } from '@rental-os/ai-native-server/task-resource-ledger';
import type { AiTaskExecutionPolicySource } from '../task-execution-budget.ports';

type Input = Parameters<typeof createIndependentTaskResourcePolicy>;
type Source = ReturnType<typeof createIndependentTaskResourcePolicy>;
export class PersistedPlanResourcePolicySource implements AiTaskExecutionPolicySource {
  readonly #source: Source;
  constructor(tasks: Input[0], plans: Input[1], preparation?: Input[2]) {
    this.#source = createIndependentTaskResourcePolicy(tasks, plans, preparation);
  }
  resolve(...args: Parameters<Source['resolve']>): Promise<AiTaskExecutionPolicy> { return this.#source.resolve(...args); }
  resolveReconciliation(...args: Parameters<Source['resolveReconciliation']>): Promise<AiTaskExecutionPolicy> { return this.#source.resolveReconciliation(...args); }
}
