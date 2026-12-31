/** Collaboration metadata participates in the original Task Native. It stores
 * plans, session-bound grants and dispatch identity, while Task/Run/Step retain
 * execution facts. A dispatch row never proves a model or business result. */
import type { Prisma, PrismaClient } from '@prisma/client';
import type { AiTaskRunnerLease, AiTaskRunnerTaskMetadata } from '@rental-os/platform-server/ai-runtime';
import { aiTaskAccessFromContext } from './runtime/task-owner-access';
import { holdStoppedSuccessorOn } from './runtime/task-persistence.repository';
import { holdIdleTaskRun, releaseIdleTaskRun, retireExpiredLease, lockTaskTransition, recordTaskTransition,
  taskTransitionSelect, type TaskTransitionCommand } from './runtime/task-transition-commit';
import { AI_COLLABORATION_PLAN_VERSION, AI_COLLABORATION_PLAN_V2,
  type AiCollaborationNodeId, type AiCollaborationPlan } from '@rental-os/platform-contracts/ai-collaboration';
import { AI_TEXT_MODEL_STEP_CODE, AI_TOOL_DRAFT_VERSION, type AiStepStatusDraft } from '@rental-os/platform-contracts/ai-task';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { z } from 'zod';
import { createInstalledAiCollaborationSources, type AiCollaborationSourcePorts } from './collaboration-sources';
export { createInstalledAiCollaborationSources, pendingAiCollaborationInput, aiCollaborationSourceManifest,
  type AiCollaborationSourcePorts, type AiCollaborationSourceParticipant, type AiCollaborationSourceManifest } from './collaboration-sources';
import type { createPublicTenantTaskAuthority } from './public-tenant-task-authority';
import { AI_CRM_RENEWAL_TEMPLATE_V1, identifyAiCollaborationCreation, prepareAiCollaborationPlan,
  aiCollaborationGrantPurpose, aiCollaborationTemplateIdentity, assertAiCollaborationTemplate,
  installedAiCollaboration, prepareInstalledAiCollaborationPlan, verifyAiCollaborationRootTask, type AiCollaborationBinding,
  type AiCollaborationStoredPlan, type AiInstalledCollaborationPlan } from './collaboration-plan';
