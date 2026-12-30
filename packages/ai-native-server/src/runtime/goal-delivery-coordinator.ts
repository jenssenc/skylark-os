/** AGW-05.2 获权事实澄清门禁、AGW-05.4 审批派发与部分失败恢复协调器、AGW-05.5 三轴交付核验引擎。
 * 负责：避免重复询问已有事实、支持无写权时的纯只读直答、按原审批/围栏/唯一幂等键派发 Core 动作并保留部分成功收据、
 * 以及严格按「目标结果 × 业务完成 × 财务与任务账结清」三轴生成逐项有来源的交付核验结论。
 * 不负责：绕过 Core 权威、伪造收据/账单、将创建待办冒充业务终态，或对 unknown 换键重做。 */
import {
  CapabilityChannelError,
  computeCanonicalPayloadHash,
  requireOriginalCommitApprovalBinding,
  type CapabilityApprovalProof,
  type CapabilityCheckpointEvidence,
  type CommitPathExecutionRequest,
  type CommitPathExecutionResult,
  type CommitDelegation,
  type CurrentCommitDelegation,
  type ReconcileReadRequest,
  type ReconcileReadResult,
  type RuntimeCapabilityRef,
  type RuntimePrincipalSnapshot,
} from './capability-execution-channel';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { isAiTaskPlanVersion, type AiTaskPlanVersionDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import type { AiGoalCriterionVerificationDraft } from '@rental-os/platform-contracts/ai-goal-verification';
import type { AiTaskRunnerLease } from '@rental-os/platform-server/ai-runtime';
import type { GuiBusinessObjectFingerprint, GuiTakeoverFenceCoordinator } from './gui-takeover-fence';

// ---------------------------------------------------------------------------
// AGW-05.2：获权事实读取与必要澄清门禁
// ---------------------------------------------------------------------------

export type ObservedAuthorizedFact = Readonly<{
  factKey: string;
  sourceRef: string;
  observedAt: string;
  expiresAt?: string;
  valueSummary: string;
}>;

export type RequiredGoalFactSlot = Readonly<{
  factKey: string;
  label: string;
  critical: boolean;
  clarificationPrompt: string;
}>;

export type FactClarificationEvaluation =
  | Readonly<{
      decision: 'clarify_required';
      knownFactRefs: readonly string[];
      missingCriticalFacts: readonly RequiredGoalFactSlot[];
      clarificationQuestions: readonly Readonly<{ factKey: string; prompt: string }>[];
    }>
  | Readonly<{
      decision: 'direct_read_answer';
      knownFactRefs: readonly string[];
      missingOptionalFacts: readonly RequiredGoalFactSlot[];
      writePermissionRequired: false;
    }>
  | Readonly<{
      decision: 'ready_for_plan';
      knownFactRefs: readonly string[];
      missingOptionalFacts: readonly RequiredGoalFactSlot[];
      writePermissionRequired: boolean;
    }>
  | Readonly<{
      decision: 'denied_no_read_access';
      knownFactRefs: readonly string[];
      reason: 'read_permission_missing';
    }>;

/** 评估当前目标的事实完整度与澄清需求（AGW-05.2）：
 * 1. 已观察且未过期的获权事实绝不重复向用户提问；
 * 2. 关键缺项优先阻断进入计划/执行，输出定向澄清问题；
 * 3. 纯读取类查询即使当前成员无业务写权，只要具备获准读权即可直接回答。 */
export function evaluateFactClarificationGate(input: {
  intentMode: 'read_only_query' | 'action_goal';
  canExecuteRead: boolean;
  canExecuteWrite: boolean;
  knownFacts: readonly ObservedAuthorizedFact[];
  requiredSlots: readonly RequiredGoalFactSlot[];
  now?: Date;
}): FactClarificationEvaluation {
  const nowMs = (input.now ?? new Date()).getTime();
  if (!input.canExecuteRead) {
    return Object.freeze({
      decision: 'denied_no_read_access' as const,
      knownFactRefs: Object.freeze([]),
      reason: 'read_permission_missing' as const,
    });
  }

  const validFacts = new Map<string, ObservedAuthorizedFact>();
  for (const fact of input.knownFacts) {
    if (!fact.factKey.trim() || !fact.sourceRef.trim()) continue;
    if (fact.expiresAt !== undefined) {
      const exp = Date.parse(fact.expiresAt);
      if (!Number.isFinite(exp) || exp <= nowMs) continue;
    }
    validFacts.set(fact.factKey, fact);
  }

  const knownFactRefs = Object.freeze([...new Set([...validFacts.values()].map(f => f.sourceRef))]);
  const missingCritical: RequiredGoalFactSlot[] = [];
  const missingOptional: RequiredGoalFactSlot[] = [];

  for (const slot of input.requiredSlots) {
    if (validFacts.has(slot.factKey)) continue;
    if (slot.critical) missingCritical.push(slot);
    else missingOptional.push(slot);
  }

  if (missingCritical.length > 0) {
    return Object.freeze({
      decision: 'clarify_required' as const,
      knownFactRefs,
      missingCriticalFacts: Object.freeze(missingCritical),
      clarificationQuestions: Object.freeze(
        missingCritical.map(slot => Object.freeze({ factKey: slot.factKey, prompt: slot.clarificationPrompt })),
      ),
    });
  }

  if (input.intentMode === 'read_only_query') {
    return Object.freeze({
      decision: 'direct_read_answer' as const,
      knownFactRefs,
      missingOptionalFacts: Object.freeze(missingOptional),
      writePermissionRequired: false as const,
    });
  }

  return Object.freeze({
    decision: 'ready_for_plan' as const,
    knownFactRefs,
    missingOptionalFacts: Object.freeze(missingOptional),
    writePermissionRequired: true,
  });
}

// ---------------------------------------------------------------------------
// AGW-05.4：按原批准与围栏派发 Core 动作及部分失败恢复
// ---------------------------------------------------------------------------

export type ApprovedCommitStep<Input> = Readonly<{
  stepId: string;
  /** Required for new work; older references may only read original receipts. */
  actionId?: string;
  capability: RuntimeCapabilityRef;
  input: Input;
  idempotencyKey: string;
  /** Older requests may still observe the original outcome. New dispatch
   * needs independent revisions for the approved target, Step and plan. */
  expectedRevision?: number | string;
  stepRevision?: number;
  planRevision?: number;
  planVersion?: AiTaskPlanVersionDraft;
  satisfiedCheckpoints: readonly CapabilityCheckpointEvidence[];
  approvalProof?: CapabilityApprovalProof;
  evidenceSnapshots?: readonly Pick<GuiBusinessObjectFingerprint, 'coreId' | 'resourceType' | 'resourceId' | 'revision' | 'stateHash'>[];
}>;

export type DispatchedStepRecord<Output> =
  | Readonly<{
      stepId: string;
      idempotencyKey: string;
      status: 'committed';
      reconcileRead: RuntimeCapabilityRef;
      output: Output;
      reusedExistingReceipt: boolean;
    }>
  | Readonly<{
      stepId: string;
      idempotencyKey: string;
      status: 'AI_RESULT_UNKNOWN';
      reconcileRead: RuntimeCapabilityRef;
      reason: string;
    }>
  | Readonly<{
      stepId: string;
      idempotencyKey: string;
      /** May reject delivery of a completed receipt; never proves non-execution. */
      status: 'rejected';
      code: string;
      reason: string;
    }>
  | Readonly<{
      stepId: string;
      idempotencyKey: string;
      status: 'skipped_after_partial_failure';
      reason: string;
    }>;

export type BatchCommitDispatchReport<Output> = Readonly<{
  taskId: string;
  fencingToken: number;
  outcome: 'all_committed' | 'partial_with_unknown' | 'partial_with_failure' | 'halted_by_fence' | 'rejected';
  steps: readonly DispatchedStepRecord<Output>[];
  /** Only receipts still readable at delivery. Absence cannot authorize a retry. */
  committedReceipts: readonly Readonly<{ stepId: string; idempotencyKey: string; output: Output }>[];
  unknownKeysRequiringReconcile: readonly Readonly<{ stepId: string; idempotencyKey: string; reconcileRead: RuntimeCapabilityRef }>[];
}>;

export interface CommitChannelAdapter {
  /** Needed only for multi-step delivery; old adapters cannot release cached batch bodies. */
  readReconcileReadAuthority?(capabilities: readonly RuntimeCapabilityRef[], signal?: AbortSignal, transaction?: object):
    Promise<Readonly<{ principal: RuntimePrincipalSnapshot; readableCapabilities: readonly RuntimeCapabilityRef[] }>>;
  executeReconcileRead<Output>(request: ReconcileReadRequest,
    reader: (args: Readonly<{ idempotencyKey: string; reconcileRead: RuntimeCapabilityRef; projectionPolicy: string;
      principal: RuntimePrincipalSnapshot; signal?: AbortSignal }>) => Promise<Output>, transaction?: object): Promise<ReconcileReadResult<Output>>;
  executeCommitIn?<Input, Output>(tx: object, request: CommitPathExecutionRequest<Input>,
    executor: (tx: object, args: Readonly<{ input: Input; idempotencyKey: string; expectedRevision: string;
      assertMappingCurrent?: () => Promise<void>;
      currentDelegation?: CurrentCommitDelegation;
      projectionPolicy: string; principal: RuntimePrincipalSnapshot; signal?: AbortSignal }>) => Promise<Output>): Promise<CommitPathExecutionResult<Output>>;
  executeCommitPath<Input, Output>(
    request: CommitPathExecutionRequest<Input>,
    executor: (tx: object, args: Readonly<{
      input: Input;
      idempotencyKey: string;
      expectedRevision: string;
      projectionPolicy: string;
      principal: RuntimePrincipalSnapshot;
      signal?: AbortSignal;
    }>) => Promise<Output>,
  ): Promise<CommitPathExecutionResult<Output>>;
}

/** Lookup of an existing Core operation, never a new execution record. The
 * producer binds the original Run/Step and payload as well as the scoped key. */
export type OriginalCommitOperationReference = Readonly<{
  tenantId: string;
  taskId: string;
  runId: string;
  stepId: string;
  /** AiStep.actionId, independently bound to the Core-owned idempotencyKey. */
  actionId?: string;
  capability: RuntimeCapabilityRef;
  idempotencyKey: string;
  payloadHash: string;
  expectedRevision?: number | string;
  stepRevision?: number;
  planRevision?: number;
  planVersion?: AiTaskPlanVersionDraft;
}>;

export type OriginalCommitOperationObservation<Output> = Readonly<{
  reference: OriginalCommitOperationReference;
  reconcileRead: RuntimeCapabilityRef;
  /** Read-only original binding proof across read/assertCurrent; never a grant.
   * Prisma sources include the persisted registration and approval consumption. */
  originalBindingHash?: string;
}> & (
  | Readonly<{ status: 'dispatchable'; delegation?: CommitDelegation }>
  | Readonly<{ status: 'committed'; reconcileRead: RuntimeCapabilityRef; output: Output }>
  | Readonly<{ status: 'AI_RESULT_UNKNOWN'; reconcileRead: RuntimeCapabilityRef; reason: string }>
);

/** An adapter to the original operation/receipt authority, not a store owned by
 * this coordinator. Missing rows, expired leases and timeouts cannot establish
 * dispatchable. The original Core still commits its idempotent operation and
 * receipt atomically; assertDispatchableIn must use that same transaction. */
export interface OriginalCommitOperationSource<Output> {
  /** Pure comparison with the Core's current resolver; never an execution grant. */
  assertReconcileRead(capability: RuntimeCapabilityRef, expected: RuntimeCapabilityRef): void;
  /** Recheck current identity/representation only, without Core execution or C05 consumption. */
  assertPrincipalCurrent(reference: OriginalCommitOperationReference, principal: RuntimePrincipalSnapshot,
    operation: 'read_step_terminal' | 'transition_task', signal?: AbortSignal, transaction?: object): Promise<void>;
  read(reference: OriginalCommitOperationReference, signal?: AbortSignal, transaction?: object,
    expectedReconcileRead?: RuntimeCapabilityRef, principal?: RuntimePrincipalSnapshot): Promise<OriginalCommitOperationObservation<Output>>;
  assertCurrent(reference: OriginalCommitOperationReference, observation: OriginalCommitOperationObservation<Output>, signal?: AbortSignal,
    transaction?: object, principal?: RuntimePrincipalSnapshot): Promise<void>;
  /** Synchronously recheck the locked Run, goal, C05 decision and proposal
   * deadlines with the original clock after all waits. Grants no authority. */
  assertDispatchableIn(tx: object, reference: OriginalCommitOperationReference,
    observation: OriginalCommitOperationObservation<Output>, signal?: AbortSignal,
    checkpoints?: readonly CapabilityCheckpointEvidence[], approvalProof?: CapabilityApprovalProof, principal?: RuntimePrincipalSnapshot,
    currentDelegation?: CurrentCommitDelegation):
    Promise<((transaction: object, reference: OriginalCommitOperationReference) => void) & {
      /** Only for the original automation Run continuing a human C05 decision. */
      withMemberApproval?<T>(work: () => Promise<T>): Promise<T>;
    }>;
}

/** 创建受围栏与幂等收据保护的 Core 动作派发器（AGW-05.4）：
 * - 同一原幂等键已成功提交直接返回原收据，不重复执行；
 * - 同一原幂等键处于 AI_RESULT_UNKNOWN 时严禁换键重做或盲目重发，强制先走原键 reconcile；
 * - 每一步派发前均核对服务端接管围栏与审批/复权通道；
 * - 遇部分失败或超时立即止损，保留原键及交付时仍获权的已完成收据。 */
export function createApprovedCommitDispatcher<Output = unknown>(ports: {
  channel: CommitChannelAdapter;
  fence: GuiTakeoverFenceCoordinator;
  /** Bind the original fence reader to the very same Core transaction.
   * Without it historical receipts remain readable, but new dispatch is closed. */
  fenceInTransaction?: (tx: object) => Pick<GuiTakeoverFenceCoordinator, 'assertDispatchAllowed' | 'assertEvidenceFreshForCommit'>;
  originalOperations: OriginalCommitOperationSource<Output>;
}) {
  if (typeof ports.channel?.executeReconcileRead !== 'function'
    || typeof ports.originalOperations?.assertReconcileRead !== 'function'
    || typeof ports.originalOperations?.assertPrincipalCurrent !== 'function'
    || typeof ports.originalOperations?.read !== 'function'
    || typeof ports.originalOperations.assertCurrent !== 'function'
    || typeof ports.originalOperations.assertDispatchableIn !== 'function')
    throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原操作及收据权威未接入，不能派发或以内存状态恢复');

  const knownFailureCode = (error: unknown): CapabilityChannelError['code'] | undefined => {
    // Host authority errors need not share this class. Preserve only established
    // channel codes; neither arbitrary codes nor exception messages are public.
    if (!error || typeof error !== 'object') return undefined;
    try {
      const code = (error as { code?: unknown }).code;
      return ([
        'AI_CAPABILITY_UNREGISTERED', 'AI_CAPABILITY_DISABLED', 'AI_ACCESS_DENIED', 'AI_CHANNEL_MISMATCH',
        'AI_APPROVAL_REQUIRED', 'AI_APPROVAL_MISMATCH', 'AI_CHECKPOINT_UNSATISFIED', 'AI_IDEMPOTENCY_REQUIRED',
        'AI_RECONCILE_UNAVAILABLE', 'AI_CONCURRENCY_EXCEEDED', 'AI_REVISION_CONFLICT',
      ] as const).find(known => known === code);
    } catch { return undefined; }
  };

  const readOriginalWithPrincipal = async (reference: OriginalCommitOperationReference, signal?: AbortSignal, transaction?: object) => {
    reference = structuredClone(reference);
    if (!reference || [reference.tenantId, reference.taskId, reference.runId, reference.stepId,
      reference.idempotencyKey, reference.capability?.id, reference.capability?.version]
      .some(value => typeof value !== 'string' || !value.trim() || value.length > 191)
      || !/^[a-f0-9]{64}$/u.test(reference.payloadHash))
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原操作定位不完整');
    let originalPrincipal: RuntimePrincipalSnapshot | undefined;
    const result = await ports.channel.executeReconcileRead({ commitCapability: reference.capability,
      idempotencyKey: reference.idempotencyKey, signal }, async ({ reconcileRead, principal }) => {
      if (!principal?.executionIdentity)
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '通道缺少原服务端核实的当前身份');
      originalPrincipal = structuredClone(principal);
      const observation = structuredClone(await ports.originalOperations.read(structuredClone(reference), signal, transaction,
        structuredClone(reconcileRead), structuredClone(principal)));
      if (!observation || requestFingerprint(observation.reference) !== requestFingerprint(reference)
        || !['dispatchable', 'committed', 'AI_RESULT_UNKNOWN'].includes(observation.status)
        || [observation.reconcileRead?.id, observation.reconcileRead?.version]
          .some(value => typeof value !== 'string' || !value.trim() || value.length > 191)
        || observation.originalBindingHash !== undefined && !/^[a-f0-9]{64}$/u.test(observation.originalBindingHash))
        throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原操作定位或收据不匹配');
      if (requestFingerprint(observation.reconcileRead) !== requestFingerprint(reconcileRead))
        throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原操作读口与登记能力不一致');
      await ports.originalOperations.assertCurrent(structuredClone(reference), structuredClone(observation), signal, transaction,
        structuredClone(principal));
      if (signal?.aborted) throw new CapabilityChannelError('AI_ACCESS_DENIED', '读取原操作已中止');
      return observation;
    }, transaction);
    if (!originalPrincipal || result.status !== 'reconciled' || result.idempotencyKey !== reference.idempotencyKey
      || requestFingerprint(result.commitCapability) !== requestFingerprint(reference.capability)
      || requestFingerprint(result.reconcileRead) !== requestFingerprint(result.output.reconcileRead))
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '通道核回的原收据读口不一致');
    await ports.originalOperations.assertPrincipalCurrent(reference, originalPrincipal, 'read_step_terminal', signal, transaction);
    ports.originalOperations.assertReconcileRead(reference.capability, result.reconcileRead);
    // An unresolved adapter result is not an authorized business projection.
    // Publish only its original locator and a fixed reconciliation hint.
    const observation = result.output.status === 'AI_RESULT_UNKNOWN' ? Object.freeze({
      reference: structuredClone(reference), reconcileRead: structuredClone(result.output.reconcileRead),
      ...(result.output.originalBindingHash === undefined ? {} : { originalBindingHash: result.output.originalBindingHash }),
      status: 'AI_RESULT_UNKNOWN' as const, reason: '业务 Core 原收据状态未决，禁止重复派发',
    }) : result.output;
    return { observation, principal: originalPrincipal };
  };
  const readOriginal = async (reference: OriginalCommitOperationReference, signal?: AbortSignal, transaction?: object) => {
    try { return (await readOriginalWithPrincipal(reference, signal, transaction)).observation; }
    catch (error) {
      // getKeyState is itself a public exit; do not expose an adapter's message
      // or attach its original error/cause when current read authority fails.
      throw new CapabilityChannelError(knownFailureCode(error) ?? 'AI_RECONCILE_UNAVAILABLE',
        '原操作当前状态无法核实，须按原键继续核回');
    }
  };

  return Object.freeze({
    // Reconciliation changes only the original authority. There is no local
    // setter that can turn an unknown operation into permission to redispatch.
    getKeyState: readOriginal,

    async dispatchSteps<Input>(params: {
      tenantId: string;
      taskId: string;
      runId: string;
      expectedFencingToken: number;
      /** Server-only original measured Native and its exact lease. */
      transaction?: object;
      lease?: AiTaskRunnerLease;
      steps: readonly ApprovedCommitStep<Input>[];
      signal?: AbortSignal;
      executor: (
        tx: object,
        step: ApprovedCommitStep<Input>,
        args: Readonly<{
          input: Input;
          idempotencyKey: string;
          expectedRevision: string;
          projectionPolicy: string;
          signal?: AbortSignal;
        }>,
      ) => Promise<Output>;
    }): Promise<BatchCommitDispatchReport<Output>> {
      params = { ...params, steps: structuredClone(params.steps), lease: params.lease && structuredClone(params.lease) };
      if (!params.steps.length || params.steps.length > 1000 || typeof params.executor !== 'function'
        || new Set(params.steps.map(step => step.stepId)).size !== params.steps.length
        || new Set(params.steps.map(step => step.idempotencyKey)).size !== params.steps.length)
        throw new CapabilityChannelError('AI_IDEMPOTENCY_REQUIRED', '派发必须使用非空有界步骤及各自唯一的原操作键');
      const records: DispatchedStepRecord<Output>[] = [];
      const committedReceipts: { stepId: string; idempotencyKey: string; output: Output }[] = [];
      const unknownKeys: { stepId: string; idempotencyKey: string; reconcileRead: RuntimeCapabilityRef }[] = [];
      const references = new Map<string, OriginalCommitOperationReference>();

      let haltedReason: string | null = null;
      let haltedByFence = false;
      let hadUnknown = false;
      let hadFailure = false;

      for (const step of params.steps) {
        if (haltedReason !== null) {
          records.push(Object.freeze({
            stepId: step.stepId,
            idempotencyKey: step.idempotencyKey,
            status: 'skipped_after_partial_failure' as const,
            reason: haltedReason,
          }));
          continue;
        }

        // Reconciliation has its own current read authority. A stopped task,
        // stale proposal or changed business object must not hide its old receipt.
        const reference: OriginalCommitOperationReference = {
          tenantId: params.tenantId, taskId: params.taskId, runId: params.runId,
          stepId: step.stepId, capability: step.capability, idempotencyKey: step.idempotencyKey,
          payloadHash: computeCanonicalPayloadHash(step.input),
          ...(step.actionId === undefined ? {} : { actionId: step.actionId }),
          ...(step.expectedRevision === undefined ? {} : { expectedRevision: step.expectedRevision }),
          ...(step.stepRevision === undefined ? {} : { stepRevision: step.stepRevision }),
          ...(step.planRevision === undefined ? {} : { planRevision: step.planRevision }),
          ...(step.planVersion === undefined ? {} : { planVersion: step.planVersion }),
        };
        references.set(step.stepId, structuredClone(reference));
        let existing: OriginalCommitOperationObservation<Output>;
        try { existing = await readOriginal(reference, params.signal, params.transaction); }
        catch (error) {
          hadFailure = true;
          haltedReason = knownFailureCode(error) ?? 'AI_RECONCILE_UNAVAILABLE';
          records.push(Object.freeze({ stepId: step.stepId, idempotencyKey: step.idempotencyKey,
            status: 'rejected' as const, code: haltedReason, reason: '原操作当前状态无法核实，未派发新动作' }));
          continue;
        }
        if (existing.status === 'committed') {
          records.push(Object.freeze({ stepId: step.stepId, idempotencyKey: step.idempotencyKey,
            status: 'committed' as const, reconcileRead: existing.reconcileRead, output: existing.output, reusedExistingReceipt: true }));
          committedReceipts.push(Object.freeze({ stepId: step.stepId, idempotencyKey: step.idempotencyKey, output: existing.output }));
          continue;
        }
        if (existing.status === 'AI_RESULT_UNKNOWN') {
          hadUnknown = true;
          haltedReason = 'AI_UNKNOWN_RECONCILE_REQUIRED';
          records.push(Object.freeze({ stepId: step.stepId, idempotencyKey: step.idempotencyKey,
            status: 'AI_RESULT_UNKNOWN' as const, reconcileRead: existing.reconcileRead,
            reason: '业务 Core 原收据状态未决，禁止重复派发' }));
          unknownKeys.push(Object.freeze({ stepId: step.stepId, idempotencyKey: step.idempotencyKey, reconcileRead: existing.reconcileRead }));
          continue;
        }

        let executionEntered = false;
        try {
          // Only new dispatch is gated by current takeover and business freshness.
          const initialFence = params.transaction && ports.fenceInTransaction
            ? ports.fenceInTransaction(params.transaction) : ports.fence;
          const fenceCheck = await initialFence.assertDispatchAllowed({
            tenantId: params.tenantId,
            taskId: params.taskId,
            expectedFencingToken: params.expectedFencingToken,
          });
          if (!fenceCheck.allowed) {
            haltedByFence = true;
            haltedReason = `fence_blocked:${fenceCheck.code}`;
            records.push(Object.freeze({
              stepId: step.stepId,
              idempotencyKey: step.idempotencyKey,
              status: 'rejected' as const,
              code: fenceCheck.code,
              reason: '当前控制状态禁止新步骤派发；已在途操作可继续按原键核对',
            }));
            continue;
          }

          // 1b. 核对 GUI 人工修改导致的业务对象新鲜度（若有绑定证据快照）
          if (step.evidenceSnapshots && step.evidenceSnapshots.length > 0) {
            const freshness = await initialFence.assertEvidenceFreshForCommit({
              tenantId: params.tenantId,
              taskId: params.taskId,
              evidenceSnapshots: step.evidenceSnapshots,
            });
            if (!freshness.fresh) {
              haltedByFence = true;
              haltedReason = freshness.code;
              records.push(Object.freeze({
                stepId: step.stepId,
                idempotencyKey: step.idempotencyKey,
                status: 'rejected' as const,
                code: freshness.code,
                reason: '旧批准与计划依据已失效，禁止执行提交',
              }));
              continue;
            }
          }

          // 3. 经重型提交铁笼派发（审批、检查点、payloadHash、二次复权、事务边界）
          const { stepRevision, planRevision, planVersion, expectedRevision, actionId } = step;
          if (typeof actionId !== 'string' || !actionId.trim() || actionId.length > 191
            || stepRevision === undefined || planRevision === undefined || typeof expectedRevision !== 'string'
            || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(expectedRevision)
            || [stepRevision, planRevision].some(value => !Number.isSafeInteger(value) || value < 1)
            || !isAiTaskPlanVersion(planVersion) || planVersion.taskId !== params.taskId
            || planVersion.runId !== params.runId || planVersion.planRevision !== planRevision)
            throw new CapabilityChannelError('AI_REVISION_CONFLICT', '缺少原计划、步骤或审批目标版本');
          // Route only from the saved registration, never from an absent proof.
          const delegation = existing.delegation;
          if (delegation?.approval !== 'delegated_low_risk')
            requireOriginalCommitApprovalBinding(step.approvalProof, { actionId, targetVersion: expectedRevision, payloadHash: reference.payloadHash });
          else if (step.approvalProof !== undefined)
            throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '低风险受托节点不能夹带批准消费');
          if (!params.transaction || !params.lease || params.lease.taskId !== params.taskId || params.lease.runId !== params.runId
            || typeof ports.channel.executeCommitIn !== 'function')
            throw new CapabilityChannelError('AI_ACCESS_DENIED', '正式提交须在原计量首次回调的 Native 内执行');
          if (typeof ports.fenceInTransaction !== 'function')
            throw new CapabilityChannelError('AI_ACCESS_DENIED', '原事务内的接管与业务依据读口未接入');
          const result = await ports.channel.executeCommitIn(params.transaction,
            {
              capability: step.capability,
              input: step.input,
              idempotencyKey: step.idempotencyKey,
              expectedRevision,
              commitStep: { tenantId: params.tenantId, taskId: params.taskId, runId: params.runId,
                stepId: step.stepId, actionId, stepRevision, planRevision, planVersion, lease: params.lease,
                ...(delegation && { delegation: structuredClone(delegation) }) },
              satisfiedCheckpoints: step.satisfiedCheckpoints,
              approvalProof: step.approvalProof,
              signal: params.signal,
            },
            async (tx, args) => {
              if (args.idempotencyKey !== reference.idempotencyKey
                || args.expectedRevision !== reference.expectedRevision
                || computeCanonicalPayloadHash(args.input) !== reference.payloadHash || params.signal?.aborted)
                throw new CapabilityChannelError('AI_REVISION_CONFLICT', '提交事务中的原操作载荷已变化');
              // The original operation authority locks and rechecks its own
              // Step/lease/key here; a prior read is never an execution grant.
              const assertCommitTime = await ports.originalOperations.assertDispatchableIn(tx, structuredClone(reference), structuredClone(existing),
                params.signal, structuredClone(step.satisfiedCheckpoints), structuredClone(step.approvalProof), structuredClone(args.principal),
                structuredClone(args.currentDelegation));
              if (typeof assertCommitTime !== 'function')
                throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少原提交时限的末次核验');
              const transactionFence = ports.fenceInTransaction!(tx);
              if (typeof transactionFence?.assertDispatchAllowed !== 'function'
                || typeof transactionFence.assertEvidenceFreshForCommit !== 'function')
                throw new CapabilityChannelError('AI_ACCESS_DENIED', '原事务接管围栏不可用');
              const liveFence = await transactionFence.assertDispatchAllowed({
                tenantId: params.tenantId,
                taskId: params.taskId,
                expectedFencingToken: params.expectedFencingToken,
              });
              if (!liveFence.allowed) {
                throw new CapabilityChannelError('AI_ACCESS_DENIED', `执行瞬间被接管围栏阻断: ${liveFence.code}`);
              }
              if (step.evidenceSnapshots?.length) {
                const fresh = await transactionFence.assertEvidenceFreshForCommit({ tenantId: params.tenantId,
                  taskId: params.taskId, evidenceSnapshots: step.evidenceSnapshots });
                if (!fresh.fresh) throw new CapabilityChannelError('AI_REVISION_CONFLICT', '旧批准与计划依据已失效，禁止执行提交');
              }
              // The fence/evidence reads above may outlive a delegation. This
              // last read reuses its original authority, never consumes C05 again.
              await ports.originalOperations.assertPrincipalCurrent(reference, args.principal, 'transition_task', params.signal, tx);
              // 接管和批准核对都可能等待。仍在双方对象回调内，按原检查点核最后一次关联。
              await args.assertMappingCurrent?.();
              if (executionEntered || params.signal?.aborted)
                throw new CapabilityChannelError('AI_ACCESS_DENIED', '操作已派发或调用已中止，请核对原收据');
              ports.originalOperations.assertReconcileRead(reference.capability, existing.reconcileRead);
              const { principal: _principal, assertMappingCurrent: _mapping, currentDelegation: _delegation, ...businessArgs } = args;
              const businessStep = structuredClone(step);
              // Nothing asynchronous may separate this original-clock check
              // from executor entry. It neither reauthorizes nor consumes C05.
              const execute = () => {
                assertCommitTime(tx, reference);
                if (executionEntered) throw new CapabilityChannelError('AI_ACCESS_DENIED', '原操作已派发');
                executionEntered = true;
                return params.executor(tx, businessStep, businessArgs);
              };
              if (delegation?.approval !== 'original_proposal_required') return execute();
              if (!assertCommitTime.withMemberApproval)
                throw new CapabilityChannelError('AI_APPROVAL_REQUIRED', '受托办理缺少原成员批准参加者');
              return assertCommitTime.withMemberApproval(execute);
            },
          );

          executionEntered = executionEntered || result.status === 'committed' || result.status === 'AI_RESULT_UNKNOWN';
          if (result.idempotencyKey !== reference.idempotencyKey
            || requestFingerprint(result.capability) !== requestFingerprint(reference.capability)
            || requestFingerprint(result.reconcileRead) !== requestFingerprint(existing.reconcileRead))
            throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '提交回执与原派发定位不匹配');
          if (result.status === 'committed') {
            const receipt = await readOriginal(reference, params.signal, params.transaction);
            if (receipt.status !== 'committed'
              || requestFingerprint(receipt.output) !== requestFingerprint(result.output)
              || requestFingerprint(receipt.reconcileRead) !== requestFingerprint(result.reconcileRead))
              throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '提交返回值尚未与原收据核同');
            records.push(Object.freeze({
              stepId: step.stepId,
              idempotencyKey: step.idempotencyKey,
              status: 'committed' as const,
              reconcileRead: result.reconcileRead,
              output: receipt.output,
              reusedExistingReceipt: false,
            }));
            committedReceipts.push(Object.freeze({
              stepId: step.stepId,
              idempotencyKey: step.idempotencyKey,
              output: receipt.output,
            }));
          } else {
            hadUnknown = true;
            haltedReason = 'AI_RESULT_UNKNOWN';
            records.push(Object.freeze({
              stepId: step.stepId,
              idempotencyKey: step.idempotencyKey,
              status: 'AI_RESULT_UNKNOWN' as const,
              reconcileRead: result.reconcileRead,
              reason: '原执行已进入但结果未能核实，须按原操作读取收据',
            }));
            unknownKeys.push(Object.freeze({
              stepId: step.stepId,
              idempotencyKey: step.idempotencyKey,
              reconcileRead: result.reconcileRead,
            }));
          }
        } catch (error) {
          if (executionEntered) {
            // Once the original executor was entered, an exception or malformed
            // receipt cannot prove rollback. Only its original receipt can.
            hadUnknown = true;
            haltedReason = 'AI_RESULT_UNKNOWN';
            records.push(Object.freeze({ stepId: step.stepId, idempotencyKey: step.idempotencyKey,
              status: 'AI_RESULT_UNKNOWN' as const, reconcileRead: existing.reconcileRead,
              reason: '原执行已进入但结果未能核实，须按原操作读取收据' }));
            unknownKeys.push(Object.freeze({ stepId: step.stepId, idempotencyKey: step.idempotencyKey,
              reconcileRead: existing.reconcileRead }));
            continue;
          }
          hadFailure = true;
          const code = knownFailureCode(error) ?? 'AI_COMMIT_FAILED';
          const reason = '原操作当前状态无法核实，未派发新动作';
          haltedReason = code;
          records.push(Object.freeze({
            stepId: step.stepId,
            idempotencyKey: step.idempotencyKey,
            status: 'rejected' as const,
            code,
            reason,
          }));
        }
      }

      if (params.steps.length > 1) {
        // Later work can revoke an earlier receipt's read/representation rights.
        // Only reread original keys here: never dispatch or consume approval again.
        const candidates: { index: number; reference: OriginalCommitOperationReference; principal: RuntimePrincipalSnapshot }[] = [];
        const withhold = (index: number, code: string) => {
          const record = records[index];
          records[index] = Object.freeze({ stepId: record.stepId, idempotencyKey: record.idempotencyKey,
            status: 'rejected' as const, code,
            reason: '原操作已有成功收据，但交付时当前读权或原收据无法核实；只可按原键核回，不得据此重发' });
          hadFailure = true;
        };
        for (let index = 0; index < records.length; index++) {
          const record = records[index];
          if (record.status !== 'committed') continue;
          const reference = references.get(record.stepId)!;
          try {
            const { observation, principal } = await readOriginalWithPrincipal(reference, params.signal, params.transaction);
            if (observation.status !== 'committed') {
              hadUnknown = true;
              records[index] = Object.freeze({ stepId: record.stepId, idempotencyKey: record.idempotencyKey,
                status: 'AI_RESULT_UNKNOWN' as const, reconcileRead: record.reconcileRead,
                reason: '交付时原收据未能核实，只可按原键继续核回' });
              unknownKeys.push(Object.freeze({ stepId: record.stepId, idempotencyKey: record.idempotencyKey, reconcileRead: record.reconcileRead }));
            } else if (requestFingerprint(observation.output) !== requestFingerprint(record.output)
              || requestFingerprint(observation.reconcileRead) !== requestFingerprint(record.reconcileRead)) {
              withhold(index, 'AI_REVISION_CONFLICT');
            } else {
              candidates.push({ index, reference, principal });
            }
          } catch (error) {
            withhold(index, knownFailureCode(error) ?? 'AI_RECONCILE_UNAVAILABLE');
          }
        }
        if (candidates.length) {
          try {
            if (typeof ports.channel.readReconcileReadAuthority !== 'function')
              throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '缺少整批结果交付的当前读取投影');
            const authority = await ports.channel.readReconcileReadAuthority(candidates.map(item => item.reference.capability), params.signal, params.transaction);
            const readable = new Set(authority.readableCapabilities.map(item => requestFingerprint(item)));
            const identity = (principal: RuntimePrincipalSnapshot) => requestFingerprint({ tenantId: principal.tenantId,
              userId: principal.userId, workspaceId: principal.workspaceId ?? null,
              executionIdentity: principal.executionIdentity ?? null, businessScope: principal.businessScope ?? null });
            const retained = candidates.filter(item => {
              if (readable.has(requestFingerprint(item.reference.capability)) && identity(item.principal) === identity(authority.principal)) return true;
              withhold(item.index, 'AI_ACCESS_DENIED'); return false;
            });
            // Every reference belongs to these same Task/scope and the same
            // represented identity. Recheck their common relationship once,
            // after all asynchronous receipt and channel reads have finished.
            if (retained.length) await ports.originalOperations.assertPrincipalCurrent(retained[0].reference,
              authority.principal, 'read_step_terminal', params.signal, params.transaction);
            for (const item of retained) {
              const record = records[item.index];
              if (record.status !== 'committed') continue;
              try { ports.originalOperations.assertReconcileRead(item.reference.capability,
                record.reconcileRead); }
              catch { withhold(item.index, 'AI_RECONCILE_UNAVAILABLE'); }
            }
          } catch (error) {
            for (const item of candidates) if (records[item.index].status === 'committed')
              withhold(item.index, knownFailureCode(error) ?? 'AI_RECONCILE_UNAVAILABLE');
          }
        }
        committedReceipts.length = 0;
        for (const record of records) if (record.status === 'committed')
          committedReceipts.push(Object.freeze({ stepId: record.stepId, idempotencyKey: record.idempotencyKey, output: record.output }));
      }

      const outcome: BatchCommitDispatchReport<Output>['outcome'] =
        hadUnknown
          ? 'partial_with_unknown'
          : haltedByFence
            ? 'halted_by_fence'
            : hadFailure
              ? committedReceipts.length > 0
                ? 'partial_with_failure'
                : 'rejected'
              : 'all_committed';

      return Object.freeze({
        taskId: params.taskId,
        fencingToken: params.expectedFencingToken,
        outcome,
        steps: Object.freeze(records),
        committedReceipts: Object.freeze(committedReceipts),
        unknownKeysRequiringReconcile: Object.freeze(unknownKeys),
      });
    },
  });
}

