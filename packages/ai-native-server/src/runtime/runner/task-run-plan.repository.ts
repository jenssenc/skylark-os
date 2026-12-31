/** One persisted Run plan and lease fence for public and Rental hosts.
 * A plan is evidence for the original Run, never an executor or a replacement quota. */
import { isPrismaKnownRequestError, prismaRuntime } from '@rental-os/platform-server/prisma-runtime';
import { AiTaskRunnerError } from '@rental-os/platform-server/ai-runtime';
import { AiTaskRepositoryError } from '../../task-errors';
import type { Prisma, PrismaClient, AiTaskStatus } from '@prisma/client';
import { z } from 'zod';
import type { AiTaskPreparationDefinition, AiTaskRunnerLease, AiTaskRunnerPlan, AiTaskRunnerTaskMetadata } from '@rental-os/platform-server/ai-runtime';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { aiGoalSpecRevisionFollows, isAiGoalPlan, isAiGoalPlanBoundToRun, isAiTaskPlanVersion, type AiGoalPlanDraft, type AiTaskPlanVersionDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { AI_TASK_PLAN_OBSERVATION_LIMITS } from '@rental-os/platform-contracts/ai-task-plan';
import type { TaskPersistenceRepository } from '../task-persistence.repository';
import { isStrictAiTaskTransactionBoundary, type AiTaskTransactionBoundary } from '../../task-transactions';
import { AiTaskExecutionBudgetError, isRecoveryTimeLease } from '../task-execution-budget.ports';
import type { AiTaskExecutionScopeSource } from './task-execution-budget.repository';
import { preparePartialReplan, validatePlanGraphGuardrails, type PartialReplanInput, type ObservedPlanNodeStatus } from '../plan-graph-replan';
import { aiTaskAssignmentCreationKey, aiTaskCreationEvidenceSelect, aiTaskOriginalCreationFingerprint } from '../task-creation-persistence.repository';
import { aiStepActionId } from '../task-step-registration.repository';

type Db = Pick<PrismaClient, '$transaction' | 'aiTask' | 'aiRun' | 'aiTaskRunPlan' | 'aiTaskInputRequest' | 'aiTaskInputReceipt'>;
type Tx = Prisma.TransactionClient;
type RunAccess = 'work' | 'settle' | 'accounting' | 'recovery_time';
const unavailable = () => new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
const denied = () => new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
const conflict = () => new AiTaskExecutionBudgetError('AI_REVISION_CONFLICT');
const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);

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

const planProofSchema = z.object({ authorityHash: z.string().regex(/^[a-f0-9]{64}$/u), policyVersion: id.max(64), expiresAt: z.string().datetime({ offset: true }) }).strict();
export interface TaskRunPlanAuthority {
  /** Check the published plan; a supplied Native owns every read for this check. */
  authorize(plan: Readonly<AiTaskRunnerPlan>, lease: Readonly<AiTaskRunnerLease>, tx?: Tx): Promise<z.infer<typeof planProofSchema>>;
  /** Authorizes a bounded preparation interval without authorizing execution. */
  authorizePreparation?(definition: AiTaskPreparationDefinition, lease: AiTaskRunnerLease, tx?: Tx): Promise<z.infer<typeof planProofSchema>>;
  /** Original same-store producer only; new metadata cannot be supplied by a
   * model or backfilled onto an existing immutable plan. Inputs and returned
   * metadata are detached snapshots; this hook cannot rewrite the Run or lease. */
  prepareGoalPlan?(plan: Readonly<AiTaskRunnerPlan>, lease: Readonly<AiTaskRunnerLease>): Promise<AiGoalPlanDraft | undefined>;
  /** Required whenever goalPlan is present, including before each new action.
   * For a first graph with an original assignment, return the registered Core
   * catalogue and current attestations on the Native. Legacy unbound producers
   * retain their original verification contract. Never use model declarations.
   * Original receipt-only reconciliation does not require today's new-work policy. */
  authorizeGoalPlan?(plan: Readonly<AiTaskRunnerPlan>, lease: Readonly<AiTaskRunnerLease>, tx?: Tx):
    Promise<void | Pick<PartialReplanInput, 'catalogue' | 'attestedCheckpoints'>>;
  /** Current facts, checkpoints and approval scope for the exact successor.
   * Step progress and cumulative usage are read by the repository, never by a model.
   * A receipt may satisfy a new dependency only after its Core verifies it here.
   * Returned catalogue and collections are snapshotted before further I/O. */
  authorizeReplan?(previous: Readonly<AiTaskRunnerPlan>, proposed: Readonly<AiTaskRunnerPlan>,
    lease: Readonly<AiTaskRunnerLease>, tx: Tx): Promise<Pick<PartialReplanInput,
      'catalogue' | 'attestedCheckpoints' | 'revalidatedApprovalGates'> & { verifiedReceipts?: ReadonlyMap<string, string> }>;
}

/** Optional server-owned proof for an explicit operator model-control Run.
 * Returns the original saved resource plan, never a new allowance or a grant.
 * Ordinary and human-answer runs keep their existing lineage reader. */
export type AiTaskControlResourceOrigin = (key: { scopeId: string; taskId: string; runId: string;
  resourceOriginRunId: string }, tx?: Tx) => Promise<AiTaskRunnerPlan>;

/** An ordinary amendment is identified only by a complete, published chain
 * on this Task. Neither an orphan resourceOriginRunId nor an answer or model
 * control can be converted to an ordinary amendment by a caller. */
async function assignmentOrigin(db: Pick<Db, 'aiRun'>, scopeId: string, run: {
  id: string; taskId: string; sequence: number; resourceOriginRunId: string | null;
}, value: AiTaskRunnerPlan | AiTaskPreparationDefinition) {
  const taskId = run.taskId, limit = AI_TASK_PLAN_OBSERVATION_LIMITS.runs;
  if (run.sequence < 2 || run.sequence > limit || !run.resourceOriginRunId || value.taskId !== taskId) throw denied();
  const rows = await db.aiRun.findMany({ where: { scopeId, taskId, sequence: { lte: run.sequence } },
    orderBy: { sequence: 'asc' }, take: limit, select: { id: true, sequence: true, resourceOriginRunId: true,
      inputReceiptId: true, executionPlan: true } });
  if (rows.length !== run.sequence || rows[0].id !== run.resourceOriginRunId || rows.at(-1)?.id !== run.id) throw denied();
  let previous: AiTaskRunnerPlan | undefined;
  let origin: AiTaskRunnerPlan | undefined;
  for (const [index, row] of rows.entries()) {
    const saved = row.executionPlan;
    if (row.sequence !== index + 1 || row.inputReceiptId !== null || row.resourceOriginRunId !== (index ? run.resourceOriginRunId : null)
      || !saved || saved.scopeId !== scopeId || saved.taskId !== taskId || saved.runId !== row.id) throw denied();
    const current = aiTaskRunPlanSchema.parse(saved.payload), goal = current.goalPlan;
    if (current.taskId !== taskId || current.runId !== row.id || saved.planHash !== requestFingerprint(current)
      || !goal?.goal.assignment || goal.goal.budgetCeiling.resourceOriginRunId !== run.resourceOriginRunId
      || goal.graph.planRevision !== row.sequence || goal.graph.parentRunId !== (previous?.runId ?? null)
      || previous && (previous.taskRevision >= current.taskRevision || !previous.goalPlan
        || !aiGoalSpecRevisionFollows(previous.goalPlan.goal, goal.goal))
      || origin && Object.entries(origin.limits).some(([key, ceiling]) => current.limits[key as keyof typeof current.limits] > ceiling)) throw denied();
    origin ??= current;
    previous = current;
  }
  if (!origin || !previous) throw denied();
  // Preparations may describe the saved root or this Run. A live plan may
  // rebase only the Task revision, never its graph, bound actions or limits.
  const target = value.runId === run.id ? previous : origin;
  if (value.runId !== target.runId || requestFingerprint(value.steps) !== requestFingerprint(target.steps)
    || requestFingerprint(value.limits) !== requestFingerprint(target.limits)
    || 'taskRevision' in value && (value.runId !== run.id
      || requestFingerprint({ ...value, taskRevision: previous.taskRevision }) !== requestFingerprint(previous))) throw denied();
  return origin;
}

/** Original preparation lineage only. Authorization remains with the owning
 * preparation/read participant; this helper opens no transaction or write. */
