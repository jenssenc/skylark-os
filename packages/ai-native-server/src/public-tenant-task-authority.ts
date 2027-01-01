/** 公共任务沿原签名请求或已登记的单次协作派发逐事务核权。
 * 宿主必须复核原场景、来源、权益和发布范围。后台不继承请求授权。 */
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { PlatformAuthService, PlatformPrincipalAuthority } from '@rental-os/platform-server';
import { PlatformIdentityRepository } from '@rental-os/platform-server/identity';
import type { PlatformClientAuthService, PlatformClientPrincipalAuthority } from '@rental-os/platform-server/client-auth';
import { hasEffectivePermission } from '@rental-os/platform-server/permission-match';
import { AI_CONTRACT_DRAFT_VERSION, type AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import type { SystemUserRow } from '@rental-os/platform-contracts';
import type { CoreAiCollaborationReference } from '@rental-os/core-contracts/ai';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import type { AiCollaborationMode, AiCollaborationNodeId } from '@rental-os/platform-contracts/ai-collaboration';
import type { AiGoalAssignmentDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { identifyAiCollaborationCreation, prepareAiCollaborationPlan,
  aiCollaborationCreationFingerprint, verifyAiCollaborationRootTask, aiCollaborationTemplateIdentity,
  assertAiCollaborationTemplate, type AiCollaborationBinding, type AiInstalledCollaborationPlan } from './collaboration-plan';
import { registerCollaborationAccount } from './collaboration-sources';
import { isAiCollaborationAssignee, readAiCollaborationPolicySnapshot, type AiCollaborationAssignees } from './collaboration-policy';
import { readOriginalTaskResourceUsageOn } from './collaboration-resource-budget';
import { readOriginalCollaborationTaskModelUsageOn } from './collaboration-model-budget';
import { aiTaskHasUnresolvedEffects } from './runtime/task-unresolved-effects';
import { aiCollaborationWorkerWakeup, bindPublicAiCollaborationDispatchAuthority, matchesAiCollaborationGrant,
  createInstalledAiCollaborationPersistence, createPublicAiCollaborationPersistence } from './collaboration-persistence';
import { aiTaskAssignmentCreationKey, aiTaskCreationEvidenceSelect, aiTaskOriginalCreationFingerprint } from './runtime/task-creation-persistence.repository';
import { captureAiRequestBinding } from './request-binding';
import { isAiStepExecutionContext } from './execution-context-validation';
import { AiTaskRepositoryError } from './task-errors';
import { isStrictAiTaskTransactionBoundary, withRequiredHeldAiTaskTransaction, type AiTaskTransactionBoundary,
  type AiTaskTransactionAuthority, type AiTaskTransactionReference } from './task-transactions';
import { aiTaskAccessFromContext, assertOriginalTaskRecoveryLease, type AiTaskRepositoryOperation } from './runtime/task-persistence.repository';
import type { AiTaskExecutionScopeSource } from './task-resource-ledger';
import { isRecoveryTimeLease } from './runtime/runner/task-execution-budget.repository';
import { originalAiBodyStorageDatabase } from './runtime/privacy/prisma-ai-body-storage';
import { createPublicTaskActionAuthority, createPublicTenantNativeTaskActionAuthority, readPublicTenantNativeResourceScope,
  type PublicTenantTaskContext as TenantContext } from './task-policy-authorization';

type Tx = Prisma.TransactionClient;
type Action = AiTaskRepositoryOperation;
type TenantIdentity = Pick<Tx, 'aiScope' | 'aiTask' | 'aiRun' | 'aiTaskActionPolicy' | '$queryRaw'>;
type Permission = (operation: Action) => string | undefined;
const effectAuthorities = new WeakMap<object, { db: object; actions: object; execution: object; transactions: object;
  actionOn(tx: Tx, taskId: string): Promise<AiExecutionContext> }>();
type EffectRootObservation = { isolationLevel: Prisma.TransactionIsolationLevel; maxWait: number; timeout: number };

/** Bind exact producers, not a cached identity. Workers supply the freshly
 * fenced transaction and same-Native action instead of a request closure. */
function bindMeasuredEffectPorts(input: { db: object; transaction: AiTaskTransactionAuthority<Tx>;
  active(): void; actionOn(tx: Tx, taskId: string, operation: Action): Promise<AiExecutionContext> },
  database: Pick<PrismaClient, '$transaction'>, boundary: AiTaskTransactionBoundary<Tx>, rootObservation: EffectRootObservation) {
  input.active();
  if (database !== input.db || !isStrictAiTaskTransactionBoundary(boundary) || !rootObservation
    || !['ReadUncommitted', 'ReadCommitted', 'RepeatableRead', 'Serializable'].includes(rootObservation.isolationLevel)
    || !Number.isSafeInteger(rootObservation.maxWait) || rootObservation.maxWait < 1
    || !Number.isSafeInteger(rootObservation.timeout) || rootObservation.timeout < 1) throw denied();
  const rootOptions = Object.freeze({ isolationLevel: rootObservation.isolationLevel,
    maxWait: rootObservation.maxWait, timeout: rootObservation.timeout });
  const effectActions = Object.freeze({ resolve: (taskId: string, operation: Action) =>
    boundary.withAiTaskTransactionAuthority(input.transaction, () => database.$transaction(tx =>
      boundary.withAiTaskTransaction(tx, { kind: 'task_control', taskId }, () => input.actionOn(tx, taskId, operation)),
    rootOptions)),
    readMetadataInTransaction: (taskId: string, tx: Tx) => input.actionOn(tx, taskId, 'read_metadata') });
  const execution = Object.freeze({ authorize: (taskId: string) => effectActions.resolve(taskId, 'transition_task') });
  const authority = Object.freeze({});
  effectAuthorities.set(authority, { db: input.db, actions: effectActions, execution, transactions: boundary,
    actionOn: (tx, taskId) => { input.active(); return input.actionOn(tx, taskId, 'transition_task'); } });
  return Object.freeze({ actions: effectActions, execution, authority });
}

/** Internal factory handshake for two bounded effect reads. The token grants no
 * cached identity; every use enters the original bound transition_task action. */
export function consumePublicTenantEffectAuthority(token: object, db: object, actions: object, execution: object, transactions: object) {
  const registered = effectAuthorities.get(token);
  if (!registered || registered.db !== db || registered.actions !== actions || registered.execution !== execution
    || registered.transactions !== transactions) throw denied();
  return registered.actionOn;
}
const bearer = z.string().max(8192).regex(/^Bearer [A-Za-z0-9._~+/-]+=*$/u);
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
const subjectKey = ({ requestId: _request, authorizedAt: _at, ...value }: AiExecutionContext) => requestFingerprint(value);

type AccountAuthorityInput<Audience extends 'operator' | 'client'> = {
  db: TenantIdentity;
  auth: Pick<Audience extends 'client' ? PlatformClientAuthService : PlatformAuthService, 'resolveAccessContext'>;
  principals: Pick<Audience extends 'client' ? PlatformClientPrincipalAuthority<Tx> : PlatformPrincipalAuthority<Tx>, 'lock'>;
  entryPermission: Permission;
  creationPermission: string;
  assertDataAvailable(database: Pick<Tx, '$queryRaw'>): Promise<void>;
  /** Allow only the exact scene, publication and original object for this action. */
  assertTaskAction(database: TenantIdentity, identity: TenantContext<Audience>, taskId: string, operation: Action, transaction?: Tx): Promise<void>;
  /** Check the exact source, entitlement and current policy in the owning Native. */
  assertReference(transaction: Tx, identity: TenantContext<Audience>, reference: AiTaskTransactionReference): Promise<void>;
  /** Original configuration owner, on this same Native. SystemUserRow.roleIds
   * also contains disabled roles and cannot establish a template assignment. */
  readCollaborationMemberOn?(transaction: Tx, reference: CoreAiCollaborationReference): Promise<{
    tenantId: string; subjectId: string; activeRoleIds: readonly string[];
  }>;
  clock?: () => Date;
};
type ClientPermissions = (database: TenantIdentity, subject: { tenantId: string; userId: string }, transaction?: Tx) => Promise<readonly string[]>;
export type PublicClientTaskContext = TenantContext<'client'>;
export type PublicAccountTaskAuthority = Awaited<ReturnType<ReturnType<typeof createPublicTenantTaskAuthority | typeof createPublicClientTaskAuthority>['bind']>>;

/** Existing operator callers retain their exact audience and role projection. */
export function createPublicTenantTaskAuthority(input: AccountAuthorityInput<'operator'>) {
  return createAccountTaskAuthority(input, 'operator');
}

/** Public User/client sessions are not domain Customers or operators. The Core
 * reads current customer membership/entitlements on the supplied database, and
 * returns only explicitly registered client permissions, never role wildcards. */
export function createPublicClientTaskAuthority(input: AccountAuthorityInput<'client'> & {
  clientPermissions: ClientPermissions;
}) {
  if (typeof input?.clientPermissions !== 'function') throw unavailable();
  return createAccountTaskAuthority(input, 'client', input.clientPermissions);
}

function createAccountTaskAuthority<Audience extends 'operator' | 'client'>(input: AccountAuthorityInput<Audience>,
  audience: Audience, clientPermissions?: ClientPermissions) {
  if (typeof input?.db?.$queryRaw !== 'function' || typeof input.auth?.resolveAccessContext !== 'function'
    || typeof input.principals?.lock !== 'function' || typeof input.entryPermission !== 'function'
    || typeof input.assertReference !== 'function' || typeof input.assertTaskAction !== 'function'
    || typeof input.assertDataAvailable !== 'function'
    || typeof input.creationPermission !== 'string' || !input.creationPermission) throw unavailable();
  const { auth, principals } = input, clock = input.clock ?? (() => new Date());
  return Object.freeze({ async bind(request: { headers: { authorization?: unknown } }, signal?: AbortSignal) {
    const header = bearer.safeParse(request?.headers?.authorization);
    if (!header.success || signal?.aborted) throw denied();
    const binding = captureAiRequestBinding(denied), identity = binding.identity;
    const { tenantId, userId, accessSession } = identity;
    const active = () => {
      binding.assertCurrent();
      if (signal?.aborted || !tenantId || !userId || !accessSession || identity.isSaasAdmin !== false
        || identity.audience !== audience || identity.staffApi || identity.workspaceId !== undefined
        || accessSession.expiresAt <= clock().getTime() / 1000) throw denied();
    };
    const authenticate = async () => {
      const current = await auth.resolveAccessContext(header.data), session = current?.accessSession;
      if (!current || !session || session.sessionId !== accessSession!.sessionId || session.expiresAt !== accessSession!.expiresAt
        || session.workspaceId !== accessSession!.workspaceId) throw denied();
      return current.tenantUser;
    };
    return bindAccount(input, audience, { tenantId, userId, accessSession, active, authenticate, close: binding.close,
      lock: tx => principals.lock(tx, { tenantId: tenantId!, subjectId: userId!, audience }, tenantId!) }, clientPermissions);
  } });
}

type AccountSource = Pick<ReturnType<typeof captureAiRequestBinding>['identity'], 'tenantId' | 'userId' | 'accessSession'> & {
  active(): void;
  close(): void;
  authenticate(): Promise<SystemUserRow>;
  lock(tx: Tx): Promise<{ revalidate(): Promise<SystemUserRow> }>;
  observe?<T>(read: (tx: Tx) => Promise<T>): Promise<T>;
};

// 两种来源都在模块内部建立。调用方不能传入身份投影或跳过原动作政策。
async function bindAccount<Audience extends 'operator' | 'client'>(
  input: Omit<AccountAuthorityInput<Audience>, 'auth' | 'principals' | 'creationPermission'> & { creationPermission?: string },
  audience: Audience, binding: AccountSource, clientPermissions?: ClientPermissions) {
    const { tenantId, userId, accessSession, active } = binding, requestId = randomUUID();
    const { db, entryPermission, creationPermission } = input, clock = input.clock ?? (() => new Date());
    const validUser = (user: SystemUserRow) => {
      if (user.tenantId !== tenantId || user.id !== userId || !user.isActive || user.isSaasAdmin || user.mustChangePassword) throw denied();
    };
    const project = async (user: SystemUserRow, reader: TenantIdentity = db, transaction?: Tx): Promise<TenantContext<Audience>> => {
      active();
      validUser(user);
      // Public Task scope has no business location grants. Business scopes
      // remain separate participants and must not inherit this projection.
      const permissions = audience === 'client' ? await clientPermissions!(reader, { tenantId: user.tenantId, userId: user.id }, transaction) : user.permissions;
      active();
      if (!Array.isArray(permissions)) throw denied();
      const context = { contractVersion: AI_CONTRACT_DRAFT_VERSION, audience, requestId, authorizedAt: clock().toISOString(),
        actor: { kind: 'user', userId }, scope: { kind: 'tenant', tenantId }, access: {
          permissions: [...permissions].sort(), dataScope: audience === 'client' ? 'own' : user.dataScope,
          locationScope: { mode: 'selected', locationIds: [] },
          ...(audience === 'operator' && user.organizationId ? { organizationId: user.organizationId } : {})
        } };
      if (!isAiStepExecutionContext(context) || context.scope.kind !== 'tenant') throw denied();
      return context as TenantContext<Audience>;
    };
    const authenticated = async () => {
      active();
      const user = await binding.authenticate();
      validUser(user);
      return user;
    };
    const resolveRoot = async () => {
      const projected = await project(await authenticated());
      if (audience === 'client') await authenticated();
      return projected;
    };
    try {
      const initial = await resolveRoot(), currentKey = subjectKey(initial);
      const current = (value: TenantContext<Audience>) => {
        active();
        if (subjectKey(value) !== currentKey) throw denied();
        return value;
      };
      const available = async (reader: Pick<Tx, '$queryRaw'>) => {
        active(); await input.assertDataAvailable(reader); active();
      };
      const identities = { async resolve() {
        await available(db);
        return current(await resolveRoot());
      } };
      const actionsFor = (reader: TenantIdentity, trusted: typeof identities, transaction?: Tx) => {
        const options = { db: reader, identities: trusted, entryPermission, clock, audience,
          assertTaskAction: (context: TenantContext<Audience>, taskId: string, operation: Action) =>
            input.assertTaskAction(reader, context, taskId, operation, transaction) };
        return transaction ? createPublicTenantNativeTaskActionAuthority({ ...options, db: transaction })
          : createPublicTaskActionAuthority(options);
      };
      const lockPrincipal = async (tx: Tx) => {
        active();
        if (!tx || '$transaction' in tx) throw denied();
        const lease = await binding.lock(tx);
        return { async resolve() {
          const projected = await project(await lease.revalidate(), tx, tx);
          // Client capability reads may await Core facts. Recheck the account
          // after that boundary; the complete action still repeats both gates.
          if (audience === 'client') await lease.revalidate();
          return current(projected);
        } };
      };
      // 后台读取没有请求身份。同一次动作的多次身份读取在同一原生事务中复验，
      // 不为每个检查点分别重开事务，也不把成员权限缓存到下一次动作。
      const observe = binding.observe;
      const actions = observe ? Object.freeze({ resolve: (taskId: string, operation: Action) => observe(async tx => {
        await available(tx);
        const principal = await lockPrincipal(tx);
        return actionsFor(tx, principal, tx).resolve(taskId, operation);
      }) }) : actionsFor(db, identities);
      const grants = new WeakMap<Tx, ReturnType<typeof actionsFor>>();
      const nativePrincipals = new WeakMap<Tx, Awaited<ReturnType<typeof lockPrincipal>>>();
      const resourceScopes: AiTaskExecutionScopeSource = { async resolve(taskId, lease, purpose, tx) {
        active();
        if (!lease || lease.taskId !== taskId || !['write', 'read', 'settle', 'settle_released_run', 'recovery_time'].includes(purpose)) throw denied();
        const authority = tx ? grants.get(tx) : actions;
        const reader = tx ?? db;
        if (!authority) throw denied();
        const operation = purpose === 'write' ? 'transition_task' : purpose === 'read' ? 'read_metadata'
          : purpose === 'recovery_time' ? 'claim_recovery_run' : 'read_step_terminal';
        if (tx && purpose !== 'recovery_time') {
          // One complete action already checks two actual owner rows, both host
          // gates/policies and final identity. Consume its exact scope result;
          // do not wrap it in a second complete action or reuse it for a writer.
          const observed = await readPublicTenantNativeResourceScope(authority, tx, taskId, operation, purpose);
          active();
          if (grants.get(tx) !== authority) throw denied();
          const access = aiTaskAccessFromContext(observed.context, taskId, clock());
          return { scopeId: observed.scopeId, bindingKey: access.bindingKey, taskWhere: access.where };
        }
        const access = aiTaskAccessFromContext(await authority.resolve(taskId, operation), taskId, clock());
        const row = await reader.aiTask.findFirst({ where: access.where, select: { scopeId: true } });
        if (!row) throw denied();
        if (purpose === 'recovery_time') {
          if (!isRecoveryTimeLease(lease)) throw denied();
          await assertOriginalTaskRecoveryLease(reader, lease, access);
          if (Date.parse(lease.expiresAt) <= clock().getTime()) throw denied();
        }
        const verified = aiTaskAccessFromContext(await authority.resolve(taskId, operation), taskId, clock());
        if (verified.bindingKey !== access.bindingKey || tx && grants.get(tx) !== authority) throw denied();
        return { scopeId: row.scopeId, bindingKey: verified.bindingKey, taskWhere: verified.where };
      } };
      const transaction: AiTaskTransactionAuthority<Tx> = Object.freeze({ binding: requestFingerprint([requestId, currentKey, accessSession]),
        async begin(tx: Tx, reference: AiTaskTransactionReference) {
          active();
          if (!tx || '$transaction' in tx) throw denied();
          await available(tx);
          const nativeIdentity = await lockPrincipal(tx);
          const nativeActions = actionsFor(tx, nativeIdentity, tx);
          // The host's first reference check also reads the current principal.
          // Reuse this Native's locked reader during that check; action grants
          // remain unavailable until the complete reference has passed.
          nativePrincipals.set(tx, nativeIdentity);
          const verify = async (next: AiTaskTransactionReference) => {
            await available(tx);
            const principal = await nativeIdentity.resolve();
            if (next.kind === 'creation' && (!creationPermission || !hasEffectivePermission(principal.access.permissions, creationPermission))) throw denied();
            if (next.kind === 'task') await nativeActions.resolve(next.taskId, 'claim_run');
            if (next.kind === 'task_control' && next.operation) await nativeActions.resolve(next.taskId, next.operation);
            if (next.kind === 'invocation' && next.tenantSubject && (next.tenantSubject.tenantId !== principal.scope.tenantId
              || next.tenantSubject.actorId !== principal.actor.userId)) throw denied();
            // The host owns the exact control purpose, object and immutable
            // source. A generic 'task_control' ref does not choose a verb.
            await input.assertReference(tx, principal, structuredClone(next));
            await nativeIdentity.resolve();
          };
          const close = () => { grants.delete(tx); nativePrincipals.delete(tx); };
          try {
            await verify(reference);
            grants.set(tx, nativeActions);
            return { verifyReference: verify, revalidate: () => verify(reference), close };
          } catch (error) { close(); throw error; }
        } });
      // Original accounting has its own action permission and can outlive a
      // run's write lease. Its enclosing ledger transaction still uses the
      // original signed principal and same Native connection.
      const principalOn = async (tx: Tx) => {
        // Reuse only the held Native's reader, never a resolved permission
        // snapshot. Each read still revalidates the original account; the
        // participant independently fences references and transaction exit.
        const held = nativePrincipals.get(tx);
        const nativeIdentity = held ?? await lockPrincipal(tx);
        await available(tx);
        const context = await nativeIdentity.resolve();
        if (held && nativePrincipals.get(tx) !== held) throw denied();
        return context;
      };
      // Delivery can verify the original read policy under the same principal
      // lock without claiming a Run or granting a write action.
      const readActionOn = async (tx: Tx, taskId: string, operation: 'read_metadata' | 'read_step_terminal') => {
        if (operation !== 'read_metadata' && operation !== 'read_step_terminal') throw denied();
        // The owning participant already holds the account/session/role locks.
        // Reuse its reader, not a permission snapshot: the full original read
        // still resolves current identity, both owner/policy gates and Core ACLs.
        const held = nativePrincipals.get(tx);
        const nativeIdentity = held ?? await lockPrincipal(tx);
        await available(tx);
        const context = await actionsFor(tx, nativeIdentity, tx).resolve(taskId, operation);
        if (held && nativePrincipals.get(tx) !== held) throw denied();
        return context;
      };
      const actionOn = (tx: Tx, taskId: string, operation: Action) => {
        const held = grants.get(tx);
        if (!held) throw denied();
        return held.resolve(taskId, operation);
      };
      type CollaborationRoot = { rootTaskId: string; mode: AiCollaborationMode; operationKey: string };
      const observeCollaborationRoot = async (tx: Tx, { rootTaskId, mode, operationKey }: CollaborationRoot,
        assignment?: AiGoalAssignmentDraft, binding?: AiCollaborationBinding) => {
        active();
        const template = aiCollaborationTemplateIdentity(binding);
        const held = grants.get(tx);
        if (!held) throw denied();
        const root = await readPublicTenantNativeResourceScope(held, tx, rootTaskId, 'transition_task', 'write');
        const readTask = (taskId: string, observed: typeof root) => {
          if (observed.scopeId !== root.scopeId) throw denied();
          const access = aiTaskAccessFromContext(observed.context, taskId, clock());
          return tx.aiTask.findFirst({ where: { ...access.where, scopeId: root.scopeId,
            sceneCode: template.id, sceneVersion: String(template.version)
          }, select: { id: true, ...aiTaskCreationEvidenceSelect } });
        };
        const task = await readTask(rootTaskId, root);
        if (!task?.inputHash || task.id !== rootTaskId || task.scopeId !== root.scopeId || task.ownerId !== userId
          || task.ownerKind !== 'USER' || task.audience !== 'OPERATOR' || task.scope.tenantId !== tenantId) throw denied();
        const locator = identifyAiCollaborationCreation({ tenantId: tenantId!, ownerId: userId!, scopeId: root.scopeId,
          mode, inputHash: task.inputHash, operationKey }, binding);
        // Only first registration receives the original source assignment. A
        // later session must prove the already committed association instead.
        let rootBinding: Parameters<typeof prepareAiCollaborationPlan>[0]['rootBinding'];
        if (assignment) {
          const owner = aiTaskAccessFromContext(root.context, rootTaskId, clock());
          if (assignment.originalKey !== locator.creationKey || task.creationKey !== aiTaskAssignmentCreationKey(assignment, owner)
            || aiTaskOriginalCreationFingerprint(task, assignment) !== task.creationFingerprint) throw denied();
        } else if (task.creationKey !== locator.creationKey) {
          const saved = await tx.aiCollaboration.findUnique({ where: { scopeId_rootTaskId: { scopeId: root.scopeId, rootTaskId } } });
          if (!saved || saved.creationKey !== locator.creationKey || saved.mode !== mode) throw denied();
          assertAiCollaborationTemplate(saved, binding);
          verifyAiCollaborationRootTask(saved, task);
          rootBinding = { root: saved, task };
        } else if (aiTaskOriginalCreationFingerprint(task) !== task.creationFingerprint) throw denied();
        const creation = Object.freeze({ creationKey: locator.creationKey,
          creationFingerprint: aiCollaborationCreationFingerprint(locator.creationKey, mode, task, binding) });
        const assertHeld = () => {
          active();
          if (grants.get(tx) !== held) throw denied();
        };
        assertHeld();
        return { held, scopeId: root.scopeId, taskId: task.id, inputHash: task.inputHash, creation, rootBinding, readTask, assertHeld };
      };
      /** The host must read the plan and all possible dispatches under its
       * revision lock before calling this participant on the same Native. */
      const prepareCollaborationPlanOn = async (tx: Tx, input: CollaborationRoot & Pick<
        Parameters<typeof prepareAiCollaborationPlan>[0], 'collaborationId' | 'currentPlan' | 'proposal'
      > & {
        /** Undefined task ID represents a possible dispatch still under reconciliation. */
        dispatches: ReadonlyMap<AiCollaborationNodeId, string | undefined>;
      }) => {
        const { rootTaskId, operationKey, collaborationId, mode } = input;
        if (collaborationId !== rootTaskId) throw denied();
        const currentPlan = structuredClone(input.currentPlan), proposal = structuredClone(input.proposal);
        const dispatches = new Map(input.dispatches);
        const root = await observeCollaborationRoot(tx, { rootTaskId, operationKey, mode });
        const plan = prepareAiCollaborationPlan({ collaborationId, rootCreationKey: root.creation.creationKey, mode, currentPlan, proposal,
          rootBinding: root.rootBinding, dispatchedNodes: new Set(dispatches.keys()) });

        for (const node of plan.nodes) {
          const taskId = dispatches.get(node.nodeId);
          if (taskId === undefined) continue;
          if (node.role === 'coordinator') {
            if (taskId !== root.taskId) throw denied();
            continue;
          }
          const observed = await readPublicTenantNativeResourceScope(root.held, tx, taskId, 'read_metadata', 'read');
          const linked = await root.readTask(taskId, observed);
          if (!linked || linked.creationKey !== node.taskKey) throw denied();
        }
        root.assertHeld();
        return Object.freeze({ plan, creation: root.creation, scopeId: root.scopeId, rootTaskId: root.taskId });
      };
      /** Source facts for the host to persist with the single-task grant.
       * The output is server-only and does not authenticate a worker. */
      const observeCollaborationGrantSourceOn = async (tx: Tx, input: CollaborationRoot & { policyDeadline: Date },
        assignment?: AiGoalAssignmentDraft, binding?: AiCollaborationBinding) => {
        const policyDeadline = input.policyDeadline.getTime();
        const root = await observeCollaborationRoot(tx, input, structuredClone(assignment), binding);
        const now = clock(), session = accessSession!;
        const sessionWorkspaceId = session.workspaceId ?? null;
        // The original tenant principal lock already holds this session
        // on the same Native. Record the session reference, never its token.
        const original = await tx.authSession.findFirst({ where: { id: session.sessionId, userId: userId!,
          audience: 'operator', currentWorkspaceId: sessionWorkspaceId, revokedAt: null, expiresAt: { gt: now }
        }, select: { expiresAt: true } });
        const action = await tx.aiTaskActionPolicy.findUnique({ where: { scopeId_taskId_operation: {
          scopeId: root.scopeId, taskId: root.taskId, operation: 'transition_task'
        } }, select: { revision: true, expiresAt: true } });
        if (!original || !action) throw denied();
        const expiresAt = Math.min(policyDeadline, session.expiresAt * 1000, original.expiresAt.getTime(), action.expiresAt.getTime());
        root.assertHeld();
        if (!Number.isFinite(expiresAt) || expiresAt <= clock().getTime()) throw denied();
        return Object.freeze({ tenantId: tenantId!, scopeId: root.scopeId, actorId: userId!, rootTaskId: root.taskId,
          inputHash: root.inputHash, creationFingerprint: root.creation.creationFingerprint,
          sourceSessionId: session.sessionId, sourceSessionWorkspaceId: sessionWorkspaceId,
          actionPolicyRevision: action.revision, expiresAt: new Date(expiresAt).toISOString() });
      };
      const measuredEffects = (database: Pick<PrismaClient, '$transaction'>, boundary: AiTaskTransactionBoundary<Tx>,
        rootObservation: EffectRootObservation) =>
        bindMeasuredEffectPorts({ db, transaction, actionOn, active }, database, boundary, rootObservation);
      // Only a hint for the existing member's resume screen. Writers still
      // lock and revalidate the original Auth session and the Task grant.
      const matchesCollaborationSession = (grant: { sourceSessionId: string; sourceSessionWorkspaceId: string | null }) => {
        active();
        return grant.sourceSessionId === accessSession!.sessionId
          && grant.sourceSessionWorkspaceId === (accessSession!.workspaceId ?? null);
      };
      const assertCollaborationAssigneesOn = async (tx: Tx, assignees: AiCollaborationAssignees | undefined,
        reference?: CoreAiCollaborationReference) => {
        active();
        // Assignment observation is also used before a Task exists. It grants
        // no action; creation and dispatch still require their original Native.
        if (audience !== 'operator' || !tx || '$transaction' in tx) throw denied();
        const selected = structuredClone(assignees), lease = await binding.lock(tx);
        const check = async (user: SystemUserRow) => {
          validUser(user);
          if (!selected) throw denied();
          if (!reference || typeof input.readCollaborationMemberOn !== 'function') throw unavailable();
          const member = structuredClone(await input.readCollaborationMemberOn(tx, reference));
          if (member.tenantId !== tenantId || member.subjectId !== user.id || !Array.isArray(member.activeRoleIds) || !Array.isArray(user.roleIds)
            || member.activeRoleIds.some(roleId => typeof roleId !== 'string' || !user.roleIds.includes(roleId))) throw denied();
          if (!isAiCollaborationAssignee(selected, { id: user.id, roleIds: member.activeRoleIds })) throw denied();
        };
        const initial = await lease.revalidate();
        await check(initial);
        current(await project(initial, tx, tx));
        const verified = await lease.revalidate();
        await check(verified);
      };
      const account = Object.freeze({ audience, identities, actions, transaction, principalOn, actionOn, readActionOn, matchesCollaborationSession,
        assertCollaborationAssigneesOn,
        prepareCollaborationPlanOn, observeCollaborationGrantSourceOn, assertCurrent: active,
        measuredEffects, resourceScopes: Object.freeze(resourceScopes), close: binding.close });
      registerCollaborationAccount(account);
      return account;
    } catch (error) { binding.close(); throw error; }
}

type WorkerWakeup = z.infer<typeof aiCollaborationWorkerWakeup>;
type WorkerInput = Pick<AccountAuthorityInput<'operator'>, 'entryPermission' | 'assertDataAvailable' | 'assertReference' | 'assertTaskAction' | 'readCollaborationMemberOn'>
  & Pick<Parameters<typeof createPublicAiCollaborationPersistence>[0], 'db' | 'transactions'>
  & { identity: PlatformIdentityRepository };
type WorkerGuards = Pick<WorkerInput, 'assertReference' | 'assertTaskAction'>;
type WorkerBaseInput = Omit<WorkerInput, keyof WorkerGuards>;
type WorkerClaim = Awaited<ReturnType<ReturnType<typeof createPublicAiCollaborationPersistence>['claimDispatch']>>;
type ExecutionPlanReader = ReturnType<typeof createPublicAiCollaborationPersistence>['resolveExecutionPlanOn'];
type WorkerPlanReader = ExecutionPlanReader extends (tx: Tx, claim: object, ...args: infer Args) => infer Result
  ? (tx: Tx, ...args: Args) => Result : never;
type WorkerSettlement = Readonly<{ scopeId: string; collaborationId: string; nodeId: string; taskId: string;
  runId: string; modelCalls: number; fingerprint: string }>;

export function createPublicAiCollaborationWorker(input: WorkerInput & Pick<
  Parameters<typeof createPublicAiCollaborationPersistence>[0], 'assertNodeInput'>) {
  const { db, transactions, assertDataAvailable, assertNodeInput, assertReference, assertTaskAction } = input;
  if ([assertNodeInput, assertReference, assertTaskAction].some(port => typeof port !== 'function')) throw unavailable();
  return collaborationWorker(input, undefined, authority => ({ assertReference, assertTaskAction,
    collaboration: createPublicAiCollaborationPersistence({ db, transactions, authority, assertDataAvailable, assertNodeInput }) }));
}

type InstalledWorkerScope = Pick<Parameters<typeof createInstalledAiCollaborationPersistence>[0], 'assertNodeInput' | 'sources'> & WorkerGuards;

/** 唤醒参数只有原派发定位。模板和岗位读取口由受信宿主预先绑定。 */
export function createInstalledAiCollaborationWorker(input: WorkerBaseInput & Pick<
  Parameters<typeof createInstalledAiCollaborationPersistence>[0], 'binding'> & (InstalledWorkerScope | {
  /** Rebind Core sources and all their guards together, never retain a
   * foreground request or share mutable account state between wakeups. */
  bindSources(authority: Readonly<Pick<Awaited<ReturnType<ReturnType<typeof createPublicTenantTaskAuthority>['bind']>>, 'principalOn'>>): InstalledWorkerScope;
})) {
  const { db, transactions, assertDataAvailable, binding } = input;
  if (!binding || ('bindSources' in input ? typeof input.bindSources !== 'function'
    : [input.assertNodeInput, input.assertReference, input.assertTaskAction].some(port => typeof port !== 'function'))) throw unavailable();
  return collaborationWorker(input, binding, authority => {
    const scope = 'bindSources' in input ? input.bindSources(Object.freeze({ principalOn: authority.principalOn })) : input;
    if (!scope || [scope.assertNodeInput, scope.assertReference, scope.assertTaskAction].some(port => typeof port !== 'function')) throw unavailable();
    const { sources, assertNodeInput, assertReference, assertTaskAction } = scope;
    const collaboration = createInstalledAiCollaborationPersistence({ db, transactions, authority, assertDataAvailable, assertNodeInput, binding, sources });
    return { assertReference, assertTaskAction, collaboration, installedControl: collaboration };
  });
}

/** 只让已登记的岗位在原派发内继续。每次唤醒重建当前主体，领取与每个 Native
 * 均复查原会话和同一次委托。原成员续接、改稿、审批决定与原账恢复仍走各自入口。 */
type SourceChecks = ReturnType<typeof createInstalledAiCollaborationPersistence>['sources'];
type WorkerSources = Readonly<{
  modelSources: SourceChecks['modelSources'];
  resultSources: SourceChecks['resultSources'];
  readHandoffOn(tx: Tx): ReturnType<SourceChecks['readHandoffOn']>;
}>;
type WorkerScope = Readonly<WorkerGuards & { collaboration:
  Pick<ReturnType<typeof createPublicAiCollaborationPersistence>, 'claimDispatch' | 'assertDispatchOn' | 'resolveExecutionPlanOn'>
    & { sources?: SourceChecks }; installedControl?: InstalledRootControl }>;
type InstalledRootControl = Pick<ReturnType<typeof createInstalledAiCollaborationPersistence>, 'replacePlan' | 'registerDispatchOn'>;
function collaborationWorker(input: WorkerBaseInput, binding: AiCollaborationBinding | undefined,
  bindScope: (authority: Awaited<ReturnType<ReturnType<typeof createPublicTenantTaskAuthority>['bind']>>) => WorkerScope) {
  const template = aiCollaborationTemplateIdentity(binding);
  const { db, transactions, assertDataAvailable, entryPermission } = input;
  if (!isStrictAiTaskTransactionBoundary(transactions) || typeof db?.$transaction !== 'function'
    || [assertDataAvailable, entryPermission].some(port => typeof port !== 'function'))
    throw unavailable();
  const lockSession = PlatformIdentityRepository.bindOriginalOperatorSession(input.identity, originalAiBodyStorageDatabase(db));
  const continueSession = PlatformIdentityRepository.bindOriginalOperatorContinuation(input.identity, originalAiBodyStorageDatabase(db));
  const options = { isolationLevel: 'Serializable', maxWait: 2500, timeout: 5000 } as const;
  // A completed callback is only an in-process locator for independent root
  // control. It is not transferable to a second wakeup or an original replay.
  const completedClaims = new WeakSet<object>();

  async function locate(tx: Tx, job: WorkerWakeup) {
    const { scopeId, tenantId, collaborationId, planRevision, nodeId, taskId, dispatchKey } = job;
    const root = await tx.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId, id: collaborationId } } });
    if (!root || root.scopeId !== scopeId || root.scopeKind !== 'TENANT' || root.id !== collaborationId
      || root.rootTaskId !== collaborationId || root.cancelRequestedAt || !root.activeGrantId || root.planRevision !== planRevision
      || root.templateId !== template.id || root.templateVersion !== template.version
      || !(root.expiresAt.getTime() > Date.now())) throw denied();
    assertAiCollaborationTemplate(root, binding);
    const scope = await tx.aiScope.findFirst({ where: { id: scopeId, kind: 'TENANT', tenantId, workspaceId: null }, select: { id: true } });
    const dispatch = await tx.aiCollaborationDispatch.findUnique({ where: {
      scopeId_collaborationId_nodeId: { scopeId, collaborationId, nodeId }
    } });
    if (!scope || !dispatch || dispatch.taskId !== taskId || dispatch.dispatchKey !== dispatchKey
      || dispatch.grantId !== root.activeGrantId) throw denied();
    const grant = await tx.aiCollaborationGrant.findUnique({ where: { id: root.activeGrantId } });
    if (!grant || !matchesAiCollaborationGrant(root, grant) || !grant.sourceSessionId
      || !(grant.expiresAt.getTime() > Date.now())) throw denied();
    return { tenantId, userId: root.ownerId, sessionId: grant.sourceSessionId, workspaceId: grant.sourceSessionWorkspaceId,
      grantId: grant.id, expiresAt: grant.expiresAt.getTime(), fingerprint: grant.fingerprint };
  }

  // Caller holds this wakeup's original account/dispatch lock. This finite
  // projection is read-only, cannot select another Task and creates no ledger.
  async function settlementOn(tx: Tx, job: WorkerWakeup): Promise<WorkerSettlement> {
    const { scopeId, collaborationId, nodeId, taskId, tenantId } = job;
    const root = await tx.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId, id: collaborationId } } });
    const task = await tx.aiTask.findUnique({ where: { scopeId_id: { scopeId, id: taskId } } });
    const run = await tx.aiRun.findFirst({ where: { scopeId, taskId }, orderBy: { sequence: 'desc' } });
    if (!binding || !root || !task || !run || task.status !== 'SUCCEEDED' || task.cancelRequestedAt
      || task.ownerKind !== 'USER' || task.ownerId !== root.ownerId || task.archivedAt || task.audience !== 'OPERATOR'
      || run.status !== 'SUCCEEDED' || run.actorKind !== 'USER' || run.actorId !== root.ownerId || !run.endedAt
      || run.leaseOwnerId !== null || run.leaseExpiresAt !== null) throw unavailable();
    if (await aiTaskHasUnresolvedEffects(tx, scopeId, taskId, { kind: 'TENANT', tenantId, workspaceId: null })) throw unavailable();
    const resources = await readOriginalTaskResourceUsageOn(tx, { scopeId, taskId, runId: run.id });
    if (!resources || resources.some(row => row.reserved !== 0 || row.pending !== 0)
      || !resources.some(row => row.resource === 'steps' && row.consumed > 0)) throw unavailable();
    const policy = readAiCollaborationPolicySnapshot(root);
    const models = await readOriginalCollaborationTaskModelUsageOn(tx, root, taskId, tenantId, policy.model);
    if (!models?.settled) throw unavailable();
    return Object.freeze({ scopeId, collaborationId, nodeId, taskId, runId: run.id, modelCalls: models.calls,
      fingerprint: requestFingerprint({ scopeId, collaborationId, nodeId, taskId, runId: run.id,
        taskRevision: task.revision, runRevision: run.revision, resources, models: models.fingerprint }) });
  }

  return Object.freeze({ async run<T>(value: WorkerWakeup, consume: (work: Readonly<{
    claim: WorkerClaim; transaction: AiTaskTransactionAuthority<Tx>;
    resolveExecutionPlanOn: WorkerPlanReader;
    sources?: WorkerSources;
    /** Original resource accounting, fenced to this dispatch and Task only. */
    resourceScopes: AiTaskExecutionScopeSource;
    /** Fresh original effect producers; never reuse a request-bound closure. */
    measuredEffects(): ReturnType<PublicAccountTaskAuthority['measuredEffects']>;
    actions: { resolve(taskId: string, operation: Action): Promise<AiExecutionContext> };
    actionOn(tx: Tx, operation: Action): Promise<AiExecutionContext>;
    readSettlementOn(tx: Tx): Promise<WorkerSettlement>;
  }>) => Promise<T>, signal?: AbortSignal) {
    const parsed = aiCollaborationWorkerWakeup.safeParse(value);
    if (!parsed.success || typeof consume !== 'function' || signal?.aborted) throw denied();
    const job = parsed.data, { scopeId, tenantId, taskId, dispatchKey, collaborationId, nodeId, planRevision,
      expectedRevision, expectedFence, holderId, leaseExpiresAt } = job;
    const source = await db.$transaction(async tx => {
      await assertDataAvailable(tx);
      return locate(tx, job);
    }, options);
    return continueSession(source, async () => {
    const { userId, sessionId, workspaceId, expiresAt } = source;
    let open = true;
    const active = () => {
      if (!open || signal?.aborted || Date.now() >= expiresAt || Date.now() >= job.leaseExpiresAt.getTime()) throw denied();
    };
    const sourceKey = requestFingerprint(source);
    const verifySource = async (tx: Tx) => {
      if (requestFingerprint(await locate(tx, job)) !== sourceKey) throw denied();
      active();
    };
    const lock = async (tx: Tx) => {
      active();
      const lease = await lockSession(tx, source);
      // 启动时的查询只定位。锁住原主体后再查，禁止在续接或改稿后沿用旧派发。
      await verifySource(tx);
      return lease;
    };
    // Binding authenticates only. Task guards run after the immutable local
    // scope exists; neither the scope nor its principal is shared by wakeups.
    const authority = await bindAccount({ db, entryPermission, assertDataAvailable, readCollaborationMemberOn: input.readCollaborationMemberOn,
      async assertTaskAction(reader, context, id, operation, tx) {
        if (id !== job.collaborationId && id !== taskId) {
          // 只在服务端核上游成果时允许访问原依赖；作业本身仍只能办理自己的 Task。
          if (!binding || !tx || operation !== 'read_metadata' && operation !== 'read_step_terminal') throw denied();
          const plan = await tx.aiCollaborationPlan.findUnique({ where: { scopeId_collaborationId_revision: {
            scopeId, collaborationId, revision: planRevision } } });
          const sent = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_taskId: { scopeId, taskId: id } } });
          if (!plan || plan.contentHash !== requestFingerprint(plan.content) || !sent || sent.collaborationId !== collaborationId
            || sent.taskId !== id || sent.scopeId !== scopeId || sent.planRevision > planRevision) throw denied();
          const graph = plan.content as unknown as AiInstalledCollaborationPlan;
          if (!Array.isArray(graph.nodes) || requestFingerprint(graph.template) !== requestFingerprint(binding.reference)) throw denied();
          const dependencies = new Set(graph.nodes.find(item => item.nodeId === nodeId)?.dependsOn);
          for (const dependency of dependencies) {
            const parent = graph.nodes.find(item => item.nodeId === dependency);
            if (!parent) throw denied();
            for (const ancestor of parent.dependsOn) dependencies.add(ancestor);
          }
          if (!dependencies.has(sent.nodeId)) throw denied();
        }
        await scope.assertTaskAction(reader, context, id, operation, tx);
      }, async assertReference(tx, context, reference) {
        await scope.assertReference(tx, context, reference);
        await verifySource(tx);
      } }, 'operator', {
      tenantId, userId, accessSession: { sessionId, workspaceId, expiresAt: expiresAt / 1000 },
      active, lock, close() { open = false; },
      authenticate: () => db.$transaction(async tx => (await lock(tx)).user, options),
      observe: read => db.$transaction(read, options)
    });
    const scope: WorkerScope = (() => {
      try { return Object.freeze(bindScope(authority)); }
      catch (error) { authority.close(); throw error; }
    })();
    try {
      const { collaboration } = scope;
      const claim = await collaboration.claimDispatch({ collaborationId, nodeId, planRevision,
        expectedRevision, expectedFence, holderId, leaseExpiresAt, newWorkOnly: true });
      if (claim.purpose !== 'new_work' || claim.taskId !== taskId || claim.dispatchKey !== dispatchKey) throw denied();
      if (claim.replayed) return { status: 'already_claimed' as const, taskId, fence: claim.fence };
      const transaction = bindPublicAiCollaborationDispatchAuthority({ original: authority, collaboration, claim });
      const heldActionOn = async (tx: Tx, operation: Action) => {
        active();
        if (!['claim_run', 'release_run', 'read_metadata', 'read_step_terminal', 'transition_task'].includes(operation)) throw denied();
        const context = await authority.actionOn(tx, taskId, operation);
        active();
        return context;
      };
      const actionOn = (tx: Tx, operation: Action) => {
        return transactions.withAiTaskTransactionAuthority(transaction, () => withRequiredHeldAiTaskTransaction(
          transactions, tx, { kind: 'task_control', taskId }, () => heldActionOn(tx, operation)));
      };
      const actions = Object.freeze({ async resolve(id: string, operation: Action) {
        if (id !== taskId) throw denied();
        return transactions.withAiTaskTransactionAuthority(transaction, () => db.$transaction(tx =>
          transactions.withAiTaskTransaction(tx, { kind: 'task_control', taskId }, () => heldActionOn(tx, operation)), options));
      } });
      // Reuse the original scope reader instead of asking a host to synthesize
      // a second accounting identity. Both root observations and held Native
      // reads retain this claim's fence; the port cannot outlive the callback.
      const resourceScopes = Object.freeze<AiTaskExecutionScopeSource>({ async resolve(id, lease, purpose, tx) {
        active();
        if (id !== taskId || !lease || lease.taskId !== taskId) throw denied();
        const reference = { kind: 'task_control' as const, taskId };
        const read = async (native: Tx) => {
          active();
          const scope = await authority.resourceScopes.resolve(id, lease, purpose, native);
          active();
          return scope;
        };
        // A supplied Native must already be held. A newly opened Native is
        // entered once; its participant still fences entry and transaction exit.
        return tx ? withRequiredHeldAiTaskTransaction(transactions, tx, reference, () => read(tx))
          : transactions.withAiTaskTransactionAuthority(transaction, () => db.$transaction(native =>
          transactions.withAiTaskTransaction(native, reference, () => read(native)), options));
      } });
      const measuredEffects = () => bindMeasuredEffectPorts({ db, transaction, active,
        actionOn(tx, id, operation) {
          active();
          if (id !== taskId) throw denied();
          return actionOn(tx, operation);
        } }, db, transactions, options);
      active();
      const resolveExecutionPlanOn: WorkerPlanReader = (tx, ...args) => {
        active();
        return collaboration.resolveExecutionPlanOn(tx, claim, ...args);
      };
      const checks = collaboration.sources;
      if (binding && !checks) throw unavailable();
      // 不导出账户或整棵协作读权。后台只在本节点领取有效期间消费来源。
      const sources: WorkerSources | undefined = checks && {
        async readHandoffOn(tx) {
          active();
          await collaboration.assertDispatchOn(tx, claim, { kind: 'task_control', taskId });
          return checks.readHandoffOn(tx, scopeId, taskId);
        },
        modelSources: { async revalidateOn(tx, request) {
          active();
          if (request.step.taskId !== taskId || request.step.scopeId !== scopeId) throw denied();
          await checks.modelSources.revalidateOn(tx, request);
        } },
        resultSources: { async revalidateOn(tx, request) {
          active();
          if (request.taskId !== taskId || request.scopeId !== scopeId) throw denied();
          await checks.resultSources.revalidateOn(tx, request);
        } },
      };
      const readSettlementOn = async (tx: Tx) => { await actionOn(tx, 'read_step_terminal'); return settlementOn(tx, job); };
      const result = await consume(Object.freeze({ claim, transaction, actions, actionOn, readSettlementOn, resourceScopes, measuredEffects, resolveExecutionPlanOn,
        ...(sources && { sources: Object.freeze(sources) }) }));
      completedClaims.add(claim);
      return result;
    } finally { authority.close(); }
    });
  },
  /** Independent original-member control, never an upgrade of a child Native.
   * The installed Core still has to prove the original upstream result. */
  async controlRoot<T>(value: WorkerWakeup, completed: WorkerClaim, consume: (control: Readonly<{
    transaction: AiTaskTransactionAuthority<Tx>;
    actionOn(tx: Tx, operation: Action): Promise<AiExecutionContext>;
    readSettlementOn(tx: Tx): Promise<WorkerSettlement>;
    collaboration: InstalledRootControl;
  }>) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const parsed = aiCollaborationWorkerWakeup.safeParse(value);
    if (!binding || !parsed.success || typeof consume !== 'function' || signal?.aborted || !completedClaims.has(completed)) throw denied();
    completedClaims.delete(completed);
    const job = parsed.data, source = await db.$transaction(async tx => {
      await assertDataAvailable(tx);
      return locate(tx, job);
    }, options);
    if (completed.purpose !== 'new_work' || completed.replayed || completed.collaborationId !== job.collaborationId
      || completed.nodeId !== job.nodeId || completed.taskId !== job.taskId || completed.dispatchKey !== job.dispatchKey
      || completed.holderId !== job.holderId || completed.fence !== String(BigInt(job.expectedFence) + 1n)
      || completed.revision !== job.expectedRevision + 1) throw denied();
    return continueSession(source, async () => {
    let open = true;
    const active = () => {
      if (!open || signal?.aborted || Date.now() >= source.expiresAt || Date.now() >= completed.leaseExpiresAt.getTime()) throw denied();
    };
    const originalKey = requestFingerprint(source);
    const verifyClaimOn = async (tx: Tx, rootCAS = false) => {
      const dispatch = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_collaborationId_nodeId: {
        scopeId: job.scopeId, collaborationId: job.collaborationId, nodeId: job.nodeId } } });
      if (!dispatch || dispatch.taskId !== job.taskId || dispatch.dispatchKey !== job.dispatchKey || dispatch.grantId !== source.grantId
        || dispatch.fence !== BigInt(completed.fence) || dispatch.holderId !== completed.holderId
        || dispatch.leaseExpiresAt.getTime() !== completed.leaseExpiresAt.getTime()) throw denied();
      if (rootCAS) {
        const root = await tx.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId: job.scopeId, id: job.collaborationId } } });
        if (!root || root.revision !== completed.revision || root.planRevision !== job.planRevision) throw denied();
      }
      active();
    };
    // Plan CAS is checked before entry. After replacePlan, retain the original
    // session/grant rather than requiring the now-superseded plan revision.
    const lock = async (tx: Tx) => {
      active();
      const member = await lockSession(tx, source);
      const root = await tx.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId: job.scopeId, id: job.collaborationId } } });
      if (!root || root.ownerId !== source.userId || root.rootTaskId !== job.collaborationId || root.cancelRequestedAt
        || root.activeGrantId !== source.grantId || root.expiresAt.getTime() <= Date.now()) throw denied();
      assertAiCollaborationTemplate(root, binding);
      const grant = await tx.aiCollaborationGrant.findUnique({ where: { id: source.grantId } });
      if (!grant || !matchesAiCollaborationGrant(root, grant) || grant.sourceSessionId !== source.sessionId
        || grant.sourceSessionWorkspaceId !== source.workspaceId || grant.fingerprint !== source.fingerprint
        || grant.expiresAt.getTime() !== source.expiresAt) throw denied();
      await verifyClaimOn(tx);
      active();
      return member;
    };
    const authority = await bindAccount({ db, entryPermission, assertDataAvailable,
      readCollaborationMemberOn: input.readCollaborationMemberOn,
      async assertTaskAction(reader, context, id, operation, tx) {
        if (id !== job.collaborationId) {
          // 独立根控制可重读本棵树的原成果，不能领取或推进另一 Task。
          // 来源口再核确切依赖/版本；这里只保留根本人的原只读资格。
          if (!tx || operation !== 'read_metadata' && operation !== 'read_step_terminal') throw denied();
          const original = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_taskId: { scopeId: job.scopeId, taskId: id } } });
          if (!original || original.collaborationId !== job.collaborationId || original.taskId !== id
            || original.scopeId !== job.scopeId || original.planRevision > job.planRevision) throw denied();
        }
        await scope.assertTaskAction(reader, context, id, operation, tx);
      },
      async assertReference(tx, context, reference) {
        if (reference.kind !== 'task' && reference.kind !== 'task_control' || reference.taskId !== job.collaborationId) throw denied();
        await scope.assertReference(tx, context, reference);
        await lock(tx);
      }
    }, 'operator', {
      tenantId: source.tenantId, userId: source.userId,
      accessSession: { sessionId: source.sessionId, workspaceId: source.workspaceId, expiresAt: source.expiresAt / 1000 },
      active, lock, close() { open = false; },
      authenticate: () => db.$transaction(async tx => (await lock(tx)).user, options),
      observe: read => db.$transaction(read, options)
    });
    const scope: WorkerScope = (() => {
      try { return Object.freeze(bindScope(authority)); }
      catch (error) { authority.close(); throw error; }
    })();
    try {
      const control = scope.installedControl;
      if (!control) throw denied();
      // The original strict boundary rejects this new binding inside a held
      // child transaction; no child authority is forwarded to the callback.
      return await transactions.withAiTaskTransactionAuthority(authority.transaction, async () => {
        await db.$transaction(async tx => {
          if (requestFingerprint(await locate(tx, job)) !== originalKey) throw denied();
          await verifyClaimOn(tx, true);
          await transactions.withAiTaskTransaction(tx, { kind: 'task_control', taskId: job.collaborationId },
            () => authority.actionOn(tx, job.collaborationId, 'transition_task'));
        }, options);
        active();
        return consume(Object.freeze({ transaction: authority.transaction,
          actionOn: (tx: Tx, operation: Action) => authority.actionOn(tx, job.collaborationId, operation),
          async readSettlementOn(tx: Tx) {
            await authority.actionOn(tx, job.collaborationId, 'transition_task');
            await authority.readActionOn(tx, job.taskId, 'read_step_terminal');
            return settlementOn(tx, job);
          },
          collaboration: Object.freeze({ replacePlan: control.replacePlan.bind(control),
            registerDispatchOn: control.registerDispatchOn.bind(control) }) }));
      });
    } finally { authority.close(); }
    });
  } });
}
