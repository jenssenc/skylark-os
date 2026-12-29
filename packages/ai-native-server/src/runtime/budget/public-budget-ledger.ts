/** Public budget assembly uses the same reservation and ledger tables as the
 * compatibility host. Settings authority and Task participation are explicit. */
import type { Prisma } from '@prisma/client';
import type { createAiTaskTransactionBoundary } from '../../task-transactions';
import { BudgetError } from './budget.ports';
import { PrismaBudgetLedgerRepository, type BudgetLedgerDatabase, type BudgetLedgerTransactionHooks } from './prisma-budget-ledger.repository';
import { consumeAiCollaborationModelBudget } from '../../collaboration-model-budget';

export { BudgetError, isOriginalBudgetLifecycleAction } from './budget.ports';
export type { BudgetAction, BudgetStatus, BudgetPolicyKey, BudgetPolicy, BudgetSettingsOperation,
  BudgetGrant, BudgetAuthority, BudgetRevalidate, BudgetReserveCommand, BudgetQuote, BudgetQuotePort,
  BudgetRecord, BudgetUsageEvidence, BudgetEvidencePort, BudgetTransactionRepository } from './budget.ports';
export { BudgetService } from './budget.service';
export { quantityAtoms, sameUnit, assertPositiveQuantity } from './budget-quantity';
export { taskMoneyLimitSchema, validateBudgetSettings, presentBudgetSettingsFields,
  assertBudgetSettingsPermit, presentPlatformBudgetSettings } from './budget-settings';
export { budgetSettingsOperationSchema, platformBudgetOperationSchema, platformBudgetReceiptSchema,
  platformBudgetOperationTarget, platformBudgetOperationWhere, budgetSettingsReceiptSchema,
  settingsOperationId, checkedSettingsOperation } from './budget-settings-operation';
export { assertBudgetPolicyBinding } from './budget-policy-binding';
export { byokMeterScene, BYOK_METER_LIMITS, assertByokMeterLimits, ensureByokMeterPolicy }
  from './byok-usage-meter';
export { creditAllocations, creditAtoms, creditAmount, creditConsumption, assertPlatformCreditLimit }
  from './platform-credit-limit';
export { platformCreditScene, ensurePlatformCreditPolicy } from './platform-credit-policy';
export { SubscriptionBudgetEntitlementAdapter, ServerBudgetAuthorityAdapter,
  PersistedBudgetEvidenceAdapter, unavailableBudgetDependencies, type BudgetAuthorizationSource,
  type BudgetEntitlementSource, type SubscriptionBudgetEntitlementReader, type BudgetEvidenceBinding,
  type PersistedBudgetEvidenceSource } from './budget-dependency-adapters';
export { BudgetGatewayAdapter, isPlatformGatewayContext, type GatewayBudgetReserveRequest,
  type BudgetGatewayInvocationBinding, type PlatformGatewayContext, type BudgetGatewayContext,
  type BudgetGatewayBindingSource, type BudgetGatewayLifecycle, type BudgetGatewayUsageBoundary }
  from './budget-gateway-adapter';
export { gatewayBudgetPrincipal, gatewayOperatorTenantBudgetPrincipal, gatewayPlatformBudgetPrincipal,
  type GatewayPlatformBudgetPrincipal } from './gateway-budget-principal';
export { OperatorTenantInvocationStore, readGatewayConfigurationProfile, type GatewayInvocationReader,
  type OperatorTenantInvocationChecks, type RegisterGatewayInvocation } from './prisma-gateway-invocation.store';
export { gatewayPricingSelectionSchema, gatewayPriceBillingSchema, gatewayPriceEvidenceSchema,
  gatewayInputBoundEvidenceSchema, priceGatewayTokens, priceGatewayTokenBound,
  type GatewayPricingSelection, type GatewayPriceEvidence, type GatewayInputBoundEvidence } from './gateway-pricing-evidence';
