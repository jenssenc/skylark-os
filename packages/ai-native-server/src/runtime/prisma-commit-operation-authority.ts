/** Prisma-backed original commit operation authority (AGW-04.2 / AGW-05.4).
 *
 * Responsibilities:
 * - Uses the existing Task/Run/Step, C05 decision, version and consumption
 *   rows alongside the business Core's original receipt. Keeps no second ledger.
 * - Reconciles committed receipts from the business Core authority before any
 *   new dispatch so duplicate writes/charges cannot re-run.
 * - Latches `AI_RESULT_UNKNOWN` whenever a Step or approval consumption has
 *   ambiguous durable effects (`UNKNOWN` or `POSSIBLE`) and the Core
 *   cannot prove non-execution.
 * - Re-verifies Task runnable state, Run lease & fencing token, Step identity,
 *   revision CAS, and Core non-commitment inside the caller's `Prisma.TransactionClient`.
 *
 * Non-responsibilities:
 * - Never executes business logic, never synthesizes receipts, and never turns
 *   a missing row, timeout, or expired lease into `dispatchable`. */
import { assertCollaborationWriteOn, installedCollaborationScene, originalCollaborationActionOn,
  type AiCollaborationActionAuthority } from './collaboration-action';
import type { RuntimeCapabilityDescriptor, RuntimePresetDescriptor } from './capability-execution-channel';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { AiTaskRunnerLease } from '@rental-os/platform-server/ai-runtime';
import type { AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { isAiTaskPlanVersion, type AiGoalSpecDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { isAiOriginalCommitNode } from '@rental-os/platform-contracts/ai-goal-verification';
import type { DelegationMandateService } from '../delegation/delegation-mandate.service';
import { readDelegationWakeupOn } from '../delegation/prisma-delegation-mandate.store';
import { prismaRuntime } from '@rental-os/platform-server/prisma-runtime';
import { isStrictAiTaskTransactionBoundary, withRequiredHeldAiTaskTransaction, type AiTaskTransactionBoundary } from '../task-transactions';
import { CapabilityChannelError, requireOriginalCommitApprovalBinding, isOriginalCommitCallbackConsumed, type OriginalCommitApprovalBinding,
  type CommitDelegation, type CurrentCommitDelegation,
  type OriginalReceiptObservation, type RuntimeCapabilityRef, type RuntimePrincipalSnapshot } from './capability-execution-channel';
import type {
  OriginalCommitOperationObservation,
  OriginalCommitOperationReference,
  OriginalCommitOperationSource,
} from './goal-delivery-coordinator';
import { aiTaskAccessFromContext } from './task-owner-access';
import { aiTaskCreationEvidenceSelect, aiTaskOriginalCreationFingerprint } from './task-creation-persistence.repository';
import { bindDelegatedApproval } from './approval-consumption-persistence.repository';
import { aiStepActionId } from './task-step-registration.repository';
import { AiTaskExecutionBudgetError } from './task-execution-budget.ports';
import { aiTaskRunPlanSchema, type TaskRunPlanRepository } from './runner/task-run-plan.repository';
import { readCurrentAiTaskFirstEffectIn } from '../task-measured-effects';

export type CommitOperationPrismaReader = Pick<
  Prisma.TransactionClient,
  'aiTask' | 'aiRun' | 'aiStep' | 'aiApprovalConsumption'
>;

export type CoreOriginalCommitReceiptObservation<Output> = OriginalReceiptObservation<Output>;

/** Port supplied by the owning business Core (e.g., Rental Core idempotency /
 * order / quote receipt reader). Uses the Core's own ledger and transaction. */
export interface CoreOriginalCommitReceiptPort<Output> {
  resolveReconcileRead(capability: RuntimeCapabilityRef): RuntimeCapabilityRef | null;
  /** Current original-result ACL and exact original operation binding only;
   * the Core verifies its original key/input/target and object/field read ACL
   * through delivery. No current approval, enabled write or live lease required. */
  readOriginalReceipt(
    reference: OriginalCommitOperationReference,
    signal?: AbortSignal,
  ): Promise<CoreOriginalCommitReceiptObservation<Output>>;
  /** Read the same original Core receipt before the measured Native commits. */
  readOriginalReceiptIn?(tx: Prisma.TransactionClient, reference: OriginalCommitOperationReference,
    signal?: AbortSignal): Promise<CoreOriginalCommitReceiptObservation<Output>>;
  /** Lock the original Core operation and verify its registered action, input
   * hash, approved target revision and business key on this same Native. An
   * absent receipt alone is never permission to execute. Reuse the original
   * C05 attachEffect/authorizeOn participant for the supplied approval binding. */
  assertNotCommittedInTransaction(
    tx: Prisma.TransactionClient,
    reference: OriginalCommitOperationReference,
    signal?: AbortSignal,
    approval?: OriginalCommitApprovalBinding,
    delegated?: CurrentCommitDelegation,
  ): Promise<void>;
}

export interface PrismaOriginalCommitOperationPorts<Output> {
  readonly db: CommitOperationPrismaReader & Partial<Pick<PrismaClient, '$transaction'>>;
  readonly resolveExecutionContext: (
    taskId: string,
    operation: 'read_step_terminal' | 'transition_task',
    tx?: Prisma.TransactionClient,
  ) => Promise<AiExecutionContext>;
  /** Original read-only server authority for a member representing a different
   * actor/kind. Recheck the actual relationship/policy for this exact operation
   * and Native; IDs, the supplied projection and a stored mandate alone are no
   * proof. Absence denies that mapping, without borrowing write authority for reads. */
  readonly assertPrincipalRelationship?: (context: AiExecutionContext, principal: RuntimePrincipalSnapshot,
    operation: 'read_step_terminal' | 'transition_task', tx?: Prisma.TransactionClient, signal?: AbortSignal) => Promise<void>;
  readonly coreReceipts: CoreOriginalCommitReceiptPort<Output>;
  /** Optional original member-only receipt path, even after the worker expires.
   * The host must first enforce current task/body access and recover the exact
   * event from the original operation. Metadata access alone is insufficient. */
  readonly delegatedReceipts?: {
    mandates: Pick<DelegationMandateService<Prisma.TransactionClient>, 'authorizeMandateReceiptReadIn'>;
    resolveOriginalIn(tx: Prisma.TransactionClient, reference: OriginalCommitOperationReference,
      context: AiExecutionContext): Promise<Readonly<{ mandateId: string; eventKey: string }>>;
  };
  /** Optional held read participant. Receipt reads need no currentRun lease. */
  readonly readTransactions?: AiTaskTransactionBoundary<Prisma.TransactionClient>;
  /** Supplied by the original Runner for new work only. Existing receipts
   * remain readable without an active lease or an enabled plan. */
  readonly currentRun?: Readonly<{
    lease: AiTaskRunnerLease;
    collaboration?: { actions: AiCollaborationActionAuthority; descriptor: RuntimeCapabilityDescriptor; preset: RuntimePresetDescriptor };
    /** Original Native-aware repository over the same selected database. */
    plans: Pick<TaskRunPlanRepository, 'resolveVersion'>;
    transactions: AiTaskTransactionBoundary<Prisma.TransactionClient>;
  }>;
  readonly clock?: () => Date;
}

function isTransactionClient(candidate: object): candidate is Prisma.TransactionClient {
  return Boolean(
    candidate &&
      typeof candidate === 'object' &&
      !('$transaction' in candidate) &&
      typeof (candidate as Prisma.TransactionClient).$queryRaw === 'function' &&
      typeof (candidate as Partial<CommitOperationPrismaReader>).aiTask?.findFirst === 'function' &&
      typeof (candidate as Partial<CommitOperationPrismaReader>).aiRun?.findFirst === 'function' &&
      typeof (candidate as Partial<CommitOperationPrismaReader>).aiStep?.findFirst === 'function' &&
      typeof (candidate as Partial<CommitOperationPrismaReader>).aiApprovalConsumption?.findFirst === 'function',
  );
}

function contextIdentity({ requestId: _req, authorizedAt: _at, ...rest }: AiExecutionContext): string {
  return requestFingerprint(rest);
}

function includesTarget(goal: AiGoalSpecDraft, coreId: string, target: { resourceType: string; resourceId: string }) {
  return goal.frozenScope.objects.some(object => object.coreId === coreId && object.resourceType === target.resourceType
    && object.resourceId === target.resourceId);
}

export function createPrismaOriginalCommitOperationSource<Output>(
  ports: PrismaOriginalCommitOperationPorts<Output>,
): OriginalCommitOperationSource<Output> {
  if (
    !ports?.db ||
    typeof ports.db.aiTask?.findFirst !== 'function' ||
    typeof ports.db.aiRun?.findFirst !== 'function' ||
    typeof ports.db.aiStep?.findFirst !== 'function' ||
    typeof ports.db.aiApprovalConsumption?.findFirst !== 'function' ||
    typeof ports.resolveExecutionContext !== 'function' ||
    typeof ports.coreReceipts?.resolveReconcileRead !== 'function' ||
    typeof ports.coreReceipts?.readOriginalReceipt !== 'function' ||
    typeof ports.coreReceipts?.assertNotCommittedInTransaction !== 'function'
  ) {
    throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原操作 Prisma 仓储或 Core 收据读口未完整装配');
  }

  const now = () => ports.clock?.() ?? new Date();
  const currentRun = ports.currentRun && {
    collaboration: ports.currentRun.collaboration,
    lease: structuredClone(ports.currentRun.lease), plans: ports.currentRun.plans, transactions: ports.currentRun.transactions,
  };

  const requireReconcileCapability = (capability: RuntimeCapabilityRef, expected?: RuntimeCapabilityRef): RuntimeCapabilityRef => {
    const reconcile = ports.coreReceipts.resolveReconcileRead(capability);
    if (!reconcile || !reconcile.id?.trim() || !reconcile.version?.trim()) {
      throw new CapabilityChannelError(
        'AI_RECONCILE_UNAVAILABLE',
        `写能力 ${capability.id}@${capability.version} 未登记原收据回查能力`,
      );
    }
    const current = Object.freeze({ id: reconcile.id, version: reconcile.version });
    if (expected !== undefined && requestFingerprint(current) !== requestFingerprint(expected))
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', 'Core 原收据读口与登记版本不一致');
    return current;
  };
  const assertReconcileRead = (capability: RuntimeCapabilityRef, expected: RuntimeCapabilityRef) => {
    requireReconcileCapability(capability, expected);
  };

  const resolvePrincipal = async (reference: OriginalCommitOperationReference,
    mode: 'read_step_terminal' | 'transition_task', tx?: Prisma.TransactionClient,
    signal?: AbortSignal, principal?: RuntimePrincipalSnapshot) => {
    if (signal?.aborted) {
      throw new CapabilityChannelError('AI_ACCESS_DENIED', '原操作核验已中止');
    }
    const context = structuredClone(await ports.resolveExecutionContext(reference.taskId, mode, tx));
    const access = aiTaskAccessFromContext(context, reference.taskId, now());
    if (!access.scope.tenantId || access.scope.tenantId !== reference.tenantId) {
      throw new CapabilityChannelError('AI_ACCESS_DENIED', '原操作租户范围与当前执行主体不一致');
    }
    // Both authorities must describe the same current represented identity.
    // Member IDs alone cannot identify a customer, purpose or delegated actor.
    if (principal !== undefined && (!principal.executionIdentity
      || principal.tenantId !== access.scope.tenantId
      || (principal.workspaceId ?? null) !== access.scope.workspaceId
      || principal.executionIdentity.audience !== context.audience
      || requestFingerprint(principal.executionIdentity.actor) !== requestFingerprint(context.actor)))
      throw new CapabilityChannelError('AI_ACCESS_DENIED', '通道当前主体、用途或范围与原任务权威不一致');
    if (principal && (context.actor.kind !== 'user' || context.actor.userId !== principal.userId)) {
      if (typeof ports.assertPrincipalRelationship !== 'function')
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少原服务端核实的当前代表关系');
      await ports.assertPrincipalRelationship(structuredClone(context), structuredClone(principal), mode, tx, signal);
    }
    if (signal?.aborted) throw new CapabilityChannelError('AI_ACCESS_DENIED', '原操作核验已中止');
    // The relationship lookup may outlive the original automation identity.
    // Recheck that same server context with this authority's current clock.
    const wall = now();
    return { context, access: aiTaskAccessFromContext(context, reference.taskId, wall), wall };
  };

  const inspectSnapshot = async (
    reader: CommitOperationPrismaReader,
    reference: OriginalCommitOperationReference,
    mode: 'read_step_terminal' | 'transition_task',
    tx?: Prisma.TransactionClient,
    signal?: AbortSignal,
    principal?: RuntimePrincipalSnapshot,
  ) => {
    if (!reference || [reference.tenantId, reference.taskId, reference.runId, reference.stepId,
      reference.idempotencyKey, reference.capability?.id, reference.capability?.version]
      .some(value => typeof value !== 'string' || !value.trim() || value.length > 191)
      || reference.actionId !== undefined && (typeof reference.actionId !== 'string' || !reference.actionId.trim() || reference.actionId.length > 191)
      || !/^[a-f0-9]{64}$/u.test(reference.payloadHash))
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原操作定位不完整');
    const { context, access, wall } = await resolvePrincipal(reference, mode, tx, signal, principal);
    const taskQuery = {
      where: access.where,
      select: {
        id: true,
        ...aiTaskCreationEvidenceSelect,
        status: true,
        revision: true,
        cancelRequestedAt: true,
      },
    } as const;
    let task = await reader.aiTask.findFirst(taskQuery);
    // Do not refresh or impersonate an expired automation identity. The
    // original owner can use a separate receipt-only authority on this Native.
    const receipts = ports.delegatedReceipts;
    const member = context.actor;
    let recovered: { mandateId: string; wakeupId: string; dispatchKey: string; scopeHash: string;
      policyRevision: number; policyHash: string; mandateRevision: number; expiresAt: number;
      target: { coreId: string; resourceType: string; resourceId: string } } | undefined;
    if (!task && mode === 'read_step_terminal' && tx && reader === tx && receipts && principal
      && member.kind === 'user' && member.userId === principal.userId
      && (context.audience === 'operator' || context.audience === 'staff')) {
      const denied = () => new CapabilityChannelError('AI_ACCESS_DENIED', '当前本人没有该原委托业务收据的独立读取权');
      const locator = await receipts.resolveOriginalIn(tx, structuredClone(reference), structuredClone(context));
      if (!locator?.mandateId || !locator.eventKey) throw denied();
      const gate = await receipts.mandates.authorizeMandateReceiptReadIn(tx, { mandateId: locator.mandateId,
        actor: { audience: context.audience, subjectId: member.userId, tenantId: reference.tenantId } });
      if (gate?.allowed !== true || gate.dispatchPermitted !== false) throw denied();
      const m = gate.mandate, scope = principal.businessScope, target = m.target;
      if (m.tenantId !== reference.tenantId || m.mandateId !== locator.mandateId || !m.policy
        || target?.tenantId !== reference.tenantId || m.scope.tenantId !== reference.tenantId
        || m.principal.userId !== member.userId || m.principal.audience !== context.audience
        || m.autonomyBoundary !== 'commit' || !target?.revision || target.revision !== reference.expectedRevision
        || target.coreId !== m.presetRef.coreId || !scope || m.scope.kind !== scope.kind
        || !m.allowedCapabilities.some(c => c.id === reference.capability.id && c.version === reference.capability.version)
        || (scope.kind === 'tenant' ? !!target.container : m.scope.kind !== 'container' || m.scope.coreId !== target.coreId
          || scope.type !== m.scope.containerType || scope.id !== m.scope.containerId
          || target.container?.type !== scope.type || target.container.id !== scope.id)) throw denied();
      const event = await readDelegationWakeupOn(tx, m, locator.eventKey);
      if (!event || event.status !== 'dispatched' || event.batchId !== undefined || !event.occurredAt
        || !(Date.parse(event.occurredAt) >= Date.parse(m.validFrom) && Date.parse(event.occurredAt) < Date.parse(m.expiresAt))) throw denied();
      const { wakeupId, dispatchKey } = event;
      task = await reader.aiTask.findFirst({ select: taskQuery.select, where: { id: reference.taskId, archivedAt: null,
        scopeKind: access.scope.kind, scope: { is: access.scope }, audience: 'AUTOMATION', ownerKind: 'AUTOMATION',
        ownerId: member.userId, policyId: m.mandateId, policyExpiresAt: new Date(m.expiresAt),
        creationKey: dispatchKey, inputRef: wakeupId } });
      if (!task || !task.policyRevision || task.policyRevision > m.revision) throw denied();
      recovered = { mandateId: m.mandateId, wakeupId, dispatchKey, scopeHash: requestFingerprint(m.scope),
        policyRevision: m.policy.revision, policyHash: m.policy.sourceHash, mandateRevision: task.policyRevision,
        expiresAt: Date.parse(m.expiresAt), target: { coreId: target.coreId, resourceType: target.objectType, resourceId: target.objectId } };
    }
    if (!task || task.id !== reference.taskId) {
      throw new CapabilityChannelError('AI_ACCESS_DENIED', '未找到当前主体有权访问的原任务');
    }
    if (mode === 'transition_task') {
      if (!tx || reader !== tx) throw new CapabilityChannelError('AI_ACCESS_DENIED', '提交核验必须使用原事务');
      // The original resource participant is already held before taking these
      // parent locks. Plan replacement, takeover and Step CAS share this order.
      await tx.$queryRaw(prismaRuntime.sql`SELECT id FROM ai_tasks WHERE "scopeId" = ${task.scopeId} AND id = ${task.id} FOR UPDATE`);
      const lockedTask = await reader.aiTask.findFirst(taskQuery);
      if (!lockedTask || lockedTask.scopeId !== task.scopeId)
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '原任务在取得提交锁时已变化');
      task = lockedTask;
      await tx.$queryRaw(prismaRuntime.sql`SELECT id FROM ai_runs WHERE "scopeId" = ${task.scopeId} AND "taskId" = ${task.id} AND id = ${reference.runId} FOR UPDATE`);
      await tx.$queryRaw(prismaRuntime.sql`SELECT id FROM ai_steps WHERE "scopeId" = ${task.scopeId} AND "taskId" = ${task.id} AND "runId" = ${reference.runId} AND id = ${reference.stepId} FOR UPDATE`);
    }

    const run = await reader.aiRun.findFirst({
      where: { scopeId: task.scopeId, taskId: task.id, id: reference.runId },
      select: {
        id: true,
        scopeId: true,
        taskId: true,
        executionPlan: { select: { scopeId: true, taskId: true, runId: true, planHash: true, payload: true } },
        status: true,
        revision: true,
        fencingToken: true,
        leaseOwnerId: true,
        leaseExpiresAt: true,
        actorKind: true,
        actorId: true,
      },
    });
    const step = await reader.aiStep.findFirst({
      where: {
        scopeId: task.scopeId,
        taskId: task.id,
        runId: reference.runId,
        id: reference.stepId,
      },
      select: {
        id: true,
        scopeId: true,
        taskId: true,
        runId: true,
        actionId: true,
        sequence: true,
        requestFingerprint: true,
        inputRef: true,
        toolCode: true,
        toolVersion: true,
        status: true,
        effect: true,
        revision: true,
        resultRef: true,
      },
    });
    if (!run || !step || run.id !== reference.runId || run.scopeId !== task.scopeId || run.taskId !== task.id
      || step.id !== reference.stepId || step.scopeId !== task.scopeId || step.taskId !== task.id || step.runId !== run.id
      || reference.actionId !== undefined && step.actionId !== reference.actionId) {
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原 Run/Step 与登记动作不匹配');
    }
    // Read the immutable original Run plan, never today's active plan or policy.
    // The stored registration owns tool/capability versions even after replanning.
    const saved = run.executionPlan;
    let registration: Readonly<{ planHash: string; capabilityBound: boolean; delegation?: CommitDelegation }> | null = null;
    if (saved) {
      const parsed = aiTaskRunPlanSchema.safeParse(saved.payload);
      if (!parsed.success || saved.scopeId !== task.scopeId || saved.taskId !== task.id || saved.runId !== run.id
        || parsed.data.taskId !== task.id || parsed.data.runId !== run.id || requestFingerprint(parsed.data) !== saved.planHash)
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原保存计划与收据登记不一致');
      const original = parsed.data, definition = original.steps[step.sequence - 1];
      if (!definition || definition.toolCode !== step.toolCode || definition.toolVersion !== step.toolVersion
        || aiStepActionId(access.scope, task.id, definition.registrationRef) !== step.actionId)
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原步骤登记的工具、版本或动作键不一致');
      const goal = original.goalPlan;
      // Explicit read locators must match the immutable published version.
      // Task/Step CAS revisions may advance after commit; historical reads do
      // not use today's waterline or active-plan authority as a new read gate.
      const version = reference.planVersion;
      if (reference.planRevision !== undefined && reference.planRevision !== goal?.graph.planRevision
        || version !== undefined && (!isAiTaskPlanVersion(version) || !goal
          || version.taskId !== original.taskId || version.runId !== original.runId
          || version.publishedTaskRevision !== original.taskRevision
          || version.planRevision !== goal.graph.planRevision
          || version.parentPlanRevision !== goal.graph.parentPlanRevision || version.parentRunId !== goal.graph.parentRunId
          || version.planHash !== saved.planHash || version.goalPlanHash !== requestFingerprint(goal)))
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '读取引用的发布版本与原保存计划不一致');
      if (goal) {
        const node = goal.graph.nodes.find(item => item.id === goal.graph.executionNodeIds[step.sequence - 1]);
        if (goal.goal.frozenScope.tenantId !== access.scope.tenantId || goal.goal.frozenScope.workspaceId !== access.scope.workspaceId
          || !node || node.binding.runId !== run.id || node.binding.registrationRef !== definition.registrationRef
          || node.tool.code !== step.toolCode || node.tool.version !== step.toolVersion || !isAiOriginalCommitNode(goal.goal, node)
          || node.capability.id !== reference.capability.id || node.capability.version !== reference.capability.version)
          throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原计划的能力版本与原提交步骤不一致');
        if (goal.goal.delegation) {
          const original = goal.goal.delegation;
          if (node.approval === 'none' || !reference.actionId || typeof reference.expectedRevision !== 'string'
            || task.ownerKind !== 'AUTOMATION' || task.audience !== 'AUTOMATION' || task.ownerId !== access.actorId
            || task.scope?.tenantId !== access.scope.tenantId || task.scope.workspaceId !== access.scope.workspaceId
            || !task.creationFingerprint || aiTaskOriginalCreationFingerprint(task) !== task.creationFingerprint
            || run.actorKind !== 'AUTOMATION' || run.actorId !== task.ownerId || task.policyId !== original.mandateId
            || task.policyRevision !== original.mandateRevision || task.creationKey !== original.dispatchKey
            || !task.policyExpiresAt || !goal.goal.deadline || Date.parse(goal.goal.deadline) > task.policyExpiresAt.getTime()
            || task.inputRef !== original.wakeupId || task.inputRevision !== original.mandateRevision || task.inputHash !== goal.goal.source.inputHash
            || (recovered ? recovered.mandateId !== original.mandateId || recovered.wakeupId !== original.wakeupId
              || recovered.dispatchKey !== original.dispatchKey || recovered.policyRevision !== original.policyRevision
              || recovered.policyHash !== original.policyHash || recovered.expiresAt !== task.policyExpiresAt.getTime()
              || recovered.target.coreId !== node.capability.coreId || !includesTarget(goal.goal, node.capability.coreId, recovered.target)
              : context.actor.kind !== 'automation' || Date.parse(context.actor.expiresAt) !== task.policyExpiresAt.getTime()))
            throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原委托步骤缺少动作或目标版本');
          registration = { planHash: saved.planHash, capabilityBound: true,
            delegation: { ...goal.goal.delegation, approval: node.approval } };
        }
      }
      registration ??= { planHash: saved.planHash, capabilityBound: goal !== undefined };
    }
    let collaboration;
    if (installedCollaborationScene(task.sceneCode)) {
      if (!tx || !registration?.capabilityBound || registration.delegation || task.ownerKind !== 'USER'
        || task.audience !== 'OPERATOR' || task.sceneVersion !== '2' || !reference.actionId)
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少原协作成员或步骤依据');
      collaboration = await originalCollaborationActionOn(tx, step, reference, 'commit');
      if (collaboration.root.templateId !== task.sceneCode || collaboration.item.ownerId !== task.ownerId)
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原协作与办理意图不符');
    }
    if (recovered && !registration?.delegation)
      throw new CapabilityChannelError('AI_ACCESS_DENIED', '原任务未登记受托办理，不能借委托核对');
    const consumption = await reader.aiApprovalConsumption.findFirst({
      where: {
        scopeId: task.scopeId,
        taskId: task.id,
        actionId: step.actionId,
      },
      select: {
        scopeId: true,
        taskId: true,
        actionId: true,
        status: true,
        actionFingerprint: true,
        businessIdempotencyKey: true,
        approvalId: true,
        proposalId: true,
        proposalRevision: true,
        resultRef: true,
      },
    });
    // AI registration identity and the Core business key have separate owners.
    // Their original approval-consumption row binds them; never equate the keys.
    if (consumption && (consumption.scopeId !== task.scopeId || consumption.taskId !== task.id || consumption.actionId !== step.actionId
      || consumption.actionFingerprint !== step.requestFingerprint
      || consumption.businessIdempotencyKey !== reference.idempotencyKey))
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原批准消费与动作或业务幂等键不匹配');

    // Mutable Task/Run/Step progress and leases do not invalidate an original
    // receipt. Identity, registration and the original approval tuple must stay
    // fixed; consumption transitions during a read require a fresh original read.
    const originalBindingHash = requestFingerprint({ context: contextIdentity(context), ...(recovered && { recovered }),
      task: { id: task.id, scopeId: task.scopeId }, run: { id: run.id, scopeId: run.scopeId, taskId: run.taskId },
      step: { id: step.id, scopeId: step.scopeId, taskId: step.taskId, runId: step.runId, sequence: step.sequence,
        actionId: step.actionId, fingerprint: step.requestFingerprint, inputRef: step.inputRef,
        toolCode: step.toolCode, toolVersion: step.toolVersion }, registration, consumption, ...(collaboration && { intent: collaboration.item }) });
    if (mode === 'read_step_terminal') {
      const latest = await resolvePrincipal(reference, mode, tx, signal, principal);
      if (contextIdentity(latest.context) !== contextIdentity(context) || latest.access.bindingKey !== access.bindingKey)
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '读取原登记期间当前读权已变化');
    }
    return { context, access, wall, task, run, step, consumption, registration, originalBindingHash, recovered, collaboration };
  };

  async function readSnapshot(reference: OriginalCommitOperationReference, signal?: AbortSignal,
    native?: Prisma.TransactionClient, expectedReconcileRead?: RuntimeCapabilityRef,
    principal?: RuntimePrincipalSnapshot): Promise<OriginalCommitOperationObservation<Output>> {
    reference = structuredClone(reference);
    principal = structuredClone(principal);
    const reconcileRead = requireReconcileCapability(reference.capability, structuredClone(expectedReconcileRead));
    const before = await inspectSnapshot(native ?? ports.db, reference, 'read_step_terminal', native, signal, principal);
    const coreObservation = structuredClone(
      native ? await ports.coreReceipts.readOriginalReceiptIn!(native, structuredClone(reference), signal)
        : await ports.coreReceipts.readOriginalReceipt(structuredClone(reference), signal),
    );
    const after = await inspectSnapshot(native ?? ports.db, reference, 'read_step_terminal', native, signal, principal);
    if (before.originalBindingHash !== after.originalBindingHash
      || requestFingerprint(requireReconcileCapability(reference.capability)) !== requestFingerprint(reconcileRead)) {
      throw new CapabilityChannelError('AI_REVISION_CONFLICT', '读取原操作期间原登记、批准消费或读取绑定已变化');
    }
    const basis = { reference: structuredClone(reference), reconcileRead, originalBindingHash: after.originalBindingHash };

    // 1. Business Core receipt is the single source of truth for committed business state.
    if (coreObservation.state === 'committed') {
      if (after.consumption?.status === 'FAILED_NO_EFFECT')
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原批准消费的无副作用结论与 Core 已提交收据冲突');
      const automatic = after.registration?.delegation?.approval === 'delegated_low_risk';
      if (after.collaboration && after.consumption?.status !== 'COMMITTED')
        return Object.freeze({ ...basis, status: 'AI_RESULT_UNKNOWN' as const, reason: '原协作批准消费未核清，只能继续核原键' });
      if (!after.registration?.capabilityBound || (automatic ? after.consumption !== null : !after.consumption
        || after.consumption.status === 'COMMITTED' && !after.consumption.resultRef))
        return Object.freeze({ ...basis, status: 'AI_RESULT_UNKNOWN' as const,
          reason: '已发现 Core 原结果，但原能力版本或批准消费绑定尚不可核实，只能继续核原键' });
      return Object.freeze({
        ...basis,
        status: 'committed' as const,
        output: coreObservation.output,
      });
    }
    if (coreObservation.state !== 'not_found' || after.recovered) {
      return Object.freeze({
        ...basis,
        status: 'AI_RESULT_UNKNOWN' as const,
        // Core diagnostics can contain object data; only a verified committed
        // receipt may release its business body through this authority.
        reason: '业务 Core 原收据状态未决，禁止重复派发',
      });
    }

    // 2. Durable step / approval consumption ambiguity latches AI_RESULT_UNKNOWN.
    const { task, run, step, consumption, wall, access } = after;
    const first = native && currentRun && reference.actionId && reference.stepRevision !== undefined
      ? await readCurrentAiTaskFirstEffectIn(native, { taskId: reference.taskId, runId: reference.runId,
        stepId: reference.stepId, stepRevision: reference.stepRevision, actionId: reference.actionId }, currentRun.lease) : null;
    const fresh = !!first && !isOriginalCommitCallbackConsumed(native!, first.markerId);
    if (
      step.status === 'UNKNOWN' ||
      step.effect === 'POSSIBLE' && !fresh ||
      step.effect === 'COMMITTED' ||
      step.status === 'SUCCEEDED' ||
      consumption !== null && consumption.status !== 'FAILED_NO_EFFECT'
    ) {
      return Object.freeze({
        ...basis,
        status: 'AI_RESULT_UNKNOWN' as const,
        reason: '原步骤或批准消费存在未核清的持久副作用标记，须按原键核对业务收据',
      });
    }

    // Clean metadata is only a preflight observation. POSSIBLE additionally
    // requires this exact live original callback; neither grants a replay.
    if (step.revision !== reference.stepRevision || !reference.planRevision) {
      throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原步骤修订已变化，禁止按旧修订派发');
    }
    const leaseValid =
      Boolean(run.leaseOwnerId) &&
      Boolean(run.leaseExpiresAt && run.leaseExpiresAt.getTime() > wall.getTime()) &&
      BigInt(run.fencingToken.toFixed(0)) > 0n &&
      run.actorKind === access.actorKind &&
      run.actorId === access.actorId;
    const stepClean =
      (step.status === 'PENDING' || step.status === 'RUNNING') &&
      (step.effect === 'NONE' || fresh && step.status === 'RUNNING' && step.effect === 'POSSIBLE') &&
      step.resultRef === null;
    const taskRunnable =
      task.status === 'RUNNING' &&
      task.cancelRequestedAt === null &&
      (run.status === 'QUEUED' || run.status === 'RUNNING');

    if (!leaseValid || !stepClean || !taskRunnable) {
      throw new CapabilityChannelError(
        'AI_ACCESS_DENIED',
        '原任务或租约当前不处于可派发状态（可能已暂停、取消、租约过期或终态）',
      );
    }

    return Object.freeze({
      ...basis,
      status: 'dispatchable' as const,
      ...(after.registration?.delegation && { delegation: after.registration.delegation }),
    });
  }

  const source: OriginalCommitOperationSource<Output> = {
    assertReconcileRead,
    async assertPrincipalCurrent(reference, principal, mode, signal, transaction) {
      reference = structuredClone(reference); principal = structuredClone(principal);
      if (!principal?.executionIdentity)
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少原服务端核实的当前身份');
      const recheck = async (native?: Prisma.TransactionClient) => {
        await resolvePrincipal(reference, mode, native, signal, principal);
      };
      if (!transaction && mode === 'read_step_terminal') return recheck();
      const transactions = mode === 'transition_task' ? currentRun?.transactions : ports.readTransactions ?? currentRun?.transactions;
      if (!transaction || !isTransactionClient(transaction) || !transactions || !isStrictAiTaskTransactionBoundary(transactions))
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '末次身份与关系核验须复用原 Native 参加者');
      return withRequiredHeldAiTaskTransaction(transactions, transaction,
        { kind: mode === 'transition_task' ? 'task' : 'task_control', taskId: reference.taskId }, () => recheck(transaction));
    },
    async read(reference, signal, transaction, expectedReconcileRead, principal) {
      if (!transaction) return readSnapshot(reference, signal, undefined, expectedReconcileRead, principal);
      const readTransactions = ports.readTransactions ?? currentRun?.transactions;
      if (!isTransactionClient(transaction) || !readTransactions || !isStrictAiTaskTransactionBoundary(readTransactions)
        || typeof ports.coreReceipts.readOriginalReceiptIn !== 'function')
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少同一原 Native 的收据读口或任务参加者');
      return withRequiredHeldAiTaskTransaction(readTransactions, transaction, { kind: 'task_control', taskId: reference.taskId },
        () => readSnapshot(reference, signal, transaction, expectedReconcileRead, principal));
    },

    async assertCurrent(reference, observation, signal, transaction, principal) {
      reference = structuredClone(reference); observation = structuredClone(observation);
      if (requestFingerprint(reference) !== requestFingerprint(observation.reference))
        throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原操作观察定位已变化');
      const current = await source.read(reference, signal, transaction, observation.reconcileRead, principal);
      if (current.originalBindingHash !== observation.originalBindingHash
        || requestFingerprint(current.reconcileRead) !== requestFingerprint(observation.reconcileRead)
        || observation.status === 'dispatchable' && current.status !== 'dispatchable'
        || observation.status === 'committed' && (current.status !== 'committed'
          || requestFingerprint(current.output) !== requestFingerprint(observation.output)))
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原操作或当前原收据已变化');
    },

    async assertDispatchableIn(tx, reference, observation, signal, checkpoints = [], approvalProof, principal, currentDelegation) {
      reference = structuredClone(reference); observation = structuredClone(observation);
      checkpoints = structuredClone(checkpoints);
      approvalProof = structuredClone(approvalProof);
      principal = structuredClone(principal);
      if (!principal || observation.status !== 'dispatchable' || !isTransactionClient(tx)
        || requestFingerprint(reference) !== requestFingerprint(observation.reference)
        || !currentRun || !isStrictAiTaskTransactionBoundary(currentRun.transactions)
        || !reference.actionId || typeof reference.expectedRevision !== 'string'
        || !Number.isSafeInteger(reference.stepRevision) || reference.stepRevision! < 1
        || !Number.isSafeInteger(reference.planRevision) || reference.planRevision! < 1
        || !isAiTaskPlanVersion(reference.planVersion) || reference.planVersion.planRevision !== reference.planRevision) {
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '提交必须在真实数据库事务内针对可派发原步骤执行');
      }
      currentDelegation = structuredClone(currentDelegation);
      const automatic = observation.delegation?.approval === 'delegated_low_risk';
      if (automatic && approvalProof !== undefined)
        throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '原低风险办理不消费逐笔批准');
      const originalApproval = automatic ? undefined : requireOriginalCommitApprovalBinding(approvalProof, { actionId: reference.actionId,
        payloadHash: reference.payloadHash, targetVersion: reference.expectedRevision });
      assertReconcileRead(reference.capability, observation.reconcileRead);
      return withRequiredHeldAiTaskTransaction(currentRun.transactions, tx, { kind: 'task', taskId: reference.taskId }, async () => {
        const { task, run, step, consumption, wall, access, context, registration, originalBindingHash, collaboration } = await inspectSnapshot(
          tx,
          reference,
          'transition_task',
          tx,
          signal,
          principal,
        );
        if (
          task.status !== 'RUNNING' ||
          task.cancelRequestedAt !== null ||
          (run.status !== 'QUEUED' && run.status !== 'RUNNING') ||
          !run.leaseOwnerId ||
          !run.leaseExpiresAt ||
          run.leaseExpiresAt.getTime() <= wall.getTime() ||
          BigInt(run.fencingToken.toFixed(0)) <= 0n ||
          run.actorKind !== access.actorKind ||
          run.actorId !== access.actorId
        ) {
          throw new CapabilityChannelError('AI_ACCESS_DENIED', '事务内复核发现任务或运行租约已失效');
        }
        const first = await readCurrentAiTaskFirstEffectIn(tx, { taskId: reference.taskId, runId: reference.runId,
          stepId: reference.stepId, stepRevision: reference.stepRevision!, actionId: reference.actionId! }, currentRun.lease);
        if (
          !first || step.status !== 'RUNNING' || step.effect !== 'POSSIBLE' ||
          step.resultRef !== null ||
          consumption !== null && consumption.status !== 'FAILED_NO_EFFECT' ||
          step.revision !== reference.stepRevision
        ) {
          throw new CapabilityChannelError('AI_REVISION_CONFLICT', '事务内复核发现步骤状态或批准消费已变化');
        }
        if (observation.originalBindingHash !== originalBindingHash
          || requestFingerprint(registration?.delegation ?? null) !== requestFingerprint(observation.delegation ?? null)
          || requestFingerprint(registration?.delegation ?? null) !== requestFingerprint(currentDelegation?.delegation ?? null))
          throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原动作、批准消费或受托办理依据已变化');
        if (consumption && (!originalApproval || consumption.approvalId !== originalApproval.approvalId
          || consumption.proposalId !== originalApproval.proposalId
          || consumption.proposalRevision !== originalApproval.proposalRevision))
          throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '原动作的批准消费定位不一致');
        // A positive token in storage is not proof that this caller holds it.
        // Reuse the Runner's current-plan and lease checks on this transaction.
        const lease = currentRun?.lease;
        if (!lease || 'purpose' in lease || lease.taskId !== task.id || lease.runId !== run.id
          || lease.holderId !== run.leaseOwnerId || lease.revision !== run.revision
          || lease.fencingToken !== run.fencingToken.toFixed(0) || Date.parse(lease.expiresAt) !== run.leaseExpiresAt.getTime())
          throw new CapabilityChannelError('AI_ACCESS_DENIED', '当前执行者未持有原运行租约');
        const { plan } = await currentRun.plans.resolveVersion({ taskId: task.id, revision: task.revision,
          status: 'running', cancelRequestedAt: null }, structuredClone(lease), structuredClone(reference.planVersion), tx)
          .catch((error: unknown) => {
            if (error instanceof AiTaskExecutionBudgetError
              && (error.code === 'AI_REVISION_CONFLICT' || error.code === 'AI_ACCESS_DENIED'))
              throw new CapabilityChannelError(error.code, '原计划版本或当前执行权已变化');
            throw error;
          });
        const goal = plan.goalPlan;
        const node = goal?.graph.nodes.find(item => item.id === goal.graph.executionNodeIds[step.sequence - 1]);
        if (!goal || !node || goal.goal.frozenScope.tenantId !== reference.tenantId
          || goal.goal.frozenScope.workspaceId !== access.scope.workspaceId || goal.graph.planRevision !== reference.planRevision
          || goal.graph.runId !== run.id || goal.graph.rootTaskId !== task.id || goal.goal.rootTaskId !== task.id
          || !isAiOriginalCommitNode(goal.goal, node) || requestFingerprint(goal) !== reference.planVersion!.goalPlanHash
          || goal.goal.deadline !== null && Date.parse(goal.goal.deadline) <= now().getTime()
          || node.disposition !== 'planned' || node.effectLevel !== 'commit' || node.binding.runId !== run.id
          || currentDelegation && (currentDelegation.target.version !== reference.expectedRevision
            || !includesTarget(goal.goal, node.capability.coreId, currentDelegation.target)
            || originalApproval && requestFingerprint(originalApproval.target) !== requestFingerprint(currentDelegation.target))
          || node.capability.id !== reference.capability.id || node.capability.version !== reference.capability.version
          || node.tool.code !== step.toolCode || node.tool.version !== step.toolVersion
          || first.registrationRef !== node.binding.registrationRef || first.inputRef !== step.inputRef
          || first.fingerprint !== step.requestFingerprint || first.toolCode !== step.toolCode || first.toolVersion !== step.toolVersion
          || aiStepActionId(access.scope, task.id, node.binding.registrationRef) !== step.actionId)
          throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原计划与本次提交步骤不一致');
        let checkActionTime: (() => void) | undefined;
        if (collaboration) {
          const source = currentRun.collaboration;
          if (!source || !originalApproval || !includesTarget(goal.goal, node.capability.coreId, originalApproval.target)
            || node.capability.coreId !== collaboration.item.coreId || goal.goal.source.inputRef !== task.inputRef
            || goal.goal.source.inputRevision !== task.inputRevision || goal.goal.source.inputHash !== task.inputHash
            || !approvalProof || node.approval !== 'original_proposal_required')
            throw new CapabilityChannelError('AI_ACCESS_DENIED', '原交办、协作目标或获批执行岗位缺失');
          checkActionTime = await assertCollaborationWriteOn(tx, source.actions, collaboration, step, source.descriptor,
            source.preset, principal, approvalProof, now);
        }
        const checkpointIds = new Set(checkpoints.map(item => item.checkpointId));
        if (checkpointIds.size !== checkpoints.length || node.checkpoints.some(id => !checkpointIds.has(id)))
          throw new CapabilityChannelError('AI_CHECKPOINT_UNSATISFIED', '原计划的必经检查点未完整核验');
        // Freeze primitive bounds from this locked Run and validated original
        // plan. Later callbacks cannot replace them with a renewed lease/goal.
        const leaseExpiresAt = run.leaseExpiresAt.getTime();
        const deadline = goal.goal.deadline === null ? null : Date.parse(goal.goal.deadline);
        // A caller cannot jump straight to a later commit in the saved DAG.
        // Read only original Step metadata, including retained predecessor Runs.
        for (const dependencyId of node.dependsOn) {
          const dependency = goal.graph.nodes.find(item => item.id === dependencyId);
          if (!dependency || dependency.disposition === 'superseded')
            throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原计划的前置节点已变化');
          const predecessor = await tx.aiStep.findFirst({ where: { scopeId: task.scopeId, taskId: task.id,
            runId: dependency.binding.runId, actionId: aiStepActionId(access.scope, task.id, dependency.binding.registrationRef),
            toolCode: dependency.tool.code, toolVersion: dependency.tool.version },
            select: { status: true, resultRef: true } });
          if (!predecessor || predecessor.status !== 'SUCCEEDED' || !predecessor.resultRef)
            throw new CapabilityChannelError('AI_CHECKPOINT_UNSATISFIED', '原计划的前置步骤尚未取得原结果');
        }
        // Keep the locked worker's shortest deadline through C05 prepare and
        // consumption. The approval can outlive both a lease and its policy.
        let approvalDeadline: number | null = null;
        const assertCurrent = () => {
          checkActionTime?.();
          const wall = now().getTime();
          if (signal?.aborted || !Number.isFinite(wall) || !Number.isFinite(leaseExpiresAt)
            || leaseExpiresAt <= wall || deadline !== null && (!Number.isFinite(deadline) || deadline <= wall))
            throw new CapabilityChannelError('AI_ACCESS_DENIED', '原提交核验已中止、租约或目标时限已到期');
          if (currentDelegation && !(Number.isFinite(currentDelegation.until) && Number.isFinite(currentDelegation.validFrom)
            && currentDelegation.validFrom <= wall && wall < currentDelegation.until))
            throw new CapabilityChannelError('AI_ACCESS_DENIED', '原委托、政策或原账周期时限已失效');
          if (approvalDeadline !== null && (!Number.isFinite(approvalDeadline) || approvalDeadline <= wall))
            throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '原批准或提案版本已失效');
        };
        const checkWorker = async () => {
          const current = await resolvePrincipal(reference, 'transition_task', tx, signal, principal);
          if (contextIdentity(current.context) !== contextIdentity(context) || current.access.bindingKey !== access.bindingKey)
            throw new CapabilityChannelError('AI_ACCESS_DENIED', '原提交主体在核验期间已变化');
          return current.access;
        };
        const memberApproval = currentDelegation && originalApproval && bindDelegatedApproval(tx, {
          toolCode: step.toolCode, proposalHash: originalApproval.proposalPayloadHash, executor: checkWorker, assertCurrent,
          binding: { scopeId: task.scopeId, taskId: task.id, actionId: step.actionId,
            actionFingerprint: step.requestFingerprint, businessIdempotencyKey: reference.idempotencyKey,
            approvalId: originalApproval.approvalId, proposalId: originalApproval.proposalId,
            proposalRevision: originalApproval.proposalRevision,
            lease: { runId: run.id, holderId: lease.holderId, revision: lease.revision, fencingToken: lease.fencingToken } },
        });
        const checkOriginal = () => ports.coreReceipts.assertNotCommittedInTransaction(tx, structuredClone(reference), signal, originalApproval,
          structuredClone(currentDelegation));
        // For a delegated Run only C05 can attest the member who actually
        // approved the action. Never query approvals as the worker or rely on
        // the submitted decidedBy field to identify a member.
        const approver = memberApproval ? await memberApproval.authorize(checkOriginal) : access;
        if (!memberApproval) await checkOriginal();
        if (memberApproval && approver.actorId !== approvalProof?.decidedBy)
          throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '原成员批准与该动作不一致');
        // C05 holds the original proposal. The real decision and proposal
        // deadlines come from storage, not the projection carried by a worker.
        const decision = originalApproval && await tx.aiApproval.findFirst({
          where: { scopeId: task.scopeId, taskId: task.id, id: originalApproval.approvalId,
            proposalId: originalApproval.proposalId, proposalRevision: originalApproval.proposalRevision,
            payloadHash: originalApproval.proposalPayloadHash, decision: 'APPROVED',
            actorKind: approver.actorKind, actorId: approver.actorId, audience: approver.audience,
            proposalVersion: { actions: { some: { actionId: step.actionId, requestFingerprint: step.requestFingerprint } } },
          },
          select: { issuedAt: true, expiresAt: true, proposalVersion: { select: { expiresAt: true } } },
        });
        if (memberApproval && (!(decision?.issuedAt instanceof Date) || !approvalProof
          || decision.issuedAt.getTime() !== Date.parse(approvalProof.decidedAt) || decision.issuedAt > now()))
          throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '原成员批准时刻无法核实');
        if (originalApproval && (!(decision?.expiresAt instanceof Date) || !(decision.proposalVersion?.expiresAt instanceof Date)))
          throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '原批准或提案版本时限无法核实');
        if (decision) approvalDeadline = Math.min(decision.expiresAt.getTime(), decision.proposalVersion.expiresAt.getTime());
        const originalReference = requestFingerprint(reference);
        const assertCommitTime = (transaction: object, currentReference: OriginalCommitOperationReference) => {
          if (transaction !== tx || requestFingerprint(currentReference) !== originalReference)
            throw new CapabilityChannelError('AI_ACCESS_DENIED', '末次时限核验须复用原提交事务与定位');
          assertCurrent();
        };
        await checkWorker();
        assertCommitTime(tx, reference);
        assertReconcileRead(reference.capability, observation.reconcileRead);
        return memberApproval ? Object.assign(assertCommitTime, { withMemberApproval: memberApproval.execute }) : assertCommitTime;
      });
    },
  };
  return Object.freeze(source);
}
