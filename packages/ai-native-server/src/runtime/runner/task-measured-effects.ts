/** Execute exact registered effects under the original meter. Declared reads
 * use the fast path outside the write Native; drafts and commits share it.
 * Recovery never calls a writer or supplies a fresh lease. */
import type { Prisma, PrismaClient } from '@prisma/client';
import { CapabilityChannelError, type createCapabilityExecutionCoordinator, type DraftSaveBasis, type OriginalReceiptObservation, type RuntimeCapabilityRef } from '../capability-execution-channel';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { performance } from 'node:perf_hooks';
import { isStrictAiTaskTransactionBoundary, type AiTaskTransactionBoundary } from '../../task-transactions';
import { consumePublicTenantEffectAuthority } from '../../public-tenant-task-authority';
import { aiStepActionId } from '../task-step-registration.repository';
import { aiTaskAccessFromContext, type TaskPersistenceRepository } from '../task-persistence.repository';
import type { AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { AiTaskExecutionBudgetError } from '../task-execution-budget.ports';
import type { AiTaskRunnerEffectPort, AiTaskRunnerEffectResult, AiTaskRunnerStepPlan, AiTaskRunnerLease, AiTaskRunnerConfirmationContinuation } from '@rental-os/platform-server/ai-runtime';
import type { AiTaskRunnerObservedResult } from './ai-task-runner.ports';
import type { TaskCommitStepBinding, TaskOriginalResultBinding, TaskOriginalResultObservation, TaskRunEvidenceRepository } from './task-run-evidence.repository';
import type { TaskInputContext, TaskInputReader } from '../task-input/task-input-context.ports';
export interface AiTaskExecutionAuthorization {
  authorize(taskId: string, transaction?: Prisma.TransactionClient): Promise<AiExecutionContext>;
}
type LocalDispatchFence = (taskId: string, tenantId: string | null,
  transaction?: Prisma.TransactionClient) => Promise<number>;

// Match the original Task owner, not just the represented member ID. Current
// representation and action/receipt rights are checked by the Core authority.
function matchesOwner(access: ReturnType<typeof aiTaskAccessFromContext>, delegation?: TaskCommitStepBinding['delegation']) {
  if (!delegation) return access.actorKind === 'USER';
  return access.actorKind === 'AUTOMATION' && access.audience === 'AUTOMATION' && access.actor.kind === 'automation'
    && access.actor.policyId === delegation.mandateId && access.actor.policyRevision === delegation.mandateRevision;
}

type NativeEffectBinding = { db: PrismaClient; tasks: Pick<TaskPersistenceRepository, 'resolveAccess'>;
  actions: object; execution: AiTaskExecutionAuthorization;
  evidence: Pick<TaskRunEvidenceRepository, 'capture' | 'recoverResult' | 'assertExecutable'>;
  transactions: AiTaskTransactionBoundary<Prisma.TransactionClient>; authority: object;
  tools: readonly { code: string; version: string }[] };
const nativeEffectTokens = new WeakMap<object, NativeEffectBinding & {
  actionOn: ReturnType<typeof consumePublicTenantEffectAuthority> }>();
export type EffectReadDiagnostic = { phase: 'step_read' | 'tool_registration' | 'capture_enter' | 'execution_read';
  elapsedMs: number; state: 'returned' | 'failed'; native: boolean };

/** Internal strict-factory participant. Exact database/repositories and a real
 * public tenant authority are required; method names cannot opt a consumer in. */
export function originalTaskMeasuredEffectObservation(input: NativeEffectBinding): object {
  if (!isStrictAiTaskTransactionBoundary(input.transactions) || !input.tools.length || input.tools.length > 64
    || input.tools.some(t => !t.code || !t.version)
    || new Set(input.tools.map(t => JSON.stringify([t.code, t.version]))).size !== input.tools.length)
    throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
  const actionOn = consumePublicTenantEffectAuthority(input.authority, input.db, input.actions, input.execution, input.transactions), token = Object.freeze({});
  nativeEffectTokens.set(token, { ...input, tools: Object.freeze(input.tools.map(t => Object.freeze({ ...t }))), actionOn });
  return token;
}

export type TaskInputAnswer = { fieldId: string; value: string | number };
export type TaskCommitBasis = Readonly<{ input: unknown; idempotencyKey: string; expectedRevision: string; projectionPolicy: string }>;

/** Internal factory composition. Only explicitly selected commit capabilities
 * enter the original dispatcher; the existing registered tool stays the writer. */
export interface TaskCommitExecution {
  forTool(code: string, version: string): RuntimeCapabilityRef | undefined;
  executeIn(transaction: Prisma.TransactionClient, step: TaskCommitStepBinding, guiFence: number, signal: AbortSignal,
    execute: (basis: TaskCommitBasis) => Promise<AiTaskRunnerObservedResult>): Promise<AiTaskRunnerObservedResult>;
}
export interface TaskOriginalResultReader {
  readDelegatedReceiptIn?(transaction: Prisma.TransactionClient, ref: Pick<TaskOriginalResultBinding, 'taskId' | 'runId' | 'stepId'>,
    signal: AbortSignal): Promise<{ state: 'committed'; output: Prisma.InputJsonValue } | { state: 'unknown' | 'unavailable' }>;
  /** Current business read authority only. Null means no usable original
   * locator/reader; not_found also remains unknown, never non-commitment. */
  readIn(transaction: Prisma.TransactionClient, original: TaskOriginalResultObservation, userId: string,
    signal: AbortSignal): Promise<OriginalReceiptObservation<Prisma.InputJsonValue> | null>;
}
export type TaskOriginalResultRead = {
  measurement: AiTaskRunnerEffectResult;
  business: { state: 'not_applicable' | 'unavailable' | 'unknown' }
    | { state: 'committed'; output: Prisma.InputJsonValue; matchesMeasurement: boolean };
};

export interface TaskRegisteredExecutor<Answer = TaskInputAnswer> {
  resolve(toolCode: string, toolVersion: string): Promise<{
    operation: AiTaskRunnerStepPlan['operation'];
    phase?: 'confirmation';
    /** Same-database idempotent Core writes only. Use the supplied transaction
     * for every write and receipt. No external I/O or independent commit. */
    commitWithResult?: true;
    /** Must call the current-authorized business application/Gateway, never a
     * provider SDK or caller-selected HTTP/SQL/terminal. No default executor. */
    execute(input: { taskId: string; runId: string; stepId: string; actionId: string; inputRef: string; fingerprint: string; lease: AiTaskRunnerLease;
      projectionPolicy?: string; draft?: DraftSaveBasis; commit?: TaskCommitBasis; clarifications?: readonly TaskInputContext<Answer>[] },
      signal: AbortSignal, transaction?: Prisma.TransactionClient): Promise<AiTaskRunnerObservedResult>;
  } | null>;
}

/** Explicit persistence/measuring boundary around registered application tools.
 * Receives the runner's exact lease; never silently adopts a new owner's lease.
 * Recovery reads artifacts only and does not call execute or a supplier.
 */
export class TaskMeasuredEffects<Answer = TaskInputAnswer> implements AiTaskRunnerEffectPort {
  private readonly nativeReads?: NativeEffectBinding & { actionOn: ReturnType<typeof consumePublicTenantEffectAuthority> };
  constructor(private readonly db: Pick<PrismaClient, 'aiTask' | 'aiStep'>,
    private readonly tasks: Pick<TaskPersistenceRepository, 'resolveAccess'>,
    private readonly evidence: Pick<TaskRunEvidenceRepository, 'capture' | 'recoverResult' | 'assertExecutable' | 'resolve'>,
    private readonly tools: TaskRegisteredExecutor<Answer>,
    private readonly executionAuthorization: AiTaskExecutionAuthorization,
    private readonly inputs: TaskInputReader<Answer> | undefined, private readonly wall: () => Date,
    private readonly acceptsConfirmation: (toolCode: string) => boolean,
    private readonly originalRecovery = false, nativeObservation?: object,
    private readonly diagnostic?: (event: EffectReadDiagnostic) => void,
    private readonly channel?: ReturnType<typeof createCapabilityExecutionCoordinator<Prisma.TransactionClient>>,
    private readonly localDispatchFence?: LocalDispatchFence,
    private readonly commits?: TaskCommitExecution,
    private readonly originalResults?: TaskOriginalResultReader) {
    if (typeof tasks?.resolveAccess !== 'function' || typeof evidence?.capture !== 'function'
      || typeof evidence?.recoverResult !== 'function' || typeof evidence?.assertExecutable !== 'function' || typeof tools?.resolve !== 'function'
      || typeof executionAuthorization?.authorize !== 'function') throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    if (nativeObservation) {
      const registered = nativeEffectTokens.get(nativeObservation);
      nativeEffectTokens.delete(nativeObservation);
      if (new.target !== TaskMeasuredEffects || !registered || registered.db !== db
        || registered.tasks !== tasks || registered.evidence !== evidence || registered.execution !== executionAuthorization)
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      this.nativeReads = registered;
    }
  }
  private async observed<T>(phase: EffectReadDiagnostic['phase'], native: boolean, read: () => Promise<T>) {
    const at = performance.now(); let state: EffectReadDiagnostic['state'] = 'failed';
    try { const value = await read(); state = 'returned'; return value; }
    finally { try { this.diagnostic?.({ phase, elapsedMs: Math.ceil(performance.now() - at), state, native }); } catch {} }
  }
  private observation<T>(lease: AiTaskRunnerLease, read: (tx: Prisma.TransactionClient) => Promise<T>) {
    const participant = this.nativeReads;
    if (!participant) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    return participant.db.$transaction(tx => participant.transactions.withAiTaskTransaction(tx,
      { kind: 'task_control', taskId: lease.taskId }, () => read(tx)),
    { isolationLevel: 'Serializable', maxWait: 2500, timeout: 5000 });
  }
  private async step(plan: AiTaskRunnerStepPlan, lease?: AiTaskRunnerLease, recovery = false, native?: Prisma.TransactionClient) {
    if (!lease) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    plan = structuredClone(plan); lease = structuredClone(lease);
    const access = native ? aiTaskAccessFromContext(await this.nativeReads!.actionOn(native, lease.taskId), lease.taskId, this.wall())
      : structuredClone(await this.tasks.resolveAccess(lease.taskId, recovery && this.originalRecovery ? 'read_step_terminal' : 'transition_task'));
    const reader = native ?? this.db;
    const task = await reader.aiTask.findFirst({ where: access.where, select: { scopeId: true, revision: true } });
    if (!task) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    const actionId = aiStepActionId(access.scope, lease.taskId, plan.registrationRef);
    const step = await reader.aiStep.findFirst({ where: { scopeId: task.scopeId, taskId: lease.taskId, runId: lease.runId,
      actionId, toolCode: plan.toolCode, toolVersion: plan.toolVersion } });
    if (!step) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    if (step.scopeId !== task.scopeId || step.taskId !== lease.taskId || step.runId !== lease.runId
      || step.actionId !== actionId || step.toolCode !== plan.toolCode || step.toolVersion !== plan.toolVersion || !step.inputRef)
      throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    return { step, lease, plan, access, taskRevision: task.revision };
  }
  execute(plan: AiTaskRunnerStepPlan, signal: AbortSignal, lease?: AiTaskRunnerLease) {
    return this.runEffect(plan, signal, lease);
  }
  executePrepared(plan: AiTaskRunnerStepPlan, signal: AbortSignal, lease: AiTaskRunnerLease, prepare: () => Promise<void>) {
    if (typeof prepare !== 'function') throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    return this.runEffect(plan, signal, lease, undefined, prepare);
  }
  continueConfirmation(plan: AiTaskRunnerStepPlan, signal: AbortSignal, lease: AiTaskRunnerLease, continuation: AiTaskRunnerConfirmationContinuation) {
    return this.runEffect(plan, signal, lease, structuredClone(continuation));
  }
  private async runEffect(plan: AiTaskRunnerStepPlan, signal: AbortSignal, lease?: AiTaskRunnerLease,
    continuation?: AiTaskRunnerConfirmationContinuation, prepare?: () => Promise<void>) {
    if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    plan = structuredClone(plan); lease = lease && structuredClone(lease);
    const useNative = !!this.nativeReads && !!lease && !continuation && !prepare
      && ['readonly', 'idempotent'].includes(plan.operation)
      && this.nativeReads.tools.some(t => t.code === plan.toolCode && t.version === plan.toolVersion);
    const binding = await this.observed('step_read', useNative, () => useNative
      ? this.observation(lease!, tx => this.step(plan, lease, false, tx)) : this.step(plan, lease));
    const inputRef = binding.step.inputRef;
    if (!inputRef) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    const tool = await this.observed('tool_registration', false, () => this.tools.resolve(binding.plan.toolCode, binding.plan.toolVersion));
    if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    if (!tool || tool.operation !== binding.plan.operation || typeof tool.execute !== 'function') throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    // Capture the validated registered method before persistence/policy awaits.
    // A shared registry object's later mutation must not swap the executable.
    const execute = tool.execute.bind(tool), phase = tool.phase, commitWithResult = tool.commitWithResult;
    const fast = this.channel?.fastForTool(binding.plan.toolCode, binding.plan.toolVersion);
    if (fast) {
      // A known refusal must not claim the original start marker. This snapshot
      // never authorizes dispatch: the channel checks again within capture.
      if (binding.plan.operation !== 'readonly' || binding.step.effect !== 'NONE' || commitWithResult || phase || continuation || prepare
        || !this.channel || !(await this.channel.inspectReadiness(fast)).flags.executable)
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    }
    const draftCapability = this.channel?.draftForTool(binding.plan.toolCode, binding.plan.toolVersion);
    const commitCapability = this.commits?.forTool(binding.plan.toolCode, binding.plan.toolVersion);
    if ((draftCapability || commitCapability) && !commitWithResult || draftCapability && commitCapability)
      throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    if (commitWithResult !== undefined && (commitWithResult !== true || binding.plan.operation !== 'idempotent'
      || useNative || this.inputs || phase !== undefined || continuation || prepare)) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    if (useNative && phase !== undefined) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    if (phase !== undefined && (phase !== 'confirmation' || binding.plan.operation !== 'idempotent'
      || !this.acceptsConfirmation(binding.plan.toolCode))) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    if (continuation && (phase !== 'confirmation' || continuation.stepId !== binding.step.id
      || continuation.stepRevision !== binding.step.revision)) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    if (prepare && (phase || binding.plan.operation !== 'external_unknown')) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    // GUI and Run fences have independent generations. Capture the original
    // GUI token before the start marker; local writes compare it again inside
    // the Task's existing commit critical section, without changing Run custody.
    const guiFence = commitWithResult && this.localDispatchFence
      ? await this.localDispatchFence(binding.lease.taskId, binding.access.scope.tenantId) : undefined;
    // A persisted human rejection authorizes observation/settlement, not a new
    // execution phase. RecoverResult rechecks the exact original decision and
    // no-submission witness; a missing or later uncertain phase stays unknown.
    if (continuation?.decision === 'rejected') return this.evidence.recoverResult(binding.lease, binding.step.id);
    try { this.diagnostic?.({ phase: 'capture_enter', elapsedMs: 0, state: 'returned', native: useNative }); } catch {}
    return this.evidence.capture(binding.lease, binding.step.id, signal, async (transaction, draft, commit) => {
      if (!!transaction !== !!commitWithResult) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      const clarifications = this.inputs ? structuredClone(await this.inputs.readForStep(binding.lease, binding.plan.registrationRef)) : undefined;
      if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      const assertCurrent = () => this.observed('execution_read', useNative, async () => {
        const read = async (tx?: Prisma.TransactionClient) => {
          const context = structuredClone(useNative && tx ? await this.nativeReads!.actionOn(tx, binding.lease.taskId)
            : await this.executionAuthorization.authorize(binding.lease.taskId, tx));
          const current = aiTaskAccessFromContext(context, binding.lease.taskId, this.wall());
          if (current.bindingKey !== binding.access.bindingKey) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
          await this.evidence.assertExecutable(binding.lease, tx);
          if (guiFence !== undefined && (!tx || await this.localDispatchFence!(binding.lease.taskId,
            current.scope.tenantId, tx) !== guiFence)) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        };
        if (useNative) await this.observation(binding.lease, read);
        else await read(transaction);
      });
      await assertCurrent();
      if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      const invocation = { taskId: binding.lease.taskId, runId: binding.lease.runId, stepId: binding.step.id,
        actionId: binding.step.actionId, inputRef, fingerprint: binding.step.requestFingerprint,
        lease: structuredClone(binding.lease), ...(clarifications ? { clarifications } : {}) };
      if (commit || commitCapability) {
        const { access } = binding;
        if (!commit || !commitCapability || !this.commits || !transaction || guiFence === undefined
          || !matchesOwner(access, commit.delegation) || commit.tenantId !== access.scope.tenantId
          || commit.workspaceId !== access.scope.workspaceId || commit.inputRef !== inputRef
          || commit.actionId !== invocation.actionId || commit.fingerprint !== invocation.fingerprint)
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        return this.commits.executeIn(transaction, commit, guiFence, signal,
          basis => execute({ ...invocation, commit: basis }, signal, transaction));
      }
      if (fast) {
        const { access, lease, step } = binding;
        if (transaction || draft || !this.channel || access.actorKind !== 'USER' || !access.scope.tenantId)
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        const plan = await this.evidence.resolve({ taskId: lease.taskId, revision: binding.taskRevision,
          status: 'running', cancelRequestedAt: null }, lease, false);
        const original = plan.steps[step.sequence - 1], goal = plan.goalPlan;
        const node = goal?.graph.nodes.find(item => item.id === goal.graph.executionNodeIds[step.sequence - 1]);
        if (!original || original.registrationRef !== binding.plan.registrationRef || original.operation !== 'readonly'
          || original.toolCode !== step.toolCode || original.toolVersion !== step.toolVersion
          || goal && (node?.disposition !== 'planned' || goal.goal.frozenScope.tenantId !== access.scope.tenantId
            || goal.goal.frozenScope.workspaceId !== access.scope.workspaceId))
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        const capability = { id: fast.id, version: fast.version };
        try {
          const fastStep = { tenantId: access.scope.tenantId, workspaceId: access.scope.workspaceId, userId: access.actorId,
            audience: access.audience.toLowerCase() as AiExecutionContext['audience'], capability, taskId: lease.taskId,
            runId: lease.runId, stepId: step.id, stepRevision: step.revision, actionId: step.actionId,
            inputRef, fingerprint: step.requestFingerprint, planRevision: goal?.graph.planRevision ?? null,
            approvalRequired: node?.approval === 'original_proposal_required', checkpoints: node?.checkpoints ?? [] };
          const result = await this.channel.executeFastPath({ capability, input: invocation, signal },
            ({ projectionPolicy }) => execute({ ...invocation, projectionPolicy }, signal), { assertCurrent, step: fastStep });
          return result.output;
        } catch (error) {
          if (!(error instanceof CapabilityChannelError)) throw error;
          throw new AiTaskExecutionBudgetError(error.code === 'AI_CONCURRENCY_EXCEEDED' ? 'AI_RESOURCE_UNAVAILABLE' : 'AI_ACCESS_DENIED');
        }
      }
      if (!draft && !draftCapability) return execute(invocation, signal, transaction);
      const { access } = binding;
      if (!draft || !draftCapability || !this.channel || !transaction || access.actorKind !== 'USER'
        || draft.tenantId !== access.scope.tenantId || draft.workspaceId !== access.scope.workspaceId
        || draft.inputRef !== inputRef || draft.actionId !== invocation.actionId || draft.fingerprint !== invocation.fingerprint)
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      const receipt = await this.channel.executeDraftIn(transaction, { ...draft, userId: access.actorId }, signal, async basis => {
        // Receipt and evidence reads may outlive the goal deadline. Only a
        // fresh save rechecks work authority; replay keeps its read-only path.
        if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
        await this.evidence.assertExecutable(binding.lease, transaction);
        if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
        const result = await execute({ ...invocation, draft: basis }, signal, transaction);
        if (result.kind !== 'succeeded') throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
        return result.payload;
      }).catch((error: unknown) => {
        // Preserve the channel's explicit refusal before the meter classifies
        // transaction errors. A code-shaped storage error is not that evidence.
        // This neither proves non-execution nor authorizes retry of the marker.
        if (error instanceof CapabilityChannelError
          && (error.code === 'AI_ACCESS_DENIED' || error.code === 'AI_REVISION_CONFLICT'))
          throw new AiTaskExecutionBudgetError(error.code);
        if (error instanceof CapabilityChannelError && error.code === 'AI_RECONCILE_UNAVAILABLE')
          throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
        throw error;
      });
      return { kind: 'succeeded', payload: { ...receipt } };
    }, continuation ?? phase, prepare, commitWithResult ? binding.plan.registrationRef : undefined, draftCapability, commitCapability);
  }
  /** Member-only observation inside the host's original read transaction.
   * Never claim a Run or substitute this receipt for a measured result. */
  async readDelegatedReceiptIn(transaction: Prisma.TransactionClient,
    ref: Pick<TaskOriginalResultBinding, 'taskId' | 'runId' | 'stepId'>, signal: AbortSignal) {
    if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    if (!this.originalResults?.readDelegatedReceiptIn) return { state: 'unavailable' as const };
    const result = await this.originalResults.readDelegatedReceiptIn(transaction, structuredClone(ref), signal);
    if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    return result;
  }
  /** Keep the original measured result separate from the current Core receipt.
   * This read cannot complete measurement, settle debt or resume execution. */
  async readOriginalResult(plan: AiTaskRunnerStepPlan, signal: AbortSignal, lease?: AiTaskRunnerLease): Promise<TaskOriginalResultRead> {
    if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    const binding = await this.step(plan, lease, true);
    if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    let business: TaskOriginalResultRead['business'] = { state: 'not_applicable' };
    const measurement = await this.evidence.recoverResult(binding.lease, binding.step.id, async (native, original) => {
      const { access } = binding, originalStep = original.binding;
      if (!matchesOwner(access, originalStep.effectLevel === 'commit' ? originalStep.delegation : undefined)
        || originalStep.tenantId !== access.scope.tenantId
        || originalStep.workspaceId !== access.scope.workspaceId || originalStep.actionId !== binding.step.actionId
        || originalStep.inputRef !== binding.step.inputRef || originalStep.fingerprint !== binding.step.requestFingerprint
        || signal.aborted) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      const observed = await this.originalResults?.readIn(native, original, access.actorId, signal);
      if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      if (!observed) { business = { state: 'unavailable' }; return; }
      if (observed.state === 'committed') {
        const matchesMeasurement = original.measurement.kind === 'succeeded' && original.measuredPayload !== undefined
          && requestFingerprint(original.measuredPayload) === requestFingerprint(observed.output);
        // Public drafts have an exact receipt contract. A mismatch is not a
        // releasable draft body; Core commit projections keep their own policy.
        business = originalStep.effectLevel === 'draft' && !matchesMeasurement ? { state: 'unknown' }
          : { state: 'committed', output: structuredClone(observed.output), matchesMeasurement };
      } else if (observed.state === 'not_found' || observed.state === 'ambiguous') business = { state: 'unknown' };
      else throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    });
    if (signal.aborted) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    return { measurement, business };
  }
  async reconcile(plan: AiTaskRunnerStepPlan, signal: AbortSignal, lease?: AiTaskRunnerLease) {
    const { measurement, business } = await this.readOriginalResult(plan, signal, lease);
    if (business.state === 'not_applicable' || business.state === 'committed' && business.matchesMeasurement) return measurement;
    // An original Core receipt cannot supply missing ACTIVE_MS/output evidence;
    // complete measurement alone cannot replace current business read authority.
    return { kind: 'unknown' as const, resultRef: measurement.resultRef, outputBytes: 0 };
  }
  readInterrupted(plan: AiTaskRunnerStepPlan, signal: AbortSignal, lease: AiTaskRunnerLease) {
    return this.reconcile(plan, signal, lease);
  }
}
