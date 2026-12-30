/** Public display projection of one authorized original delivery observation.
 * The host supplies every conclusion; clients neither settle usage nor infer
 * business effects. Internal operation keys and ledger references stay private. */
import { AI_GOAL_VERIFICATION_LIMITS, AI_GOAL_VERIFICATION_SCHEMAS, isAiTaskGoalVerification,
  type AiTaskGoalVerificationDraft } from './ai-goal-verification';
import { leafClosed, leafEnum } from './ai-leaf-schema';
import { validateAiLeafSchemaValue } from './ai-leaf-schema-validation';

export const AI_TASK_DELIVERY_VIEW_VERSION = 'agent-task-delivery-view-1' as const;
export const AI_TASK_DELIVERY_VIEW_LIMITS = Object.freeze({ bytes: AI_GOAL_VERIFICATION_LIMITS.bytes + 4096 });
export interface AiTaskDeliveryViewDraft {
  deliveryViewVersion: typeof AI_TASK_DELIVERY_VIEW_VERSION;
  /** The original closed verification contract is embedded without extensions. */
  verification: AiTaskGoalVerificationDraft;
  overallStatus: 'delivered_verified' | 'partially_delivered_pending_verification' | 'incomplete';
  businessCompletion: 'complete' | 'partial' | 'pending_unknown' | 'not_applicable';
  coverage: 'complete' | 'incomplete' | 'unavailable';
  operations: 'clear' | 'pending' | 'unavailable';
  accounting: {
    /** Confirmation requires all members, both original ledgers and no pending operation. */
    status: 'settled' | 'pending' | 'unavailable';
    gateway: 'settled' | 'not_applicable_zero_calls' | 'pending_unknown' | 'unsettled' | 'unavailable';
    resources: 'recorded' | 'missing' | 'reserved' | 'pending_unknown';
  };
}

export const AI_TASK_DELIVERY_VIEW_SCHEMAS = Object.freeze({ ...AI_GOAL_VERIFICATION_SCHEMAS,
  AiTaskDeliveryViewDraft: leafClosed({ deliveryViewVersion: leafEnum(AI_TASK_DELIVERY_VIEW_VERSION),
    verification: AI_GOAL_VERIFICATION_SCHEMAS.AiTaskGoalVerificationDraft,
    overallStatus: leafEnum('delivered_verified', 'partially_delivered_pending_verification', 'incomplete'),
    businessCompletion: leafEnum('complete', 'partial', 'pending_unknown', 'not_applicable'),
    coverage: leafEnum('complete', 'incomplete', 'unavailable'), operations: leafEnum('clear', 'pending', 'unavailable'),
    accounting: leafClosed({ status: leafEnum('settled', 'pending', 'unavailable'),
      gateway: leafEnum('settled', 'not_applicable_zero_calls', 'pending_unknown', 'unsettled', 'unavailable'),
      resources: leafEnum('recorded', 'missing', 'reserved', 'pending_unknown') }) }),
});

/** Structural and consistency checks cannot grant the host's current read ACL.
 * They reject a complete label on partial, missing or unresolved evidence. */
export function isAiTaskDeliveryView(value: unknown, taskId: string): value is AiTaskDeliveryViewDraft {
  try { if (new TextEncoder().encode(JSON.stringify(value)).length > AI_TASK_DELIVERY_VIEW_LIMITS.bytes) return false; }
  catch { return false; }
  if (!validateAiLeafSchemaValue(AI_TASK_DELIVERY_VIEW_SCHEMAS.AiTaskDeliveryViewDraft, value, AI_TASK_DELIVERY_VIEW_SCHEMAS)) return false;
  const report = value as AiTaskDeliveryViewDraft;
  if (!isAiTaskGoalVerification(report.verification, taskId)) return false;
  const { accounting } = report;
  if (accounting.status === 'settled' && (report.coverage !== 'complete' || report.operations !== 'clear'
    || !['settled', 'not_applicable_zero_calls'].includes(accounting.gateway) || accounting.resources !== 'recorded')) return false;
  return report.overallStatus !== 'delivered_verified' || report.verification.satisfied && accounting.status === 'settled'
    && (report.businessCompletion === 'complete' || report.businessCompletion === 'not_applicable');
}