// ---------------------------------------------------------------------------
// AGW-05.5：三轴交付核验与有依据交付说明生成
// ---------------------------------------------------------------------------

export type DeliveryCriterionKind =
  | 'analysis_artifact'
  | 'saved_draft'
  | 'todo_created'
  | 'business_commit'
  | 'external_terminal';

export type DeclaredDeliveryCriterion = Readonly<{
  criterionId: string;
  title: string;
  requiredKind: DeliveryCriterionKind;
  /** Original source did not release a proof. No artificial evidenceRef. */
  unverified?: Exclude<AiGoalCriterionVerificationDraft['state'], 'verified'>;
}>;

export type ObservedDeliveryEvidence = Readonly<{
  criterionId: string;
  evidenceKind: DeliveryCriterionKind;
  evidenceRef: string;
  verificationState: 'verified' | 'unknown' | 'failed';
  summary: string;
}>;

export type LedgerSettlementEvidence = Readonly<{
  /** Gateway 财务单账（模型调用/额度），与任务步数/时长完全分账。 */
  gatewayFinancialStatus: 'settled' | 'not_applicable_zero_calls' | 'pending_unknown' | 'unsettled' | 'unavailable';
  gatewayLedgerRef?: string;
  /** Runner 任务累计资源账（steps/calls/ms/bytes），缺失绝不视作零消耗。 */
  taskResourceStatus: 'recorded' | 'missing' | 'reserved' | 'pending_unknown';
  taskResourceSummary?: Readonly<{
    steps: number;
    calls: number;
    totalMs: number;
    outputBytes: number;
  }>;
}>;