export { GatewayInputBoundNotFoundError, gatewayPricingInvocationSelect,
  platformReviewedPricePayloadSchema, platformReviewedPriceReference,
  type GatewayPricingRecordDb, type GatewayPricingEvidenceSource } from './prisma-gateway-price-store';
export { GatewayPricingHistory } from './prisma-gateway-price-store';
export { OperatorTenantCallPricing } from './gateway-call-pricing';
export { OperatorTenantRecordedPricing } from './gateway-recorded-pricing';
export { PersistentGatewayBudget } from './persistent-gateway-budget';
export { PrismaGatewayAccountingFacts, checkedAccountingCall, type GatewayActualUsagePricing,
  type GatewayAccountingFacts } from './prisma-gateway-accounting-facts';
export { readOriginalBudgetRecord, type BudgetLedgerDatabase } from './prisma-budget-ledger.repository';
export { assertTaskMoneyLimit } from './task-money-limit';

/** Host hooks cannot supply a collaboration budget. Only createPublicBudgetLedger
 * below consumes the participant bound to the original database and Task boundary. */
export type HostBudgetLedgerHooks = Pick<BudgetLedgerTransactionHooks, 'beginSettings' | 'withTask' | 'nativeAuthorization'>;
export type BudgetDispatchCheck = NonNullable<BudgetLedgerTransactionHooks['assertDispatch']>;
export class HostBudgetLedgerRepository extends PrismaBudgetLedgerRepository {
  constructor(db: BudgetLedgerDatabase, hooks: HostBudgetLedgerHooks, assertDispatch: BudgetDispatchCheck, clock?: () => Date) {
    if (typeof assertDispatch !== 'function' || typeof hooks?.beginSettings !== 'function' || typeof hooks.withTask !== 'function')
      throw new BudgetError('UNAVAILABLE');
    super(db, { beginSettings: hooks.beginSettings.bind(hooks), withTask: hooks.withTask.bind(hooks),
      nativeAuthorization: hooks.nativeAuthorization, assertDispatch }, clock);
  }
}

type TaskTransactions = Pick<ReturnType<typeof createAiTaskTransactionBoundary<Prisma.TransactionClient>>, 'withAiTaskTransaction'>;

export function createPublicBudgetLedger(input: {
  db: BudgetLedgerDatabase;
  taskTransactions?: TaskTransactions;
  settingsTransactions?: Pick<BudgetLedgerTransactionHooks, 'beginSettings'>;
  recovery?: 'original_task';
  nativeAuthorization?: true;
  collaborationBudget?: object;
  clock?: () => Date;
}) {
  const begin = input.settingsTransactions?.beginSettings.bind(input.settingsTransactions);
  const task = input.taskTransactions?.withAiTaskTransaction.bind(input.taskTransactions);
  const recoverOriginal = input.recovery === 'original_task';
  return new PrismaBudgetLedgerRepository(input.db, {
    collaborationBudget: input.collaborationBudget ? consumeAiCollaborationModelBudget(input.collaborationBudget,
      input.db, input.taskTransactions ?? {}) : undefined,
    nativeAuthorization: input.nativeAuthorization,
    async beginSettings(tx, key, settings, operation) {
      const lease = await begin?.(tx, key, settings, operation);
      if (!lease || typeof lease.revalidate !== 'function' || typeof lease.close !== 'function') throw new BudgetError('UNAVAILABLE');
      return lease;
    },
    withTask(tx, stepId, action, work) {
      // An already-dispatched call keeps its accounting obligation even when
      // Task/scene admission is no longer available. Original usage evidence
      // remains mandatory in BudgetService and the original ledger checks.
      if (action !== 'reserve' && action !== 'dispatch'
        && !(recoverOriginal && (action === 'release' || action === 'reconcile'))) return work();
      if (!task) throw new BudgetError('FORBIDDEN');
      return task(tx, { kind: 'step', stepId }, work);
    }
  }, input.clock);
}