export async function readOriginalPreparationOrigin(database: Pick<Db, 'aiRun' | 'aiTaskRunPlan' | 'aiTaskInputReceipt' | 'aiTaskInputRequest'>, authority: TaskRunPlanAuthority,
  controlResourceOrigin: AiTaskControlResourceOrigin | undefined, nativeScope: boolean,
  definition: AiTaskPreparationDefinition, lease: AiTaskRunnerLease, scopeId: string, transaction?: Tx) {
    const native = nativeScope ? transaction : undefined, db = native ?? database;
    const key = { scopeId, taskId: lease.taskId };
    const run = await db.aiRun.findFirst({ where: { ...key, id: lease.runId } });
    if (!run || run.id !== lease.runId || run.scopeId !== scopeId || run.taskId !== lease.taskId) throw denied();
    const currentDefinition = run.id === definition.runId;
    if (currentDefinition && run.inputReceiptId == null && run.resourceOriginRunId == null) {
      if (run.sequence !== 1) throw denied();
      return definition;
    }
    // A registered successor host may prepare a different formal action after
    // clarification. Its current plan is not a new cumulative resource origin.
    // Preserve the exact original answer/parent chain before accepting either.
    const originId = run.resourceOriginRunId;
    if (native && run.inputReceiptId == null && originId && run.sequence > 1 && !controlResourceOrigin)
      return assignmentOrigin(native, scopeId, run, definition);
    if (run.inputReceiptId == null && originId && run.sequence > 1 && controlResourceOrigin) {
      if (run.actorKind !== 'USER' || (!currentDefinition && originId !== definition.runId)) throw denied();
      const original = aiTaskRunPlanSchema.parse(await controlResourceOrigin({ ...key, runId: run.id,
        resourceOriginRunId: originId }, native));
      const saved = await db.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: { ...key, runId: originId } } });
      if (!saved || saved.scopeId !== scopeId || saved.taskId !== lease.taskId || saved.runId !== originId
        || original.taskId !== lease.taskId || original.runId !== originId
        || saved.planHash !== requestFingerprint(saved.payload) || saved.planHash !== requestFingerprint(original)
        || (currentDefinition ? typeof authority.authorizePreparation !== 'function'
          || Object.entries(original.limits).some(([name, ceiling]) => definition.limits[name as keyof typeof definition.limits] > ceiling)
          : requestFingerprint(original.steps) !== requestFingerprint(definition.steps)
            || requestFingerprint(original.limits) !== requestFingerprint(definition.limits))) throw denied();
      return original;
    }
    if (!run.inputReceiptId || !originId || run.sequence < 2
      || (!currentDefinition && originId !== definition.runId)) throw denied();
    const receipt = await db.aiTaskInputReceipt.findUnique({ where: { scopeId_taskId_id: { ...key, id: run.inputReceiptId } } });
    const request = receipt && await db.aiTaskInputRequest.findUnique({ where: { scopeId_taskId_id: { ...key, id: receipt.requestId } } });
    if (!receipt || receipt.id !== run.inputReceiptId || receipt.scopeId !== scopeId || receipt.taskId !== lease.taskId
      || receipt.actorKind !== run.actorKind || receipt.actorId !== run.actorId || !receipt.consumedAt || !receipt.consumedTaskRevision
      || !request || request.id !== receipt.requestId || request.scopeId !== scopeId || request.taskId !== lease.taskId
      || request.status !== 'CONSUMED' || request.planHash !== receipt.planHash
      || request.waitingTaskRevision + 1 !== receipt.consumedTaskRevision) throw denied();
    const parent = await db.aiRun.findFirst({ where: { ...key, id: request.runId } });
    const origin = await db.aiRun.findFirst({ where: { ...key, id: originId } });
    if (!parent || parent.scopeId !== scopeId || parent.taskId !== lease.taskId || parent.id !== request.runId
      || parent.sequence + 1 !== run.sequence || parent.status !== 'SUCCEEDED'
      || (parent.resourceOriginRunId ?? parent.id) !== originId
      || !origin || origin.id !== originId || origin.scopeId !== scopeId || origin.taskId !== lease.taskId
      || origin.sequence !== 1 || origin.status !== 'SUCCEEDED' || origin.inputReceiptId != null || origin.resourceOriginRunId != null) throw denied();
    const saved = await db.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: { ...key, runId: origin.id } } });
    if (!saved || saved.scopeId !== scopeId || saved.taskId !== lease.taskId || saved.runId !== origin.id
      || requestFingerprint(saved.payload) !== saved.planHash) throw denied();
    const original = aiTaskRunPlanSchema.parse(saved.payload);
    if (original.taskId !== definition.taskId || original.runId !== originId) throw denied();
    if (currentDefinition) {
      // Only a real preparation authorizer can admit an unpublished successor
      // action. Its limits cannot exceed the original frozen plan; accounting
      // below still uses that original plan's fingerprint and ceilings.
      if (typeof authority.authorizePreparation !== 'function'
        || Object.entries(original.limits).some(([name, ceiling]) => definition.limits[name as keyof typeof definition.limits] > ceiling)) throw denied();
    } else if (requestFingerprint(original.steps) !== requestFingerprint(definition.steps)
      || requestFingerprint(original.limits) !== requestFingerprint(definition.limits)) throw denied();
    return original;
}

type PlanRead = (lease: AiTaskRunnerLease, native: Tx, task?: AiTaskRunnerTaskMetadata) => Promise<{
  scopeId: string; plan: AiTaskRunnerPlan; origin: AiTaskRunnerPlan;
}>;
type PreparationReads = {
  start(lease: AiTaskRunnerLease, definition: AiTaskPreparationDefinition | undefined, native: Tx): Promise<{
    scopeId: string; definition: AiTaskPreparationDefinition; origin: Awaited<ReturnType<typeof readOriginalPreparationOrigin>>;
  }>;
  plan(task: AiTaskRunnerTaskMetadata, lease: AiTaskRunnerLease, native: Tx): Promise<AiTaskRunnerPlan>;
  origin(plan: AiTaskRunnerPlan, lease: AiTaskRunnerLease, native: Tx): Promise<AiTaskRunnerPlan>;
};
const planReaders = new WeakMap<object, { database: object; boundary: object; read: PlanRead; accounting: PlanRead;
  preparation: PreparationReads; version: TaskRunPlanRepository['resolveVersion'] }>();
const planReadTokens = new WeakMap<object, { repository: object; read: PlanRead; accounting: PlanRead }>();
const preparationTokens = new WeakMap<object, { repository: object; participant: object; reads: PreparationReads }>();

/** 岗位派发只关联同一数据库和原事务边界上的执行版本。保留 resolveVersion 的完整复权和当前 Run 检查。 */
export function originalTaskRunVersionReader(repository: object, database: object, boundary: object) {
  const registered = planReaders.get(repository);
  if (!registered || registered.database !== database || registered.boundary !== boundary) throw unavailable();
  return registered.version;
}

/** Only the strict factory issues an opaque participant for this exact original
 * repository. No method name, subclass, request flag or arbitrary callback opts in. */
export function originalTaskRunPlanObservation(repository: object, boundary: object): object | undefined {
  const registered = planReaders.get(repository);
  if (!registered || registered.boundary !== boundary || !isStrictAiTaskTransactionBoundary(boundary)) return undefined;
  const token = Object.freeze({});
  planReadTokens.set(token, { repository, read: registered.read, accounting: registered.accounting });
  return token;
}
export function consumeOriginalTaskRunPlanObservation(token: object, repository: object): PlanRead {
  const registered = planReadTokens.get(token);
  if (!registered || registered.repository !== repository) throw unavailable();
  return registered.read;
}
/** A separate original-accounting reader. The work port cannot select this
 * purpose, and the reader rejects any nonempty or recovery-time lease. */
export function consumeOriginalTaskRunAccountingObservation(token: object, repository: object): PlanRead {
  const registered = planReadTokens.get(token);
  if (!registered || registered.repository !== repository) throw unavailable();
  return registered.accounting;
}

/** Internal factory handshake, separate from work-plan observations. The
 * preparation module supplies its privately registered original instance. */
export function originalTaskRunPreparationObservation(repository: object, boundary: object, participant: object, database: object): object | undefined {
  const registered = planReaders.get(repository);
  if (!registered || registered.database !== database || registered.boundary !== boundary || !isStrictAiTaskTransactionBoundary(boundary)) return undefined;
  const token = Object.freeze({});
  preparationTokens.set(token, { repository, participant, reads: registered.preparation });
  return token;
}
export function consumeOriginalTaskRunPreparationObservation(token: object, repository: object, participant: object): PreparationReads {
  const registered = preparationTokens.get(token);
  if (!registered || registered.repository !== repository || registered.participant !== participant) throw unavailable();
  preparationTokens.delete(token);
  return registered.reads;
}

export class TaskRunPlanRepository<Database extends Db = Db> {
  constructor(protected readonly db: Database, private readonly scopes: AiTaskExecutionScopeSource,
    private readonly planAuthority: TaskRunPlanAuthority, protected readonly wall: () => Date,
    private readonly controlResourceOrigin: AiTaskControlResourceOrigin | undefined,
    private readonly transactions: Pick<AiTaskTransactionBoundary<Tx>, 'withAiTaskTransaction'>,
    protected readonly nativeScope = false,
    private readonly successorTasks?: (tx: Tx) => Pick<TaskPersistenceRepository, 'claimRun' | 'releaseRun'>) {
    if (typeof db?.$transaction !== 'function' || typeof db?.aiTaskRunPlan?.findUnique !== 'function'
      || typeof scopes?.resolve !== 'function' || typeof planAuthority?.authorize !== 'function') throw unavailable();
    // Registration alone cannot select the observation. The strict resource
    // factory must issue its token and give it only to the two original readers.
    // An external control-origin callback retains the complete legacy route.
    if (new.target === TaskRunPlanRepository && nativeScope && !controlResourceOrigin
      && isStrictAiTaskTransactionBoundary(transactions))
      planReaders.set(this, { database: db, boundary: transactions, version: this.resolveVersion.bind(this), read: this.readWorkPlan.bind(this),
        accounting: this.readAccountingPlan.bind(this), preparation: Object.freeze({
        start: this.readPreparationStart.bind(this), plan: this.readPreparationPlan.bind(this),
        origin: this.readPreparationWorkOrigin.bind(this)
      }) });
  }