import { isAiPlanGraphSuccessor, type AiGoalAssignmentDraft, type AiGoalPlanDraft,
  type AiTaskPlanVersionDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { AI_TASK_PLAN_OBSERVATION_LIMITS } from '@rental-os/platform-contracts/ai-task-plan';
import { isAiOriginalCommitNode } from '@rental-os/platform-contracts/ai-goal-verification';
import { aiTaskRunPlanSchema, originalTaskRunVersionReader, type TaskRunPlanRepository } from './runtime/runner/task-run-plan.repository';
import { aiStepActionId } from './runtime/task-step-registration.repository';
import { aiTaskAssignmentCreationKey } from './runtime/task-creation-persistence.repository';
import { aiPersistenceScopeColumns } from './runtime/persistence-scope';
import { AiTaskRepositoryError } from './task-errors';
import type { AiTaskCreationAuthority } from './task-persistence';
import type { AiApprovalRecord } from './runtime/approval-persistence.repository';
import { aiTaskHasUnresolvedEffects, aiTaskHasUnsettledExecution, canSettlePendingCancellation,
  hasUnsettledApprovedDispatchOn } from './runtime/task-unresolved-effects';
import { createGuiTakeoverFenceCoordinator, createPrismaGuiFenceStore, type GuiBusinessObjectFingerprint } from './runtime/gui-takeover-fence';
import { parseAiCollaborationPolicy, parseInstalledAiCollaborationPolicy, readAiCollaborationPolicySnapshot,
  assertAiCollaborationPolicyPlan, collaborationQueueDeadline } from './collaboration-policy';
import { isAccountedOptionalFailureOn, isStoppedRunAccountedOn } from './collaboration-resource-budget';
import { isStrictAiTaskTransactionBoundary, withRequiredHeldAiTaskTransaction,
  type AiTaskTransactionBoundary, type AiTaskTransactionReference } from './task-transactions';

type Tx = Prisma.TransactionClient;
type Bound = Awaited<ReturnType<ReturnType<typeof createPublicTenantTaskAuthority>['bind']>>;
type Collaboration = Prisma.AiCollaborationGetPayload<{}>;
type StopOperation = 'transition_task' | 'claim_recovery_run';
type NodeInput = { inputRevision: number; inputHash: string };
type InitialPlan<Plan extends AiCollaborationStoredPlan> = {
  proposal: unknown;
  /** The original host freezes inputs only after the server has assigned the Task and validated the graph. */
  inputs(plan: Plan): ReadonlyMap<string, NodeInput>;
};
function planRequestHash(command: { collaborationId: string; expectedRevision: number }, proposal: unknown,
  inputs: ReadonlyMap<string, NodeInput>) {
  return requestFingerprint({ command, proposal, inputs: [...inputs].sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1) });
}
const id = z.string().min(1).max(36).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$(?![\s\S])/u);
const key = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$(?![\s\S])/u);
const uint = z.number().int().min(1).max(2147483647);
const nodeInput = z.object({ inputRevision: uint, inputHash: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
const rootCommand = z.object({ rootTaskId: id, operationKey: key, policyRevision: uint,
  mode: z.enum(['single', 'multi']), policyDeadline: z.date() }).strict();
const mutation = z.object({ collaborationId: id, expectedRevision: uint }).strict();
const control = mutation.extend({ expectedControlRevision: z.number().int().min(0).max(2147483646),
  action: z.enum(['pause', 'human_takeover', 'resume']) });
const dispatchCommand = mutation.extend({ nodeId: z.string().min(1).max(64), taskId: id,
  planRevision: uint, holderId: key, leaseExpiresAt: z.date() }).strict();
const dispatchPreparation = dispatchCommand.omit({ taskId: true });
const fence = z.string().regex(/^[1-9][0-9]{0,18}$/u).refine(value => BigInt(value) <= 9223372036854775807n);
const originalRun = z.object({ participantTaskId: id, participantRevision: uint, runId: id, stepId: id }).strict();
const interruptedStop = mutation.extend({ settle: originalRun.extend({ stepId: id.nullable(), runRevision: uint }) });
const expiredStop = mutation.extend({ taskRevision: uint, expiresAt: z.string().datetime({ precision: 3 }) });
const dispatchClaim = mutation.extend({ nodeId: z.string().min(1).max(64), planRevision: uint, reconcile: originalRun.optional(),
  newWorkOnly: z.literal(true).optional(),
  expectedFence: fence.refine(value => BigInt(value) < 9223372036854775807n), holderId: key, leaseExpiresAt: z.date() }).strict();
/** 单次协作作业只定位已登记的原派发，不携带成员、会话或恢复权限。 */
export const aiCollaborationWorkerWakeup = dispatchClaim.omit({ reconcile: true, newWorkOnly: true }).extend({
  scopeId: id, tenantId: key, taskId: id, dispatchKey: key,
}).strict();
const approvedVersion = z.object({ proposalId: id, proposalRevision: uint, reviewedPayloadHash: nodeInput.shape.inputHash }).strict();
const approvedStep = z.object({ taskId: id, runId: id, stepId: id, actionId: key.max(191) });
const approvedDispatch = approvedVersion.merge(approvedStep).extend({ approvalId: id }).strict();
type ApprovedStep = z.infer<typeof approvedStep>;
type ApprovalCheck = { status: 'WAITING_CONFIRMATION' | 'RUNNING'; taskRevision: number;
  /** 旧续租仅有一个固定提案步骤。已装模板必须提供四项原定位，回调只复核，不消费批准。 */
  verifyApprovedOn(tx: Tx): Promise<void> } & Partial<ApprovedStep>;
const interruptedApproval = mutation.extend({ taskRevision: uint, runId: id, runRevision: uint, approval: approvedVersion });
const dispatchLease = z.object({ collaborationId: id, nodeId: z.string().min(1).max(64), taskId: id, planRevision: uint, reconcile: originalRun.optional(),
  approved: approvedDispatch.extend({ planHash: nodeInput.shape.inputHash, requestFingerprint: nodeInput.shape.inputHash }).optional(),
  dispatchKey: key, fence, holderId: key, leaseExpiresAt: z.date(), purpose: z.enum(['new_work', 'original_only']) }).strict();
const renewCommand = mutation.extend({ operationKey: key, creationOperationKey: key }).strict();
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const conflict = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
/** The transaction may have committed. The caller must read the same record
 * and original Task before another attempt under any key. */
export class AiCollaborationCommitUnknown extends Error {
  readonly code = 'AI_RESULT_UNKNOWN';
  readonly retryable = false;
  readonly nextAction = 'reconcile';
  constructor() { super('AI_RESULT_UNKNOWN'); }
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new AiTaskRepositoryError('AI_INVALID_INPUT');
  return result.data;
}
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

// An expired session binding can be replaced after authentication. An explicitly
// revoked grant or a grant from another assignment cannot be renewed.
export function matchesAiCollaborationGrant(row: Collaboration, grant: Prisma.AiCollaborationGrantGetPayload<{}>) {
  return !!row.activeGrantId && !row.cancelRequestedAt && grant.id === row.activeGrantId && grant.scopeId === row.scopeId
    && grant.collaborationId === row.id && grant.actorId === row.ownerId && grant.confirmedInputHash === row.confirmedInputHash
    && grant.policyRevision === row.policyRevision && grant.purpose === aiCollaborationGrantPurpose(row)
    && !grant.revokedAt && grant.expiresAt <= row.expiresAt;
}

async function attachedGrant(tx: Tx, row: Collaboration) {
  if (!row.activeGrantId || row.cancelRequestedAt) return null;
  const grant = await tx.aiCollaborationGrant.findUnique({ where: { id: row.activeGrantId } });
  return grant && matchesAiCollaborationGrant(row, grant) ? grant : null;
}

/** Only a hint for the authenticated owner of an already authorized Task. The
 * session identifiers stay on the server. Dispatch still uses currentGrant. */
export async function observeAiCollaborationSessionOn(tx: Tx, row: Collaboration,
  authority: Pick<Bound, 'matchesCollaborationSession'>, clock: () => Date) {
  const grant = await attachedGrant(tx, row);
  if (!grant) return { state: 'unavailable' as const };
  if (grant.expiresAt <= clock() || !authority.matchesCollaborationSession(grant)) return { state: 'renewal_required' as const };
  return { state: 'current' as const, expiresAt: grant.expiresAt };
}

type PersistenceInput<Plan extends AiCollaborationStoredPlan> = {
  db: PrismaClient;
  authority: Bound;
  transactions: AiTaskTransactionBoundary<Tx>;
  /** Same-database current installation and physical-data observer. */
  assertDataAvailable(tx: Tx): Promise<void>;
  /** Only an explicitly installed current owner control may close expired work. A recovery read alone is insufficient. */
  assertExpiredStopOn?(tx: Tx, row: Readonly<Collaboration>): Promise<void>;
  /** Verifies exact immutable input and current source rights for this node.
   * It must use the owning Core/knowledge reader on this transaction. */
  assertNodeInput(tx: Tx, row: Readonly<Collaboration>, node: Plan['nodes'][number], source: Readonly<NodeInput>): Promise<void>;
  clock?: () => Date;
};

export function createPublicAiCollaborationPersistence(input: PersistenceInput<AiCollaborationPlan>) {
  return persistence<AiCollaborationPlan>(input, undefined, ({ rootBinding, currentPlan, proposal, dispatchedNodes }) => {
    const { root } = rootBinding;
    return prepareAiCollaborationPlan({ collaborationId: root.id, rootCreationKey: root.creationKey,
      mode: root.mode as 'single' | 'multi', rootBinding, currentPlan, proposal,
      dispatchedNodes: new Set([...dispatchedNodes] as AiCollaborationNodeId[]) });
  });
}

/** 对已装模板使用同一原任务事务、授权、计划修订与派发围栏。装配由宿主传入，不能由命令选择。 */
export function createInstalledAiCollaborationPersistence(input: PersistenceInput<AiInstalledCollaborationPlan> & {
  binding: AiCollaborationBinding;
  sources: AiCollaborationSourcePorts;
}) {
  const { binding } = input;
  if (!binding || !input.sources) throw unavailable();
  const sources = createInstalledAiCollaborationSources({ ...input.sources, binding, authority: input.authority });
  return Object.freeze({ ...persistence<AiInstalledCollaborationPlan>(input, binding,
    args => prepareInstalledAiCollaborationPlan({ ...args, binding }), sources), sources });
}

function persistence<Plan extends AiCollaborationStoredPlan>(input: PersistenceInput<Plan>, binding: AiCollaborationBinding | undefined,
  prepare: (args: Omit<Parameters<typeof prepareInstalledAiCollaborationPlan>[0], 'binding' | 'currentPlan'> & {
    currentPlan: Plan | null;
  }) => Plan, sources?: ReturnType<typeof createInstalledAiCollaborationSources>) {
  const template = aiCollaborationTemplateIdentity(binding);
  const parsePolicy = (value: unknown) => binding ? parseInstalledAiCollaborationPolicy(value, binding) : parseAiCollaborationPolicy(value);
  const { db, authority, transactions } = input, clock = input.clock ?? (() => new Date());
  const claims = new WeakMap<object, z.infer<typeof dispatchLease>>();
  if (!isStrictAiTaskTransactionBoundary(transactions) || typeof db?.$transaction !== 'function'
    || typeof authority?.prepareCollaborationPlanOn !== 'function'
    || typeof input.assertDataAvailable !== 'function' || typeof input.assertNodeInput !== 'function') throw unavailable();

  async function policy(tx: Tx, scopeId: string, revision: number) {
    const row = await tx.aiCollaborationPolicy.findUnique({ where: { scopeId_templateId_templateVersion: {
      scopeId, templateId: template.id, templateVersion: template.version
    } } });
    if (!row || row.scopeId !== scopeId || row.templateId !== template.id || row.templateVersion !== template.version
      || row.scopeKind !== 'TENANT' || !row.enabled || row.revision !== revision
      || row.configurationHash !== requestFingerprint(row.configuration) || row.expiresAt <= clock()) throw denied();
    const configuration = parsePolicy(row.configuration);
    if (binding) {
      if (typeof authority.assertCollaborationAssigneesOn !== 'function'
        || !('assignees' in configuration) || !configuration.assignees) throw denied();
      await authority.assertCollaborationAssigneesOn(tx, configuration.assignees, binding.reference);
    }
    return { ...row, configuration };
  }

  async function locate(tx: Tx, taskId: string, operation: 'read_metadata' | 'transition_task') {
    const context = await authority.actionOn(tx, taskId, operation);
    if (context.scope.kind !== 'tenant' || context.actor.kind !== 'user' || context.audience !== 'operator') throw denied();
    const task = await tx.aiTask.findFirst({ where: { id: taskId, scopeKind: 'TENANT', ownerKind: 'USER',
      ownerId: context.actor.userId, audience: 'OPERATOR', archivedAt: null,
      scope: { kind: 'TENANT', tenantId: context.scope.tenantId, workspaceId: null },
      sceneCode: template.id, sceneVersion: String(template.version)
    }, select: rootTaskEvidence });
    if (!task || task.id !== taskId || task.ownerId !== context.actor.userId || !task.inputHash || !task.creationKey) throw denied();
    return { task, tenantId: context.scope.tenantId };
  }

  async function locked(tx: Tx, collaborationId: string, operation: 'read_metadata' | 'transition_task') {
    const { task } = await locate(tx, collaborationId, operation);
    await tx.$queryRaw`SELECT "id" FROM "ai_scopes" WHERE "id" = ${task.scopeId} FOR UPDATE`;
    // Same root lock orders all plan changes, cancellation and dispatch
    // registration. The scheduler must use this lock before a node claim.
    await tx.$queryRaw`SELECT "id" FROM "ai_collaborations" WHERE "scopeId" = ${task.scopeId} AND "id" = ${collaborationId} FOR UPDATE`;
    const row = await tx.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId: task.scopeId, id: collaborationId } } });
    if (!row || row.id !== collaborationId) throw denied();
    if (row.templateId !== template.id || row.templateVersion !== template.version) throw denied();
    verifyAiCollaborationRootTask(row, task);
    return { ...row, originalTask: task };
  }
  type LockedRoot = Awaited<ReturnType<typeof locked>>;

  async function change(tx: Tx, row: Collaboration, data: Prisma.AiCollaborationUpdateManyMutationInput) {
    const changed = await tx.aiCollaboration.updateMany({ where: { id: row.id, scopeId: row.scopeId,
      ownerId: row.ownerId, revision: row.revision }, data: { ...data, revision: { increment: 1 } } });
    if (changed.count !== 1) throw conflict();
  }

  async function transact<T>(collaborationId: string, work: (tx: Tx) => Promise<T>, writes = true) {
    let completed = false;
    try {
      const result = await transactions.withAiTaskTransactionAuthority(authority.transaction, () => db.$transaction(tx =>
      transactions.withAiTaskTransaction(tx, { kind: 'task_control', taskId: collaborationId }, async () => {
        await input.assertDataAvailable(tx);
        const result = await work(tx);
        completed = true;
        return result;
      }), { isolationLevel: 'Serializable', maxWait: 2500, timeout: 5000 }));
      await authority.actions.resolve(collaborationId, 'read_metadata');
      return result;
    } catch (error) {
      if (writes && (completed || !(error instanceof AiTaskRepositoryError))) throw new AiCollaborationCommitUnknown();
      throw error;
    }
  }

  function assertPlanRoot(row: LockedRoot, content: Plan, revision: number) {
    if (content.collaborationId !== row.id || content.revision !== revision
      || revision < 1 || revision > template.limits.revisions || content.mode !== row.mode
      || !Array.isArray(content.nodes) || content.nodes.length > template.limits.nodes) throw unavailable();
    let lead = 'coordinator';
    if (binding) {
      if (content.contractVersion !== AI_COLLABORATION_PLAN_V2) throw unavailable();
      const policy = readAiCollaborationPolicySnapshot(row);
      if (!('template' in policy)) throw unavailable();
      assertAiCollaborationPolicyPlan(policy, content);
      lead = policy.template.coordinator;
    } else if (content.contractVersion !== AI_COLLABORATION_PLAN_VERSION
      || content.templateId !== template.id || content.templateVersion !== template.version) throw unavailable();
    const leads = content.nodes.filter(node => node.role === lead || node.nodeId === 'coordinator:1');
    if (leads.length !== 1 || leads[0].role !== lead || leads[0].nodeId !== 'coordinator:1'
      || leads[0].taskKey !== row.originalTask.creationKey) throw denied();
  }

  async function planOn(tx: Tx, row: LockedRoot): Promise<Plan | null> {
    if (!row.planRevision) return null;
    const plan = await tx.aiCollaborationPlan.findUnique({ where: { scopeId_collaborationId_revision: {
      scopeId: row.scopeId, collaborationId: row.id, revision: row.planRevision
    } } });
    if (!plan || plan.scopeId !== row.scopeId || plan.collaborationId !== row.id || plan.revision !== row.planRevision
      || plan.contentHash !== requestFingerprint(plan.content)) throw unavailable();
    const content = plan.content as unknown as Plan;
    assertPlanRoot(row, content, row.planRevision);
    return content;
  }

  async function checkInput(tx: Tx, row: Collaboration, plan: Plan, node: Plan['nodes'][number], source: NodeInput,
    phase: 'plan' | 'handoff' | 'claim' | 'read' | 'recover') {
    await input.assertNodeInput(tx, row, node, source);
    if (!sources) return;
    if (!('template' in plan) || !('reference' in node)) throw denied();
    await sources.assertNodeOn(tx, { root: row, plan, node, input: source, phase });
  }

  async function savePlanOn(tx: Tx, row: Collaboration, plan: Plan, requestHash: string,
    inputs: ReadonlyMap<string, NodeInput>) {
    assertAiCollaborationPolicyPlan(readAiCollaborationPolicySnapshot(row), plan);
    if (inputs.size !== plan.nodes.length) throw new AiTaskRepositoryError('AI_INVALID_INPUT');
    for (const node of plan.nodes) {
      const source = inputs.get(node.nodeId);
      if (!source) throw new AiTaskRepositoryError('AI_INVALID_INPUT');
      await checkInput(tx, row, plan, node, source, 'plan');
    }
    await tx.aiCollaborationPlan.create({ data: { scopeId: row.scopeId, collaborationId: row.id,
      revision: plan.revision, mutationRevision: row.revision, requestHash,
      contentHash: requestFingerprint(plan), content: json(plan) } });
    const stored = await tx.aiCollaborationPlanNode.createMany({ data: plan.nodes.map(node => ({ scopeId: row.scopeId,
      collaborationId: row.id, planRevision: plan.revision, nodeId: node.nodeId, taskKey: node.taskKey,
      dispatchKey: node.dispatchKey, ...inputs.get(node.nodeId)! })) });
    if (stored.count !== plan.nodes.length) throw conflict();
    await change(tx, row, { planRevision: plan.revision });
    return { collaborationId: row.id, revision: row.revision + 1, plan, replayed: false };
  }

  async function currentGrant(tx: Tx, row: Collaboration, purpose: 'work' | 'resume' = 'work') {
    const grant = await attachedGrant(tx, row);
    if (!grant || grant.expiresAt <= clock()) throw denied();
    // Reuse the original Native principal/session fence. Reading an unrelated
    // session row after the root lock would race revocation and invert Auth's
    // lock order. A new session must explicitly renew the grant instead.
    const initialGrant = await tx.aiCollaborationGrant.findUnique({ where: { id: row.id } });
    if (!initialGrant || initialGrant.scopeId !== row.scopeId || initialGrant.collaborationId !== row.id) throw denied();
    const source = await authority.observeCollaborationGrantSourceOn(tx, { rootTaskId: row.rootTaskId,
      operationKey: initialGrant.operationKey,
      mode: row.mode as 'single' | 'multi', policyDeadline: row.expiresAt }, undefined, binding);
    if (source.creationFingerprint !== row.creationFingerprint || source.sourceSessionId !== grant.sourceSessionId
      || source.sourceSessionWorkspaceId !== grant.sourceSessionWorkspaceId
      || source.actorId !== row.ownerId || source.actionPolicyRevision !== grant.actionPolicyRevision) throw denied();
    // 初次登记把收窄后的期限写入扁平摘要；显式续接保留原 source 层。
    // 复验使用实际签发期限，不能把当前请求或刷新后的会话期限替换进去。
    const issued = { ...source, expiresAt: grant.expiresAt.toISOString() };
    const fingerprint = grant.id === row.id ? requestFingerprint({ ...issued, policyRevision: row.policyRevision })
      : requestFingerprint({ source: issued, policyRevision: row.policyRevision });
    if (grant.fingerprint !== fingerprint || grant.id !== row.id
      && grant.id !== requestFingerprint([row.scopeId, row.id, grant.operationKey]).slice(0, 36)) throw denied();
    if (purpose === 'work') {
      const fence = await createPrismaGuiFenceStore({ db: tx, clock }).get(source.tenantId, row.id);
      if (fence && (fence.controlState !== 'active' || fence.activeOwnerSubjectId !== row.ownerId)) throw denied();
    }
    const originalPolicy = await tx.aiTaskActionPolicy.findUnique({ where: { scopeId_taskId_operation: {
      scopeId: row.scopeId, taskId: row.rootTaskId, operation: 'transition_task'
    } } });
    if (!originalPolicy || originalPolicy.scopeId !== row.scopeId || originalPolicy.taskId !== row.rootTaskId
      || originalPolicy.operation !== 'transition_task' || originalPolicy.revision !== grant.actionPolicyRevision
      || originalPolicy.expiresAt <= clock()) throw denied();
    const live = await policy(tx, row.scopeId, row.policyRevision);
    assertAiCollaborationTemplate(row, binding);
    readAiCollaborationPolicySnapshot(row);
    if (live.configurationHash !== row.policyHash) throw denied();
    return grant;
  }

  // The root lock orders GUI control, the last check before a new dispatch,
  // and the original business commit. Read-only reconciliation stays available.
  async function controlOn(tx: Tx, row: Collaboration) {
    const context = await authority.actionOn(tx, row.id, 'transition_task');
    if (context.scope.kind !== 'tenant' || context.actor.kind !== 'user' || context.actor.userId !== row.ownerId
      || row.cancelRequestedAt || row.expiresAt <= clock()) throw denied();
    const tenantId = context.scope.tenantId, identity = { tenantId, subjectId: row.ownerId, workspaceId: null };
    const task = await tx.aiTask.findFirst({ where: { id: row.id, scopeId: row.scopeId, cancelRequestedAt: null,
      status: { in: ['QUEUED', 'RUNNING', 'WAITING_INPUT', 'WAITING_CONFIRMATION', 'WAITING_EXTERNAL'] } }, select: { id: true } });
    if (!task) throw conflict();
    const store = createPrismaGuiFenceStore({ db: tx, clock });
    const current = await store.get(tenantId, row.id);
    if (current && (current.activeOwnerSubjectId !== row.ownerId || Object.keys(current.observedBusinessObjects).length)) throw conflict();
    const unsettled = async () => {
      const nodes = await tx.aiCollaborationDispatch.findMany({ where: { scopeId: row.scopeId, collaborationId: row.id },
        select: { taskId: true }, take: template.limits.nodes + 1 });
      if (nodes.length > template.limits.nodes) throw unavailable();
      const pending = [];
      for (const taskId of new Set([row.id, ...nodes.map(item => item.taskId)])) {
        if (await aiTaskHasUnsettledExecution(tx, row.scopeId, taskId, { kind: 'TENANT', tenantId, workspaceId: null })) pending.push(taskId);
      }
      return pending;
    };
    const coordinator = createGuiTakeoverFenceCoordinator({ store, clock, readOriginalInFlightKeys: unsettled,
      authority: { async authorizeTaskControl(caller, id, action) {
        if (id !== row.id || caller.tenantId !== tenantId || caller.subjectId !== row.ownerId || caller.workspaceId !== null
          || (action !== 'control' && action !== 'resume')) return false;
        const live = await authority.actionOn(tx, id, 'transition_task');
        return live.scope.kind === 'tenant' && live.scope.tenantId === tenantId && live.actor.kind === 'user' && live.actor.userId === row.ownerId;
      } } });
    return { current, coordinator, identity, unsettled };
  }

  async function nodeInputOn(tx: Tx, row: LockedRoot, node: Plan['nodes'][number],
    phase: 'handoff' | 'claim' | 'recover', plan?: Plan) {
    const source = await tx.aiCollaborationPlanNode.findUnique({ where: { scopeId_collaborationId_planRevision_nodeId: {
      scopeId: row.scopeId, collaborationId: row.id, planRevision: row.planRevision, nodeId: node.nodeId
    } } });
    if (!source || source.taskKey !== node.taskKey || source.dispatchKey !== node.dispatchKey) throw unavailable();
    if (sources) {
      const current = plan ?? await planOn(tx, row);
      if (!current) throw denied();
      await checkInput(tx, row, current, node, source, phase);
    } else await input.assertNodeInput(tx, row, node, source);
    return source;
  }

  // 根 Task 在计划之前创建，绑定本人确认的目标。负责人节点另有含来源和依赖的计划输入。
  function assertTaskInput(row: Collaboration, node: Plan['nodes'][number], source: NodeInput,
    task: Awaited<ReturnType<typeof locate>>['task']) {
    const coordinator = node.nodeId === 'coordinator:1';
    if (task.scopeId !== row.scopeId || task.ownerId !== row.ownerId || task.creationKey !== node.taskKey
      || coordinator !== (task.id === row.rootTaskId)
      || task.inputHash !== (coordinator ? row.confirmedInputHash : source.inputHash)
      || !coordinator && task.inputRevision !== source.inputRevision) throw denied();
  }

  async function verifyDispatchInput(tx: Tx, row: LockedRoot, node: Plan['nodes'][number],
    dispatch: NodeInput & { taskId: string; dispatchKey: string }, purpose: 'work' | 'reconcile' = 'work') {
    const source = await nodeInputOn(tx, row, node, purpose === 'work' ? 'claim' : 'recover');
    if (dispatch.inputHash !== source.inputHash || dispatch.inputRevision !== source.inputRevision
      || dispatch.dispatchKey !== node.dispatchKey) throw conflict();
    const child = await locate(tx, dispatch.taskId, purpose === 'work' ? 'transition_task' : 'read_metadata');
    assertTaskInput(row, node, source, child.task);
    return child;
  }

  // 岗位修订只定位派发输入。执行修订从调用方指明的原 Run 逐版核回，
  // 不按最大序号替换失联步骤；本检查只允许核对，不能获取新执行或批准资格。
  async function verifySuccessorOn(tx: Tx, row: LockedRoot, dispatch: Prisma.AiCollaborationDispatchGetPayload<{}>,
    ref: Omit<z.infer<typeof originalRun>, 'stepId'> & { stepId: string | null }, sequence: number, tenantId: string) {
    const { scopeId, rootTaskId: taskId, originalTask: task } = row;
    if (ref.participantTaskId !== taskId || dispatch.nodeId !== 'coordinator:1' || dispatch.collaborationId !== row.id
      || dispatch.scopeId !== scopeId || dispatch.planRevision > row.planRevision || dispatch.planRevision < 1
      || !Number.isSafeInteger(sequence) || sequence < 2 || sequence > AI_TASK_PLAN_OBSERVATION_LIMITS.runs) throw conflict();
    const source = await tx.aiCollaborationPlanNode.findUnique({ where: { scopeId_collaborationId_planRevision_nodeId: {
      scopeId, collaborationId: row.id, planRevision: dispatch.planRevision, nodeId: dispatch.nodeId } } });
    if (!source || source.taskKey !== task.creationKey || source.dispatchKey !== dispatch.dispatchKey
      || source.inputHash !== dispatch.inputHash || source.inputRevision !== dispatch.inputRevision) throw conflict();
    const scope = aiPersistenceScopeColumns({ kind: 'tenant', tenantId });
    const runs = await tx.aiRun.findMany({ where: { scopeId, taskId, sequence: { lte: sequence } },
      orderBy: { sequence: 'asc' }, take: sequence + 1, select: { id: true, sequence: true, actorKind: true, actorId: true,
        resourceOriginRunId: true, executionPlan: true } });
    if (runs.length !== sequence || runs[sequence - 1].id !== ref.runId) throw conflict();
    const steps = await tx.aiStep.findMany({ where: { scopeId, taskId, runId: { in: runs.map(run => run.id) } },
      take: AI_TASK_PLAN_OBSERVATION_LIMITS.steps + 1, select: { runId: true, id: true, sequence: true, status: true,
        actionId: true, toolCode: true, toolVersion: true } });
    if (steps.length > AI_TASK_PLAN_OBSERVATION_LIMITS.steps) throw unavailable();
    const byAction = new Map(steps.map(step => [step.actionId, step]));
    if (byAction.size !== steps.length || (ref.stepId === null ? steps.some(step => step.runId === ref.runId)
      : !steps.some(step => step.runId === ref.runId && step.id === ref.stepId))) throw conflict();
    let total = 0;
    let parent: AiGoalPlanDraft | undefined;
    let statuses: Parameters<typeof isAiPlanGraphSuccessor>[2] = [];
    for (const [index, run] of runs.entries()) {
      const saved = run.executionPlan, plan = aiTaskRunPlanSchema.safeParse(saved?.payload).data;
      if (!saved || !plan?.goalPlan || saved.scopeId !== scopeId || saved.taskId !== taskId || saved.runId !== run.id
        || plan.runId !== run.id || plan.taskId !== taskId || plan.taskRevision > ref.participantRevision
        || saved.planHash !== requestFingerprint(plan) || !/^[a-f0-9]{64}$/u.test(saved.authorityHash)
        || run.actorKind !== 'USER' || run.actorId !== row.ownerId || run.sequence !== index + 1
        || run.resourceOriginRunId !== (index === 0 ? null : runs[0].id)) throw conflict();
      const { goal, graph } = plan.goalPlan;
      if (graph.planRevision !== run.sequence || !goal.assignment || goal.assignment.originalKey !== row.creationKey
        || task.creationKey !== aiTaskAssignmentCreationKey(goal.assignment, { scope, actorId: row.ownerId, actorKind: 'USER', audience: 'OPERATOR' })
        || goal.source.inputRef !== task.inputRef || goal.source.inputHash !== task.inputHash || goal.source.inputRevision !== task.inputRevision
        || goal.frozenScope.tenantId !== tenantId || goal.frozenScope.workspaceId !== null
        || parent && !isAiPlanGraphSuccessor(parent, plan.goalPlan, statuses)) throw conflict();
      total += plan.steps.length;
      if (total > AI_TASK_PLAN_OBSERVATION_LIMITS.steps) throw unavailable();
      parent = plan.goalPlan;
      statuses = plan.steps.map((definition, position) => {
        const action = aiStepActionId(scope, taskId, definition.registrationRef), step = byAction.get(action);
        // An unregistered action can first appear on a replacement Run.
        if (!step || step.runId !== run.id) return { nodeId: graph.executionNodeIds[position], status: 'pending' };
        if (step.sequence !== position + 1 || step.toolCode !== definition.toolCode
          || step.toolVersion !== definition.toolVersion) throw conflict();
        byAction.delete(action);
        return { nodeId: graph.executionNodeIds[position], status: step.status.toLowerCase() as AiStepStatusDraft };
      });
    }
    if (byAction.size) throw conflict();
  }

  async function holdIdleRun(tx: Tx, root: Collaboration, deadline: Date, status: 'QUEUED' | 'RUNNING', taskId = root.rootTaskId) {
    const until = new Date(Math.min(deadline.getTime(), clock().getTime() + readAiCollaborationPolicySnapshot(root).maxLeaseMs));
    return holdIdleTaskRun(tx, root.scopeId, taskId, root.ownerId, status, until);
  }

  async function releaseIdleRun(tx: Tx, scopeId: string, lease: AiTaskRunnerLease, revision: number) {
    await releaseIdleTaskRun(tx, scopeId, lease, revision, clock());
  }

  async function settleStoppedOn(tx: Tx, row: Collaboration, taskId: string, expectedRevision: number,
    status: 'QUEUED' | 'RUNNING', deadline: Date, operation: StopOperation, successorRunId?: string) {
    const access = async () => aiTaskAccessFromContext(await authority.actionOn(tx, taskId, operation), taskId, clock());
    const caller = await access();
    const requested = await tx.aiTask.findFirst({ where: { ...caller.where, scopeId: row.scopeId,
      status: 'CANCEL_REQUESTED', revision: expectedRevision }, select: taskTransitionSelect });
    if (!requested?.cancelRequestedAt || !caller.scope.tenantId) throw conflict();
    const lease = successorRunId
      ? await holdStoppedSuccessorOn(tx, caller, requested, successorRunId, status, deadline)
      : await holdIdleRun(tx, row, deadline, status, taskId);
    const { runId, holderId, revision, fencingToken } = lease;
    const settle: TaskTransitionCommand = { taskId, expectedRevision, to: 'cancelled',
      reason: 'cancel_settled', lease: { runId, holderId, revision, fencingToken } };
    const steps = await lockTaskTransition(tx, caller, requested, settle, () => {});
    if (steps.some(step => step.runId !== runId && (!successorRunId || step.effect !== 'NONE'
      || !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(step.status)))) throw conflict();
    // The original transition derives success or partial success from any committed effect.
    const result = await recordTaskTransition(tx, caller, requested, steps, settle, true, access);
    if (!result.runRevision) throw conflict();
    await releaseIdleRun(tx, row.scopeId, lease, result.runRevision);
    if (await aiTaskHasUnresolvedEffects(tx, row.scopeId, taskId,
      { kind: 'TENANT', tenantId: caller.scope.tenantId, workspaceId: null })) throw conflict();
    if (successorRunId && !await isStoppedRunAccountedOn(tx, row, taskId, readAiCollaborationPolicySnapshot(row).resources.total)) throw conflict();
  }

  async function stopTaskOn(tx: Tx, row: Collaboration, taskId: string, operation: StopOperation) {
    const access = async () => aiTaskAccessFromContext(await authority.actionOn(tx, taskId, operation), taskId, clock());
    const caller = await access();
    const task = await tx.aiTask.findFirst({ where: { ...caller.where, scopeId: row.scopeId }, select: taskTransitionSelect });
    if (!task) throw denied();
    if (!task.cancelRequestedAt) {
      const idle = ['QUEUED', 'WAITING_INPUT'].includes(task.status) && caller.scope.tenantId
        && !await aiTaskHasUnsettledExecution(tx, row.scopeId, taskId,
          { kind: 'TENANT', tenantId: caller.scope.tenantId, workspaceId: null });
      const command: TaskTransitionCommand = { taskId, expectedRevision: task.revision, to: 'cancel_requested', reason: 'cancel_requested' };
      const steps = await lockTaskTransition(tx, caller, task, command, () => {});
      await recordTaskTransition(tx, caller, task, steps, command, false, access);
      // 已派发或占用未核清时只记录停止请求，不能据此释放账本或宣称业务回滚。
      const last = steps.at(-1);
      const canSettle = last?.status === 'PENDING' ? caller.scope.tenantId
        && steps.slice(0, -1).every(step => step.status === 'SUCCEEDED' && step.runId === last.runId)
        && await canSettlePendingCancellation(tx, row.scopeId, taskId, last.id, caller.scope.tenantId) : idle;
      if (canSettle && steps.every(step => step.effect === 'NONE')) {
        // 首期空闲结算只认唯一首 Run。后继存在时仍要提交停止请求并撤下委托，
        // 不在此猜测要关闭的 Run，也不能让单 Run 结算冲突回滚停止请求。
        if (await tx.aiRun.findFirst({ where: { scopeId: row.scopeId, taskId, sequence: { gt: 1 } }, select: { id: true } })) return;
        // 到期后的短租约只在当前事务内结算原任务。禁止续期授权、派发或重置额度。
        const recovery = operation === 'claim_recovery_run';
        const policy = readAiCollaborationPolicySnapshot(row);
        const deadline = recovery ? new Date(clock().getTime() + policy.maxLeaseMs) : row.expiresAt;
        await settleStoppedOn(tx, row, taskId, task.revision + 1,
          task.status === 'QUEUED' ? 'QUEUED' : 'RUNNING', deadline, operation);
        if (recovery && !await isStoppedRunAccountedOn(tx, row, taskId, policy.resources.total)) throw conflict();
      }
    }
  }

  // 持有原根锁后，按固定顺序停止同一计划仍在队列或执行中的专业任务。
  // 已完成的岗位保留原结论。已持有 Run 或未知效果只登记停止请求。
  async function stopCoordinatorOn(tx: Tx, row: LockedRoot, operation: StopOperation = 'transition_task') {
    const taskId = row.rootTaskId;
    await stopTaskOn(tx, row, taskId, operation);
    const children = await tx.aiCollaborationDispatch.findMany({ where: { scopeId: row.scopeId, collaborationId: row.id,
      taskId: { not: taskId }, task: { status: { in: ['QUEUED', 'RUNNING', 'WAITING_INPUT', 'WAITING_CONFIRMATION', 'WAITING_EXTERNAL'] } } },
      orderBy: { taskId: 'asc' }, take: template.limits.nodes,
      select: { nodeId: true, taskId: true, dispatchKey: true, inputHash: true, inputRevision: true } });
    if (children.length >= template.limits.nodes) throw conflict();
    if (children.length) {
      const plan = await planOn(tx, row);
      for (const child of children) {
        const node = plan?.nodes.find(item => item.nodeId === child.nodeId);
        if (!node || node.nodeId === 'coordinator:1' || node.dispatchKey !== child.dispatchKey) throw conflict();
        const original = await locate(tx, child.taskId, operation === 'transition_task' ? operation : 'read_metadata');
        if (original.task.ownerId !== row.ownerId) throw denied();
        assertTaskInput(row, node, child, original.task);
        await stopTaskOn(tx, row, child.taskId, operation);
      }
    }
    // 只撤下本任务尚待决定的提案，保留原决定、消费和在途结果。
    await tx.aiProposal.updateMany({ where: { scopeId: row.scopeId, taskId, status: 'PENDING_CONFIRMATION', currentRevision: null },
      data: { status: 'CANCELLED', stateRevision: { increment: 1 } } });
    const at = clock();
    await tx.aiCollaborationGrant.updateMany({ where: { scopeId: row.scopeId, collaborationId: row.id, revokedAt: null },
      data: { revokedAt: at } });
    await change(tx, row, { cancelRequestedAt: at });
    return at;
  }

  async function dispatchInputOn(tx: Tx, command: z.infer<typeof dispatchPreparation>) {
    const row = await locked(tx, command.collaborationId, 'transition_task');
    const plan = await planOn(tx, row), grant = await currentGrant(tx, row);
    const node = plan?.nodes.find(item => item.nodeId === command.nodeId);
    if (!plan || !node) throw conflict();
    return { row, grant, plan, node, source: await nodeInputOn(tx, row, node, 'handoff', plan) };
  }

  // 登记后可能跨进程等待。只在新派发前核原依赖，不用 Task 成功代替原 Run
  // 与计量结清，也不让失去新工作资格的任务无法回查原操作。
  async function assertDispatchPlanOn(tx: Tx, row: Collaboration, plan: Plan, node: Plan['nodes'][number]) {
    const policy = readAiCollaborationPolicySnapshot(row);
    assertAiCollaborationPolicyPlan(policy, plan);
    if (!node.dependsOn.length) return;
    const where = { scopeId: row.scopeId, collaborationId: row.id, nodeId: { in: [...node.dependsOn] } };
    const assigned = await tx.aiCollaborationDispatch.findMany({ where, include: { task: { select: {
      ...rootTaskEvidence, status: true, archivedAt: true, cancelRequestedAt: true, audience: true, ownerKind: true, scopeKind: true,
      sceneCode: true, sceneVersion: true, scope: { select: { tenantId: true, workspaceId: true } }
    } } } });
    const inputs = await tx.aiCollaborationPlanNode.findMany({ where: { ...where, planRevision: row.planRevision } });
    const completed = await tx.aiRun.findMany({ where: { scopeId: row.scopeId, taskId: { in: assigned.map(item => item.taskId) },
      actorKind: 'USER', actorId: row.ownerId, status: 'SUCCEEDED', endedAt: { not: null } },
      distinct: ['taskId'], select: { taskId: true } });
    for (const id of node.dependsOn) {
      const parent = plan.nodes.find(item => item.nodeId === id);
      const dispatch = assigned.find(item => item.nodeId === id);
      const source = inputs.find(item => item.nodeId === id);
      if (!parent || !dispatch || !source || source.taskKey !== parent.taskKey || source.dispatchKey !== parent.dispatchKey
        || dispatch.dispatchKey !== parent.dispatchKey || dispatch.planRevision > row.planRevision
        || dispatch.inputHash !== source.inputHash || dispatch.inputRevision !== source.inputRevision) throw conflict();
      const task = dispatch.task;
      if (task.id !== dispatch.taskId || task.archivedAt || task.ownerKind !== 'USER'
        || task.audience !== 'OPERATOR' || task.scopeKind !== row.scopeKind || task.sceneCode !== row.templateId
        || task.sceneVersion !== String(row.templateVersion)) throw conflict();
      assertTaskInput(row, parent, source, task);
      // 只有已装模板的来源清单能逐项绑定缺项。首期 CRM 原输入要求每个专业岗位交付。
      if (sources && 'template' in policy && task.status === 'FAILED'
        && await isAccountedOptionalFailureOn(tx, row, parent, node, policy.roles[parent.role], task)) continue;
      if (task.status !== 'SUCCEEDED' || !completed.some(run => run.taskId === task.id)
        || await aiTaskHasUnresolvedEffects(tx, row.scopeId, task.id, { kind: 'TENANT',
          tenantId: task.scope.tenantId, workspaceId: task.scope.workspaceId })
        || !await isStoppedRunAccountedOn(tx, row, task.id, policy.resources.total)) throw conflict();
    }
  }

  /** 持有租户 scope 和根锁后核对。原步骤、未决占用与运行租约各自构成在途证据。
   * 等待人工时释放空闲槽，等待外部核对时保留未知调用和原准入占用。 */
  async function assertDispatchCapacity(tx: Tx, row: Collaboration, taskId: string, now: Date) {
    const policy = readAiCollaborationPolicySnapshot(row);
    // 旧任务可能已从审批等待恢复，却没有领到派发。只有原分析完成、待办从未启动、
    // 两层租约均已结束且无占用证据，才按空闲计数。再次领取仍须重新核权和抢占并发。
    const settled: Prisma.AiGatewayAccountingReceiptWhereInput = {
      state: 'dispatched', usageHash: { not: null }, inputTokens: { not: null }, outputTokens: { not: null },
      reservation: { status: 'settled', dispatchState: 'completed', ledger: { some: { kind: { in: ['settle', 'reconcile'] } } } }
    };
    const released: Prisma.AiGatewayAccountingReceiptWhereInput = {
      state: 'cancelled', usageHash: null,
      reservation: { status: 'released', dispatchState: 'not_dispatched', ledger: { some: { kind: 'release' } } }
    };
    const idleApproval: Prisma.AiTaskWhereInput = {
      sceneCode: AI_CRM_RENEWAL_TEMPLATE_V1.id, sceneVersion: String(AI_CRM_RENEWAL_TEMPLATE_V1.version),
      cancelRequestedAt: null,
      collaborationDispatches: { some: { nodeId: 'coordinator:1', leaseExpiresAt: { lte: now } } },
      executionBudget: { is: { reservedSteps: 0n, reservedCalls: 0n, reservedActiveMs: 0n, reservedOutputBytes: 0n } },
      runs: { none: { sequence: { not: 1 } }, some: {
        sequence: 1, status: 'RUNNING', endedAt: null,
        OR: [{ leaseOwnerId: null, leaseExpiresAt: null }, { leaseOwnerId: { not: null }, leaseExpiresAt: { lte: now } }],
        preparations: { none: { completedAt: null } }, overheads: { none: { completedAt: null } },
        executionCharges: { none: { status: { in: ['RESERVED', 'UNKNOWN'] } } },
        steps: { some: { sequence: 2, toolCode: 'crm.customer-task.create-self', toolVersion: '1',
          status: 'PENDING', effect: 'NONE', revision: 1, errorCode: null, resultRef: null,
          executionCharges: { none: {} }, executionPhases: { none: {} }, gatewayInvocations: { none: {} }, resultArtifacts: { none: {} },
          proposalActions: { some: { proposalVersion: { currentFor: { some: { status: 'CONFIRMED' } },
            approvals: { some: { decision: 'APPROVED' } } } } } } }
      } },
      steps: { some: { sequence: 1, toolCode: AI_TEXT_MODEL_STEP_CODE, toolVersion: AI_TOOL_DRAFT_VERSION,
          status: 'SUCCEEDED', effect: 'NONE', resultRef: { not: null },
          gatewayInvocations: { some: { accountingReceipts: { some: settled } },
            none: { accountingReceipts: { none: { OR: [settled, released] } } } } },
        none: { OR: [{ sequence: { gt: 2 } }, { proposalActions: { some: { consumptions: { some: {} } } } }] } }
    };
    const active: Prisma.AiTaskWhereInput = { scopeId: row.scopeId, id: { not: taskId },
      // 企业上限跨模板累计。同一协作的并发仍按原根单独收紧。
      AND: [{ OR: [{ rootCollaborations: { some: { scopeId: row.scopeId } } },
        { collaborationDispatches: { some: { scopeId: row.scopeId } } }] }], OR: [
        { status: 'RUNNING', NOT: idleApproval },
        { runs: { some: { leaseOwnerId: { not: null }, leaseExpiresAt: { gt: now } } } },
        { steps: { some: { OR: [{ status: { in: ['RUNNING', 'UNKNOWN'] } }, { effect: 'POSSIBLE' }] } } },
        // WAITING_EXTERNAL 也可能是准入应答丢失，步骤还在 PENDING。只有原步骤已有结论才可释放。
        { status: 'WAITING_EXTERNAL', OR: [{ steps: { none: {} } }, { steps: { some: { status: 'PENDING' } } }] },
        { status: { in: ['WAITING_EXTERNAL', 'CANCEL_REQUESTED'] }, runs: { some: { OR: [
          { leaseOwnerId: { not: null } }, { leaseExpiresAt: { not: null } },
          { executionCharges: { some: { status: { in: ['RESERVED', 'UNKNOWN'] } } } }
        ] } } },
        { status: 'QUEUED', collaborationDispatches: { some: { leaseExpiresAt: { gt: now } } } }
      ] };
    const tenantActive = await tx.aiTask.count({ where: active, take: policy.maxTenantConcurrent });
    if (tenantActive >= policy.maxTenantConcurrent) throw unavailable();
    if (tenantActive < policy.maxConcurrent) return;
    const rootActive = await tx.aiTask.count({ where: { AND: [active, { OR: [
      { id: row.rootTaskId }, { collaborationDispatches: { some: { scopeId: row.scopeId, collaborationId: row.id } } }
    ] }] } });
    if (rootActive >= policy.maxConcurrent) throw unavailable();
  }

  async function dispatchPurpose(tx: Tx, row: Collaboration, taskId: string) {
    const task = await tx.aiTask.findUnique({ where: { scopeId_id: { scopeId: row.scopeId, id: taskId } } });
    if (!task || task.ownerId !== row.ownerId || task.ownerKind !== 'USER' || task.scopeKind !== 'TENANT'
      || task.audience !== 'OPERATOR' || task.sceneCode !== row.templateId || task.sceneVersion !== String(row.templateVersion)) throw denied();
    // An expired scheduler lease is never non-dispatch evidence. Only the
    // untouched original first Run can start; every other case reads/reconciles
    // the original Task/Run/Step under its separate recovery permission.
    if (task.status !== 'QUEUED' || task.cancelRequestedAt) return 'original_only' as const;
    const runs = await tx.aiRun.findMany({ where: { scopeId: row.scopeId, taskId }, take: 2 });
    if (runs.length !== 1 || runs[0].status !== 'QUEUED' || runs[0].sequence !== 1
      || runs[0].fencingToken.toFixed(0) !== '0' || runs[0].leaseOwnerId !== null || runs[0].leaseExpiresAt !== null
      || await tx.aiStep.findFirst({ where: { scopeId: row.scopeId, taskId }, select: { id: true } })
      || await tx.aiTaskExecutionCharge.findFirst({ where: { scopeId: row.scopeId, taskId }, select: { chargeId: true } }))
      return 'original_only' as const;
    return 'new_work' as const;
  }

  // 通用模板可以由专业岗位办理，提案 ID 不等于步骤 ID。领取只认已登记、
  // 从未启动的原动作。执行中按同一批准与计划复验定位，消费仍由 Core 原事务负责。
  async function approvedNodeOn(tx: Tx, row: Collaboration, node: Plan['nodes'][number],
    step: ApprovedStep, expected: z.infer<typeof approvedVersion>,
    holderId: string, before?: Pick<ApprovalCheck, 'status' | 'taskRevision'>) {
    const { scopeId } = row, { taskId, runId, stepId, actionId } = step;
    const { proposalId, proposalRevision, reviewedPayloadHash } = expected;
    const key = { scopeId, taskId };
    const saved = await tx.aiStep.findFirst({ where: { ...key, id: stepId, runId, actionId },
      include: { task: { select: { ...rootTaskEvidence, status: true, revision: true, cancelRequestedAt: true,
        scope: { select: { tenantId: true, workspaceId: true } } } }, run: { include: { executionPlan: true } } } });
    if (!saved || saved.id !== stepId || saved.scopeId !== scopeId || saved.taskId !== taskId || saved.runId !== runId
      || saved.actionId !== actionId || !saved.inputRef) throw conflict();
    const { task, run, requestFingerprint: fingerprint } = saved, { tenantId } = task.scope;
    if (task.id !== taskId || task.scopeId !== scopeId || task.ownerId !== row.ownerId || task.cancelRequestedAt
      || !tenantId || task.scope.workspaceId !== null || run.id !== runId || run.scopeId !== scopeId || run.taskId !== taskId
      || run.actorKind !== 'USER' || run.actorId !== row.ownerId || !run.startedAt
      || await tx.aiRun.findFirst({ where: { ...key, id: { not: runId }, OR: [{ sequence: { gte: run.sequence } },
        { endedAt: null }, { status: { notIn: ['SUCCEEDED', 'PARTIALLY_SUCCEEDED', 'FAILED', 'CANCELLED'] } },
        { leaseOwnerId: { not: null } }, { leaseExpiresAt: { not: null } }] }, select: { id: true } })) throw conflict();
    const original = run.executionPlan, plan = aiTaskRunPlanSchema.safeParse(original?.payload).data;
    const goal = plan?.goalPlan, action = goal?.graph.nodes.find(n => n.id === goal.graph.executionNodeIds[saved.sequence - 1]);
    if (!original || original.scopeId !== scopeId || original.taskId !== taskId || original.runId !== runId
      || !plan || plan.runId !== runId || plan.taskId !== taskId || plan.taskRevision > task.revision
      || original.planHash !== requestFingerprint(plan) || !goal || goal.graph.planRevision !== run.sequence
      || goal.goal.source.inputRef !== task.inputRef || goal.goal.source.inputHash !== task.inputHash
      || goal.goal.source.inputRevision !== task.inputRevision || goal.goal.frozenScope.tenantId !== tenantId
      || goal.goal.frozenScope.workspaceId !== null || !action || !(isAiOriginalCommitNode(goal.goal, action)
        || action.kind === 'draft_prepare' && action.effectLevel === 'draft' && action.operation === 'idempotent')
      || action.approval !== 'original_proposal_required' || action.tool.code !== saved.toolCode
      || action.tool.version !== saved.toolVersion || action.binding.runId !== runId
      || aiStepActionId(aiPersistenceScopeColumns({ kind: 'tenant', tenantId }), taskId, action.binding.registrationRef) !== actionId)
      throw conflict();
    const role = binding && installedAiCollaboration(binding).nodes.find(entry => entry.id === node.role);
    if (!role || !('reference' in node) || requestFingerprint(role.reference) !== requestFingerprint(node.reference)
      || role.reference.coreId !== action.capability.coreId || !role.role.capabilities.some(entry =>
        entry.effectLevel === action.effectLevel && entry.tool.code === saved.toolCode && entry.tool.version === saved.toolVersion
        && entry.capability.id === action.capability.id && entry.capability.version === action.capability.version)) throw denied();
    const decision = await tx.aiApproval.findFirst({ where: { ...key, proposalId, proposalRevision,
      actorKind: 'USER', actorId: row.ownerId, audience: 'OPERATOR', decision: 'APPROVED', payloadHash: reviewedPayloadHash,
      proposalVersion: { proposal: { currentRevision: proposalRevision, status: 'CONFIRMED' },
        actions: { some: { actionId, requestFingerprint: fingerprint } } } }, select: { id: true, issuedAt: true,
      expiresAt: true, proposalVersion: { select: { expiresAt: true } } } });
    const input = await tx.aiTaskActionInput.findFirst({ where: { ...key, runId, id: saved.inputRef,
      registrationRef: action.binding.registrationRef, toolCode: saved.toolCode, toolVersion: saved.toolVersion,
      fingerprint }, select: { expiresAt: true } });
    const now = clock();
    if (!input || !decision || decision.expiresAt.getTime() !== decision.proposalVersion.expiresAt.getTime()
      || !(decision.issuedAt <= now && now < decision.expiresAt)) throw denied();
    const deadline = new Date(Math.min(input.expiresAt.getTime(), decision.expiresAt.getTime(),
      goal.goal.deadline === null ? Infinity : Date.parse(goal.goal.deadline)));
    if (!(deadline > now)) throw denied();
    if (before) {
      // 没有原收据不等于从未办理。步骤、准入、双账及未释放租约分别核对。
      if (task.status !== before.status || task.revision !== before.taskRevision || run.status !== 'RUNNING' || run.endedAt
        || saved.status !== 'PENDING' || saved.effect !== 'NONE' || saved.revision !== 1 || saved.resultRef !== null || saved.errorCode !== null
        || await tx.aiApprovalConsumption.findFirst({ where: { ...key, actionId }, select: { actionId: true } })
        || !await tx.aiStep.findFirst({ where: { ...key, id: stepId, runId, actionId,
          executionCharges: { none: {} }, executionPhases: { none: {} }, gatewayInvocations: { none: {} },
          resultArtifacts: { none: {} }, run: { preparations: { none: { completedAt: null } },
            overheads: { none: { completedAt: null } } } }, select: { id: true } })
        || await hasUnsettledApprovedDispatchOn(tx, scopeId, taskId, tenantId)
        || !await isStoppedRunAccountedOn(tx, row, taskId, readAiCollaborationPolicySnapshot(row).resources.total)) throw conflict();
    } else if (run.leaseOwnerId !== null && (run.leaseOwnerId !== holderId || !run.leaseExpiresAt || run.leaseExpiresAt <= now)) {
      throw denied();
    }
    const approved = parse(approvedDispatch, { taskId, runId, stepId, actionId, proposalId, proposalRevision,
      reviewedPayloadHash, approvalId: decision.id });
    return { approved, deadline, planHash: original.planHash, requestFingerprint: fingerprint };
  }

  /** The first template's approval covers a second Step on its sole Run,
   * never a successor Run. A role-plan revision alone does not change this. */
  async function assertPendingApproval(tx: Tx, row: Collaboration, expected: z.infer<typeof approvedVersion>,
    status: 'RUNNING' | 'WAITING_CONFIRMATION' = 'RUNNING', taskRevision?: number) {
    if (binding) throw denied();
    const { proposalId, proposalRevision, reviewedPayloadHash } = expected;
    const key = { scopeId: row.scopeId, taskId: row.rootTaskId };
    const [analysis, pending, extra] = await tx.aiStep.findMany({ where: key, orderBy: { sequence: 'asc' }, take: 3 });
    if (!analysis || !pending || extra || analysis.sequence !== 1 || analysis.status !== 'SUCCEEDED' || !analysis.resultRef || pending.id !== proposalId
      || pending.sequence !== 2 || pending.status !== 'PENDING' || pending.effect !== 'NONE' || pending.revision !== 1
      || pending.errorCode !== null || pending.resultRef !== null || pending.runId !== analysis.runId
      || pending.toolCode !== 'crm.customer-task.create-self' || pending.toolVersion !== '1') throw conflict();
    const [approval, duplicate] = await tx.aiApproval.findMany({ where: { ...key, proposalId }, take: 2 });
    if (!approval || duplicate || approval.proposalRevision !== proposalRevision || approval.payloadHash !== reviewedPayloadHash
      || approval.decision !== 'APPROVED' || approval.actorKind !== 'USER' || approval.actorId !== row.ownerId
      || approval.audience !== 'OPERATOR' || approval.expiresAt <= clock() || approval.issuedAt > clock()
      || !await tx.aiProposal.findFirst({ where: { ...key, id: proposalId, status: 'CONFIRMED', currentRevision: proposalRevision,
        currentVersion: { payloadHash: reviewedPayloadHash, expiresAt: approval.expiresAt, actions: { some: {
          sequence: 1, actionId: pending.actionId, requestFingerprint: pending.requestFingerprint } } } }, select: { id: true } })
      || !await tx.aiTask.findFirst({ where: { id: row.id, scopeId: row.scopeId, status, revision: taskRevision,
        cancelRequestedAt: null, runs: { none: { sequence: { not: 1 } } } } })
      || !await tx.aiRun.findFirst({ where: { ...key, id: pending.runId, status: 'RUNNING', sequence: 1,
        actorKind: 'USER', actorId: row.ownerId, leaseOwnerId: null, leaseExpiresAt: null, endedAt: null,
        preparations: { none: { completedAt: null } }, overheads: { none: { completedAt: null } },
        executionPhases: { none: { stepId: pending.id } }, gatewayInvocations: { none: { stepId: pending.id } } } })
      || await tx.aiApprovalConsumption.findFirst({ where: key })
      || await tx.aiTaskResultArtifact.findFirst({ where: { ...key, stepId: pending.id }, select: { id: true } })
      || await tx.aiTaskExecutionCharge.findFirst({ where: { ...key, OR: [{ stepId: pending.id }, { status: { in: ['RESERVED', 'UNKNOWN'] } }] } })) throw conflict();
    return approval.expiresAt;
  }

  // 旧宿主可能只恢复了任务，新宿主也可能在领取后、启动前中断。
  // 只把未启动的原步骤恢复到等待点，保留原决定、操作键和 Run。
  async function restoreApprovalWait(tx: Tx, row: Collaboration, expected?: z.infer<typeof approvedVersion>) {
    const { scopeId, rootTaskId: taskId } = row;
    const task = await tx.aiTask.findFirst({ where: { scopeId, id: taskId, status: 'RUNNING' }, select: { revision: true } });
    if (!task) {
      if (expected) throw conflict();
      return;
    }
    const dispatch = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_collaborationId_nodeId: {
      scopeId, collaborationId: row.id, nodeId: 'coordinator:1' } } });
    if (!dispatch || dispatch.taskId !== taskId || dispatch.leaseExpiresAt > clock()) throw conflict();
    const decision = await tx.aiApproval.findFirst({ where: { scopeId, taskId, decision: 'APPROVED' },
      select: { proposalId: true, proposalRevision: true, payloadHash: true } });
    if (!decision || expected && (expected.proposalId !== decision.proposalId || expected.proposalRevision !== decision.proposalRevision
      || expected.reviewedPayloadHash !== decision.payloadHash)) throw conflict();
    await assertPendingApproval(tx, row, { proposalId: decision.proposalId, proposalRevision: decision.proposalRevision,
      reviewedPayloadHash: decision.payloadHash });
    const lease = await holdIdleRun(tx, row, row.expiresAt, 'RUNNING');
    const waiting = await transitionOn(tx, lease, task.revision, 'waiting_confirmation');
    await releaseIdleRun(tx, scopeId, lease, waiting.lease.revision);
  }

  async function assertDispatchOn(tx: Tx, value: unknown, reference: AiTaskTransactionReference) {
    // Queue/HTTP data is a locator, not custody. A claimant must obtain a fresh
    // current-authorized receipt in this binding before entering any Native.
    const lease = value && typeof value === 'object' ? claims.get(value) : undefined;
    if (!lease) throw denied();
    const row = await locked(tx, lease.collaborationId, 'read_metadata');
    const original = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_collaborationId_nodeId: {
      scopeId: row.scopeId, collaborationId: row.id, nodeId: lease.nodeId
    } } });
    if (!original || original.taskId !== lease.taskId || original.dispatchKey !== lease.dispatchKey
      || original.holderId !== lease.holderId) throw conflict();
    if (reference.kind === 'task_control' && reference.operation) {
      if (!('holderId' in reference) || reference.holderId !== lease.holderId
        || lease.approved && (!('runId' in reference) || reference.runId !== lease.approved.runId)
        || lease.reconcile && (!('runId' in reference) || reference.runId !== lease.reconcile.runId)) throw denied();
      if (reference.operation === 'claim_recovery_run' && (!lease.reconcile || !('expectedTaskRevision' in reference)
        || reference.expectedTaskRevision !== lease.reconcile.participantRevision)) throw denied();
    }
    // Pause and cancellation retire work custody immediately. Let only the
    // original holder surrender its Run under the independent release policy.
    // The Run repository still compares holder, revisions, fence and deadline.
    if (reference.kind === 'task_control' && reference.operation === 'release_run') {
      if (reference.taskId !== original.taskId || original.fence < BigInt(lease.fence)) throw denied();
      await authority.actionOn(tx, original.taskId, 'release_run');
      return;
    }
    if (String(original.fence) !== lease.fence
      || original.leaseExpiresAt.getTime() !== lease.leaseExpiresAt.getTime() || original.leaseExpiresAt <= clock()) throw conflict();
    const taskId = reference.kind === 'task' || reference.kind === 'task_control' ? reference.taskId
      : reference.kind === 'step' ? (await tx.aiStep.findUnique({ where: { id: reference.stepId }, select: { taskId: true } }))?.taskId
        : reference.kind === 'invocation' ? (await tx.aiGatewayInvocation.findUnique({ where: {
          scopeId_callId: { scopeId: row.scopeId, callId: reference.callId } }, select: { taskId: true } }))?.taskId : undefined;
    if (taskId !== original.taskId) throw denied();
    if (lease.purpose === 'new_work') {
      if (binding && lease.planRevision !== row.planRevision) throw conflict();
      const grant = await currentGrant(tx, row);
      if (original.grantId !== grant.id) throw denied();
      const plan = await planOn(tx, row), node = plan?.nodes.find(node => node.nodeId === original.nodeId);
      if (!node || node.dispatchKey !== original.dispatchKey || original.planRevision < 1 || original.planRevision > row.planRevision) throw conflict();
      const participant = await verifyDispatchInput(tx, row, node, original);
      if (lease.approved) {
        const bound = lease.approved;
        if (!binding || bound.taskId !== taskId || reference.kind === 'step' && reference.stepId !== bound.stepId
          || reference.kind === 'invocation') throw denied();
        const current = await approvedNodeOn(tx, row, node, bound, bound, lease.holderId);
        if (current.approved.approvalId !== bound.approvalId || current.planHash !== bound.planHash
          || current.requestFingerprint !== bound.requestFingerprint || current.deadline <= clock()) throw conflict();
      }
      if (await tx.aiRun.findFirst({ where: { scopeId: row.scopeId, taskId: original.taskId,
        AND: [{ leaseOwnerId: { not: null } }, { leaseOwnerId: { not: lease.holderId } }] }, select: { id: true } })) throw conflict();
      return { participant, collaborationId: row.id, nodeId: node.nodeId, dispatchKey: node.dispatchKey,
        dispatchPlanRevision: original.planRevision, collaborationPlanRevision: row.planRevision };
    } else {
      // Recovery custody does not permit ordinary model/business invocation.
      // The original Task policy must independently admit this read/release.
      if (reference.kind !== 'task_control' || reference.operation && !['claim_recovery_run', 'release_run'].includes(reference.operation)) throw denied();
      await authority.actionOn(tx, original.taskId, reference.operation ?? 'read_step_terminal');
      if (sources) {
        const plan = await planOn(tx, row), node = plan?.nodes.find(item => item.nodeId === original.nodeId);
        if (!node) throw denied();
        await verifyDispatchInput(tx, row, node, original, 'reconcile');
      }
    }
  }

  // 首期协调岗位仅按固定的分析/提案步骤转换。通用续接只推进原批准动作所在任务。
  // 两者都走 Runner 原事件与修订，协作不另存一份任务状态。
  async function transitionOn(tx: Tx, lease: AiTaskRunnerLease, revision: number,
    to: 'waiting_input' | 'waiting_confirmation' | 'running', approved?: ApprovedStep) {
    const { taskId, runId, holderId, fencingToken } = lease;
    const access = async () => aiTaskAccessFromContext(await authority.actionOn(tx, taskId, 'transition_task'), taskId, clock());
    const caller = await access();
    const task = await tx.aiTask.findFirst({ where: caller.where, select: taskTransitionSelect });
    if (!task || task.cancelRequestedAt || task.revision !== revision) throw conflict();
    const command: TaskTransitionCommand = { taskId, expectedRevision: revision, to,
      reason: to === 'waiting_input' ? 'input_required' : to === 'waiting_confirmation' ? 'confirmation_required' : 'resume',
      lease: { runId, holderId, fencingToken, revision: lease.revision } };
    const rows = await lockTaskTransition(tx, caller, task, command, () => {});
    if (approved) {
      const pending = rows.find(step => step.id === approved.stepId);
      if (!binding || to !== 'running' || task.status !== 'WAITING_CONFIRMATION' || task.id !== approved.taskId
        || !pending || runId !== approved.runId || pending.runId !== runId || pending.actionId !== approved.actionId
        || pending.status !== 'PENDING' || pending.effect !== 'NONE' || pending.revision !== 1) throw conflict();
    } else if (rows.some(step => step.runId !== runId) || rows[0]?.status !== 'SUCCEEDED'
      || rows.length !== (to === 'waiting_confirmation' || task.status === 'WAITING_CONFIRMATION' ? 2 : 1)
      || rows[1] && (rows[1].status !== 'PENDING' || rows[1].effect !== 'NONE')) throw conflict();
    const result = await recordTaskTransition(tx, caller, task, rows, command, false, access);
    if (!result.runRevision) throw conflict();
    return { taskRevision: result.event.taskRevision, lease: { ...lease, revision: result.runRevision } };
  }

  return Object.freeze({
    template,
    async stopRejectedOn(tx: Tx, decision: Readonly<AiApprovalRecord>) {
      const { taskId, scopeId, proposalId, proposalRevision, payloadHash, approvalId } = decision;
      return transactions.withHeldAiTaskTransaction(tx, { kind: 'task_control', taskId }, async () => {
        const root = await locked(tx, taskId, 'transition_task');
        if (root.scopeId !== scopeId || root.ownerId !== decision.actorId || decision.decision !== 'rejected'
          || !await tx.aiApproval.findFirst({ where: { scopeId, taskId, proposalId, proposalRevision, payloadHash,
            id: approvalId, actorKind: 'USER', actorId: root.ownerId, audience: 'OPERATOR', decision: 'REJECTED' } })
          || !await tx.aiStep.findFirst({ where: { scopeId, taskId, id: proposalId, status: 'PENDING', effect: 'NONE',
            task: { status: 'WAITING_CONFIRMATION' } } })
          || await tx.aiApprovalConsumption.findFirst({ where: { scopeId, taskId } })) throw conflict();
        await stopCoordinatorOn(tx, root);
      });
    },
    async waitForFieldsOn(tx: Tx, lease: AiTaskRunnerLease, revision: number) {
      return transactions.withHeldAiTaskTransaction(tx, { kind: 'task', taskId: lease.taskId }, async () => {
        const row = await locked(tx, lease.taskId, 'transition_task');
        await currentGrant(tx, row);
        return transitionOn(tx, lease, revision, 'waiting_input');
      });
    },
    /** 停止期间的在途步骤仍由原 Runner 核账。释放后只结算已核清的原步骤，
     * 不把取消请求当作没有业务结果的证明。 */
    async settleStoppedRun(claim: object, checkReceipt?: (tx: Tx, resultRef: string) => Promise<void>) {
      const lease = claims.get(claim);
      if (!lease?.reconcile || lease.purpose !== 'original_only') throw denied();
      const { taskId, collaborationId, reconcile: original } = lease;
      return transact(collaborationId, async tx => {
        const reference = { kind: 'task_control', taskId, operation: 'claim_recovery_run',
          runId: original.runId, holderId: lease.holderId, expectedTaskRevision: original.participantRevision } as const;
        await assertDispatchOn(tx, claim, reference);
        const root = await locked(tx, collaborationId, 'read_metadata');
        if (!root.cancelRequestedAt) throw conflict();
        const key = { taskId, scopeId: root.scopeId };
        const run = await tx.aiRun.findFirst({ where: { ...key, id: original.runId, actorKind: 'USER', actorId: root.ownerId,
          status: 'RUNNING', endedAt: null, leaseOwnerId: null, leaseExpiresAt: null }, select: { sequence: true } });
        if (!run) throw conflict();
        if (run.sequence !== 1) {
          const dispatch = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_taskId: key } });
          const node = (await planOn(tx, root))?.nodes.find(item => item.nodeId === lease.nodeId);
          const actor = await authority.actionOn(tx, taskId, 'claim_recovery_run');
          if (!dispatch || !node || actor.scope.kind !== 'tenant') throw denied();
          await verifyDispatchInput(tx, root, node, dispatch, 'reconcile');
          await verifySuccessorOn(tx, root, dispatch, original, run.sequence, actor.scope.tenantId);
        }
        const steps = await tx.aiStep.findMany({ where: { ...key, runId: original.runId }, orderBy: { sequence: 'desc' }, take: 3 });
        const last = steps[0];
        if (!last || last.id !== original.stepId || steps.length > (taskId === collaborationId ? 2 : 1)
          || steps.some((step, index) => step.runId !== original.runId || step.sequence !== steps.length - index
            || index > 0 && (step.status !== 'SUCCEEDED' || !step.resultRef || step.effect !== 'NONE'))) throw conflict();
        if (last.status === 'PENDING') {
          const context = await authority.actionOn(tx, taskId, 'claim_recovery_run');
          if (context.scope.kind !== 'tenant' || !await canSettlePendingCancellation(tx, root.scopeId, taskId, last.id,
            context.scope.tenantId)) throw conflict();
        } else {
          if (!checkReceipt || !last.resultRef || !['SUCCEEDED', 'FAILED'].includes(last.status)) throw conflict();
          if (last.effect === 'COMMITTED') {
            if (taskId !== collaborationId || last.sequence !== 2) throw conflict();
            await checkReceipt(tx, last.resultRef);
          } else if (await tx.aiApprovalConsumption.findFirst({ where: key, select: { actionId: true } })) throw conflict();
        }
        const task = await tx.aiTask.findFirst({ where: { id: taskId, scopeId: root.scopeId, status: 'CANCEL_REQUESTED',
          // 核对仅可补记最后一步的一次结果。任何其他修订都需重新打开原任务。
          revision: { in: [original.participantRevision, original.participantRevision + 1] } }, select: { revision: true } });
        if (!task) throw conflict();
        await settleStoppedOn(tx, root, taskId, task.revision, 'RUNNING', lease.leaseExpiresAt, 'claim_recovery_run',
          run.sequence === 1 ? undefined : original.runId);
        await assertDispatchOn(tx, claim, reference);
        await change(tx, root, {});
      });
    },
    /** 只有原分析已核清、第二步从未登记时，才把中断的负责人退回待填写。
     * 原 Run 核账退出后另取短租约，两次状态变更和最后的原账复核一起提交。 */
    async restoreInputWait(claim: object, check: (tx: Tx) => Promise<void>) {
      const lease = claims.get(claim);
      if (!lease?.reconcile || lease.purpose !== 'original_only' || lease.nodeId !== 'coordinator:1'
        || lease.taskId !== lease.collaborationId) throw denied();
      const { taskId, reconcile: original } = lease;
      return transact(taskId, async tx => {
        await assertDispatchOn(tx, claim, { kind: 'task_control', taskId });
        const root = await locked(tx, taskId, 'transition_task'), { scopeId } = root;
        if (root.cancelRequestedAt || root.expiresAt <= clock()) throw denied();
        const task = await tx.aiTask.findFirst({ where: { id: taskId, scopeId, cancelRequestedAt: null,
          status: { in: ['RUNNING', 'WAITING_EXTERNAL'] }, proposals: { none: {} },
          revision: { in: [original.participantRevision, original.participantRevision + 1] },
          steps: { some: { id: original.stepId, runId: original.runId, sequence: 1, status: 'SUCCEEDED', resultRef: { not: null } },
            none: { sequence: { gt: 1 } } } },
          select: { revision: true, status: true, scope: { select: { tenantId: true } } } });
        if (!task?.scope.tenantId) throw conflict();
        await check(tx);
        const held = await holdIdleRun(tx, root, root.expiresAt, 'RUNNING');
        const current = task.status === 'WAITING_EXTERNAL' ? await transitionOn(tx, held, task.revision, 'running')
          : { lease: held, taskRevision: task.revision };
        const paused = await transitionOn(tx, current.lease, current.taskRevision, 'waiting_input');
        await releaseIdleRun(tx, scopeId, held, paused.lease.revision);
        if (await aiTaskHasUnsettledExecution(tx, scopeId, taskId, { kind: 'TENANT', tenantId: task.scope.tenantId, workspaceId: null }))
          throw conflict();
        await assertDispatchOn(tx, claim, { kind: 'task_control', taskId });
        if (root.expiresAt <= clock()) throw denied();
        await change(tx, root, {});
      });
    },
    /** A member response may move only an idle, measured original Run. The short
     * lease exists only within this transaction. It cannot invoke any tool. */
    async continueCoordinator<T>(command: { taskId: string; expectedRevision: number; taskRevision: number;
      from: 'WAITING_INPUT' | 'WAITING_CONFIRMATION' },
      participant: (tx: Tx, current: { taskRevision: number; lease: AiTaskRunnerLease }) => Promise<{ result: T;
        taskRevision: number; runRevision: number }>) {
      const { taskId, from } = command;
      return transact(taskId, async tx => {
        const root = await locked(tx, taskId, 'transition_task');
        const { scopeId } = root;
        const grant = await currentGrant(tx, root);
        if (root.revision !== command.expectedRevision) throw conflict();
        const task = await tx.aiTask.findFirst({ where: { scopeId, id: taskId, status: from, revision: command.taskRevision,
          cancelRequestedAt: null }, select: { id: true } });
        const scope = await tx.aiScope.findUnique({ where: { id: scopeId } });
        if (!task || !scope?.tenantId
          || await aiTaskHasUnsettledExecution(tx, scopeId, taskId, { tenantId: scope.tenantId, kind: 'TENANT', workspaceId: null })) throw conflict();
        const lease = await holdIdleRun(tx, root, grant.expiresAt, 'RUNNING');
        // 兼容分开恢复的旧宿主。恢复本身也必须经过并发检查。
        if (from === 'WAITING_CONFIRMATION') await assertDispatchCapacity(tx, root, taskId, clock());
        const resumed = await transitionOn(tx, lease, command.taskRevision, 'running');
        const saved = await participant(tx, resumed);
        let releaseRevision = resumed.lease.revision;
        if (from === 'WAITING_INPUT') {
          if (saved.taskRevision !== resumed.taskRevision + 1 || saved.runRevision !== resumed.lease.revision + 1) throw conflict();
          const paused = await transitionOn(tx, { ...lease, revision: saved.runRevision }, saved.taskRevision, 'waiting_confirmation');
          releaseRevision = paused.lease.revision;
        } else if (saved.taskRevision !== resumed.taskRevision || saved.runRevision !== releaseRevision) throw conflict();
        await releaseIdleRun(tx, scopeId, lease, releaseRevision);
        // Invalidate custody from analysis even if its lease has time left.
        const changed = await tx.aiCollaborationDispatch.updateMany({ where: { scopeId, collaborationId: taskId,
          taskId, nodeId: 'coordinator:1' }, data: { fence: { increment: 1n }, leaseExpiresAt: clock() } });
        if (changed.count !== 1) throw conflict();
        await currentGrant(tx, root);
        await change(tx, root, {});
        return saved.result;
      });
    },
    /** Used by the original Native participant before/after every child write;
     * the returned lease alone is neither business permission nor a Run lease. */
    async assertDispatchOn(tx: Tx, value: unknown, reference: AiTaskTransactionReference) {
      await assertDispatchOn(tx, value, reference);
    },

    /** 协作与执行独立修订。仅在原派发和 Run 同时有效时返回当前关联，不从岗位版本推断执行版本。 */
    async resolveExecutionPlanOn(tx: Tx, claim: object, plans: Pick<TaskRunPlanRepository, 'resolveVersion'>,
      metadata: AiTaskRunnerTaskMetadata, run: AiTaskRunnerLease, expected?: AiTaskPlanVersionDraft) {
      const held = claims.get(claim), args = structuredClone({ metadata, run, expected });
      if (!held || held.purpose !== 'new_work' || held.taskId !== args.metadata.taskId || args.run.taskId !== held.taskId
        || args.run.holderId !== held.holderId || !(Date.parse(args.run.expiresAt) > clock().getTime())) throw denied();
      const readVersion = originalTaskRunVersionReader(plans, db, transactions);
      const ref = { kind: 'task' as const, taskId: held.taskId };
      return withRequiredHeldAiTaskTransaction(transactions, tx, ref, async () => {
        const current = await assertDispatchOn(tx, claim, ref);
        if (!current || current.collaborationPlanRevision !== held.planRevision) throw conflict();
        const { participant: { task, tenantId }, ...role } = current;
        const { plan, version } = await readVersion(args.metadata, args.run, args.expected, tx);
        const goal = plan.goalPlan?.goal;
        if (!goal || goal.source.inputRef !== task.inputRef || goal.source.inputHash !== task.inputHash
          || goal.source.inputRevision !== task.inputRevision || goal.frozenScope.tenantId !== tenantId
          || goal.frozenScope.workspaceId !== null || held.leaseExpiresAt <= clock()) throw denied();
        return { ...role, version };
      });
    },
    async control(value: unknown, verifyBasis: (tx: Tx, root: Readonly<Collaboration>) => Promise<void>) {
      const command = parse(control, value);
      return transact(command.collaborationId, async tx => {
        const row = await locked(tx, command.collaborationId, 'transition_task');
        const { current, coordinator, identity } = await controlOn(tx, row);
        const operationId = requestFingerprint([identity, command]);
        if (current?.lastControlOperationId === operationId) return current;
        if (row.revision !== command.expectedRevision || (current?.controlRevision ?? 0) !== command.expectedControlRevision) throw conflict();
        // 批准写在原提案上，协作修订可能未变。持有根锁后核实决定，避免并发接管把已批准的动作交给人工重填。
        if (command.action === 'human_takeover' && await tx.aiApproval.findFirst({ where: {
          scopeId: row.scopeId, taskId: row.rootTaskId, decision: 'APPROVED' }, select: { id: true } })) throw conflict();
        const args = { identity, taskId: row.id, operationId, expectedControlRevision: command.expectedControlRevision };
        if (command.action === 'resume') {
          await currentGrant(tx, row, 'resume');
          await verifyBasis(tx, row);
          await restoreApprovalWait(tx, row);
        } else if (current?.controlState === 'taken_over_by_human' || command.action === 'pause' && current?.controlState === 'paused') throw conflict();
        const result = command.action === 'resume'
          ? await coordinator.resumeAfterControl({ ...args, acknowledgedBusinessObjects: [] })
          : await coordinator.applyControlAction({ ...args, action: command.action, reason: command.action });
        if (!result.ok) throw conflict();
        // A later resume must never restore custody to a holder from before the pause.
        if (command.action !== 'resume') await tx.aiCollaborationDispatch.updateMany({
          where: { scopeId: row.scopeId, collaborationId: row.id }, data: { fence: { increment: 1n }, leaseExpiresAt: clock() } });
        await change(tx, row, {});
        return result.record;
      });
    },
    async commitManual<T>(value: unknown, save: (tx: Tx, root: Readonly<Collaboration>) =>
      Promise<{ object: GuiBusinessObjectFingerprint; result: T }>) {
      const command = parse(control.omit({ action: true }), value);
      return transact(command.collaborationId, async tx => {
        const row = await locked(tx, command.collaborationId, 'transition_task');
        const { current, coordinator, identity, unsettled } = await controlOn(tx, row);
        if (row.revision !== command.expectedRevision || current?.controlState !== 'taken_over_by_human'
          || current.controlRevision !== command.expectedControlRevision || (await unsettled()).length) throw conflict();
        const { result, object } = await save(tx, row);
        const recorded = await coordinator.recordGuiBusinessMutation({ identity, taskId: row.id, object });
        if (!recorded.ok || row.expiresAt <= clock()) throw conflict();
        await stopCoordinatorOn(tx, row);
        return result;
      });
    },
    /** Reviewing a proposed effect needs the current coordinator, but must not
     * claim a Run, extend the user's grant or re-dispatch a finished step. */
    async assertCoordinatorOn(tx: Tx, taskId: string, expectedRevision?: number) {
      return transactions.withHeldAiTaskTransaction(tx, { kind: 'task_control', taskId }, async () => {
        await input.assertDataAvailable(tx);
        const row = await locked(tx, taskId, 'transition_task');
        // 先核成员已见的修订。旧页遇到暂停或换会话时，可明确告知本次尚未写决定。
        if (expectedRevision !== undefined && row.revision !== expectedRevision) throw conflict();
        const grant = await currentGrant(tx, row), plan = await planOn(tx, row);
        const node = plan?.nodes.find(item => item.nodeId === 'coordinator:1');
        if (!node || !plan || node.taskKey !== row.originalTask.creationKey) throw denied();
        const original = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_collaborationId_nodeId: {
          scopeId: row.scopeId, collaborationId: row.id, nodeId: node.nodeId
        } } });
        if (!original || original.taskId !== taskId || original.grantId !== grant.id) throw denied();
        await verifyDispatchInput(tx, row, node, original);
        return { scopeId: row.scopeId, ownerId: row.ownerId, collaborationRevision: row.revision, planRevision: plan.revision,
          planHash: requestFingerprint(plan), goalHash: row.confirmedInputHash, expiresAt: new Date(grant.expiresAt) };
      });
    },
    /** Same holder and evidence checks as an approved claim. Reviewing never changes the wait or the fence. */
    async assertApprovedReviewOn(tx: Tx, taskId: string, expected: z.infer<typeof approvedVersion>) {
      return transactions.withHeldAiTaskTransaction(tx, { kind: 'task_control', taskId }, async () => {
        const row = await locked(tx, taskId, 'transition_task');
        await currentGrant(tx, row);
        const task = await tx.aiTask.findFirst({ where: { id: taskId, scopeId: row.scopeId }, select: { status: true } });
        if (!task || (task.status !== 'WAITING_CONFIRMATION' && task.status !== 'RUNNING')) throw conflict();
        if (task.status === 'RUNNING') {
          const dispatch = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_collaborationId_nodeId: {
            scopeId: row.scopeId, collaborationId: taskId, nodeId: 'coordinator:1' } } });
          if (!dispatch || dispatch.taskId !== taskId || dispatch.leaseExpiresAt > clock()) throw conflict();
        }
        await assertPendingApproval(tx, row, parse(approvedVersion, expected), task.status);
      });
    },
    /** 原批准后的进程可能在取得 Run 租约、登记执行前退出。只恢复等待点，绝不从核对动作派发。 */
    async reconcileApprovedWait(value: unknown, checkAnalysisOn: (tx: Tx) => Promise<void>) {
      const { collaborationId: taskId, expectedRevision, taskRevision, runId, runRevision, approval } = parse(interruptedApproval, value);
      return transact(taskId, async tx => {
        const root = await locked(tx, taskId, 'transition_task');
        if (root.revision !== expectedRevision || root.cancelRequestedAt || root.expiresAt <= clock()) throw conflict();
        const caller = await authority.actionOn(tx, taskId, 'claim_recovery_run');
        if (caller.scope.kind !== 'tenant' || caller.actor.kind !== 'user' || caller.actor.userId !== root.ownerId) throw denied();
        const { scopeId } = root;
        const dispatch = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_taskId: { scopeId, taskId } } });
        const plan = await planOn(tx, root), node = plan?.nodes.find(item => item.nodeId === 'coordinator:1');
        if (!node || !dispatch || dispatch.nodeId !== node.nodeId || dispatch.collaborationId !== taskId
          || dispatch.leaseExpiresAt > clock()) throw conflict();
        await verifyDispatchInput(tx, root, node, dispatch, 'reconcile');
        const run = await tx.aiRun.findFirst({ where: { id: runId, scopeId, taskId, sequence: 1, revision: runRevision,
          status: 'RUNNING', endedAt: null, actorKind: 'USER', actorId: root.ownerId,
          task: { revision: taskRevision, status: 'RUNNING', cancelRequestedAt: null },
          steps: { some: { id: approval.proposalId, sequence: 2, status: 'PENDING', effect: 'NONE' } } } });
        if (!run) throw conflict();
        await checkAnalysisOn(tx);
        await retireExpiredLease(tx, run, clock());
        await restoreApprovalWait(tx, root, approval);
        const limits = readAiCollaborationPolicySnapshot(root).resources.total;
        if (await aiTaskHasUnsettledExecution(tx, scopeId, taskId, { kind: 'TENANT', tenantId: caller.scope.tenantId, workspaceId: null })
          || !await isStoppedRunAccountedOn(tx, root, taskId, limits) || root.expiresAt <= clock()) throw conflict();
        const revoked = await tx.aiCollaborationDispatch.updateMany({ where: { scopeId, taskId, collaborationId: taskId,
          nodeId: node.nodeId, fence: dispatch.fence, leaseExpiresAt: dispatch.leaseExpiresAt }, data: { fence: { increment: 1n } } });
        if (revoked.count !== 1) throw conflict();
        await change(tx, root, {});
      });
    },
    async claimDispatch(value: unknown, approved?: z.infer<typeof approvedVersion>, approvalCheck?: ApprovalCheck) {
      const command = parse(dispatchClaim, value);
      const expected = approved === undefined ? undefined : parse(approvedVersion, approved);
      if (expected && (command.newWorkOnly || command.reconcile || binding && !approvalCheck)
        || approvalCheck && (!expected || typeof approvalCheck.verifyApprovedOn !== 'function')) throw denied();
      const step = binding && expected ? parse(approvedStep, approvalCheck) : undefined;
      const verify = approvalCheck?.verifyApprovedOn.bind(approvalCheck);
      const status = approvalCheck ? parse(z.enum(['WAITING_CONFIRMATION', 'RUNNING']), approvalCheck.status) : 'RUNNING';
      const taskRevision = approvalCheck && parse(uint, approvalCheck.taskRevision);
      return transact(command.collaborationId, async tx => {
        const row = await locked(tx, command.collaborationId, 'read_metadata');
        const plan = await planOn(tx, row), node = plan?.nodes.find(item => item.nodeId === command.nodeId);
        if (!plan || !node) throw conflict();
        const original = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_collaborationId_nodeId: {
          scopeId: row.scopeId, collaborationId: row.id, nodeId: command.nodeId
        } } });
        if (!original || original.dispatchKey !== node.dispatchKey) throw conflict();
        await authority.actionOn(tx, original.taskId, 'read_metadata');
        let approvalDeadline: Date | undefined;
        let evidence: Awaited<ReturnType<typeof approvedNodeOn>> | undefined;
        if (step) {
          if (step.taskId !== original.taskId) throw denied();
        } else if (expected) {
          if (node.nodeId !== 'coordinator:1' || original.taskId !== row.id) throw denied();
          approvalDeadline = await assertPendingApproval(tx, row, expected, status, taskRevision);
        }
        const purpose = expected ? 'new_work' as const : row.cancelRequestedAt || row.expiresAt <= clock()
          ? 'original_only' as const : await dispatchPurpose(tx, row, original.taskId);
        // 后台新工作不替原成员取得核账租约，也不能借重复唤醒让在途持有者失效。
        if (command.newWorkOnly && purpose !== 'new_work') throw conflict();
        let pendingCancellation = false;
        if (command.reconcile) {
          // 核对必须命中所见的原运行和最后一步。已请求停止的未启动步骤仅允许核账结束。
          const { participantTaskId, participantRevision, runId, stepId } = command.reconcile;
          if (purpose !== 'original_only' || participantTaskId !== original.taskId) throw conflict();
          // 原账按当前本人核对权办理，失效的旧会话不能授予任何新工作资格。
          const context = await authority.actionOn(tx, participantTaskId, 'claim_recovery_run');
          await verifyDispatchInput(tx, row, node, original, 'reconcile');
          const run = await tx.aiRun.findFirst({ where: { id: runId, scopeId: row.scopeId, taskId: participantTaskId,
            actorKind: 'USER', actorId: row.ownerId, status: 'RUNNING', endedAt: null,
            task: { revision: participantRevision, ...(row.cancelRequestedAt
              ? { status: 'CANCEL_REQUESTED', cancelRequestedAt: { not: null } }
              : { status: { in: ['RUNNING', 'WAITING_EXTERNAL'] }, cancelRequestedAt: null }) },
            OR: [{ leaseOwnerId: null, leaseExpiresAt: null }, { leaseOwnerId: { not: null }, leaseExpiresAt: { lte: clock() } }] },
            select: { sequence: true, steps: { orderBy: { sequence: 'desc' }, take: 1, select: { id: true, status: true } } } });
          const step = run?.steps[0];
          if (!run || !step || step.id !== stepId || context.scope.kind !== 'tenant') throw conflict();
          if (run.sequence !== 1) await verifySuccessorOn(tx, row, original, command.reconcile, run.sequence, context.scope.tenantId);
          if (step.status === 'PENDING') {
            if (!row.cancelRequestedAt
              || !await canSettlePendingCancellation(tx, row.scopeId, participantTaskId, stepId, context.scope.tenantId)) throw conflict();
            pendingCancellation = true;
          } else if (!['RUNNING', 'UNKNOWN', 'SUCCEEDED', 'FAILED'].includes(step.status)) throw conflict();
        }
        const policy = readAiCollaborationPolicySnapshot(row);
        const now = clock(), until = command.leaseExpiresAt;
        if (until <= now || until.getTime() - now.getTime() > policy.maxLeaseMs) throw denied();
        const queueDeadline = purpose === 'new_work' && !expected && collaborationQueueDeadline(original.createdAt, policy.maxQueueMs);
        if (queueDeadline && now > queueDeadline) throw denied();
        let grantId = original.grantId;
        if (purpose === 'new_work') {
          const grant = await currentGrant(tx, row);
          grantId = grant.id;
          if (until > grant.expiresAt || until > row.expiresAt) throw denied();
          await verifyDispatchInput(tx, row, node, original);
        } else {
          await authority.actionOn(tx, original.taskId, 'read_step_terminal');
          if (sources && !command.reconcile) await verifyDispatchInput(tx, row, node, original, 'reconcile');
        }
        const nextFence = BigInt(command.expectedFence) + 1n;
        const receipt = (replayed: boolean) => {
          // 原派发只存围栏，不能从旧持有人推导其曾领取哪个批准。重放只查回，不签发办理权。
          const custody = step && replayed ? 'original_only' as const : purpose;
          const value = Object.freeze({ collaborationId: row.id, nodeId: node.nodeId,
            taskId: original.taskId, dispatchKey: original.dispatchKey, fence: String(nextFence), holderId: command.holderId,
            leaseExpiresAt: new Date(until), purpose: custody, revision: replayed ? row.revision : row.revision + 1, replayed,
            ...(evidence && { approved: Object.freeze(evidence.approved) }),
            ...(pendingCancellation && { pendingCancellation: true as const }) });
          if (step && replayed) return value;
          claims.set(value, parse(dispatchLease, { collaborationId: value.collaborationId, nodeId: value.nodeId, planRevision: command.planRevision,
            taskId: value.taskId, dispatchKey: value.dispatchKey, fence: value.fence, holderId: value.holderId,
            leaseExpiresAt: new Date(until), purpose: custody, reconcile: command.reconcile,
            approved: evidence && { ...evidence.approved, planHash: evidence.planHash, requestFingerprint: evidence.requestFingerprint } }));
          return value;
        };
        // Same CAS retry only reads its custody. Purpose is derived anew; it
        // can become original_only, never revive an already started task.
        if (original.fence === nextFence && original.holderId === command.holderId
          && original.leaseExpiresAt.getTime() === until.getTime()) {
          // 失应答可按原围栏查回，不能把相同持有者当作新版计划的领取凭据。
          if (purpose === 'new_work' && (row.planRevision !== command.planRevision || original.grantId !== grantId)) throw conflict();
          if (step && expected) await approvedNodeOn(tx, row, node, step, expected, command.holderId);
          return receipt(true);
        }
        if (row.revision !== command.expectedRevision || row.planRevision !== command.planRevision
          || original.fence !== BigInt(command.expectedFence)
          || original.holderId !== command.holderId && original.leaseExpiresAt > now) throw conflict();
        if (purpose === 'new_work') {
          await assertDispatchPlanOn(tx, row, plan, node);
          await assertDispatchCapacity(tx, row, original.taskId, now);
        }
        if (verify && taskRevision && expected) {
          // 同一原生事务完成复权、恢复和领取。任何一步不成立，任务仍停在原审批等待点。
          const caller = await authority.actionOn(tx, original.taskId, 'transition_task');
          if (caller.scope.kind !== 'tenant') throw denied();
          if (step) {
            evidence = await approvedNodeOn(tx, row, node, step, expected, command.holderId, { status, taskRevision });
            approvalDeadline = evidence.deadline;
          } else if (status === 'WAITING_CONFIRMATION' && await aiTaskHasUnsettledExecution(tx, row.scopeId, row.id,
            { kind: 'TENANT', tenantId: caller.scope.tenantId, workspaceId: null })) throw conflict();
          await verify(tx);
          if (status === 'WAITING_CONFIRMATION') {
            const held = step ? await holdIdleTaskRun(tx, row.scopeId, step.taskId, row.ownerId, 'RUNNING', until, step.runId)
              : await holdIdleRun(tx, row, until, 'RUNNING');
            const resumed = await transitionOn(tx, held, taskRevision, 'running', step);
            await releaseIdleRun(tx, row.scopeId, held, resumed.lease.revision);
          }
          if ((await currentGrant(tx, row)).id !== grantId || until <= clock()) throw denied();
        }
        // 等待并发锁或复权期间也可能跨过排队、派发或批准期限。
        const claimedAt = clock();
        if (until <= claimedAt || approvalDeadline && approvalDeadline <= claimedAt || queueDeadline && claimedAt > queueDeadline) throw denied();
        const changed = await tx.aiCollaborationDispatch.updateMany({ where: { scopeId: row.scopeId,
          collaborationId: row.id, nodeId: original.nodeId, fence: original.fence, holderId: original.holderId,
          leaseExpiresAt: original.leaseExpiresAt }, data: { fence: nextFence, holderId: command.holderId, leaseExpiresAt: until, grantId } });
        if (changed.count !== 1) throw conflict();
        await change(tx, row, {});
        return receipt(false);
      });
    },
    /** Original creation holds this root fence BEFORE inserting a child Task.
     * This is an input/association observation, never a dispatch permit. */
    async prepareDispatchOn(tx: Tx, value: unknown) {
      const command = parse(dispatchPreparation, value);
      return transactions.withHeldAiTaskTransaction(tx, { kind: 'task_control', taskId: command.collaborationId }, async () => {
        await input.assertDataAvailable(tx);
        const { row, node, source } = await dispatchInputOn(tx, command);
        if (node.nodeId === 'coordinator:1') throw denied();
        const previous = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_collaborationId_nodeId: {
          scopeId: row.scopeId, collaborationId: row.id, nodeId: node.nodeId
        } } });
        if (!previous && (row.revision !== command.expectedRevision || row.planRevision !== command.planRevision)) throw conflict();
        return { taskKey: node.taskKey, inputHash: source.inputHash, inputRevision: source.inputRevision, scopeId: row.scopeId };
      });
    },
    /** Called from original Task creation's registerActions, after its action
     * policies. It shares the first Task/Run transaction and records no dispatch. */
    async registerRootOn(tx: Tx, value: unknown, initial?: InitialPlan<Plan>, assignment?: AiGoalAssignmentDraft) {
      const command = parse(rootCommand, value);
      const originalAssignment = structuredClone(assignment);
      const proposal = initial && structuredClone(initial.proposal);
      return transactions.withHeldAiTaskTransaction(tx, { kind: 'task_control', taskId: command.rootTaskId }, async () => {
        await input.assertDataAvailable(tx);
        const source = await authority.observeCollaborationGrantSourceOn(tx, command, originalAssignment, binding);
        const currentPolicy = await policy(tx, source.scopeId, command.policyRevision);
        const { creationKey } = identifyAiCollaborationCreation({ tenantId: source.tenantId, ownerId: source.actorId,
          scopeId: source.scopeId, mode: command.mode, inputHash: source.inputHash, operationKey: command.operationKey }, binding);
        const creation = { creationKey, creationFingerprint: source.creationFingerprint };
        const previous = await tx.aiCollaboration.findUnique({ where: { scopeId_rootTaskId: {
          scopeId: source.scopeId, rootTaskId: command.rootTaskId
        } } });
        if (previous) {
          assertAiCollaborationTemplate(previous, binding);
          if (previous.id !== command.rootTaskId || previous.rootTaskId !== command.rootTaskId || previous.scopeId !== source.scopeId
            || previous.creationFingerprint !== creation.creationFingerprint || previous.creationKey !== creation.creationKey
            || previous.ownerId !== source.actorId) throw conflict();
          return { collaborationId: previous.id, revision: previous.revision, replayed: true };
        }
        const { task } = await locate(tx, command.rootTaskId, 'transition_task');
        if (!originalAssignment && task.creationKey !== creationKey) throw denied();
        const configuration = currentPolicy.configuration;
        const expiresAt = new Date(Math.min(command.policyDeadline.getTime(), currentPolicy.expiresAt.getTime(),
          clock().getTime() + configuration.maxWallMs));
        const grantExpiresAt = new Date(Math.min(Date.parse(source.expiresAt), expiresAt.getTime()));
        // Root Task identity also identifies the collaboration, so a lost
        // response cannot allocate a second root or a new execution grant.
        const collaborationId = command.rootTaskId;
        const grantId = collaborationId;
        const row = await tx.aiCollaboration.create({ data: { id: collaborationId, scopeId: source.scopeId, scopeKind: 'TENANT',
          ownerId: source.actorId, rootTaskId: command.rootTaskId, ...creation, templateId: template.id,
          templateVersion: template.version, mode: command.mode, confirmedInputHash: source.inputHash,
          policyRevision: command.policyRevision, policySnapshot: json(configuration), policyHash: requestFingerprint(configuration),
          activeGrantId: grantId, expiresAt } });
        verifyAiCollaborationRootTask(row, task);
        await tx.aiCollaborationGrant.create({ data: { id: grantId, scopeId: source.scopeId, collaborationId,
          actorId: source.actorId, sourceSessionId: source.sourceSessionId,
          sourceSessionWorkspaceId: source.sourceSessionWorkspaceId, operationKey: command.operationKey,
          fingerprint: requestFingerprint({ ...source, expiresAt: grantExpiresAt.toISOString(), policyRevision: command.policyRevision }),
          confirmedInputHash: source.inputHash, policyRevision: command.policyRevision,
          actionPolicyRevision: source.actionPolicyRevision, purpose: aiCollaborationGrantPurpose(row), expiresAt: grantExpiresAt } });
        if (initial) {
          const plan = prepare({ rootBinding: { root: row, task }, currentPlan: null, dispatchedNodes: new Set(), proposal });
          const inputs = new Map([...initial.inputs(plan)].map(([id, source]) => [id, parse(nodeInput, source)]));
          const requestHash = planRequestHash({ collaborationId, expectedRevision: row.revision }, proposal, inputs);
          const saved = await savePlanOn(tx, row, plan, requestHash, inputs);
          return { collaborationId, revision: saved.revision, replayed: false };
        }
        return { collaborationId, revision: 1, replayed: false };
      });
    },

    async replacePlan(value: unknown, proposal: unknown, sources: ReadonlyMap<string, NodeInput>) {
      const command = parse(mutation, value), copied = structuredClone(proposal);
      const inputs = new Map([...sources].map(([id, source]) => [id, parse(nodeInput, source)]));
      const requestHash = planRequestHash(command, copied, inputs);
      return transact(command.collaborationId, async tx => {
        const row = await locked(tx, command.collaborationId, 'transition_task');
        const current = await planOn(tx, row);
        await currentGrant(tx, row);
        const original = await tx.aiCollaborationPlan.findUnique({ where: { scopeId_collaborationId_mutationRevision: {
          scopeId: row.scopeId, collaborationId: row.id, mutationRevision: command.expectedRevision
        } } });
        if (original) {
          if (original.requestHash !== requestHash) throw conflict();
          if (original.contentHash !== requestFingerprint(original.content)) throw unavailable();
          const plan = original.content as unknown as Plan;
          assertPlanRoot(row, plan, original.revision);
          for (const node of plan.nodes) {
            const source = inputs.get(node.nodeId);
            if (!source) throw unavailable();
            await checkInput(tx, row, plan, node, source, 'read');
          }
          // Return the original accepted revision even if a subsequent edit
          // exists. A lost response never creates a second plan mutation.
          return { collaborationId: row.id, revision: original.mutationRevision + 1, plan, replayed: true };
        }
        if (row.revision !== command.expectedRevision) throw conflict();
        const dispatched = await tx.aiCollaborationDispatch.findMany({ where: { scopeId: row.scopeId, collaborationId: row.id } });
        const plan = prepare({ currentPlan: current, rootBinding: { root: row, task: row.originalTask },
          dispatchedNodes: new Set(dispatched.map(node => node.nodeId)), proposal: copied });
        for (const original of dispatched) {
          const node = plan.nodes.find(item => item.nodeId === original.nodeId);
          const source = inputs.get(original.nodeId);
          if (!node || !source || original.dispatchKey !== node.dispatchKey || original.planRevision > row.planRevision
            || (original.taskId === row.rootTaskId) !== (node.nodeId === 'coordinator:1')
            || original.inputHash !== source.inputHash || original.inputRevision !== source.inputRevision) throw conflict();
        }
        return savePlanOn(tx, row, plan, requestHash, inputs);
      });
    },

    /** Original child Task creation calls this after registerActions. The
     * root-row fence makes a competing plan revision or cancellation win
     * before a stale node can be associated. This only registers Task custody. */
    async registerDispatchOn(tx: Tx, value: unknown) {
      const command = parse(dispatchCommand, value);
      return transactions.withHeldAiTaskTransaction(tx, { kind: 'task_control', taskId: command.collaborationId }, async () => {
        await input.assertDataAvailable(tx);
        const { row, grant, plan, node, source } = await dispatchInputOn(tx, command);
        const child = await locate(tx, command.taskId, 'transition_task');
        assertTaskInput(row, node, source, child.task);
        const previous = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_collaborationId_nodeId: {
          scopeId: row.scopeId, collaborationId: row.id, nodeId: node.nodeId
        } } });
        if (previous) {
          if (previous.taskId !== command.taskId || previous.dispatchKey !== node.dispatchKey
            || previous.inputHash !== source.inputHash || previous.inputRevision !== source.inputRevision) throw conflict();
          return { taskId: previous.taskId, dispatchKey: previous.dispatchKey, fence: String(previous.fence), replayed: true };
        }
        if (row.revision !== command.expectedRevision || row.planRevision !== command.planRevision) throw conflict();
        await assertDispatchPlanOn(tx, row, plan, node);
        await assertDispatchCapacity(tx, row, child.task.id, clock());
        const until = Math.min(command.leaseExpiresAt.getTime(), grant.expiresAt.getTime(), row.expiresAt.getTime());
        if (!Number.isFinite(until) || until <= clock().getTime()
          || until - clock().getTime() > readAiCollaborationPolicySnapshot(row).maxLeaseMs) throw denied();
        await tx.aiCollaborationDispatch.create({ data: { scopeId: row.scopeId, collaborationId: row.id,
          nodeId: node.nodeId, dispatchKey: node.dispatchKey, taskId: child.task.id,
          planRevision: row.planRevision, inputRevision: source.inputRevision, inputHash: source.inputHash,
          grantId: grant.id, holderId: command.holderId, leaseExpiresAt: new Date(until) } });
        await change(tx, row, {});
        return { taskId: child.task.id, dispatchKey: node.dispatchKey, fence: '1', replayed: false };
      });
    },

    /** 停止可能发生在领取 Run 与首次登记之间，或待办登记后仍未执行时。
     * 过期只允许竞争原租约。原任务、派发、步骤和两类账任一无法核清，整个事务回滚。 */
    async settleInterruptedStop(value: unknown) {
      const { collaborationId, expectedRevision, settle } = parse(interruptedStop, value);
      const { participantTaskId: taskId, participantRevision, runId, runRevision, stepId } = settle;
      return transact(collaborationId, async tx => {
        const root = await locked(tx, collaborationId, 'read_metadata');
        if (!root.cancelRequestedAt || root.revision !== expectedRevision) throw conflict();
        const { scopeId } = root, key = { scopeId, taskId };
        const dispatch = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_taskId: key } });
        const now = clock();
        if (!dispatch || dispatch.collaborationId !== collaborationId || dispatch.leaseExpiresAt > now) throw conflict();
        const plan = await planOn(tx, root);
        const node = plan?.nodes.find(item => item.nodeId === dispatch.nodeId);
        if (!node || dispatch.dispatchKey !== node.dispatchKey) throw conflict();
        const original = await locate(tx, taskId, 'read_metadata');
        assertTaskInput(root, node, dispatch, original.task);
        const caller = await authority.actionOn(tx, taskId, 'claim_recovery_run');
        if (caller.scope.kind !== 'tenant' || caller.scope.tenantId !== original.tenantId) throw denied();
        const run = await tx.aiRun.findFirst({ where: { ...key, id: runId, revision: runRevision,
          actorKind: 'USER', actorId: root.ownerId, endedAt: null,
          task: { revision: participantRevision, status: 'CANCEL_REQUESTED', cancelRequestedAt: { not: null } },
          OR: [{ leaseOwnerId: null, leaseExpiresAt: null }, { leaseOwnerId: { not: null }, leaseExpiresAt: { lte: now } }],
          preparations: { none: { completedAt: null } }, overheads: { none: { completedAt: null } },
          ...(!stepId && { steps: { none: {} }, gatewayInvocations: { none: {} }, executionPhases: { none: {} },
            executionCharges: { none: { resource: { not: 'ACTIVE_MS' } } } }) },
          include: { steps: { orderBy: { sequence: 'desc' }, take: 3 } } });
        if (!run || (run.status !== 'QUEUED' && run.status !== 'RUNNING') || (run.steps[0]?.id ?? null) !== stepId
          || run.steps.length > (taskId === collaborationId ? 2 : 1)
          || run.steps.some((step, index) => step.sequence !== run.steps.length - index || step.effect !== 'NONE'
            || (index === 0 ? step.status !== 'PENDING' : step.status !== 'SUCCEEDED' || !step.resultRef))) throw conflict();
        if (run.sequence !== 1) {
          await verifyDispatchInput(tx, root, node, dispatch, 'reconcile');
          await verifySuccessorOn(tx, root, dispatch, settle, run.sequence, original.tenantId);
        }
        if (run.leaseOwnerId) await retireExpiredLease(tx, run, clock());
        if (stepId) {
          if (!await canSettlePendingCancellation(tx, scopeId, taskId, stepId, original.tenantId)) throw conflict();
        } else if (await tx.aiApprovalConsumption.findFirst({ where: key, select: { actionId: true } })
          || await tx.aiTaskResultArtifact.findFirst({ where: key, select: { id: true } })
          || await tx.aiProposal.findFirst({ where: key, select: { id: true } })) throw conflict();
        const policy = readAiCollaborationPolicySnapshot(root);
        await settleStoppedOn(tx, root, taskId, participantRevision, run.status,
          new Date(now.getTime() + policy.maxLeaseMs), 'claim_recovery_run', run.sequence === 1 ? undefined : runId);
        if (run.sequence === 1 && !await isStoppedRunAccountedOn(tx, root, taskId, policy.resources.total)) throw conflict();
        await change(tx, root, {});
        return { collaborationId, revision: root.revision + 1 };
      });
    },

    /** 到期只关闭后续工作。原运行有占用时仍须逐项核对，不能用时钟代替结清证据。 */
    async closeExpired(value: unknown) {
      const { collaborationId, expectedRevision, taskRevision, expiresAt } = parse(expiredStop, value);
      const authorize = input.assertExpiredStopOn;
      if (!authorize) throw denied();
      return transact(collaborationId, async tx => {
        const root = await locked(tx, collaborationId, 'read_metadata');
        if (root.cancelRequestedAt || root.revision !== expectedRevision || root.expiresAt > clock()
          || root.expiresAt.toISOString() !== expiresAt) throw conflict();
        await authorize(tx, root);
        const task = await tx.aiTask.findFirst({ where: { scopeId: root.scopeId, id: root.rootTaskId,
          revision: taskRevision, cancelRequestedAt: null,
          status: { in: ['QUEUED', 'RUNNING', 'WAITING_INPUT', 'WAITING_CONFIRMATION', 'WAITING_EXTERNAL'] } }, select: { id: true } });
        if (!task) throw conflict();
        const at = await stopCoordinatorOn(tx, root, 'claim_recovery_run');
        await authorize(tx, root);
        return { collaborationId, revision: root.revision + 1, requestedAt: at.toISOString() };
      });
    },

    async cancel(value: unknown) {
      const command = parse(mutation, value);
      return transact(command.collaborationId, async tx => {
        const row = await locked(tx, command.collaborationId, 'transition_task');
        if (row.cancelRequestedAt) return { collaborationId: row.id, revision: row.revision, requestedAt: row.cancelRequestedAt.toISOString() };
        if (row.revision !== command.expectedRevision) throw conflict();
        const at = await stopCoordinatorOn(tx, row);
        return { collaborationId: row.id, revision: row.revision + 1, requestedAt: at.toISOString() };
      });
    },

    /** Explicitly invoked by the original member after signing in again.
     * Preserves total deadline, plans, original dispatches and budget custody. */
    async renewGrant(value: unknown, verifyBasis?: (tx: Tx) => Promise<void>) {
      const command = parse(renewCommand, value);
      return transact(command.collaborationId, async tx => {
        const row = await locked(tx, command.collaborationId, 'transition_task');
        if (row.cancelRequestedAt || row.expiresAt <= clock()) throw denied();
        const source = await authority.observeCollaborationGrantSourceOn(tx, { rootTaskId: row.rootTaskId,
          operationKey: command.creationOperationKey, mode: row.mode as 'single' | 'multi', policyDeadline: row.expiresAt }, undefined, binding);
        const prior = await attachedGrant(tx, row);
        if (!prior || prior.actionPolicyRevision !== source.actionPolicyRevision || source.actorId !== row.ownerId
          || source.scopeId !== row.scopeId || source.inputHash !== row.confirmedInputHash
          || source.creationFingerprint !== row.creationFingerprint) throw denied();
        const currentPolicy = await policy(tx, row.scopeId, row.policyRevision);
        readAiCollaborationPolicySnapshot(row);
        if (currentPolicy.configurationHash !== row.policyHash) throw denied();
        const fingerprint = requestFingerprint({ source, policyRevision: row.policyRevision });
        const original = await tx.aiCollaborationGrant.findUnique({ where: { scopeId_collaborationId_operationKey: {
          scopeId: row.scopeId, collaborationId: row.id, operationKey: command.operationKey
        } } });
        if (original) {
          if (original.fingerprint !== fingerprint) throw conflict();
          if (original.revokedAt || original.expiresAt <= clock() || row.activeGrantId !== original.id) throw denied();
          return { collaborationId: row.id, revision: row.revision, expiresAt: original.expiresAt.toISOString(), replayed: true };
        }
        if (row.revision !== command.expectedRevision) throw conflict();
        if (verifyBasis) {
          await verifyBasis(tx);
          await restoreApprovalWait(tx, row);
        }
        // Renewal cannot restart work whose original Task or accounting is
        // unresolved. The recovery path settles those originals first.
        const dispatches = await tx.aiCollaborationDispatch.findMany({ where: { scopeId: row.scopeId, collaborationId: row.id },
          select: { taskId: true }, take: template.limits.nodes + 1 });
        if (dispatches.length > template.limits.nodes) throw unavailable();
        for (const taskId of new Set([row.rootTaskId, ...dispatches.map(item => item.taskId)])) {
          if (await aiTaskHasUnsettledExecution(tx, row.scopeId, taskId,
            { tenantId: source.tenantId, workspaceId: null, kind: 'TENANT' })) throw conflict();
        }
        const grantId = requestFingerprint([row.scopeId, row.id, command.operationKey]).slice(0, 36);
        await tx.aiCollaborationGrant.updateMany({ where: { scopeId: row.scopeId, collaborationId: row.id, revokedAt: null },
          data: { revokedAt: clock() } });
        await tx.aiCollaborationGrant.create({ data: { id: grantId, scopeId: row.scopeId, collaborationId: row.id,
          actorId: row.ownerId, sourceSessionId: source.sourceSessionId, sourceSessionWorkspaceId: source.sourceSessionWorkspaceId,
          operationKey: command.operationKey, fingerprint, confirmedInputHash: row.confirmedInputHash, policyRevision: row.policyRevision,
          actionPolicyRevision: source.actionPolicyRevision, purpose: aiCollaborationGrantPurpose(row), expiresAt: new Date(source.expiresAt) } });
        // Renewal is possible only after the above original-ledger check. Retire
        // every previous holder before allowing the member to open a pending proposal.
        await tx.aiCollaborationDispatch.updateMany({ where: { scopeId: row.scopeId, collaborationId: row.id },
          data: { grantId, fence: { increment: 1n }, leaseExpiresAt: clock() } });
        await change(tx, row, { activeGrantId: grantId });
        return { collaborationId: row.id, revision: row.revision + 1, expiresAt: source.expiresAt, replayed: false };
      });
    },

    async read(value: unknown) {
      const collaborationId = parse(id, value);
      return transact(collaborationId, async tx => {
        const row = await locked(tx, collaborationId, 'read_metadata');
        const plan = await planOn(tx, row);
        if (plan) {
          const nodes = await tx.aiCollaborationPlanNode.findMany({ where: { scopeId: row.scopeId,
            collaborationId: row.id, planRevision: row.planRevision } });
          if (nodes.length !== plan.nodes.length) throw unavailable();
          for (const node of plan.nodes) {
            const source = nodes.find(item => item.nodeId === node.nodeId);
            if (!source || source.taskKey !== node.taskKey || source.dispatchKey !== node.dispatchKey) throw unavailable();
            await checkInput(tx, row, plan, node, source, 'read');
          }
        }
        // The current Task read authority determines visibility. Session and
        // grant locators never enter this user projection.
        return { collaborationId: row.id, revision: row.revision, mode: row.mode,
          plan, expiresAt: row.expiresAt.toISOString(), cancelRequestedAt: row.cancelRequestedAt?.toISOString() ?? null };
      }, false);
    }
  });
}

