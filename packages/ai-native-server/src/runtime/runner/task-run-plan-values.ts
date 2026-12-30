/** Original plan values and policy proofs only. This module never reads a
 * database, publishes inputs, writes a plan or supplies scope/lease authority.
 * Each host keeps its original authorized reads, lock order and transaction. */
import { z } from 'zod';
import type { Prisma, AiTaskRunPlan } from '@prisma/client';
import type { AiTaskRunnerLease, AiTaskRunnerPlan } from '@rental-os/platform-server/ai-runtime';
import { isAiGoalPlan, isAiGoalPlanBoundToRun, type AiGoalPlanDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { AiTaskExecutionBudgetError } from '../task-execution-budget.ports';
import type { TaskRunPlanAuthority } from './task-run-plan.repository';

const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const denied = () => new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
const conflict = () => new AiTaskExecutionBudgetError('AI_REVISION_CONFLICT');

export const aiTaskRunnerLimitsSchema = z.object({ maxSteps: z.number().int().min(1).max(1000), maxCalls: z.number().int().min(1).max(1000), maxConcurrent: z.literal(1),
  maxTotalMs: z.number().int().min(1).max(86400000), maxStepMs: z.number().int().min(1).max(86400000), maxOutputBytes: z.number().int().min(1).max(16777216) }).strict();
export function isAiTaskRunPlanBounded(plan: Pick<AiTaskRunnerPlan, 'steps' | 'limits'>) {
  return plan.steps.length <= plan.limits.maxSteps && plan.limits.maxStepMs <= plan.limits.maxTotalMs
    && new Set(plan.steps.map(step => step.registrationRef)).size === plan.steps.length;
}
export const aiTaskRunPlanObjectSchema = z.object({ taskId: id.max(36), runId: id.max(36), taskRevision: z.number().int().min(1).max(4294967294),
  steps: z.array(z.object({ registrationRef: id, operation: z.enum(['readonly', 'idempotent', 'external_unknown']), toolCode: id, toolVersion: id }).strict()).max(1000),
  limits: aiTaskRunnerLimitsSchema, goalPlan: z.custom<AiGoalPlanDraft>(isAiGoalPlan).optional()
}).strict();
export const aiTaskRunPlanSchema = aiTaskRunPlanObjectSchema.refine(isAiTaskRunPlanBounded).refine(isAiGoalPlanBoundToRun);
export const taskRunPlanProofSchema = z.object({ authorityHash: z.string().regex(/^[a-f0-9]{64}$/u), policyVersion: id.max(64), expiresAt: z.string().datetime({ offset: true }) }).strict();

/** Same-store goal metadata preparation is separate from publication. The host
 * still checks the returned Task/Run binding before entering its writer. */
export async function prepareTaskRunPlanValue(value: AiTaskRunnerPlan, presented: AiTaskRunnerLease,
  authority: Pick<TaskRunPlanAuthority, 'prepareGoalPlan'>) {
  let plan = aiTaskRunPlanSchema.parse(structuredClone(value));
  const lease = structuredClone(presented);
  if (authority.prepareGoalPlan) {
    const goalPlan = await authority.prepareGoalPlan(plan, lease);
    if (plan.goalPlan && requestFingerprint(plan.goalPlan) !== requestFingerprint(goalPlan ?? null)) throw conflict();
    if (goalPlan) plan = aiTaskRunPlanSchema.parse({ ...plan, goalPlan });
  }
  return { plan, lease };
}

/** Invokes only the original host policy. A returned proof is not a held lease
 * or permission to bypass the host's current scope/transaction checks. */
export async function authorizeTaskRunPlanValue(authority: TaskRunPlanAuthority, nativeScope: boolean,
  plan: AiTaskRunnerPlan, lease: AiTaskRunnerLease, transaction?: Prisma.TransactionClient) {
  if (plan.goalPlan) {
    if (!authority.authorizeGoalPlan) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    await authority.authorizeGoalPlan(structuredClone(plan), structuredClone(lease), transaction);
  }
  return authority.authorize(structuredClone(plan), structuredClone(lease), nativeScope ? transaction : undefined);
}

export function readTaskRunPlanProof(value: unknown, wall: () => Date, expected?: { authorityHash: string; policyVersion: string }) {
  const proof = taskRunPlanProofSchema.parse(value);
  if (expected && (proof.authorityHash !== expected.authorityHash || proof.policyVersion !== expected.policyVersion)
    || Date.parse(proof.expiresAt) <= wall().getTime()) throw denied();
  return proof;
}

/** Validates an already-authorized original row. Does not query a store or
 * replace the host's current owner, action, holder and expiry checks. */
export function readSavedTaskRunPlanValue(row: Pick<AiTaskRunPlan, 'scopeId' | 'taskId' | 'runId' | 'authorityHash' | 'policyVersion' | 'payload' | 'planHash'>,
  lease: AiTaskRunnerLease, scopeId: string) {
  if (row.scopeId !== scopeId || row.taskId !== lease.taskId || row.runId !== lease.runId
    || !/^[a-f0-9]{64}$/u.test(row.authorityHash) || !id.max(64).safeParse(row.policyVersion).success) throw denied();
  const plan = aiTaskRunPlanSchema.parse(structuredClone(row.payload));
  if (plan.taskId !== lease.taskId || plan.runId !== lease.runId || requestFingerprint(plan) !== row.planHash) throw denied();
  return plan;
}

export function serializeTaskRunPlanValue(plan: AiTaskRunnerPlan, hash: string): Prisma.InputJsonObject {
  // Validate the exact JSON persisted by Prisma; serialization cannot silently
  // change the immutable payload/hash. No persistence happens in this helper.
  const payload: Prisma.InputJsonObject = JSON.parse(JSON.stringify(plan));
  aiTaskRunPlanSchema.parse(payload);
  if (requestFingerprint(payload) !== hash) throw conflict();
  return payload;
}