  private async authorize(plan: AiTaskRunnerPlan, lease: AiTaskRunnerLease, transaction?: Tx) {
    const native = this.nativeScope ? transaction : undefined;
    if (plan.goalPlan) {
      if (!this.planAuthority.authorizeGoalPlan) throw unavailable();
      const facts = await this.planAuthority.authorizeGoalPlan(structuredClone(plan), structuredClone(lease), transaction);
      // An exact source digest alone cannot prove Core preconditions. Check
      // the full first graph against its frozen limits, including on new work
      // from a saved graph. No predecessor is charged here: actual preparation
      // and execution still use the original ledger, never a new allowance.
      if (plan.goalPlan.goal.delegation || native && plan.goalPlan.graph.planRevision === 1 && (plan.goalPlan.goal.assignment || facts)) {
        if (!facts?.catalogue) throw unavailable();
        const checked = validatePlanGraphGuardrails({ plan: plan.goalPlan, runLimits: plan.limits,
          catalogue: facts.catalogue, attestedCheckpoints: facts.attestedCheckpoints,
          cumulativeUsage: { rootTaskId: plan.taskId, completedSteps: 0, usedCalls: 0,
            elapsedMs: 0, outputBytes: 0, unresolvedUnknownCount: 0 } });
        if (!checked.ok) throw conflict();
      }
    }
    return this.planAuthority.authorize(structuredClone(plan), structuredClone(lease), native);
  }

  /** New work needs both the frozen goal and this read's host proof. Their
   * earlier cutoff can pass during final checks or transaction completion.
   * Original receipt reads never acquire a new-work proof. */
  private assertOpenUntil(until: number | undefined) {
    if (until !== undefined && !(until > this.wall().getTime())) throw denied();
  }

  protected async access(lease: AiTaskRunnerLease, mode: RunAccess = 'work', transaction?: Tx) {
    lease = structuredClone(lease);
    if (!lease || !id.max(36).safeParse(lease.taskId).success || !id.max(36).safeParse(lease.runId).success || !id.safeParse(lease.holderId).success
      || !/^[1-9][0-9]{0,19}$/u.test(lease.fencingToken) || !Number.isSafeInteger(lease.revision) || lease.revision < 1) throw denied();
    if (mode === 'recovery_time' && (!this.nativeScope || !isRecoveryTimeLease(lease))
      || this.nativeScope && mode === 'work' && 'purpose' in lease && lease.purpose === 'recovery_only') throw denied();
    const operation = mode === 'recovery_time' ? 'recovery_time' : mode === 'accounting' && lease.expiresAt === '' ? 'settle_released_run'
      : this.nativeScope && mode !== 'work' ? 'settle' : 'write';
    const access = structuredClone(await this.scopes.resolve(lease.taskId, lease, operation, this.nativeScope ? transaction : undefined));
    if (!access?.scopeId || access.taskWhere?.id !== lease.taskId || !access.bindingKey) throw denied();
    return access;
  }

  protected async held(db: Pick<PrismaClient, 'aiTask' | 'aiRun'>, lease: AiTaskRunnerLease,
    before: Awaited<ReturnType<TaskRunPlanRepository['access']>>, locked = false, mode: RunAccess = 'work', transaction?: Tx) {
    const current = await this.access(lease, mode, transaction);
    if (current.bindingKey !== before.bindingKey || current.scopeId !== before.scopeId) throw denied();
    return this.heldRows(db, lease, current, locked, mode);
  }

  /** Row fences only. Never exposed as an authorization or callback port. */
  protected async heldRows(db: Pick<PrismaClient, 'aiTask' | 'aiRun'>, lease: AiTaskRunnerLease,
    current: Awaited<ReturnType<TaskRunPlanRepository['access']>>, locked = false, mode: RunAccess = 'work') {
    const statuses: AiTaskStatus[] = mode === 'accounting'
      ? ['QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIALLY_SUCCEEDED', 'FAILED', 'CANCELLED']
      : mode === 'recovery_time' ? ['RUNNING'] : ['QUEUED', 'RUNNING'];
    const task = await db.aiTask.findFirst({ where: { AND: [current.taskWhere, { scopeId: current.scopeId }] }, select: { id: true, scopeId: true } });
    const receiptOnly = mode === 'accounting' && lease.expiresAt === '';
    const run = await db.aiRun.findFirst({ where: { scopeId: current.scopeId, taskId: lease.taskId, id: lease.runId,
      fencingToken: new prismaRuntime.Decimal(lease.fencingToken), revision: lease.revision, status: { in: statuses },
      ...(receiptOnly ? { OR: [{ status: { in: ['SUCCEEDED', 'PARTIALLY_SUCCEEDED', 'FAILED', 'CANCELLED'] } },
        { leaseOwnerId: lease.holderId, leaseExpiresAt: { gt: this.wall() } },
        { leaseOwnerId: null, leaseExpiresAt: null }] }
        : { leaseOwnerId: lease.holderId, leaseExpiresAt: { gt: this.wall() } }) },
      select: { id: true, scopeId: true, taskId: true, leaseOwnerId: true, fencingToken: true, revision: true, status: true, leaseExpiresAt: true,
        inputReceiptId: true, resourceOriginRunId: true, sequence: true, actorKind: true, actorId: true } });
    // A released or terminal receipt is not a held execution lease. It can
    // verify original measured time, never reserve or enter ordinary marker writes.
    const terminalReceipt = receiptOnly && run && (!['QUEUED', 'RUNNING'].includes(run.status)
      || run.leaseOwnerId === null && run.leaseExpiresAt === null);
    if (!task || task.id !== lease.taskId || task.scopeId !== current.scopeId || !run || run.id !== lease.runId
      || run.scopeId !== current.scopeId || run.taskId !== lease.taskId
      || run.fencingToken.toFixed(0) !== lease.fencingToken || run.revision !== lease.revision || !statuses.includes(run.status)
      || terminalReceipt && locked
      || !terminalReceipt && (run.leaseOwnerId !== lease.holderId || !run.leaseExpiresAt || run.leaseExpiresAt <= this.wall()
        || lease.expiresAt && Date.parse(lease.expiresAt) !== run.leaseExpiresAt.getTime())) throw denied();
    if (locked && (await db.aiRun.updateMany({ where: { scopeId: current.scopeId, taskId: lease.taskId, id: lease.runId,
      leaseOwnerId: lease.holderId, fencingToken: new prismaRuntime.Decimal(lease.fencingToken), revision: lease.revision,
      status: { in: statuses }, leaseExpiresAt: { gt: this.wall() } }, data: { revision: lease.revision } })).count !== 1) throw denied();
    return run;
  }

  /** One work-purpose read with full current authorization on entry and exit.
   * Nothing escapes until the final owner/lease/time checks complete. No result
   * or authorization is retained for another read, transaction or writer. */
  private async readWorkPlan(leaseValue: AiTaskRunnerLease, native: Tx, provided?: AiTaskRunnerTaskMetadata) {
    const lease = structuredClone(leaseValue), task = provided && structuredClone(provided);
    if (!this.nativeScope || !native || '$transaction' in native || this.controlResourceOrigin
      || isRecoveryTimeLease(lease) || 'purpose' in lease && lease.purpose === 'recovery_only'
      || task && task.taskId !== lease.taskId) throw denied();
    const before = await this.access(lease, 'work', native);
    await this.heldRows(native, lease, before);
    const readTask = (access: typeof before) => native.aiTask.findFirst({ where: {
      AND: [access.taskWhere, { scopeId: access.scopeId }] }, select: {
      id: true, scopeId: true, revision: true, status: true, cancelRequestedAt: true } });
    const current = await readTask(before);
    if (!current || current.id !== lease.taskId || current.scopeId !== before.scopeId
      || !Number.isSafeInteger(current.revision) || current.revision < 1 || current.revision >= 0xffffffff
      || current.cancelRequestedAt !== null || !['QUEUED', 'RUNNING'].includes(current.status)
      || task && (task.revision !== current.revision || task.status !== current.status.toLowerCase()
        || task.cancelRequestedAt !== null)) throw denied();
    // Keep the original current plan authority, including its Native host checks.
    const { plan: saved, workUntil } = await this.planEvidence(native, lease, before.scopeId, false, native);
    await this.heldRows(native, lease, before);
    const plan = { ...saved, taskRevision: current.revision };
    const origin = await this.originRows(plan, lease, before, native,
      () => this.heldRows(native, lease, before), native);
    const after = await this.access(lease, 'work', native);
    if (after.scopeId !== before.scopeId || after.bindingKey !== before.bindingKey) throw denied();
    const final = await readTask(after);
    if (!final || final.id !== current.id || final.scopeId !== current.scopeId || final.revision !== current.revision
      || final.status !== current.status || final.cancelRequestedAt !== null) throw denied();
    await this.heldRows(native, lease, after);
    this.assertOpenUntil(workUntil);
    return { scopeId: before.scopeId, plan, origin };
  }

  private preparationNative(native: Tx) {
    if (!this.nativeScope || !native || '$transaction' in native || this.controlResourceOrigin) throw denied();
  }

  private async preparationTask(native: Tx, lease: AiTaskRunnerLease,
    access: Awaited<ReturnType<TaskRunPlanRepository['access']>>) {
    const task = await native.aiTask.findFirst({ where: { AND: [access.taskWhere, { scopeId: access.scopeId }] },
      select: { id: true, scopeId: true, revision: true, status: true, cancelRequestedAt: true } });
    if (!task || task.id !== lease.taskId || task.scopeId !== access.scopeId
      || !Number.isSafeInteger(task.revision) || task.revision < 1 || task.revision >= 0xffffffff) throw denied();
    return task;
  }