export type CriterionVerificationItem = Readonly<{
  criterionId: string;
  title: string;
  requiredKind: DeliveryCriterionKind;
  status: 'satisfied' | 'pending_verification' | 'unsatisfied_kind_mismatch' | 'unsatisfied_missing' | 'failed';
  evidenceRef?: string;
  explanation: string;
}>;

export type ThreeAxisDeliveryVerificationReport = Readonly<{
  overallStatus: 'delivered_verified' | 'partially_delivered_pending_verification' | 'incomplete';
  axes: Readonly<{
    goalCriteria: Readonly<{
      satisfiedCount: number;
      totalCount: number;
      allSatisfied: boolean;
      items: readonly CriterionVerificationItem[];
    }>;
    businessCompletion: Readonly<{
      status: 'complete' | 'partial' | 'pending_unknown' | 'not_applicable';
      verifiedBusinessReceiptRefs: readonly string[];
    }>;
    ledgerSettlement: Readonly<{
      status: 'settled' | 'pending_unknown' | 'unsettled';
      gatewayFinancialStatus: LedgerSettlementEvidence['gatewayFinancialStatus'];
      taskResourceStatus: LedgerSettlementEvidence['taskResourceStatus'];
      gatewayLedgerRef?: string;
    }>;
  }>;
  unresolvedUnknownOperationKeys: readonly string[];
  pendingReasons: readonly string[];
  groundedDeliveryLines: readonly string[];
}>;