/** Direct consumer for existing Task/Run/Step Native factories. This wrapper
 * fences every begin/reference/revalidation, while the original principal
 * supplies all identity and action rights. Construct anew after each claim;
 * never retain the request authority or this wrapper in a worker queue. */
export function bindPublicAiCollaborationDispatchAuthority(input: {
  original: Bound;
  collaboration: Pick<ReturnType<typeof createPublicAiCollaborationPersistence>, 'assertDispatchOn'>;
  claim: Awaited<ReturnType<ReturnType<typeof persistence>['claimDispatch']>>;
}): Bound['transaction'] {
  const original = input.original.transaction;
  if (!original?.binding || typeof original.begin !== 'function' || typeof input.collaboration?.assertDispatchOn !== 'function') throw unavailable();
  const check = input.collaboration.assertDispatchOn;
  const claim = input.claim;
  const transaction = Object.freeze({ binding: `${original.binding}:collaboration:${claim.dispatchKey}:${claim.fence}`,
    async begin(tx: Tx, reference: AiTaskTransactionReference) {
      const lease = await original.begin(tx, reference);
      try {
        await check(tx, claim, reference);
        return { async verifyReference(next: AiTaskTransactionReference) {
          await lease.verifyReference(next);
          await check(tx, claim, next);
        }, async revalidate() {
          await lease.revalidate();
          await check(tx, claim, reference);
        }, close: () => lease.close?.() };
      } catch (error) { lease.close?.(); throw error; }
    }
  });
  // Return only the Native participant. Spreading a Bound authority would
  // retain closures (notably measuredEffects/principalOn) captured before this
  // fence and falsely imply that Gateway/effect entry points were fenced too.
  return transaction;
}

