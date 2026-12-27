/** Share the error identity and original-reservation rules. The host still supplies current grants. */
export { BudgetError, isOriginalBudgetLifecycleAction } from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';
export type { BudgetAction, BudgetStatus, BudgetPolicyKey, BudgetPolicy, BudgetSettingsOperation,
  BudgetGrant, BudgetAuthority, BudgetRevalidate, BudgetReserveCommand, BudgetQuote, BudgetQuotePort,
  BudgetRecord, BudgetUsageEvidence, BudgetEvidencePort, BudgetTransactionRepository } from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';
