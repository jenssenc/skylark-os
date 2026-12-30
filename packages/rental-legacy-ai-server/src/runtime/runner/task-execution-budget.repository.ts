/** Rental retains its own authorization and transaction boundary. Shared ledger
 * operations enforce the original rows, limits, leases and receipts; this facade
 * exposes neither raw writers nor public collaboration/read-observation wiring. */
import { createIndependentAiTaskResourceLedger, type AiTaskExecutionBudgetPort }
  from '@rental-os/ai-native-server/task-resource-ledger';
export { isRecoveryTimeLease, type AiTaskExecutionScopeSource }
  from '@rental-os/ai-native-server/task-resource-ledger';

type Input = Parameters<typeof createIndependentAiTaskResourceLedger>[0];
type Ledger = ReturnType<typeof createIndependentAiTaskResourceLedger>;

export class TaskExecutionBudgetRepository implements AiTaskExecutionBudgetPort {
  readonly #ledger: Ledger;

  constructor(db: Input['db'], scopes: Input['scopes'], policies: Input['policies'],
    evidence: Input['evidence'], clock: () => Date, transactions: Input['transactions'], nativeScope = false) {
    this.#ledger = createIndependentAiTaskResourceLedger({ db, scopes, policies, evidence, clock, transactions, nativeScope });
  }

  // Keep prototype methods so existing derived hosts can override and use super.
  initialize(...args: Parameters<Ledger['initialize']>) { return this.#ledger.initialize(...args); }
  load(...args: Parameters<Ledger['load']>) { return this.#ledger.load(...args); }
  reserve(...args: Parameters<Ledger['reserve']>) { return this.#ledger.reserve(...args); }
  reserveStep(...args: Parameters<Ledger['reserveStep']>) { return this.#ledger.reserveStep(...args); }
  reserveRecoveryTime(...args: Parameters<Ledger['reserveRecoveryTime']>) { return this.#ledger.reserveRecoveryTime(...args); }
  record(...args: Parameters<Ledger['record']>) { return this.#ledger.record(...args); }
  reconcile(...args: Parameters<Ledger['reconcile']>) { return this.#ledger.reconcile(...args); }
  markUnknown(...args: Parameters<Ledger['markUnknown']>) { return this.#ledger.markUnknown(...args); }
  rotateRunTime<T>(request: Parameters<Ledger['rotateRunTime']>[0], participant: {
    close: Parameters<Ledger['rotateRunTime']>[1]['close'];
    open(...args: Parameters<Parameters<Ledger['rotateRunTime']>[1]['open']>): Promise<T>;
  }, recoveryTime = false) { return this.#ledger.rotateRunTime(request, participant, recoveryTime); }
  finalizeReleasedRunTime(...args: Parameters<Ledger['finalizeReleasedRunTime']>) { return this.#ledger.finalizeReleasedRunTime(...args); }
}