const rootTaskEvidence = { id: true, scopeId: true, ownerId: true, inputRef: true, inputRevision: true,
  inputHash: true, creationKey: true, creationFingerprint: true } satisfies Prisma.AiTaskSelect;

/** 服务端从已授权输入选择根或子任务。根交办使用 identifyAiCollaborationCreation
 * 的 creationKey 作为命令键与 assignment.originalKey。创建和原收据解析必须
 * 提供相同的原交办依据。原事务先登记动作政策，再登记关联；子任务沿用派发键。 */
export function bindPublicAiCollaborationTaskCreation<Plan extends AiCollaborationStoredPlan = AiCollaborationPlan>(input: {
  original: AiTaskCreationAuthority;
  collaboration: ReturnType<typeof persistence<Plan>>;
  select(tx: Tx, inputRef: string): Promise<
    | { kind: 'root'; command: Omit<z.infer<typeof rootCommand>, 'rootTaskId'>; initialPlan?: InitialPlan<Plan> }
    | { kind: 'node'; command: z.infer<typeof dispatchPreparation> }
  >;
}): AiTaskCreationAuthority {
  if (typeof input.original?.resolve !== 'function' || typeof input.original.registerActions !== 'function'
    || typeof input.original.assertCreationOpen !== 'function' || typeof input.select !== 'function') throw unavailable();
  const { template } = input.collaboration;
  return Object.freeze<AiTaskCreationAuthority>({
    resolve: input.original.resolve.bind(input.original),
    async assertCreationOpen(tx, command, grant) {
      await input.original.assertCreationOpen!(tx, structuredClone(command), structuredClone(grant));
      if (command.sceneCode !== template.id || grant.sceneVersion !== String(template.version)
        || grant.context.scope.kind !== 'tenant' || grant.context.actor.kind !== 'user' || grant.context.audience !== 'operator') throw denied();
      const selected = await input.select(tx, command.inputRef);
      if (selected.kind === 'root') {
        const creation = identifyAiCollaborationCreation({ tenantId: grant.context.scope.tenantId,
          ownerId: grant.context.actor.userId, scopeId: grant.scopeId, inputHash: grant.inputHash,
          mode: selected.command.mode, operationKey: selected.command.operationKey });
        if (creation.creationKey !== command.creationKey || grant.assignment && grant.assignment.originalKey !== creation.creationKey) throw conflict();
        // Look up the operation independently of the proposed goal. A changed
        // goal must not insert a second Task before discovering the conflict.
        const ownerId = grant.context.actor.userId;
        const taskKey = grant.assignment ? aiTaskAssignmentCreationKey(grant.assignment, {
          scope: aiPersistenceScopeColumns(grant.context.scope), actorKind: 'USER', actorId: ownerId, audience: 'OPERATOR'
        }) : creation.creationKey;
        const previous = await tx.aiCollaboration.findUnique({ where: { scopeId_ownerId_creationKey: {
          scopeId: grant.scopeId, ownerId, creationKey: creation.creationKey
        } }, include: { rootTask: { select: rootTaskEvidence } } });
        if (previous && (previous.ownerId !== ownerId || previous.scopeId !== grant.scopeId || previous.creationKey !== creation.creationKey
          || previous.templateId !== template.id || previous.templateVersion !== template.version
          || previous.mode !== selected.command.mode || previous.confirmedInputHash !== grant.inputHash
          || !previous.rootTask || verifyAiCollaborationRootTask(previous, previous.rootTask) !== taskKey)) throw conflict();
        // Registration and Task creation commit together. An unassociated Task
        // (including a pre-extension locator) is evidence to reconcile, not an
        // invitation to bind it or create another root under a different key.
        if (!previous && await tx.aiTask.findFirst({ where: { scopeId: grant.scopeId, scopeKind: 'TENANT',
          ownerId, ownerKind: 'USER', audience: 'OPERATOR', creationKey: { in: [creation.creationKey, taskKey] }
        }, select: { id: true } })) throw conflict();
      } else if (selected.kind === 'node') {
        if (grant.assignment) throw denied();
        const source = await input.collaboration.prepareDispatchOn(tx, selected.command);
        if (source.scopeId !== grant.scopeId || source.inputHash !== grant.inputHash
          || source.inputRevision !== grant.inputRevision || source.taskKey !== command.creationKey) throw denied();
      } else throw denied();
    },
    async registerActions(tx, created, assignment) {
      await input.original.registerActions!(tx, structuredClone(created), structuredClone(assignment));
      const selected = await input.select(tx, created.inputRef);
      if (selected.kind === 'root') await input.collaboration.registerRootOn(tx, { ...selected.command, rootTaskId: created.taskId }, selected.initialPlan, assignment);
      else if (selected.kind === 'node' && !assignment) await input.collaboration.registerDispatchOn(tx, { ...selected.command, taskId: created.taskId });
      else throw denied();
    }
  });
}
