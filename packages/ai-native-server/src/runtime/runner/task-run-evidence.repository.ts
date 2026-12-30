/** Durable original tool measurement and result receipts. Business confirmation
 * and counting use their existing host participants. No provider dispatch here. */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { prismaRuntime } from '@rental-os/platform-server/prisma-runtime';
import type { Prisma, PrismaClient, AiStepStatus } from '@prisma/client';
import { z } from 'zod';
import type { AiGatewayConfigReferenceDraft } from '@rental-os/platform-contracts/ai-gateway';
import type { AiGoalSpecDraft, AiPlanNodeDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { isAiOriginalCommitNode } from '@rental-os/platform-contracts/ai-goal-verification';
import { isGatewayConfig } from '@rental-os/platform-server/ai-gateway';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { isStrictAiTaskTransactionBoundary, withRequiredHeldAiTaskTransaction, type AiTaskTransactionBoundary } from '../../task-transactions';
import { AiTaskExecutionBudgetError, type AiTaskExecutionChargeEvidence, type AiTaskExecutionEvidenceSource, type AiTaskExecutionSettlementRequest,
  type AiTaskExecutionPolicySource } from '../task-execution-budget.ports';
import type { AiTaskExecutionScopeSource } from './task-execution-budget.repository';
import type { AiTaskRunnerLease, AiTaskRunnerEffectResult, AiTaskRunnerConfirmationContinuation, AiTaskRunnerPlan } from '@rental-os/platform-server/ai-runtime';
import type { AiTaskRunnerObservedResult } from './task-observed-result';
import type { CommitStepBinding, DraftStepBinding, RuntimeCapabilityRef } from '../capability-execution-channel';
import type { GatewayDispatchEvidenceSource } from '../budget/gateway-dispatch-evidence.ports';
import { readModelNonDispatchEvidence } from '../model-input/prisma-model-nondispatch.evidence';
import { isTaskModelCountCharge, taskStepChargesValid } from './task-model-count-charge';
import { aiTaskRunPlanSchema, TaskRunPlanRepository, type TaskRunPlanAuthority, type AiTaskControlResourceOrigin } from './task-run-plan.repository';
import { aiStepActionId } from '../task-step-registration.repository';
import { aiTaskAccessFromContext } from '../task-owner-access';

export type TaskRunEvidenceDatabase = Pick<PrismaClient, '$transaction' | 'aiTask' | 'aiRun' | 'aiStep' | 'aiTaskRunPlan' | 'aiTaskInputRequest' | 'aiTaskInputReceipt' | 'aiTaskResultArtifact' | 'aiTaskExecutionCharge' | 'aiGatewayInvocation' | 'aiGatewayAccountingReceipt' | 'aiInvocationAdmission' | 'aiBudgetReservation'>;
type Tx = Prisma.TransactionClient;
const unavailable = () => new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
const denied = () => new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
const conflict = () => new AiTaskExecutionBudgetError('AI_REVISION_CONFLICT');

const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
type OriginalEvidenceBinding = { db: object; scopes: AiTaskExecutionScopeSource; planAuthority: TaskRunPlanAuthority;
  transactions: object; controlResourceOrigin: AiTaskControlResourceOrigin | undefined };
type OriginalEvidenceReader = (input: AiTaskExecutionSettlementRequest, reconcile: boolean, native: Tx) => Promise<AiTaskExecutionChargeEvidence | null>;
const originalEvidenceReaders = new WeakMap<object, OriginalEvidenceBinding & { read: OriginalEvidenceReader }>();
const originalEvidenceTokens = new WeakMap<object, OriginalEvidenceBinding & { policies: AiTaskExecutionPolicySource; read: OriginalEvidenceReader }>();
const boundedOriginalEvidence = Object.freeze({});

export type CurrentTaskFirstEffectReference = Readonly<{
  taskId: string; runId: string; stepId: string; stepRevision: number; actionId: string;
}>;
/** Only the original locked plan can supply this formal-commit binding. */
export type TaskCommitStepBinding = Omit<DraftStepBinding, 'userId'> & Pick<CommitStepBinding, 'lease' | 'planVersion' | 'delegation'>;
/** Read-only original-plan locator, never a dispatch or approval binding. The
 * Step revision is current metadata; it cannot recreate the executed version. */
export type TaskOriginalResultBinding = Omit<DraftStepBinding, 'userId'> & Pick<CommitStepBinding, 'delegation'> & {
  registrationRef: string; effectLevel: 'draft' | 'commit';
};

// The same wakeup may own both C05 and low-risk nodes. Keep its original
// locator for either route, never a cached policy decision or an approval.
function commitRoute(goal: AiGoalSpecDraft, node: AiPlanNodeDraft) {
  if (!isAiOriginalCommitNode(goal, node) || node.approval === 'none') throw denied();
  return { approvalRequired: node.approval === 'original_proposal_required',
    ...(goal.delegation && { delegation: { ...goal.delegation, approval: node.approval } }) };
}

/** Both the held Runner and the member's receipt reader use the saved graph.
 * This projection neither opens a task nor supplies a new execution lease. */
function originalResultBinding(plan: AiTaskRunnerPlan, step: Pick<Prisma.AiStepGetPayload<{}>,
  'id' | 'taskId' | 'runId' | 'revision' | 'sequence' | 'actionId' | 'inputRef' | 'requestFingerprint' | 'toolCode' | 'toolVersion'>
): TaskOriginalResultBinding | undefined {
  const goal = plan.goalPlan;
  if (!goal) return;
  const node = goal.graph.nodes.find(item => item.id === goal.graph.executionNodeIds[step.sequence - 1]);
  if (!node || plan.taskId !== step.taskId || plan.runId !== step.runId) throw denied();
  if (node.effectLevel !== 'draft' && node.effectLevel !== 'commit') return;
  const registered = plan.steps[step.sequence - 1];
  if (!step.inputRef || !registered || registered.toolCode !== step.toolCode
    || registered.toolVersion !== step.toolVersion || registered.registrationRef !== node.binding.registrationRef
    || registered.operation !== 'idempotent' || node.binding.runId !== step.runId
    || node.kind !== (node.effectLevel === 'draft' ? 'draft_prepare' : 'core_commit')
    || node.tool.code !== step.toolCode || node.tool.version !== step.toolVersion) throw denied();
  return { tenantId: goal.goal.frozenScope.tenantId, workspaceId: goal.goal.frozenScope.workspaceId,
    taskId: step.taskId, runId: step.runId, stepId: step.id, stepRevision: step.revision, planRevision: goal.graph.planRevision,
    actionId: step.actionId, inputRef: step.inputRef, fingerprint: step.requestFingerprint,
    capability: { id: node.capability.id, version: node.capability.version },
    ...(node.effectLevel === 'commit' ? commitRoute(goal.goal, node)
      : { approvalRequired: node.approval === 'original_proposal_required' }), checkpoints: node.checkpoints,
    registrationRef: registered.registrationRef, effectLevel: node.effectLevel };
}

/** Resolve only the registered operation for a current member's original read.
 * The operation authority still checks the member, mandate and event before
 * reading any receipt. No live Run, measured result or quota is requested. */
export async function delegatedReceiptBindingIn(tx: Tx, ref: Pick<TaskOriginalResultBinding, 'taskId' | 'runId' | 'stepId'>,
  access: ReturnType<typeof aiTaskAccessFromContext>) {
  const { taskId, runId, stepId } = ref;
  if (access.actor.kind !== 'user' || !['OPERATOR', 'STAFF'].includes(access.audience)
    || !access.scope.tenantId || access.where.id !== taskId || !id.max(36).safeParse(runId).success
    || !id.max(36).safeParse(stepId).success) throw denied();
  const step = await tx.aiStep.findFirst({ where: { id: stepId, runId, taskId, task: { is: {
    archivedAt: null, ownerKind: 'AUTOMATION', ownerId: access.actor.userId, audience: 'AUTOMATION', scope: { is: access.scope } } } },
    select: { id: true, scopeId: true, taskId: true, runId: true, revision: true, sequence: true, actionId: true,
      inputRef: true, requestFingerprint: true, toolCode: true, toolVersion: true, run: { select: { executionPlan: true } } } });
  const saved = step?.run.executionPlan;
  if (!step || step.id !== stepId || step.taskId !== taskId || step.runId !== runId || !saved
    || saved.scopeId !== step.scopeId || saved.taskId !== taskId || saved.runId !== runId) throw denied();
  const plan = aiTaskRunPlanSchema.safeParse(saved.payload);
  if (!plan.success || requestFingerprint(plan.data) !== saved.planHash) throw conflict();
  const binding = originalResultBinding(plan.data, step);
  if (!binding?.delegation || binding.effectLevel !== 'commit' || binding.tenantId !== access.scope.tenantId
    || binding.workspaceId !== access.scope.workspaceId || aiStepActionId(access.scope, taskId, binding.registrationRef) !== step.actionId)
    throw denied();
  return binding;
}
export type TaskOriginalResultObservation = {
  binding: TaskOriginalResultBinding; measurement: AiTaskRunnerEffectResult;
  /** Present only after complete original measurement validation. */
  measuredPayload?: Prisma.InputJsonValue;
};
type FirstEffect = {
  reference: CurrentTaskFirstEffectReference; lease: AiTaskRunnerLease; scopeId: string;
  transactions: AiTaskTransactionBoundary<Tx>; assertCurrent(): Promise<void>;
  evidence: Readonly<{ markerId: string; inputRef: string; fingerprint: string;
    toolCode: string; toolVersion: string; registrationRef: string }>;
};
const currentFirstEffects = new WeakMap<Tx, FirstEffect>();

/** Read-only witness for the original commit authority, on this callback's
 * exact Native only. A durable RUNNING marker alone never grants dispatch.
 * No witness survives callback exit, transaction replacement or restart. The
 * owner still checks current approval, plan, Core rights and original receipt. */
export async function readCurrentAiTaskFirstEffectIn(transaction: Tx, reference: CurrentTaskFirstEffectReference,
  lease: AiTaskRunnerLease): Promise<FirstEffect['evidence'] | null> {
  const first = currentFirstEffects.get(transaction);
  if (!first) return null;
  reference = structuredClone(reference); lease = structuredClone(lease);
  if (requestFingerprint(reference) !== requestFingerprint(first.reference)
    || requestFingerprint(lease) !== requestFingerprint(first.lease)) throw denied();
  const result = await withRequiredHeldAiTaskTransaction(first.transactions, transaction,
    { kind: 'task', taskId: reference.taskId }, async () => {
      await first.assertCurrent();
      const row = await transaction.aiTaskResultArtifact.findUnique({ where: { scopeId_taskId_id: {
        scopeId: first.scopeId, taskId: reference.taskId, id: first.evidence.markerId } } });
      const step = await transaction.aiStep.findFirst({ where: { scopeId: first.scopeId, taskId: reference.taskId,
        runId: reference.runId, id: reference.stepId } });
      if (!row || row.id !== first.evidence.markerId || row.scopeId !== first.scopeId || row.taskId !== reference.taskId
        || row.runId !== reference.runId || row.stepId !== reference.stepId || row.actionId !== reference.actionId
        || row.stepFingerprint !== first.evidence.fingerprint || row.leaseOwnerId !== lease.holderId
        || row.fencingToken.toFixed(0) !== lease.fencingToken || row.outcome !== 'RUNNING' || row.completeMeasurement
        || row.contentHash !== requestFingerprint({}) || requestFingerprint(row.payload) !== row.contentHash
        || row.activeMs !== 0n || row.outputBytes !== 0n
        || !step || step.scopeId !== first.scopeId || step.taskId !== reference.taskId || step.runId !== reference.runId
        || step.id !== reference.stepId || step.actionId !== reference.actionId || step.revision !== reference.stepRevision
        || step.requestFingerprint !== first.evidence.fingerprint || step.inputRef !== first.evidence.inputRef
        || step.toolCode !== first.evidence.toolCode || step.toolVersion !== first.evidence.toolVersion
        || step.status !== 'RUNNING' || step.effect !== 'POSSIBLE' || step.resultRef !== null) throw denied();
      if (currentFirstEffects.get(transaction) !== first) throw denied();
      return Object.freeze({ ...first.evidence });
    });
  if (currentFirstEffects.get(transaction) !== first) throw denied();
  return result;
}

/** Internal strict-factory capability, not an injectable evidence callback.
 * Only the exact original repository and the same DB/authority/plan/boundary
 * can issue this opaque token. Subclasses and same-named methods do not opt in. */
export function originalTaskRunEvidenceObservation(source: AiTaskExecutionEvidenceSource,
  binding: OriginalEvidenceBinding, policies: AiTaskExecutionPolicySource): object | undefined {
  const registered = originalEvidenceReaders.get(source);
  if (!registered || registered.db !== binding.db || registered.scopes !== binding.scopes
    || registered.planAuthority !== binding.planAuthority || registered.transactions !== binding.transactions
    || registered.controlResourceOrigin !== binding.controlResourceOrigin) return undefined;
  const token = Object.freeze({});
  originalEvidenceTokens.set(token, { ...registered, policies });
  return token;
}

/** The owning ledger verifies custody before retaining the private reader.
 * A forged/serialized token or another ledger's policy cannot enable it. */
export function consumeOriginalTaskRunEvidenceObservation(token: object, binding: Pick<OriginalEvidenceBinding, 'db' | 'scopes' | 'transactions'>
  & { policies: AiTaskExecutionPolicySource }): OriginalEvidenceReader {
  const registered = originalEvidenceTokens.get(token);
  if (!registered || registered.db !== binding.db || registered.scopes !== binding.scopes
    || registered.transactions !== binding.transactions || registered.policies !== binding.policies) throw unavailable();
  return registered.read;
}

/** Immutable plans/artifacts, current-owner scoped. No worker registration, model
 * call, approval, dispatch or financial ledger. Missing policy remains unavailable.
 * Activity means the measured uninterrupted tool interval, not paused wall time.
 */
export class TaskRunEvidenceRepository<Database extends TaskRunEvidenceDatabase = TaskRunEvidenceDatabase> extends TaskRunPlanRepository<Database> implements AiTaskExecutionEvidenceSource {
  protected toolActivityObserver?: (lease: AiTaskRunnerLease, chargeId: string, started: number, ended: number) => void;
  private readonly firstEffectTransactions?: AiTaskTransactionBoundary<Tx>;

  /** Composition-only timing handoff. Neither callback data nor a client field
   * can supply an interval; capture derives it from this process's clock and the
   * locked original ACTIVE_MS reservation. Bind once, before running work. */
  bindToolActivityObserver(observer: NonNullable<TaskRunEvidenceRepository['toolActivityObserver']>) {
    if (this.toolActivityObserver || typeof observer !== 'function') throw unavailable();
    this.toolActivityObserver = observer;
  }

  constructor(db: Database, scopes: AiTaskExecutionScopeSource, planAuthority: TaskRunPlanAuthority,
    wall: () => Date, protected readonly monotonic: () => number = () => performance.now(),
    protected readonly financialEvidence: GatewayDispatchEvidenceSource | undefined,
    controlResourceOrigin: AiTaskControlResourceOrigin | undefined,
    transactions: Pick<AiTaskTransactionBoundary<Tx>, 'withAiTaskTransaction'>, nativeScope = false) {
    super(db, scopes, planAuthority, wall, controlResourceOrigin, transactions, nativeScope);
    if (typeof db?.aiTaskResultArtifact?.create !== 'function') throw unavailable();
    if (new.target === TaskRunEvidenceRepository && nativeScope && isStrictAiTaskTransactionBoundary(transactions)) {
      this.firstEffectTransactions = transactions as AiTaskTransactionBoundary<Tx>;
      const read = this.readOriginal.bind(this);
      originalEvidenceReaders.set(this, { db, scopes, planAuthority, transactions, controlResourceOrigin,
        read: (input, reconcile, native) => read(input, reconcile, native,
          controlResourceOrigin ? undefined : boundedOriginalEvidence) });
    }
  }

  /** Internal registered-tool boundary. Callback data is saved, not its claimed
   * outputBytes/timing. External waits run outside the transaction. A registered
   * local write can share the final transaction with its measured receipt.
   */
  async capture(lease: AiTaskRunnerLease, stepId: string, signal: AbortSignal,
    execute: (transaction?: Tx, draft?: Omit<DraftStepBinding, 'userId'>, commit?: TaskCommitStepBinding) => Promise<AiTaskRunnerObservedResult>, phase?: 'confirmation' | AiTaskRunnerConfirmationContinuation,
    prepare?: () => Promise<void>, localRegistration?: string, draftCapability?: RuntimeCapabilityRef,
    commitCapability?: RuntimeCapabilityRef): Promise<AiTaskRunnerEffectResult> {
    const commitWithResult = localRegistration !== undefined;
    if (phase !== undefined || commitWithResult && (prepare || !originalEvidenceReaders.has(this))) throw unavailable();
    // Current authorization, charge reads and the original marker COMMIT are
    // active work too. Start before those waits so recreation cannot make this
    // prefix free; a new confirmation invocation still excludes human waiting.
    const started = this.monotonic();
    if (!Number.isFinite(started)) throw unavailable();
    lease = structuredClone(lease);
    if (!id.max(36).safeParse(stepId).success || typeof execute !== 'function' || signal.aborted) throw denied();
    const readyCharge = (charge: { status: string; actualAmount: bigint | null; evidenceRef: string | null } & Parameters<typeof isTaskModelCountCharge>[0]) =>
      isTaskModelCountCharge(charge) ? charge.status === 'RECORDED' && charge.actualAmount === 1n
        && charge.evidenceRef === `count:${charge.gatewayInvocationId}` : charge.status === 'RESERVED';
    const { access, step, charges } = await this.withRunObservation(lease, async native => {
      const db = native ?? this.db, access = await this.access(lease, 'work', native);
      await this.held(db, lease, access, false, 'work', native);
      const step = await db.aiStep.findFirst({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, id: stepId, status: 'RUNNING', resultRef: null } });
      if (!step) throw denied();
      if (commitWithResult && step.effect !== 'POSSIBLE') throw denied();
      if (prepare && (typeof prepare !== 'function' || step.effect !== 'POSSIBLE')) throw denied();
      const charges = await db.aiTaskExecutionCharge.findMany({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, stepId,
        actionId: step.actionId, stepFingerprint: step.requestFingerprint }, take: 6 });
      if (!taskStepChargesValid(charges) || (prepare || commitWithResult) && (charges.length !== 3 || charges.some(c => c.gatewayInvocationId !== null))
        || charges.some(c => !readyCharge(c)
          || c.leaseOwnerId !== lease.holderId || c.fencingToken.toFixed(0) !== lease.fencingToken)) throw unavailable();
      if (charges.some(c => c.resource === 'CALLS' || c.gatewayInvocationId)
        && typeof this.financialEvidence?.readDispatch !== 'function') throw unavailable();
      const prior = await db.aiTaskResultArtifact.findUnique({ where: { scopeId_taskId_runId_stepId_fencingToken: {
        scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, stepId, fencingToken: new prismaRuntime.Decimal(lease.fencingToken) } } });
      if (prior) throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
      return { access, step, charges };
    });
    // Close the read Native before the original marker transaction. The clock
    // above includes both; locked charges and current authority are read again.
    const ref = randomUUID();
    // A durable started marker precedes the callback. Its unique generation key
    // prevents two instances executing while neither has a completed artifact.
    // COMMIT acknowledgement loss leaves an incomplete marker, not retry permission.
    const checkStart = async (tx: Tx, currentAccess: typeof access) => {
      if (currentAccess.scopeId !== access.scopeId || currentAccess.bindingKey !== access.bindingKey) throw denied();
      const plan = await this.currentPlan(tx, lease, access.scopeId, false, tx);
      const current = await tx.aiStep.findFirst({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, id: stepId,
        status: 'RUNNING', resultRef: null, revision: step.revision, actionId: step.actionId, requestFingerprint: step.requestFingerprint } });
      if (!current) throw denied();
      // The graph is reauthorized both before claiming the marker and inside
      // the original write transaction. Never downgrade an unbound draft to
      // the ordinary tool callback, including when the host omitted its port.
      const goalPlan = plan.goalPlan;
      const node = goalPlan?.graph.nodes.find(item => item.id === goalPlan.graph.executionNodeIds[current.sequence - 1]);
      if (goalPlan && !node) throw denied();
      let draft: Omit<DraftStepBinding, 'userId'> | undefined;
      let commit: TaskCommitStepBinding | undefined;
      if (draftCapability && commitCapability) throw denied();
      if (draftCapability || node?.effectLevel === 'draft') {
        if (!commitWithResult || !draftCapability || !goalPlan || !node || node.kind !== 'draft_prepare'
          || node.operation !== 'idempotent' || node.effectLevel !== 'draft' || node.disposition !== 'planned'
          || node.capability.id !== draftCapability.id || node.capability.version !== draftCapability.version
          || !draftCapability.id.startsWith(node.capability.coreId + '.') || !current.inputRef) throw denied();
        draft = { tenantId: goalPlan.goal.frozenScope.tenantId, workspaceId: goalPlan.goal.frozenScope.workspaceId,
          taskId: lease.taskId, runId: lease.runId, stepId, stepRevision: current.revision,
          planRevision: goalPlan.graph.planRevision, actionId: current.actionId, inputRef: current.inputRef,
          fingerprint: current.requestFingerprint, capability: draftCapability,
          approvalRequired: node.approval === 'original_proposal_required', checkpoints: node.checkpoints };
      }
      // Formal commit nodes cannot fall through to an ordinary registered tool.
      // Resolve the published version on this same Native; a host input cannot
      // replace it with a rebased Task revision or another saved plan.
      if (commitCapability || node?.effectLevel === 'commit') {
        if (!commitWithResult || !commitCapability || !goalPlan || !node || node.disposition !== 'planned' || !current.inputRef
          || node.capability.id !== commitCapability.id || node.capability.version !== commitCapability.version
          || !commitCapability.id.startsWith(node.capability.coreId + '.')) throw denied();
        const route = commitRoute(goalPlan.goal, node);
        const task = await tx.aiTask.findFirst({ where: { ...access.taskWhere, scopeId: access.scopeId },
          select: { id: true, revision: true, status: true, cancelRequestedAt: true } });
        if (!task || task.id !== lease.taskId || task.status !== 'RUNNING' || task.cancelRequestedAt) throw denied();
        const { version } = await this.resolveVersion({ taskId: task.id, revision: task.revision,
          status: 'running', cancelRequestedAt: null }, lease, undefined, tx);
        if (version.goalPlanHash !== requestFingerprint(goalPlan)) throw conflict();
        commit = { tenantId: goalPlan.goal.frozenScope.tenantId, workspaceId: goalPlan.goal.frozenScope.workspaceId,
          taskId: lease.taskId, runId: lease.runId, stepId, stepRevision: current.revision,
          planRevision: goalPlan.graph.planRevision, planVersion: version, lease: structuredClone(lease),
          actionId: current.actionId, inputRef: current.inputRef, fingerprint: current.requestFingerprint,
          capability: commitCapability, ...route, checkpoints: node.checkpoints };
      }
      if (commitWithResult) {
        const registered = plan.steps[current.sequence - 1];
        if (registered?.operation !== 'idempotent' || registered.registrationRef !== localRegistration
          || registered.toolCode !== current.toolCode || registered.toolVersion !== current.toolVersion
          || current.effect !== 'POSSIBLE' || current.inputRef !== step.inputRef) throw denied();
      }
      // Re-read under the run lock rather than granting execution from the
      // pre-lock charge snapshot. Resource mutations use the same lock order.
      const lockedCharges = await tx.aiTaskExecutionCharge.findMany({ where: { scopeId: access.scopeId, taskId: lease.taskId,
        runId: lease.runId, stepId, actionId: current.actionId, stepFingerprint: current.requestFingerprint }, take: 6 });
      if (lockedCharges.length !== charges.length || !taskStepChargesValid(lockedCharges) || lockedCharges.some(c => !readyCharge(c)
        || c.leaseOwnerId !== lease.holderId || c.fencingToken.toFixed(0) !== lease.fencingToken
        || !charges.some(before => before.chargeId === c.chargeId && before.resource === c.resource
          && before.amount === c.amount && before.requestFingerprint === c.requestFingerprint))) throw denied();
      return { draft, commit };
    };
    await this.locked(lease, async (tx, currentAccess) => {
      await checkStart(tx, currentAccess);
      await tx.aiTaskResultArtifact.create({ data: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, stepId, id: ref,
        actionId: step.actionId, stepFingerprint: step.requestFingerprint, leaseOwnerId: lease.holderId, fencingToken: new prismaRuntime.Decimal(lease.fencingToken),
        outcome: 'RUNNING', payload: {}, contentHash: requestFingerprint({}), outputBytes: 0n, activeMs: 0n, completeMeasurement: false } });
    });
    if (signal.aborted) throw unavailable();
    if (prepare) {
      // Count is an external request too. Its preparation runs only after the
      // original marker committed, so a crash can always reopen that marker.
      await prepare();
      if (signal.aborted) throw unavailable();
      await this.locked(lease, async (tx, currentAccess) => {
        if (currentAccess.scopeId !== access.scopeId || currentAccess.bindingKey !== access.bindingKey) throw denied();
        await this.currentPlan(tx, lease, access.scopeId, false, tx);
        const marker = await tx.aiTaskResultArtifact.findFirst({ where: { scopeId: access.scopeId, taskId: lease.taskId,
          runId: lease.runId, stepId, id: ref, outcome: 'RUNNING', completeMeasurement: false } });
        const preparedCharges = await tx.aiTaskExecutionCharge.findMany({ where: { scopeId: access.scopeId,
          taskId: lease.taskId, runId: lease.runId, stepId, actionId: step.actionId, stepFingerprint: step.requestFingerprint }, take: 6 });
        if (!marker || marker.leaseOwnerId !== lease.holderId || marker.fencingToken.toFixed(0) !== lease.fencingToken
          || !taskStepChargesValid(preparedCharges, true) || typeof this.financialEvidence?.readDispatch !== 'function'
          || preparedCharges.some(c => !readyCharge(c) || c.leaseOwnerId !== lease.holderId || c.fencingToken.toFixed(0) !== lease.fencingToken)
          || charges.some(before => !preparedCharges.some(c => c.chargeId === before.chargeId && c.requestFingerprint === before.requestFingerprint))) throw denied();
      });
      if (signal.aborted) throw unavailable();
    }
    const measure = async (tx?: Tx, draft?: Omit<DraftStepBinding, 'userId'>, commit?: TaskCommitStepBinding) => {
      if (signal.aborted) throw unavailable();
      const result = structuredClone(await execute(tx, draft, commit)), ended = this.monotonic(), elapsed = ended - started;
      if (signal.aborted || !Number.isFinite(elapsed) || elapsed < 0 || elapsed > 86400000
        || !['succeeded', 'failed', 'unknown'].includes(result.kind)
        || result.kind === 'failed' && !/^[A-Z][A-Z0-9_]{0,127}$/u.test(result.errorCode ?? '')
        || result.kind === 'paused' || commitWithResult && result.kind !== 'succeeded') throw unavailable();
      const encoded = JSON.stringify(result.payload);
      if (typeof encoded !== 'string') throw unavailable();
      const outputBytes = Buffer.byteLength(encoded, 'utf8');
      if (outputBytes > 16777216) throw new AiTaskExecutionBudgetError('AI_RUN_LIMIT');
      const activeMs = BigInt(Math.ceil(elapsed));
      const timeCharge = charges.find(charge => charge.resource === 'ACTIVE_MS');
      if (!timeCharge || activeMs > timeCharge.amount) throw unavailable();
      if (commitWithResult && !charges.some(c => c.resource === 'OUTPUT_BYTES' && c.amount >= BigInt(outputBytes)))
        throw new AiTaskExecutionBudgetError('AI_RUN_LIMIT');
      this.toolActivityObserver?.(structuredClone(lease), timeCharge.chargeId, started, ended);
      return { result, outputBytes, activeMs };
    };
    const save = async (tx: Tx, currentAccess: typeof access, measured: Awaited<ReturnType<typeof measure>>) => {
      const { result, outputBytes, activeMs } = measured;
      if (currentAccess.scopeId !== access.scopeId || currentAccess.bindingKey !== access.bindingKey) throw denied();
      await this.currentPlan(tx, lease, access.scopeId, true);
      const current = await tx.aiStep.findFirst({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, id: stepId,
        status: 'RUNNING', resultRef: null, revision: step.revision, actionId: step.actionId, requestFingerprint: step.requestFingerprint } });
      if (!current) throw denied();
      const saved = await tx.aiTaskResultArtifact.updateMany({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, stepId, id: ref,
        outcome: 'RUNNING', completeMeasurement: false, leaseOwnerId: lease.holderId, fencingToken: new prismaRuntime.Decimal(lease.fencingToken) }, data: {
        outcome: result.kind.toUpperCase() as AiStepStatus, errorCode: result.kind === 'failed' ? result.errorCode : null, payload: result.payload, contentHash: requestFingerprint(result.payload),
        outputBytes: BigInt(outputBytes), activeMs, completeMeasurement: result.kind !== 'unknown' } });
      if (saved.count !== 1) throw conflict();
      return measured;
    };
    // A lost COMMIT reply must leave both the Core receipt and the measured
    // result, or neither. Recovery never invokes this callback a second time.
    const captureLocal = () => this.locked(lease, async (tx, currentAccess) => {
      const { draft, commit } = await checkStart(tx, currentAccess);
      if (currentFirstEffects.has(tx) || !step.inputRef || !this.firstEffectTransactions) throw denied();
      const first: FirstEffect = { reference: { taskId: lease.taskId, runId: lease.runId, stepId,
        stepRevision: step.revision, actionId: step.actionId }, lease: structuredClone(lease), scopeId: access.scopeId,
        transactions: this.firstEffectTransactions,
        assertCurrent: async () => { await this.held(tx, lease, currentAccess, false, 'work', tx); },
        evidence: Object.freeze({ markerId: ref, inputRef: step.inputRef, fingerprint: step.requestFingerprint,
          toolCode: step.toolCode, toolVersion: step.toolVersion, registrationRef: localRegistration! }) };
      currentFirstEffects.set(tx, first);
      let measured: Awaited<ReturnType<typeof measure>>;
      try { measured = await measure(tx, draft, commit); }
      finally { if (currentFirstEffects.get(tx) === first) currentFirstEffects.delete(tx); }
      await save(tx, currentAccess, measured);
      if (signal.aborted) throw unavailable();
      return measured;
    });
    const captureExternal = async () => {
      const measured = await measure();
      return this.locked(lease, (tx, currentAccess) => save(tx, currentAccess, measured), 'settle');
    };
    const { result, outputBytes } = await (commitWithResult ? captureLocal() : captureExternal());
    if (this.nativeScope) {
      try { await this.withRunObservation(lease, native => this.held(native ?? this.db, lease, access, false, 'settle', native)); }
      catch { throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN'); }
    }
    return result.kind === 'failed' ? { kind: 'failed', errorCode: result.errorCode!, resultRef: ref, outputBytes }
      : { kind: result.kind, resultRef: ref, outputBytes };
  }

  async read(input: AiTaskExecutionSettlementRequest, _reconcile: boolean) {
    const result = await this.readOriginal(input, _reconcile);
    if (result === null) throw unavailable();
    return result;
  }

  private async readOriginal(input: AiTaskExecutionSettlementRequest, _reconcile: boolean, transaction?: Tx, participant?: object) {
    input = structuredClone(input);
    const parts = input.evidenceRef.split(':');
    if (parts.length !== 2 || !z.string().uuid().safeParse(parts[0]).success || !['steps', 'calls', 'active_ms', 'output_bytes'].includes(parts[1])) throw denied();
    const lease = { ...input.lease, expiresAt: '' };
    if (input.taskId !== lease.taskId) throw denied();
    const modelPath = Symbol('original-model-evidence');
    const observe = async (native?: Tx): Promise<AiTaskExecutionChargeEvidence | typeof modelPath> => {
      // Only the exact strict repository's registered reader supplies this
      // module-private capability. A root/model read never uses this group.
      const bounded = participant === boundedOriginalEvidence && native !== undefined;
      const db = native ?? this.db, access = await this.access(lease, 'settle', native);
      if (bounded) await this.heldRows(db, lease, access, false, 'settle');
      else await this.held(db, lease, access, false, 'settle', native);
      await this.currentPlan(db, lease, access.scopeId, true, native);
      const charge = await db.aiTaskExecutionCharge.findUnique({ where: { scopeId_taskId_chargeId: { scopeId: access.scopeId, taskId: input.taskId, chargeId: input.chargeId } } });
      const artifact = await db.aiTaskResultArtifact.findUnique({ where: { scopeId_taskId_id: { scopeId: access.scopeId, taskId: input.taskId, id: parts[0] } } });
      if (!charge || !artifact || !artifact.completeMeasurement || !['SUCCEEDED', 'FAILED'].includes(artifact.outcome) || artifact.runId !== lease.runId || charge.runId !== lease.runId
        || artifact.scopeId !== access.scopeId || artifact.taskId !== input.taskId || artifact.id !== parts[0]
        || charge.scopeId !== access.scopeId || charge.taskId !== input.taskId || charge.chargeId !== input.chargeId
        || charge.stepId !== artifact.stepId || charge.actionId !== artifact.actionId || charge.stepFingerprint !== artifact.stepFingerprint
        || charge.leaseOwnerId !== artifact.leaseOwnerId || charge.fencingToken.toFixed(0) !== artifact.fencingToken.toFixed(0)
        || charge.resource.toLowerCase() !== parts[1] || requestFingerprint(artifact.payload) !== artifact.contentHash
        || BigInt(Buffer.byteLength(JSON.stringify(artifact.payload), 'utf8')) !== artifact.outputBytes) throw denied();
      const step = await db.aiStep.findFirst({ where: { scopeId: access.scopeId, taskId: input.taskId, runId: lease.runId, id: artifact.stepId,
        resultRef: artifact.id, actionId: artifact.actionId, requestFingerprint: artifact.stepFingerprint, status: artifact.outcome } });
      if (!step) throw unavailable();
      let dispatchToken: string | null = null;
      let nonDispatchProof: string | null = null;
      if (charge.gatewayInvocationId) {
        // Model receipts keep their original cross-ledger authority. Leave this
        // read Native before restarting the complete model path, including scope
        // and held checks; no partial observation can authorize financial reads.
        if (native) {
          // Close this partial read under current authority before returning
          // only the route signal; no evidence or authorization escapes.
          if (bounded) await this.held(db, lease, access, false, 'settle', native);
          return modelPath;
        }
        if (typeof this.financialEvidence?.readDispatch !== 'function') throw unavailable();
        const invocation = await this.db.aiGatewayInvocation.findFirst({ where: { id: charge.gatewayInvocationId, scopeId: access.scopeId,
          taskId: input.taskId, runId: lease.runId, stepId: artifact.stepId, actionId: artifact.actionId, stepFingerprint: artifact.stepFingerprint } });
        if (!invocation || invocation.id !== charge.gatewayInvocationId || invocation.scopeId !== access.scopeId
          || invocation.taskId !== input.taskId || invocation.runId !== lease.runId || invocation.stepId !== artifact.stepId
          || invocation.actionId !== artifact.actionId || invocation.stepFingerprint !== artifact.stepFingerprint
          || invocation.leaseOwnerId !== artifact.leaseOwnerId || invocation.fencingToken.toFixed(0) !== artifact.fencingToken.toFixed(0)) throw denied();
        const task = await this.db.aiTask.findFirst({ where: { AND: [access.taskWhere, { scopeId: access.scopeId }] },
          select: { id: true, scopeId: true, scopeKind: true, ownerKind: true, ownerId: true, audience: true,
            scope: { select: { id: true, kind: true, tenantId: true, workspaceId: true } } } });
        if (!task || task.id !== input.taskId || task.scopeId !== access.scopeId || !task.scope || task.scope.id !== access.scopeId
          || task.scopeKind !== task.scope.kind || task.ownerId !== invocation.actorId
          || !isGatewayConfig(invocation.configuration) || requestFingerprint(invocation.configuration) !== invocation.configurationHash)
          throw denied();
        const platform = task.scopeKind === 'PLATFORM';
        const tenantOnly = this.nativeScope && task.scopeKind === 'TENANT';
        const configuration: AiGatewayConfigReferenceDraft = structuredClone(invocation.configuration);
        if (platform ? task.ownerKind !== 'SAAS_ADMIN' || task.audience !== 'OPERATOR'
          || task.scope.tenantId !== null || task.scope.workspaceId !== null
          || !('consumerScope' in configuration) || configuration.consumerScope.kind !== 'platform'
          : !task.scope.tenantId || !('tenantId' in configuration) || configuration.tenantId !== task.scope.tenantId
            || (tenantOnly ? task.scope.workspaceId !== null || task.ownerKind !== 'USER' || task.audience !== 'OPERATOR'
              : task.scopeKind !== 'WORKSPACE' || !task.scope.workspaceId
                || !((task.ownerKind === 'USER' && ['OPERATOR', 'STAFF'].includes(task.audience))
              || (task.ownerKind === 'CUSTOMER' && task.audience === 'CLIENT')
              || (task.ownerKind === 'AUTOMATION' && task.audience === 'AUTOMATION')))) throw denied();
        if (artifact.outcome === 'FAILED') {
          const owner = platform ? { scopeId: task.scopeId, scopeKind: 'PLATFORM' as const, actorId: task.ownerId }
            : tenantOnly ? { scopeId: task.scopeId, scopeKind: 'TENANT' as const, tenantId: task.scope.tenantId!, actorId: task.ownerId }
              : { scopeId: task.scopeId, tenantId: task.scope.tenantId!, workspaceId: task.scope.workspaceId!, actorId: task.ownerId };
          const unsent = await readModelNonDispatchEvidence(this.db, owner, invocation);
          if (!unsent) throw unavailable();
          dispatchToken = unsent.dispatchToken;
          nonDispatchProof = unsent.proofHash;
          // Task calls count the original bounded attempt (one), not provider
          // usage or a monetary debit. Cancellation never grants a fresh call.
        } else {
          const receipt = await this.db.aiGatewayAccountingReceipt.findFirst({ where: { scopeId: access.scopeId, taskId: input.taskId, invocationId: charge.gatewayInvocationId } });
          if (!receipt) throw unavailable();
          const admission = await this.db.aiInvocationAdmission.findFirst({ where: { id: receipt.admissionId, tenantId: receipt.tenantId, workspaceId: receipt.workspaceId,
            callId: invocation.callId, actorId: invocation.actorId, requestHash: receipt.requestHash, dispatchId: receipt.dispatchToken, revokedAt: null } });
          if (!admission || !receipt.dispatchToken || !['dispatching', 'completed', 'unknown'].includes(admission.status)) throw denied();
          // Consume the same authorized persistent accounting facts as the monetary
          // budget. Do not create a second ledger or infer dispatch from a local flag.
          const financial = structuredClone(await this.financialEvidence.readDispatch(receipt.reservationId));
          if (!isGatewayConfig(invocation.configuration) || receipt.state !== 'dispatched'
            || receipt.scopeId !== access.scopeId || receipt.taskId !== input.taskId || receipt.invocationId !== invocation.id
            || invocation.id !== charge.gatewayInvocationId || invocation.scopeId !== access.scopeId
            || invocation.taskId !== input.taskId || invocation.runId !== lease.runId || invocation.stepId !== artifact.stepId
            || invocation.actionId !== artifact.actionId || invocation.stepFingerprint !== artifact.stepFingerprint
            || admission.id !== receipt.admissionId || admission.actorId !== invocation.actorId || admission.callId !== invocation.callId
            || admission.profileId !== invocation.configuration.configId || admission.dispatchId !== receipt.dispatchToken
            || admission.requestHash !== receipt.requestHash || admission.tenantId !== receipt.tenantId || admission.workspaceId !== receipt.workspaceId
            || financial.state !== 'dispatched' || financial.dispatchToken !== receipt.dispatchToken
            || financial.reservationId !== receipt.reservationId || financial.requestId !== invocation.callId
            || financial.callId !== invocation.callId || financial.actorId !== invocation.actorId
            || receipt.scopeKind !== task.scopeKind || admission.scopeKind !== task.scopeKind
            || receipt.tenantId !== task.scope.tenantId || receipt.workspaceId !== task.scope.workspaceId
            || financial.scopeKey !== `${task.scopeKind}:${access.scopeId}` || financial.runId !== lease.runId
            || financial.stepId !== artifact.stepId || financial.actionId !== artifact.actionId
            || financial.sceneCode !== invocation.sceneCode || financial.priceVersion !== invocation.priceVersion
            || financial.configRevision !== invocation.configuration.configRevision
            || financial.configurationHash !== invocation.configurationHash
            || requestFingerprint(invocation.configuration) !== invocation.configurationHash) throw denied();
          dispatchToken = receipt.dispatchToken;
        }
      } else if (charge.resource === 'CALLS') throw denied();
      const actualAmount = charge.resource === 'ACTIVE_MS' ? artifact.activeMs : charge.resource === 'OUTPUT_BYTES' ? artifact.outputBytes : 1n;
      await this.held(db, lease, access, false, 'settle', native);
      return { scopeId: access.scopeId, taskId: input.taskId, runId: lease.runId, chargeId: input.chargeId, requestFingerprint: charge.requestFingerprint,
        resource: charge.resource.toLowerCase() as 'steps' | 'calls' | 'active_ms' | 'output_bytes', actualAmount,
        evidenceHash: requestFingerprint({ ref: input.evidenceRef, charge: charge.requestFingerprint, contentHash: artifact.contentHash, amount: actualAmount.toString(), dispatchToken,
          ...(nonDispatchProof ? { nonDispatchProof } : {}) }),
        evidenceRef: input.evidenceRef, dispatchToken, gatewayInvocationId: charge.gatewayInvocationId };
    };
    if (transaction) {
      if (!this.nativeScope || '$transaction' in transaction) throw denied();
      const observed = await observe(transaction);
      // Only this registered reader can emit the routing signal. No Gateway or
      // financial read occurs here; the caller must close its Native first.
      return observed === modelPath ? null : observed;
    }
    const observed = await this.withRunObservation(lease, observe);
    if (observed !== modelPath) return observed;
    const model = await observe();
    if (model === modelPath) throw unavailable();
    return model;
  }

  /** Reconcile a result committed before a crash, not a provider call. Missing
   * or incomplete measurements remain unknown even after lease expiry/restart.
   */
  async recoverResult(lease: AiTaskRunnerLease, stepId: string,
    inspect?: (native: Tx, observation: TaskOriginalResultObservation) => Promise<void>): Promise<AiTaskRunnerEffectResult> {
    lease = structuredClone(lease);
    // Strict hosts observe authorization, original plan, artifact and charges
    // in one Native. No new-work policy, tool lookup, writer or fallback root
    // read belongs here; revocation still fails the final original-read check.
    return this.withRunObservation(lease, async native => {
    const db = native ?? this.db, access = await this.access(lease, 'settle', native);
    await this.held(db, lease, access, false, 'settle', native);
    const plan = await this.currentPlan(db, lease, access.scopeId, true, native);
    const step = await db.aiStep.findFirst({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, id: stepId } });
    if (!step) throw unavailable();
    if (step.scopeId !== access.scopeId || step.taskId !== lease.taskId || step.runId !== lease.runId || step.id !== stepId) throw denied();
    const finish = async (measurement: AiTaskRunnerEffectResult, measuredPayload?: Prisma.InputJsonValue) => {
      const binding = inspect && originalResultBinding(plan, step);
      if (inspect && binding) {
        if (!native) throw denied();
        await inspect(native, { binding, measurement: structuredClone(measurement),
          ...(measuredPayload === undefined ? {} : { measuredPayload: structuredClone(measuredPayload) }) });
      }
      // The Core read may await storage. Recheck the original read authority
      // after it returns; neither observation is cached as an execution grant.
      await this.held(db, lease, access, false, 'settle', native);
      return measurement;
    };
    const rows = await db.aiTaskResultArtifact.findMany({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, stepId,
      actionId: step.actionId, stepFingerprint: step.requestFingerprint }, take: 2 });
    // Never manufacture a terminal reference when no durable receipt exists.
    // An incomplete started receipt is a real unknown reference, not evidence
    // of zero consumption or permission to execute again.
    if (rows.length !== 1) throw unavailable();
    const row = rows[0], fence = row.fencingToken.toFixed(0);
    if (row.scopeId !== access.scopeId || row.taskId !== lease.taskId || row.runId !== lease.runId || row.stepId !== stepId
      || row.actionId !== step.actionId || row.stepFingerprint !== step.requestFingerprint
      || !/^[1-9][0-9]{0,19}$/u.test(fence) || BigInt(fence) > BigInt(lease.fencingToken)
      || fence === lease.fencingToken && row.leaseOwnerId !== lease.holderId
      || step.resultRef !== null && step.resultRef !== row.id) throw denied();
    if (!row.completeMeasurement || !['SUCCEEDED', 'FAILED'].includes(row.outcome)) {
      return finish({ kind: 'unknown', resultRef: row.id, outputBytes: 0 });
    }
    const bytes = Buffer.byteLength(JSON.stringify(row.payload), 'utf8');
    if (row.contentHash !== requestFingerprint(row.payload) || row.outputBytes !== BigInt(bytes) || bytes > 16777216
      || row.activeMs < 0n) throw denied();
    const charges = await db.aiTaskExecutionCharge.findMany({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, stepId,
      actionId: row.actionId, stepFingerprint: row.stepFingerprint }, take: 6 });
    if (!taskStepChargesValid(charges)
      || charges.some(charge => charge.scopeId !== access.scopeId || charge.taskId !== lease.taskId
        || charge.runId !== lease.runId || charge.stepId !== stepId || charge.actionId !== row.actionId
        || charge.stepFingerprint !== row.stepFingerprint || charge.leaseOwnerId !== row.leaseOwnerId
        || charge.fencingToken.toFixed(0) !== row.fencingToken.toFixed(0)
        || !['RESERVED', 'RECORDED', 'UNKNOWN'].includes(charge.status)
        || (charge.resource === 'CALLS' && !charge.gatewayInvocationId))) throw denied();
    // A later plan may tighten new-work limits. Validate original consumption
    // against its original reservations, never against the replacement plan.
    const time = charges.find(charge => charge.resource === 'ACTIVE_MS'), output = charges.find(charge => charge.resource === 'OUTPUT_BYTES');
    if (!time || !output || row.activeMs > time.amount || row.outputBytes > output.amount) throw denied();
    if (row.outcome === 'FAILED') {
      if (!/^[A-Z][A-Z0-9_]{0,127}$/u.test(row.errorCode ?? '')) throw unavailable();
      return finish({ kind: 'failed', errorCode: row.errorCode!, resultRef: row.id, outputBytes: bytes }, row.payload as Prisma.InputJsonValue);
    }
    return finish({ kind: 'succeeded', resultRef: row.id, outputBytes: bytes }, row.payload as Prisma.InputJsonValue);
    });
  }
}