  /** Immutable resource lineage for the original reconciliation policy only.
   * No current work admission, reservation or recovery-time grant is derived. */
  private async readAccountingPlan(leaseValue: AiTaskRunnerLease, native: Tx, provided?: AiTaskRunnerTaskMetadata) {
    const lease = structuredClone(leaseValue), metadata = provided && structuredClone(provided);
    this.preparationNative(native);
    if (lease.expiresAt !== '' || 'purpose' in lease && lease.purpose === 'recovery_only'
      || metadata && metadata.taskId !== lease.taskId) throw denied();
    const before = await this.access(lease, 'accounting', native);
    await this.heldRows(native, lease, before, false, 'accounting');
    const task = await this.preparationTask(native, lease, before);
    if (metadata && (task.revision !== metadata.revision || task.status.toLowerCase() !== metadata.status
      || (task.cancelRequestedAt?.toISOString() ?? null) !== metadata.cancelRequestedAt)) throw denied();
    const saved = await this.currentPlan(native, lease, before.scopeId, true, native);
    await this.heldRows(native, lease, before, false, 'accounting');
    const plan = { ...saved, taskRevision: task.revision };
    const origin = await this.originRows(plan, lease, before, native,
      () => this.heldRows(native, lease, before, false, 'accounting'), native);
    const after = await this.access(lease, 'accounting', native);
    if (after.scopeId !== before.scopeId || after.bindingKey !== before.bindingKey) throw denied();
    const current = await this.preparationTask(native, lease, after);
    if (current.revision !== task.revision || current.status !== task.status
      || current.cancelRequestedAt?.getTime() !== task.cancelRequestedAt?.getTime()) throw denied();
    await this.heldRows(native, lease, after, false, 'accounting');
    return { scopeId: before.scopeId, plan, origin };
  }

  private async finishPreparationRead(native: Tx, lease: AiTaskRunnerLease, mode: 'work' | 'settle',
    before: Awaited<ReturnType<TaskRunPlanRepository['access']>>,
    task: Awaited<ReturnType<TaskRunPlanRepository['preparationTask']>>) {
    const after = await this.access(lease, mode, native);
    if (after.scopeId !== before.scopeId || after.bindingKey !== before.bindingKey) throw denied();
    const current = await this.preparationTask(native, lease, after);
    if (current.revision !== task.revision || current.status !== task.status
      || current.cancelRequestedAt?.getTime() !== task.cancelRequestedAt?.getTime()) throw denied();
    await this.heldRows(native, lease, after, false, mode);
  }

  /** Initial preparation facts only. Admission and every marker/budget writer
   * occur after this group's exit authority; no authorization leaves the group. */
  private async readPreparationStart(leaseValue: AiTaskRunnerLease, provided: AiTaskPreparationDefinition | undefined, native: Tx) {
    const lease = structuredClone(leaseValue);
    this.preparationNative(native);
    const before = await this.access(lease, 'work', native);
    const task = await this.preparationTask(native, lease, before);
    if (task.status !== 'RUNNING' || task.cancelRequestedAt !== null) throw denied();
    await this.heldRows(native, lease, before);
    let definition = provided && structuredClone(provided);
    let workUntil: number | undefined;
    if (!definition) {
      const saved = await this.planEvidence(native, lease, before.scopeId, false, native);
      workUntil = saved.workUntil;
      await this.heldRows(native, lease, before);
      const plan = { ...saved.plan, taskRevision: task.revision };
      const origin = await this.originRows(plan, lease, before, native, () => this.heldRows(native, lease, before), native);
      definition = { taskId: origin.taskId, runId: origin.runId, steps: structuredClone(origin.steps), limits: structuredClone(origin.limits),
        bindingHash: requestFingerprint({ version: 'existing-plan-preparation-1', plan: requestFingerprint(origin) }) };
    }
    if (definition.taskId !== lease.taskId) throw denied();
    const origin = await readOriginalPreparationOrigin(this.db, this.planAuthority, undefined, true,
      definition, lease, before.scopeId, native);
    await this.finishPreparationRead(native, lease, 'work', before, task);
    this.assertOpenUntil(workUntil);
    return { scopeId: before.scopeId, definition, origin };
  }

  /** The measurement's saved-plan read retains settle/originalOnly. It never
   * substitutes current work admission for original accounting evidence. */
  private async readPreparationPlan(value: AiTaskRunnerTaskMetadata, leaseValue: AiTaskRunnerLease, native: Tx) {
    const task = structuredClone(value), lease = structuredClone(leaseValue);
    this.preparationNative(native);
    const before = await this.access(lease, 'settle', native);
    await this.heldRows(native, lease, before, false, 'settle');
    const current = await this.preparationTask(native, lease, before);
    if (current.id !== task.taskId || current.revision !== task.revision) throw denied();
    const plan = await this.currentPlan(native, lease, before.scopeId, true, native);
    if (plan.taskId !== task.taskId) throw denied();
    await this.finishPreparationRead(native, lease, 'settle', before, current);
    return { ...plan, taskRevision: task.revision };
  }

  /** Separate work-purpose lineage read, after settle has completed. This does
   * not reuse its authorization and does not call admission or a writer. */
  private async readPreparationWorkOrigin(value: AiTaskRunnerPlan, leaseValue: AiTaskRunnerLease, native: Tx) {
    const plan = aiTaskRunPlanSchema.parse(structuredClone(value)), lease = structuredClone(leaseValue);
    this.preparationNative(native);
    const before = await this.access(lease, 'work', native);
    const task = await this.preparationTask(native, lease, before);
    const origin = await this.originRows(plan, lease, before, native, () => this.heldRows(native, lease, before), native);
    await this.finishPreparationRead(native, lease, 'work', before, task);
    return origin;
  }

  protected async locked<T>(lease: AiTaskRunnerLease,
    consume: (tx: Tx, access: Awaited<ReturnType<TaskRunPlanRepository['access']>>) => Promise<T>,
    purpose: RunAccess | 'successor' = 'work') {
    lease = structuredClone(lease);
    const mode = purpose === 'successor' ? 'work' : purpose;
    const access = await this.access(lease, mode);
    let submitted = false;
    try {
      return await this.db.$transaction(async tx => {
        const work = async () => {
          await tx.$queryRaw(prismaRuntime.sql`SELECT id FROM ai_tasks WHERE "scopeId" = ${access.scopeId} AND id = ${lease.taskId} FOR UPDATE`);
          await tx.$queryRaw(prismaRuntime.sql`SELECT id FROM ai_runs WHERE "scopeId" = ${access.scopeId} AND "taskId" = ${lease.taskId} AND id = ${lease.runId} FOR UPDATE`);
          // The parent is already locked FOR UPDATE. Do not touch its
          // updatedAt or generation when publishing or reading a successor.
          await this.held(tx, lease, access, purpose !== 'successor', mode, tx);
          const result = await consume(tx, access);
          await this.held(tx, lease, access, purpose !== 'successor', mode, tx);
          return result;
        };
        if (mode !== 'work' && !this.nativeScope) return work();
        const result = await this.transactions.withAiTaskTransaction(tx,
          { kind: mode === 'work' ? 'task' : 'task_control', taskId: lease.taskId }, work);
        submitted = true;
        return result;
      }, { isolationLevel: prismaRuntime.TransactionIsolationLevel.Serializable, maxWait: 2500, timeout: 5000 });
    } catch (error) {
      if (purpose === 'successor') {
        // PostgreSQL reports a concurrent FOR UPDATE as raw SQLSTATE 40001.
        // Only a definite abort is a conflict. Never retry a publication here.
        if (isPrismaKnownRequestError(error) && (error.code === 'P2034' || error.code === 'P2002'
          || error.code === 'P2010' && error.meta?.code === '40001')) throw conflict();
        if (submitted || error instanceof AiTaskRunnerError && error.code === 'AI_RESULT_UNKNOWN')
          throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
        if (error instanceof AiTaskRepositoryError) throw new AiTaskExecutionBudgetError(error.code);
      }
      if (error instanceof AiTaskExecutionBudgetError) throw error;
      throw new AiTaskExecutionBudgetError('AI_STORAGE_UNAVAILABLE');
    }
  }

  /** Internal resource participant: execute no business/model callback in this transaction. */
  withHeldRun<T>(lease: AiTaskRunnerLease, participant: (tx: Prisma.TransactionClient, scopeId: string) => Promise<T>) {
    return this.locked(lease, (tx, access) => participant(tx, access.scopeId));
  }

  /** Infrastructure-only read observation. Keep repeated scope/plan checks on
   * one original Native without the no-op Run update in withHeldRun. Callers
   * may only read: budget commits, markers and effects keep their own boundary.
   * An existing Native is reused; legacy suppliers retain their root reads. */
  async withRunObservation<T>(lease: AiTaskRunnerLease, observe: (tx?: Tx) => Promise<T>, transaction?: Tx): Promise<T> {
    if (!this.nativeScope) return observe();
    const fixed = structuredClone(lease);
    const result = transaction ? await observe(transaction) : await this.db.$transaction(tx => this.transactions.withAiTaskTransaction(tx,
      { kind: 'task_control', taskId: fixed.taskId }, () => observe(tx)),
    { isolationLevel: prismaRuntime.TransactionIsolationLevel.Serializable, maxWait: 2500, timeout: 5000 });
    // A fresh holder is required through delivery, even after the last Native
    // read. An empty deadline is an internal ledger projection, not a lease.
    if (fixed.expiresAt !== '') this.assertOpenUntil(Date.parse(fixed.expiresAt));
    return result;
  }

