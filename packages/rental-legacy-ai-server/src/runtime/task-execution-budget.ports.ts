/** Error identities must match the shared Runner gate, including pre-reservation denial. */
export { AiTaskExecutionBudgetError, AiTaskExecutionPreReservationLimitError, isRecoveryTimeLease,
  type AiTaskExecutionBudgetPort, type AiTaskExecutionLease, type AiTaskExecutionChargeRequest,
  type AiTaskExecutionEvidenceSource, type AiTaskExecutionPolicySource, type AiTaskExecutionChargeEvidence,
  type AiTaskExecutionBudgetSnapshot, type AiTaskExecutionChargeReceipt, type AiTaskExecutionChargeTarget,
  type AiTaskExecutionCounters, type AiTaskExecutionMutation, type AiTaskExecutionResource,
  type AiTaskExecutionPolicy, type AiTaskExecutionSettlementRequest } from '@rental-os/ai-native-server/task-resource-ledger';