/** 三轴交付核验（AGW-05.5）：
 * 1. 每项完成条件必须匹配准确证据类型（例如 todo_created/saved_draft 绝不能冒充 business_commit 或 external_terminal）；
 * 2. 业务收据完成与 Gateway 财务账 + Task 资源账分别独立核验；
 * 3. 只要存在任一未核条件、unknown 操作或未结清账项，绝不宣称全部完成。 */
export function evaluateThreeAxisDeliveryVerification(input: {
  criteria: readonly DeclaredDeliveryCriterion[];
  evidences: readonly ObservedDeliveryEvidence[];
  ledger: LedgerSettlementEvidence;
  unresolvedUnknownOperationKeys?: readonly string[];
  /** Outstanding original Task or accounting checks can only withhold completion. */
  pendingChecks?: readonly string[];
}): ThreeAxisDeliveryVerificationReport {
  const items: CriterionVerificationItem[] = [];
  const pendingReasons: string[] = [...input.pendingChecks ?? []];
  const groundedLines: string[] = [];
  const verifiedBusinessReceiptRefs: string[] = [];

  // A condition has one original source. Neither ordering nor a later success
  // may cover a conflicting, stale or unresolved observation.
  const present = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
  const declared = new Set<string>(), ambiguous = new Set<string>();
  for (const { criterionId, title, requiredKind } of input.criteria) {
    if (!present(criterionId) || !present(title) || declared.has(criterionId)
      || !['analysis_artifact', 'saved_draft', 'todo_created', 'business_commit', 'external_terminal'].includes(requiredKind))
      ambiguous.add(criterionId);
    declared.add(criterionId);
  }
  const evidenceByCriterion = new Map<string, ObservedDeliveryEvidence>();
  for (const ev of input.evidences) {
    if (!declared.has(ev.criterionId)) { pendingReasons.push('存在无法绑定原条件的证据'); continue; }
    if (evidenceByCriterion.has(ev.criterionId) || !present(ev.evidenceRef)
      || !['verified', 'unknown', 'failed'].includes(ev.verificationState)) ambiguous.add(ev.criterionId);
    evidenceByCriterion.set(ev.criterionId, ev);
  }
  if (!declared.size) pendingReasons.push('原目标尚无可核验的完成条件');

  let businessTotal = 0;
  let businessSatisfied = 0;
  let businessUnknown = 0;

  for (const criterion of input.criteria) {
    const isBusinessAxis = criterion.requiredKind === 'business_commit' || criterion.requiredKind === 'external_terminal';
    if (isBusinessAxis) businessTotal += 1;

    const ev = evidenceByCriterion.get(criterion.criterionId);
    if (ambiguous.has(criterion.criterionId)) {
      if (isBusinessAxis) businessUnknown += 1;
      const explanation = '原条件或对应证据不唯一、缺少定位或状态无法核实，请核对原记录。';
      items.push(Object.freeze({ criterionId: criterion.criterionId, title: criterion.title,
        requiredKind: criterion.requiredKind, status: 'pending_verification', explanation }));
      pendingReasons.push('条件 ' + criterion.criterionId + '：' + explanation);
      continue;
    }
    if (criterion.unverified) {
      const state = criterion.unverified;
      if (isBusinessAxis && state === 'unknown') businessUnknown += 1;
      const reason = { failed: '原操作失败', unknown: '结果未知，需核对原收据', stale: '原证据已失效',
        pending: '等待原结果', unavailable: '缺少可核实的原证据' }[state];
      const explanation = '「' + criterion.title + '」' + reason + '。';
      items.push(Object.freeze({ criterionId: criterion.criterionId, title: criterion.title, requiredKind: criterion.requiredKind,
        status: state === 'failed' ? 'failed' : state === 'unavailable' ? 'unsatisfied_missing' : 'pending_verification', explanation }));
      pendingReasons.push(explanation);
      continue;
    }
    if (!ev) {
      items.push(Object.freeze({
        criterionId: criterion.criterionId,
        title: criterion.title,
        requiredKind: criterion.requiredKind,
        status: 'unsatisfied_missing' as const,
        explanation: `缺少「${criterion.title}」的对应实证来源（需要 ${criterion.requiredKind}）。`,
      }));
      pendingReasons.push(`条件 ${criterion.criterionId} 缺失实证来源`);
      continue;
    }

    if (ev.verificationState === 'unknown') {
      if (isBusinessAxis) businessUnknown += 1;
      items.push(Object.freeze({
        criterionId: criterion.criterionId,
        title: criterion.title,
        requiredKind: criterion.requiredKind,
        status: 'pending_verification' as const,
        evidenceRef: ev.evidenceRef,
        explanation: `「${criterion.title}」当前状态未知（来源 ${ev.evidenceRef}），需先核对原收据。`,
      }));
      pendingReasons.push(`条件 ${criterion.criterionId} 待核对 (${ev.evidenceRef})`);
      continue;
    }

    if (ev.verificationState === 'failed') {
      items.push(Object.freeze({
        criterionId: criterion.criterionId,
        title: criterion.title,
        requiredKind: criterion.requiredKind,
        status: 'failed' as const,
        evidenceRef: ev.evidenceRef,
        explanation: `「${criterion.title}」核验失败（来源 ${ev.evidenceRef}）：${ev.summary}`,
      }));
      pendingReasons.push(`条件 ${criterion.criterionId} 核验失败`);
      continue;
    }

    // 严格防止「创建待办 / 保存草稿 / 分析文本」冒充「正式业务提交 / 外部终态」
    if (ev.evidenceKind !== criterion.requiredKind) {
      items.push(Object.freeze({
        criterionId: criterion.criterionId,
        title: criterion.title,
        requiredKind: criterion.requiredKind,
        status: 'unsatisfied_kind_mismatch' as const,
        evidenceRef: ev.evidenceRef,
        explanation: `「${criterion.title}」要求 ${criterion.requiredKind}，但观察到的仅是 ${ev.evidenceKind}（来源 ${ev.evidenceRef}），不能认定为已完成。`,
      }));
      pendingReasons.push(`条件 ${criterion.criterionId} 证据类型不匹配 (${ev.evidenceKind} != ${criterion.requiredKind})`);
      continue;
    }

    if (isBusinessAxis) {
      businessSatisfied += 1;
      verifiedBusinessReceiptRefs.push(ev.evidenceRef);
    }
    items.push(Object.freeze({
      criterionId: criterion.criterionId,
      title: criterion.title,
      requiredKind: criterion.requiredKind,
      status: 'satisfied' as const,
      evidenceRef: ev.evidenceRef,
      explanation: `「${criterion.title}」已核实（${ev.evidenceKind} · 来源 ${ev.evidenceRef}）：${ev.summary}`,
    }));
    groundedLines.push(`[已核实] ${criterion.title}：${ev.summary}（来源：${ev.evidenceRef}）`);
  }

  const satisfiedCount = items.filter(item => item.status === 'satisfied').length;
  const allCriteriaSatisfied = input.criteria.length > 0 && satisfiedCount === input.criteria.length;

  const businessStatus: ThreeAxisDeliveryVerificationReport['axes']['businessCompletion']['status'] =
    businessTotal === 0
      ? 'not_applicable'
      : businessUnknown > 0
        ? 'pending_unknown'
        : businessSatisfied === businessTotal
          ? 'complete'
          : 'partial';

  const keys = input.unresolvedUnknownOperationKeys ?? [];
  if (!keys.every(present)) pendingReasons.push('未决操作缺少原键，需核对原记录');
  const unknownOps = Object.freeze([...new Set(keys.filter(present))]);
  if (unknownOps.length > 0) {
    pendingReasons.push(`仍有 ${unknownOps.length} 笔在途未知操作待对账 (${unknownOps.join(', ')})`);
  }

  const { gatewayFinancialStatus: gateway, gatewayLedgerRef, taskResourceStatus: task, taskResourceSummary: res } = input.ledger;
  const taskResourceOk = task === 'recorded' && res && [res.steps, res.calls, res.totalMs, res.outputBytes]
    .every(value => Number.isSafeInteger(value) && value >= 0);
  // The Runner counts attempts, not financial units. A positive count rules
  // out zero calls, but cannot by itself establish any amount or settlement.
  const gatewayOk = present(gatewayLedgerRef) && (gateway === 'settled'
    || gateway === 'not_applicable_zero_calls' && res?.calls === 0);
  const ledgerStatus = gatewayOk && taskResourceOk ? 'settled'
    : gateway === 'pending_unknown' || task === 'pending_unknown' ? 'pending_unknown' : 'unsettled';
  if (ledgerStatus === 'settled' && res) {
    const financial = gateway === 'settled' ? '财务账凭证 ' + gatewayLedgerRef : '原账确认无模型调用';
    groundedLines.push('[已结清] ' + financial + '，任务资源 ' + res.steps + ' 步 / ' + res.calls + ' 次调用 / ' + res.totalMs + 'ms');
  }
  if (!gatewayOk) pendingReasons.push(gateway === 'pending_unknown' ? 'Gateway 财务账仍有未知预占未结清'
    : gateway === 'unsettled' ? 'Gateway 财务账尚未结清' : 'Gateway 原账凭证缺失或与调用记录不符');
  if (!taskResourceOk) pendingReasons.push(task === 'reserved' || task === 'pending_unknown'
    ? '任务资源仍有预占或待核用量' : '任务累计资源账缺失或无效，不能视作零消耗');

  let overallStatus: ThreeAxisDeliveryVerificationReport['overallStatus'];
  if (
    allCriteriaSatisfied
    && (businessStatus === 'complete' || businessStatus === 'not_applicable')
    && ledgerStatus === 'settled'
    && pendingReasons.length === 0
  ) {
    overallStatus = 'delivered_verified';
  } else if (
    satisfiedCount > 0
    || businessUnknown > 0
    || ledgerStatus === 'pending_unknown'
    || unknownOps.length > 0
  ) {
    overallStatus = 'partially_delivered_pending_verification';
  } else {
    overallStatus = 'incomplete';
  }

  return Object.freeze({
    overallStatus,
    axes: Object.freeze({
      goalCriteria: Object.freeze({
        satisfiedCount,
        totalCount: input.criteria.length,
        allSatisfied: allCriteriaSatisfied,
        items: Object.freeze(items),
      }),
      businessCompletion: Object.freeze({
        status: businessStatus,
        verifiedBusinessReceiptRefs: Object.freeze(verifiedBusinessReceiptRefs),
      }),
      ledgerSettlement: Object.freeze({
        status: ledgerStatus,
        gatewayFinancialStatus: !gatewayOk && (gateway === 'settled' || gateway === 'not_applicable_zero_calls')
          ? 'unavailable' : gateway,
        taskResourceStatus: task === 'recorded' && !taskResourceOk ? 'missing' : task,
        gatewayLedgerRef: present(gatewayLedgerRef) ? gatewayLedgerRef : undefined,
      }),
    }),
    unresolvedUnknownOperationKeys: unknownOps,
    pendingReasons: Object.freeze(pendingReasons),
    groundedDeliveryLines: Object.freeze(groundedLines),
  });
}

export {
  createPrismaOriginalCommitOperationSource,
  type CommitOperationPrismaReader,
  type CoreOriginalCommitReceiptObservation,
  type CoreOriginalCommitReceiptPort,
  type PrismaOriginalCommitOperationPorts,
} from './prisma-commit-operation-authority';