  async assertHeldRun(lease: AiTaskRunnerLease, transaction?: Tx): Promise<string> {
    lease = structuredClone(lease);
    if (this.nativeScope && !transaction) return this.withRunObservation(lease, tx => this.assertHeldRun(lease, tx));
    const native = this.nativeScope ? transaction : undefined;
    const access = await this.access(lease, 'work', native);
    await this.held(native ?? this.db, lease, access, false, 'work', native);
    return access.scopeId;
  }

  /** Original time receipts only. A nonempty deadline still needs the exact
   * live holder; empty released/terminal observation can read saved measurements
   * after release/expiry, never capture, prepare, dispatch or write a new marker. */
  async assertAccountingRun(lease: AiTaskRunnerLease, transaction?: Tx, mode: 'accounting' | 'recovery_time' = 'accounting'): Promise<string> {
    lease = structuredClone(lease);
    if (this.nativeScope && !transaction) return this.withRunObservation(lease, tx => this.assertAccountingRun(lease, tx, mode));
    const native = this.nativeScope ? transaction : undefined;
    const access = await this.access(lease, mode, native);
    await this.held(native ?? this.db, lease, access, false, mode, native);
    return access.scopeId;
  }

  async withAccountingRun<T>(lease: AiTaskRunnerLease, participant: (tx: Prisma.TransactionClient, scopeId: string) => Promise<T>,
    mode: 'accounting' | 'recovery_time' = 'accounting') {
    if (!lease.expiresAt) throw denied();
    return this.locked(lease, (tx, access) => participant(tx, access.scopeId), mode);
  }

  /** Infrastructure-only final time participant. A terminal/absent holder alone
   * is insufficient: lock the exact released CAS+1 tuple, recheck current receipt
   * authority, and leave owner/deadline/fence untouched. The caller must also own
   * the original same-process measurement; no tool/model callback belongs here. */
  async withReleasedAccountingRun<T>(before: AiTaskRunnerLease, receipt: { released: true; revision: number },
    participant: (tx: Prisma.TransactionClient, scopeId: string) => Promise<T>) {
    before = structuredClone(before); receipt = structuredClone(receipt);
    if (!before.expiresAt || !Number.isFinite(Date.parse(before.expiresAt)) || receipt?.released !== true
      || !Number.isSafeInteger(receipt.revision) || receipt.revision !== before.revision + 1
      || receipt.revision > 0xffffffff) throw denied();
    const lease = { ...before, revision: receipt.revision, expiresAt: '' }, access = await this.access(lease, 'accounting');
    const key = { scopeId: access.scopeId, taskId: lease.taskId, id: lease.runId, revision: lease.revision,
      fencingToken: new prismaRuntime.Decimal(lease.fencingToken), leaseOwnerId: null, leaseExpiresAt: null };
    try {
      return await this.db.$transaction(async tx => {
        const work = async () => {
          await tx.$queryRaw(prismaRuntime.sql`SELECT id FROM ai_tasks WHERE "scopeId" = ${access.scopeId} AND id = ${lease.taskId} FOR UPDATE`);
          await tx.$queryRaw(prismaRuntime.sql`SELECT id FROM ai_runs WHERE "scopeId" = ${access.scopeId} AND "taskId" = ${lease.taskId} AND id = ${lease.runId} FOR UPDATE`);
          await this.held(tx, lease, access, false, 'accounting', tx);
          // The FOR UPDATE lock already fences this observation. A no-op Prisma
          // update would still change AiRun.updatedAt during original-time closure.
          if (!await tx.aiRun.findFirst({ where: key })) throw denied();
          const result = await participant(tx, access.scopeId);
          await this.held(tx, lease, access, false, 'accounting', tx);
          if (!await tx.aiRun.findFirst({ where: key })) throw denied();
          return result;
        };
        return this.nativeScope
          ? this.transactions.withAiTaskTransaction(tx, { kind: 'task_control', taskId: lease.taskId }, work) : work();
      }, { isolationLevel: prismaRuntime.TransactionIsolationLevel.Serializable, maxWait: 2500, timeout: 5000 });
    } catch (error) {
      if (error instanceof AiTaskExecutionBudgetError) throw error;
      throw new AiTaskExecutionBudgetError('AI_STORAGE_UNAVAILABLE');
    }
  }

  async assertExecutable(lease: AiTaskRunnerLease, transaction?: Tx): Promise<void> {
    lease = structuredClone(lease);
    const workUntil = await this.withRunObservation(lease, native => this.executablePlan(lease, native), transaction);
    this.assertOpenUntil(workUntil);
  }

  private async executablePlan(lease: AiTaskRunnerLease, native?: Tx) {
    const access = await this.access(lease, 'work', native);
    const task = await (native ?? this.db).aiTask.findFirst({ where: { AND: [access.taskWhere, { scopeId: access.scopeId, status: 'RUNNING', cancelRequestedAt: null }] },
      select: { id: true, scopeId: true, status: true, cancelRequestedAt: true } });
    if (!task || task.id !== lease.taskId || task.scopeId !== access.scopeId || task.status !== 'RUNNING' || task.cancelRequestedAt !== null) throw denied();
    const saved = await (native ?? this.db).aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: {
      scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId } } });
    const evidence = saved ? await this.planEvidence(native ?? this.db, lease, access.scopeId, false, native) : undefined;
    await this.held(native ?? this.db, lease, access, false, 'work', native);
    return evidence?.workUntil;
  }

  private async publishedHead(db: Pick<PrismaClient, 'aiRun'>, scopeId: string, taskId: string) {
    const row = await db.aiRun.findFirst({ where: { scopeId, taskId, executionPlan: { isNot: null } },
      orderBy: { sequence: 'desc' }, select: { id: true, scopeId: true, taskId: true, sequence: true, executionPlan: true } });
    if (row && (row.scopeId !== scopeId || row.taskId !== taskId || !Number.isSafeInteger(row.sequence) || row.sequence < 1
      || !row.executionPlan || row.executionPlan.scopeId !== scopeId || row.executionPlan.taskId !== taskId
      || row.executionPlan.runId !== row.id || requestFingerprint(row.executionPlan.payload) !== row.executionPlan.planHash)) throw denied();
    return row;
  }

  /** The Task row lock serializes publication across Runs. The unique original
   * Run sequence is the head; no mutable second plan pointer or scheduler exists. */
  private async publishGoalPlan(tx: Tx, plan: AiTaskRunnerPlan, lease: AiTaskRunnerLease, scopeId: string, replay: boolean,
    creatingSuccessor: boolean) {
    const head = await this.publishedHead(tx, scopeId, lease.taskId);
    const previous = head?.executionPlan && aiTaskRunPlanSchema.parse(head.executionPlan.payload);
    const task = await tx.aiTask.findFirst({ where: { id: lease.taskId, scopeId }, select: { id: true, ...aiTaskCreationEvidenceSelect } });
    if (!task || task.id !== lease.taskId || task.scopeId !== scopeId || task.scope.id !== scopeId
      || task.scopeKind !== task.scope.kind) throw denied();
    const scope = { kind: task.scope.kind, scopeKey: task.scope.scopeKey, tenantId: task.scope.tenantId, workspaceId: task.scope.workspaceId };
    const assignment = plan.goalPlan?.goal.assignment;
    const fingerprint = aiTaskOriginalCreationFingerprint(task, assignment);
    if (fingerprint === undefined) {
      if (assignment) throw conflict();
    } else {
      // The original digest proves whether assignment participated in creation.
      // Missing metadata cannot downgrade a bound Task; old opaque keys retain
      // their original meaning. No current policy or source revision is used.
      if (fingerprint !== task.creationFingerprint) throw conflict();
    }
    if (!plan.goalPlan) {
      // An older producer cannot erase an established GoalSpec lineage.
      if (previous?.goalPlan) throw conflict();
      return;
    }
    if (!this.nativeScope || !isStrictAiTaskTransactionBoundary(this.transactions)) throw unavailable();
    const goal = plan.goalPlan.goal;
    if (task.inputRef !== goal.source.inputRef
      || task.inputRevision !== goal.source.inputRevision || task.inputHash !== goal.source.inputHash) throw conflict();
    if (scope.tenantId !== goal.frozenScope.tenantId
      || scope.workspaceId !== goal.frozenScope.workspaceId) throw conflict();
    // A foreground assignment or a different automation revision cannot
    // acquire a worker route by attaching a delegation to a proposed graph.
    const delegation = goal.delegation;
    if (delegation && (task.ownerKind !== 'AUTOMATION' || task.audience !== 'AUTOMATION'
      || task.policyId !== delegation.mandateId || task.policyRevision !== delegation.mandateRevision
      || task.creationKey !== delegation.dispatchKey || !task.policyExpiresAt || !goal.deadline
      || !(Date.parse(goal.deadline) <= task.policyExpiresAt.getTime()))) throw denied();
    if (goal.assignment) {
      if (task.creationKey !== aiTaskAssignmentCreationKey(goal.assignment,
          { scope, audience: task.audience, actorKind: task.ownerKind, actorId: task.ownerId })) throw conflict();
    }
    const run = await tx.aiRun.findFirst({ where: { scopeId, taskId: lease.taskId, id: lease.runId } });
    if (!run || run.scopeId !== scopeId || run.taskId !== lease.taskId || run.id !== lease.runId
      || run.sequence !== plan.goalPlan.graph.planRevision) throw conflict();
    // A removed pending node may be absent from the immediate parent graph,
    // but its original registration still owns the Task-wide action key. Read
    // only this execution slice through ai_steps_action, under the Task lock.
    // An unissued registration is not an effect; it simply cannot be rebound.
    const actionIds = plan.steps.map(step => aiStepActionId(scope, plan.taskId, step.registrationRef));
    if (actionIds.length && await tx.aiStep.findFirst({ where: { scopeId, taskId: plan.taskId,
      actionId: { in: actionIds }, runId: { not: plan.runId } }, select: { id: true } })) throw conflict();
    if (replay) {
      if (!head || head.id !== lease.runId) throw conflict();
      return;
    }
    if (run.sequence === 1) {
      if (head || run.inputReceiptId != null || run.resourceOriginRunId != null) throw conflict();
      return;
    }
    // A standalone Run without a human answer or an explicit model control
    // is not a draft revision. Its creation and publication must be atomic.
    if (goal.assignment && !run.inputReceiptId && !this.controlResourceOrigin && !creatingSuccessor) throw conflict();
    if (!head || !previous?.goalPlan || previous.taskId !== plan.taskId || previous.runId !== head.id
      || head.sequence + 1 !== run.sequence || plan.goalPlan.graph.parentRunId !== head.id
      || plan.goalPlan.graph.parentPlanRevision !== previous.goalPlan.graph.planRevision
      || run.resourceOriginRunId !== plan.goalPlan.goal.budgetCeiling.resourceOriginRunId
      || typeof this.planAuthority.authorizeReplan !== 'function') throw conflict();
    const returned = await this.planAuthority.authorizeReplan(structuredClone(previous), structuredClone(plan), structuredClone(lease), tx);
    const facts = {
      catalogue: structuredClone(returned.catalogue),
      verifiedReceipts: returned.verifiedReceipts && new Map(returned.verifiedReceipts),
      attestedCheckpoints: returned.attestedCheckpoints && new Set(returned.attestedCheckpoints),
      revalidatedApprovalGates: returned.revalidatedApprovalGates && new Set(returned.revalidatedApprovalGates)
    };
    const observations = await this.originalNodeStatuses(tx, scopeId, previous.goalPlan, facts.verifiedReceipts, scope);
    // The original ledger reader validates plans with this module's schema.
    // Load it after schema initialization rather than creating an import cycle.
    const { readOriginalTaskResourceUsageOn } = await import('../../collaboration-resource-budget.js');
    const originKey = { scopeId, taskId: lease.taskId, runId: plan.goalPlan.goal.budgetCeiling.resourceOriginRunId };
    const storedOrigin = await tx.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: originKey } });
    const origin = aiTaskRunPlanSchema.safeParse(storedOrigin?.payload);
    if (!storedOrigin || storedOrigin.scopeId !== scopeId || storedOrigin.taskId !== lease.taskId || storedOrigin.runId !== originKey.runId
      || !origin.success || origin.data.taskId !== lease.taskId || origin.data.runId !== originKey.runId
      || requestFingerprint(origin.data) !== storedOrigin.planHash) throw unavailable();
    // The original Run can be stricter than the frozen GoalSpec. Replanning
    // cannot expand any of its bounds and leave rejection to later admission.
    if (Object.entries(origin.data.limits).some(([name, ceiling]) => plan.limits[name as keyof typeof plan.limits] > ceiling)) throw conflict();
    const usage = await readOriginalTaskResourceUsageOn(tx, originKey);
    if (!usage) throw unavailable();
    const resource = (name: typeof usage[number]['resource']) => {
      const row = usage.find(item => item.resource === name);
      if (!row) throw unavailable();
      return { limit: row.limit, used: row.consumed, held: row.reserved + row.pending };
    };
    const steps = resource('steps'), calls = resource('calls'), time = resource('active_ms'), output = resource('output_bytes');
    const checked = preparePartialReplan({ previous: previous.goalPlan, proposed: plan.goalPlan, runLimits: plan.limits,
      observedStatuses: observations, catalogue: facts.catalogue, attestedCheckpoints: facts.attestedCheckpoints,
      revalidatedApprovalGates: facts.revalidatedApprovalGates, cumulativeUsage: { rootTaskId: lease.taskId,
        originalLimits: { maxSteps: steps.limit, maxCalls: calls.limit, maxTotalMs: time.limit, maxOutputBytes: output.limit },
        completedSteps: steps.used, usedCalls: calls.used, elapsedMs: time.used, outputBytes: output.used,
        reservedSteps: steps.held, reservedCalls: calls.held, reservedMs: time.held, reservedOutputBytes: output.held,
        unresolvedUnknownCount: observations.filter(item => item.status === 'unknown').length } });
    if (!checked.ok || checked.planHash !== requestFingerprint(plan.goalPlan)) throw conflict();
  }

  private async originalNodeStatuses(tx: Tx, scopeId: string, previous: AiGoalPlanDraft,
    verifiedReceipts: ReadonlyMap<string, string> | undefined, scope: Parameters<typeof aiStepActionId>[0]): Promise<ObservedPlanNodeStatus[]> {
    const nodes = previous.graph.nodes.filter(node => node.disposition !== 'superseded');
    const runIds = [...new Set(nodes.map(node => node.binding.runId))];
    const key = { scopeId, taskId: previous.goal.rootTaskId };
    const runs = await tx.aiRun.findMany({ where: { ...key, id: { in: runIds } },
      select: { id: true, scopeId: true, taskId: true, executionPlan: true }, take: runIds.length + 1 });
    const originals = new Map<string, AiTaskRunnerPlan>();
    for (const run of runs) {
      const saved = run.executionPlan, parsed = aiTaskRunPlanSchema.safeParse(saved?.payload);
      if (run.scopeId !== scopeId || run.taskId !== key.taskId || !runIds.includes(run.id) || !saved || !parsed.success
        || saved.scopeId !== scopeId || saved.taskId !== key.taskId || saved.runId !== run.id
        || parsed.data.runId !== run.id || parsed.data.taskId !== key.taskId || !parsed.data.goalPlan
        || saved.planHash !== requestFingerprint(parsed.data)) throw denied();
      originals.set(run.id, parsed.data);
    }
    if (originals.size !== runIds.length) throw unavailable();
    const actions = new Map<string, string>();
    for (const node of nodes) {
      const original = originals.get(node.binding.runId)!.goalPlan!;
      const position = original.graph.executionNodeIds.indexOf(node.id);
      const compiled = original.graph.nodes.find(item => item.id === node.id);
      if (position < 0 || !compiled || requestFingerprint({ ...compiled, disposition: node.disposition }) !== requestFingerprint(node)) throw denied();
      actions.set(node.id, aiStepActionId(scope, key.taskId, node.binding.registrationRef));
    }
    // Bound the read by this graph's active original locators, not by the number
    // of historical Runs or replaced, never-dispatched registrations.
    // Registrations are keyed by the original action, not the Runner position.
    // A displaced registration must be rejected, never mistaken for absence.
    const rows = nodes.length ? await tx.aiStep.findMany({ where: { ...key, actionId: { in: [...actions.values()] } },
      orderBy: [{ runId: 'asc' }, { sequence: 'asc' }],
      take: nodes.length + 1, include: { executionCharges: { select: { chargeId: true }, take: 1 },
        gatewayInvocations: { select: { id: true }, take: 1 }, resultArtifacts: { select: { id: true }, take: 1 },
        executionPhases: { select: { id: true }, take: 1 } } }) : [];
    const expectedActions = new Set(actions.values());
    if (rows.length > nodes.length || expectedActions.size !== nodes.length || rows.some(row => row.scopeId !== scopeId
      || row.taskId !== key.taskId || !expectedActions.has(row.actionId))) throw unavailable();
    const indexed = new Map(rows.map(row => [row.actionId, row]));
    if (indexed.size !== rows.length) throw denied();
    return nodes.map(node => {
      const original = originals.get(node.binding.runId)!;
      const position = original.goalPlan!.graph.executionNodeIds.indexOf(node.id);
      const registration = original.steps[position];
      if (position < 0 || !registration || registration.registrationRef !== node.binding.registrationRef
        || registration.toolCode !== node.tool.code || registration.toolVersion !== node.tool.version) throw denied();
      const row = indexed.get(actions.get(node.id)!);
      // Under the original Task lock, absence of the required Step proves it
      // was never dispatched. Existing admissions/markers freeze its locator.
      if (!row) return { nodeId: node.id, status: 'pending' as const };
      if (row.runId !== node.binding.runId || row.sequence !== position + 1
        || row.toolCode !== registration.toolCode || row.toolVersion !== registration.toolVersion) throw denied();
      const untouched = row.status === 'PENDING' && row.effect === 'NONE' && row.resultRef === null
        && !row.executionCharges.length && !row.gatewayInvocations.length && !row.resultArtifacts.length && !row.executionPhases.length;
      const status = row.status === 'PENDING' && !untouched ? 'unknown' : row.status.toLowerCase() as ObservedPlanNodeStatus['status'];
      return { nodeId: node.id, status, ...(row.resultRef && verifiedReceipts?.get(node.id) === row.resultRef
        ? { originalReceiptRef: row.resultRef } : {}) };
    });
  }

  /** Publish one server-selected replacement on the live parent. The caller
   * keeps its Run ID for reconciliation. No new lease leaves this transaction,
   * and old issued work keeps its original lease and accounting locators. */
  async publishSuccessor(expected: AiTaskPlanVersionDraft, proposal: AiTaskRunnerPlan, parent: AiTaskRunnerLease,
    publishInputs?: (tx: Tx, scopeId: string) => Promise<void>) {
    expected = structuredClone(expected); parent = structuredClone(parent);
    const controlOn = this.successorTasks;
    if (!this.nativeScope || this.controlResourceOrigin || !isStrictAiTaskTransactionBoundary(this.transactions)
      || !controlOn || !this.planAuthority.authorizeReplan) throw unavailable();
    if (!isAiTaskPlanVersion(expected) || parent.taskId !== expected.taskId || parent.runId !== expected.runId
      || 'purpose' in parent || !Number.isFinite(Date.parse(parent.expiresAt))) throw denied();
    const plan = aiTaskRunPlanSchema.parse(structuredClone(proposal));
    const { taskId, runId, taskRevision } = plan, graph = plan.goalPlan?.graph;
    if (!graph || !plan.goalPlan?.goal.assignment || taskId !== expected.taskId || runId === expected.runId
      || taskRevision !== expected.taskRevision + 1 || graph.parentRunId !== expected.runId
      || graph.parentPlanRevision !== expected.planRevision || graph.planRevision > AI_TASK_PLAN_OBSERVATION_LIMITS.runs) throw conflict();
    return this.locked(parent, async (tx, access) => {
      const { scopeId } = access, key = { scopeId, taskId };
      const task = await this.preparationTask(tx, parent, access);
      if (task.cancelRequestedAt || !['RUNNING', 'QUEUED'].includes(task.status)) throw denied();
      const previous = await this.planEvidence(tx, parent, scopeId, true, tx);
      const source = previous.plan.goalPlan;
      if (!source?.goal.assignment || requestFingerprint(this.planVersion(previous.plan, expected.taskRevision)) !== requestFingerprint(expected))
        throw conflict();
      const head = await this.publishedHead(tx, scopeId, taskId);
      if (head?.id === runId && head.executionPlan) {
        // An identical lost acknowledgement can observe only its committed
        // successor. Never run input publication, claim, or bill it again.
        if (head.executionPlan.planHash !== requestFingerprint(plan) || task.revision < taskRevision) throw conflict();
        const read = await this.scopes.resolve(taskId, structuredClone(parent), 'read', tx);
        if (read.scopeId !== scopeId || read.bindingKey !== access.bindingKey || read.taskWhere.id !== taskId) throw denied();
        if ((await this.preparationTask(tx, parent, read)).revision !== task.revision) throw conflict();
        return { version: this.planVersion(plan, task.revision), replayed: true };
      }
      if (head?.id !== parent.runId || task.revision !== expected.taskRevision
        || !aiGoalSpecRevisionFollows(source.goal, plan.goalPlan!.goal)) throw conflict();
      const deadline = source.goal.deadline === null ? Infinity : Date.parse(source.goal.deadline);
      this.assertOpenUntil(deadline);
      const actor = await this.heldRows(tx, parent, access);
      if (actor.sequence !== expected.planRevision || actor.inputReceiptId != null) throw conflict();
      const reserved = await tx.aiTask.updateMany({ where: { AND: [access.taskWhere, { scopeId,
        revision: expected.taskRevision, status: task.status, cancelRequestedAt: null,
        runs: { none: { sequence: { gt: actor.sequence } } } }] }, data: { revision: { increment: 1 } } });
      if (reserved.count !== 1) throw conflict();
      const now = this.wall();
      await tx.aiRun.create({ data: { ...key, id: runId, sequence: graph.planRevision, status: task.status,
        actorKind: actor.actorKind, actorId: actor.actorId, authorizedAt: now,
        startedAt: task.status === 'RUNNING' ? now : null, resourceOriginRunId: source.goal.budgetCeiling.resourceOriginRunId } });
      const leaseMs = Math.min(120000, Date.parse(parent.expiresAt) - now.getTime());
      if (leaseMs < 1) throw denied();
      const tasks = controlOn(tx);
      const lease = await tasks.claimRun({ taskId, runId, expectedTaskRevision: taskRevision,
        expectedRunRevision: 1, expectedFencingToken: '0', holderId: parent.holderId, leaseMs }, tx);
      await this.held(tx, lease, access, false, 'work', tx);
      const proof = planProofSchema.parse(await this.authorize(plan, lease, tx));
      await this.saveOn(tx, access, plan, lease, proof, true, publishInputs);
      await this.held(tx, lease, access, false, 'work', tx);
      await tasks.releaseRun({ taskId, runId, expectedTaskRevision: taskRevision, expectedRunRevision: lease.revision,
        expectedFencingToken: lease.fencingToken, holderId: lease.holderId }, tx);
      this.assertOpenUntil(Math.min(deadline, Date.parse(proof.expiresAt)));
      return { version: this.planVersion(plan, taskRevision), replayed: false };
    }, 'successor');
  }

  async savePlan(value: AiTaskRunnerPlan, lease: AiTaskRunnerLease,
    publishInputs?: (tx: Tx, scopeId: string) => Promise<void>) {
    let plan = aiTaskRunPlanSchema.parse(structuredClone(value)); lease = structuredClone(lease);
    if (this.planAuthority.prepareGoalPlan) {
      const goalPlan = structuredClone(await this.planAuthority.prepareGoalPlan(structuredClone(plan), structuredClone(lease)));
      if (plan.goalPlan && requestFingerprint(plan.goalPlan) !== requestFingerprint(goalPlan ?? null)) throw conflict();
      if (goalPlan) plan = aiTaskRunPlanSchema.parse({ ...plan, goalPlan });
    }
    if (plan.taskId !== lease.taskId || plan.runId !== lease.runId || publishInputs && !this.nativeScope) throw denied();
    const proof = planProofSchema.parse(await this.authorize(plan, lease));
    if (Date.parse(proof.expiresAt) <= this.wall().getTime()) throw denied();
    return this.locked(lease, (tx, access) => this.saveOn(tx, access, plan, lease, proof, false, publishInputs));
  }

  private async saveOn(tx: Tx, access: Awaited<ReturnType<TaskRunPlanRepository['access']>>,
    plan: AiTaskRunnerPlan, lease: AiTaskRunnerLease, proof: z.infer<typeof planProofSchema>, creatingSuccessor: boolean,
    publishInputs?: (tx: Tx, scopeId: string) => Promise<void>) {
      const key = { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId };
      const hash = requestFingerprint(plan);
      const prior = await tx.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: key } });
      if (prior && (prior.planHash !== hash || prior.authorityHash !== proof.authorityHash || prior.policyVersion !== proof.policyVersion)) throw conflict();
      const current = planProofSchema.parse(await this.authorize(plan, lease, tx));
      if (current.authorityHash !== proof.authorityHash || current.policyVersion !== proof.policyVersion || Date.parse(current.expiresAt) <= this.wall().getTime()) throw denied();
      await this.publishGoalPlan(tx, plan, lease, access.scopeId, prior !== null, creatingSuccessor);
      if (!prior) {
        // Validate the exact JSON persisted by Prisma. Domain interfaces stay
        // closed, and serialization cannot silently change the original hash.
        const payload: Prisma.InputJsonObject = JSON.parse(JSON.stringify(plan));
        aiTaskRunPlanSchema.parse(payload);
        if (requestFingerprint(payload) !== hash) throw conflict();
        const task = await tx.aiTask.updateMany({ where: { AND: [access.taskWhere, { revision: plan.taskRevision, cancelRequestedAt: null }] }, data: { revision: plan.taskRevision } });
        if (task.count !== 1) throw conflict();
        await publishInputs?.(tx, access.scopeId);
        await tx.aiTaskRunPlan.create({ data: { ...key, planHash: hash, authorityHash: proof.authorityHash, policyVersion: proof.policyVersion, payload } });
      }
      if (this.nativeScope) {
        const final = planProofSchema.parse(await this.authorize(plan, lease, tx));
        if (final.authorityHash !== proof.authorityHash || final.policyVersion !== proof.policyVersion
          || Date.parse(final.expiresAt) <= this.wall().getTime()) throw denied();
      }
      return { planHash: hash, replayed: prior !== null };
  }

  async resolve(task: AiTaskRunnerTaskMetadata, lease: AiTaskRunnerLease, recovery: boolean, accountingOnly = false, transaction?: Tx): Promise<AiTaskRunnerPlan> {
    task = structuredClone(task); lease = structuredClone(lease);
    if (accountingOnly && !recovery) throw denied();
    const mode = accountingOnly ? 'accounting' : recovery ? 'settle' : 'work';
    const { plan, workUntil } = await this.withRunObservation(lease, async native => {
      const db = native ?? this.db, access = await this.access(lease, mode, native);
      await this.held(db, lease, access, false, mode, native);
      const saved = await this.planEvidence(db, lease, access.scopeId, recovery, native);
      if (saved.plan.taskId !== task.taskId) throw denied();
      await this.held(db, lease, access, false, mode, native);
      return saved;
    }, transaction);
    this.assertOpenUntil(workUntil);
    return { ...plan, taskRevision: task.revision };
  }

  /** A consumer reads/checks the exact published version on the same current
   * work authority. Keep resolve's legacy rebased Task revision unchanged;
   * hashes here always cover the immutable original payload, never that rebase. */
  async resolveVersion(task: AiTaskRunnerTaskMetadata, lease: AiTaskRunnerLease,
    expected?: AiTaskPlanVersionDraft, transaction?: Tx): Promise<{ plan: AiTaskRunnerPlan; version: AiTaskPlanVersionDraft }> {
    task = structuredClone(task); lease = structuredClone(lease); expected = expected && structuredClone(expected);
    if (!this.nativeScope || expected && !isAiTaskPlanVersion(expected)) throw denied();
    const { plan, version, workUntil } = await this.withRunObservation(lease, native => {
      if (!native) throw denied();
      return this.versionOn(task, lease, expected, native);
    }, transaction);
    this.assertOpenUntil(workUntil);
    return { plan, version };
  }

  private async versionOn(task: AiTaskRunnerTaskMetadata, lease: AiTaskRunnerLease,
    expected: AiTaskPlanVersionDraft | undefined, transaction: Tx) {
    const access = await this.access(lease, 'work', transaction);
    await this.held(transaction, lease, access, false, 'work', transaction);
    const current = await this.preparationTask(transaction, lease, access);
    if (current.id !== task.taskId || current.revision !== task.revision || current.status.toLowerCase() !== task.status
      || current.cancelRequestedAt !== null || task.cancelRequestedAt !== null || !['QUEUED', 'RUNNING'].includes(current.status)) throw conflict();
    const { plan, workUntil } = await this.planEvidence(transaction, lease, access.scopeId, false, transaction);
    const version = this.planVersion(plan, current.revision);
    if (expected && requestFingerprint(expected) !== requestFingerprint(version)) throw conflict();
    await this.finishPreparationRead(transaction, lease, 'work', access, current);
    return { plan: { ...plan, taskRevision: current.revision }, version, workUntil };
  }

  private planVersion(plan: AiTaskRunnerPlan, taskRevision: number): AiTaskPlanVersionDraft {
    if (!plan.goalPlan) throw unavailable();
    const graph = plan.goalPlan.graph;
    const version: AiTaskPlanVersionDraft = { taskId: plan.taskId, runId: plan.runId, taskRevision,
      publishedTaskRevision: plan.taskRevision, planRevision: graph.planRevision, parentPlanRevision: graph.parentPlanRevision,
      parentRunId: graph.parentRunId, planHash: requestFingerprint(plan), goalPlanHash: requestFingerprint(plan.goalPlan) };
    if (!isAiTaskPlanVersion(version)) throw conflict();
    return version;
  }

  async resourceOrigin(plan: AiTaskRunnerPlan, lease: AiTaskRunnerLease, accountingOnly = false, transaction?: Tx): Promise<AiTaskRunnerPlan> {
    plan = aiTaskRunPlanSchema.parse(structuredClone(plan)); lease = structuredClone(lease);
    if (this.nativeScope && !transaction) return this.withRunObservation(lease,
      tx => this.resourceOrigin(plan, lease, accountingOnly, tx));
    const native = this.nativeScope ? transaction : undefined, db = native ?? this.db;
    const mode = accountingOnly ? 'accounting' : 'work';
    const access = await this.access(lease, mode, native);
    return this.originRows(plan, lease, access, db, () => this.held(db, lease, access, false, mode, native), native);
  }

  private async originRows(plan: AiTaskRunnerPlan, lease: AiTaskRunnerLease,
    access: Awaited<ReturnType<TaskRunPlanRepository['access']>>, db: Db | Tx,
    checkHeld: () => ReturnType<TaskRunPlanRepository['held']>, native?: Tx): Promise<AiTaskRunnerPlan> {
    const held = await checkHeld();
    const key = { scopeId: access.scopeId, taskId: lease.taskId };
    // The exact Native observation just checked this Run and its immutable
    // lineage. No callback or write separates these reads. Reuse that row,
    // never its authorization: all subsequent held/current checks remain.
    // Legacy root readers retain their separate observation.
    const run = this.nativeScope ? held : await db.aiRun.findFirst({ where: { ...key, id: lease.runId } });
    if (!run || run.id !== lease.runId || run.scopeId !== key.scopeId || run.taskId !== key.taskId
      || plan.runId !== run.id || plan.taskId !== key.taskId) throw denied();
    if (run.inputReceiptId == null && run.resourceOriginRunId == null) {
      // Missing lineage cannot make a later Run a new resource origin.
      if (run.sequence !== 1) throw denied();
      if (this.nativeScope) await checkHeld();
      return plan;
    }
    if (native && run.inputReceiptId == null && run.resourceOriginRunId && run.sequence > 1 && !this.controlResourceOrigin) {
      const original = await assignmentOrigin(native, key.scopeId, run, plan);
      await checkHeld();
      return original;
    }
    if (run.inputReceiptId == null && run.resourceOriginRunId && run.sequence > 1 && this.controlResourceOrigin) {
      if (run.actorKind !== 'USER') throw denied();
      const original = aiTaskRunPlanSchema.parse(await this.controlResourceOrigin({ ...key, runId: run.id,
        resourceOriginRunId: run.resourceOriginRunId }, native));
      const stored = await db.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: {
        ...key, runId: run.resourceOriginRunId } } });
      if (!stored || stored.scopeId !== key.scopeId || stored.taskId !== key.taskId || stored.runId !== run.resourceOriginRunId
        || original.taskId !== key.taskId || original.runId !== run.resourceOriginRunId
        || stored.planHash !== requestFingerprint(stored.payload) || stored.planHash !== requestFingerprint(original)
        || Object.entries(original.limits).some(([name, ceiling]) => plan.limits[name as keyof typeof plan.limits] > ceiling)) throw denied();
      await checkHeld();
      return original;
    }
    if (!run.inputReceiptId || !run.resourceOriginRunId || run.sequence < 2) throw denied();
    const receipt = await db.aiTaskInputReceipt.findUnique({ where: { scopeId_taskId_id: { ...key, id: run.inputReceiptId } } });
    const request = receipt && await db.aiTaskInputRequest.findUnique({ where: { scopeId_taskId_id: { ...key, id: receipt.requestId } } });
    if (!receipt || receipt.id !== run.inputReceiptId || receipt.scopeId !== key.scopeId || receipt.taskId !== key.taskId
      || receipt.actorKind !== run.actorKind || receipt.actorId !== run.actorId || !receipt.consumedAt || !receipt.consumedTaskRevision
      || !request || request.id !== receipt.requestId || request.scopeId !== key.scopeId || request.taskId !== key.taskId
      || request.status !== 'CONSUMED' || request.planHash !== receipt.planHash || request.waitingTaskRevision + 1 !== receipt.consumedTaskRevision) throw denied();
    const parent = await db.aiRun.findFirst({ where: { ...key, id: request.runId } });
    const origin = await db.aiRun.findFirst({ where: { ...key, id: run.resourceOriginRunId } });
    if (!parent || parent.id !== request.runId || parent.scopeId !== key.scopeId || parent.taskId !== key.taskId
      || parent.sequence + 1 !== run.sequence || parent.status !== 'SUCCEEDED'
      || (parent.resourceOriginRunId ?? parent.id) !== run.resourceOriginRunId
      || !origin || origin.id !== run.resourceOriginRunId || origin.scopeId !== key.scopeId || origin.taskId !== key.taskId
      || origin.sequence !== 1 || origin.inputReceiptId != null || origin.resourceOriginRunId != null || origin.status !== 'SUCCEEDED') throw denied();
    const stored = await db.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: { ...key, runId: origin.id } } });
    if (!stored || stored.scopeId !== key.scopeId || stored.taskId !== key.taskId || stored.runId !== origin.id
      || requestFingerprint(stored.payload) !== stored.planHash) throw denied();
    const original = aiTaskRunPlanSchema.parse(stored.payload);
    if (original.taskId !== key.taskId || original.runId !== origin.id
      || Object.entries(original.limits).some(([name, ceiling]) => plan.limits[name as keyof typeof plan.limits] > ceiling)) throw denied();
    await checkHeld();
    return original;
  }

  protected async currentPlan(db: Pick<PrismaClient, 'aiTaskRunPlan' | 'aiRun'>, lease: AiTaskRunnerLease, scopeId: string, originalOnly = false, transaction?: Tx) {
    return (await this.planEvidence(db, lease, scopeId, originalOnly, transaction)).plan;
  }

  private async planEvidence(db: Pick<PrismaClient, 'aiTaskRunPlan' | 'aiRun'>, lease: AiTaskRunnerLease, scopeId: string, originalOnly: boolean, transaction?: Tx) {
    const row = await db.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: { scopeId, taskId: lease.taskId, runId: lease.runId } } });
    if (!row) throw unavailable();
    if (row.scopeId !== scopeId || row.taskId !== lease.taskId || row.runId !== lease.runId
      || !/^[a-f0-9]{64}$/u.test(row.authorityHash) || !id.max(64).safeParse(row.policyVersion).success) throw denied();
    const plan = aiTaskRunPlanSchema.parse(structuredClone(row.payload));
    if (plan.taskId !== lease.taskId || plan.runId !== lease.runId || requestFingerprint(plan) !== row.planHash) throw denied();
    // The saved plan was authorized before publication. Reconciliation reads
    // that immutable provenance under current owner/action/lease checks; a
    // closed or replaced *new execution* policy must not erase old debt.
    // Only normal execution/capture reauthorizes a fresh plan here.
    if (!originalOnly) {
      if (plan.goalPlan) {
        const head = await this.publishedHead(db, scopeId, lease.taskId);
        if (!head || head.id !== lease.runId || head.sequence !== plan.goalPlan.graph.planRevision) throw conflict();
      }
      const proof = planProofSchema.parse(await this.authorize(plan, lease, transaction));
      if (proof.authorityHash !== row.authorityHash || proof.policyVersion !== row.policyVersion) throw denied();
      const deadline = plan.goalPlan?.goal.deadline;
      const workUntil = Math.min(Date.parse(proof.expiresAt), deadline == null ? Infinity : Date.parse(deadline));
      this.assertOpenUntil(workUntil);
      return { plan, workUntil };
    }
    return { plan, workUntil: undefined };
  }
}
