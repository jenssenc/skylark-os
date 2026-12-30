/** 按成员明确选定的原客户和订单登记 Task。原输入、策略、首个 Run 和单次委托
 * 同事务提交。登记不执行模型或业务动作，失应答只认原操作的账本记录。 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { AI_COLLABORATION_PLAN_VERSION, type AiCollaborationNodeId, type AiCollaborationPlan,
  type AiCollaborationPlanProposal } from '@rental-os/platform-contracts/ai-collaboration';
import { AI_CRM_RENEWAL_TEMPLATE_V1 as template, identifyAiCollaborationCreation } from '@rental-os/ai-native-server/collaboration-plan';
import { parseAiCollaborationPolicy, readAiCollaborationOriginalPolicy, type AiCollaborationPolicyConfiguration } from '@rental-os/ai-native-server/collaboration-policy';
import { bindPublicAiCollaborationTaskCreation, createPublicAiCollaborationPersistence,
  observeAiCollaborationSessionOn } from '@rental-os/ai-native-server/collaboration-persistence';
import { taskModelIdentity } from '@rental-os/ai-native-server/public-tenant-gateway';
import { readCollaborationTextRouteOn } from '@rental-os/ai-native-server/collaboration-settings';
import type { createPublicTenantTaskAuthority } from '@rental-os/ai-native-server/public-tenant-task-authority';
import { createPublicAiTaskPersistence, bindAiBodyStorageTransaction, retentionDeadline, AI_RETENTION_POLICY,
  PrismaSubscriptionBudgetReader } from '@rental-os/ai-native-server/task-persistence';
import { aiPersistenceScopeColumns } from '@rental-os/ai-native-server/task-steps';
import { AiTaskRepositoryError } from '@rental-os/ai-native-server/task-errors';
import { createCrmRenewalTaskParticipant, projectCrmRenewalReview } from '@rental-os/crm-core/collaboration';
import { CrmError, CRM_RENEWAL_SCENE as scene, CrmRenewalAssignmentSchema, CrmRenewalPreparationSchema, CrmRenewalBasisSchema,
  CrmRenewalPreparationReviewSchema, CrmRenewalAssignedReturnSchema, matchesCrmRenewalRoles,
  type CrmRenewalPreparation, type CrmRenewalPreparationReview, type CrmRenewalAssignment } from '@rental-os/crm-core/contracts';
import { CrmRenewalSourceManifestSchema, type createCrmRenewalInputParticipant } from './renewal-inputs';
import { createCrmRenewalSources, projectRenewalExcerpts } from './renewal-sources';
import { renewalOperationId } from './renewal-task';
import { previousRenewalTurn, registerRenewalTurn, renewalConversationsOn } from './renewal-conversations';

type Tx = Prisma.TransactionClient;
type Authority = Awaited<ReturnType<ReturnType<typeof createPublicTenantTaskAuthority>['bind']>>;
type Participant = Parameters<typeof createCrmRenewalInputParticipant>[0];
type Principal = { tenantId: string; subjectId: string; audience: 'operator' };
export type RenewalSubscriptions = ConstructorParameters<typeof PrismaSubscriptionBudgetReader>[1] & {
  lockCategoryCommercialContext(tenantId: string, tx: Tx, codes: string[]): Promise<unknown>;
};
const feature = 'ai.native.use';
const contractVersion = 'crm-renewal-assignment-v1';
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const conflict = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const rejected = () => new CrmError('assignment_rejected', '原交办依据已变化，请重新核对范围与预算');

/** 只用于进入写事务之前的只读核对。授权拒绝、系统异常和写入后的不确定结果沿原错误返回。 */
export function isRenewalPreflightConflict(error: unknown) {
  return error instanceof AiTaskRepositoryError && error.code === 'AI_REVISION_CONFLICT'
    || error instanceof CrmError && (error.code === 'state_conflict' || error.code === 'revision_conflict');
}

const reads = ['read_metadata', 'read_events', 'read_step_terminal', 'release_run', 'claim_recovery_run'];
const work = ['claim_run', 'transition_task'];
export async function registerRenewalActions(tx: Tx, scopeId: string, taskId: string, deadline: Date, readUntil: Date) {
  const operations = [...reads, ...work];
  const saved = await tx.aiTaskActionPolicy.createMany({ data: operations.map(operation => ({ scopeId, taskId,
    operation, revision: 1, requiredPermissions: work.includes(operation) ? ['crm:agent:read', 'crm:agent:run'] : ['crm:agent:read'],
    expiresAt: work.includes(operation) ? deadline : readUntil })) });
  if (saved.count !== operations.length) throw conflict();
}
const assignedReturn = CrmRenewalAssignedReturnSchema.omit({ assignedAt: true });
const storedInput = z.object({ command: CrmRenewalPreparationSchema, sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  assignedReturn: assignedReturn.optional(),
  organizationModel: CrmRenewalPreparationReviewSchema.shape.organizationModel,
  entitlementRevision: z.number().int().positive(), roles: CrmRenewalPreparationReviewSchema.shape.roles,
  policyExpiresAt: CrmRenewalPreparationReviewSchema.shape.policyExpiresAt }).strict();

function projectLimits(payload: z.infer<typeof storedInput>, limits: AiCollaborationPolicyConfiguration,
  policyRevision: number, reviewedHash: string, checkedAt: Date): CrmRenewalPreparationReview {
  return { reviewedHash, mode: payload.command.mode, roles: payload.roles, policyRevision,
    ...(payload.command.mode === 'multi' && limits.supplementsPerRole && { supplementsPerRole: limits.supplementsPerRole }),
    ...(payload.organizationModel && { organizationModel: payload.organizationModel }),
    policyExpiresAt: payload.policyExpiresAt, checkedAt: checkedAt.toISOString(), maxWallMs: limits.maxWallMs,
    maxQueueMs: limits.maxQueueMs, modelLimit: limits.model.total, resources: limits.resources.total };
}

export function renewalInputRef(owner: Pick<Principal, 'tenantId' | 'subjectId'>, operationId: string) {
  return hash([contractVersion, owner.tenantId, owner.subjectId, operationId]).slice(0, 36);
}

export function initialProposal(roles: CrmRenewalPreparationReview['roles']): AiCollaborationPlanProposal {
  const dependencies = roles.filter(role => role !== 'coordinator').map((role): AiCollaborationNodeId => `${role}:1`);
  return { contractVersion: AI_COLLABORATION_PLAN_VERSION, templateId: template.id, templateVersion: template.version,
    expectedRevision: 0, nodes: roles.map(role => ({ role, roleVersion: template.roles[role].version,
      generation: 1, required: true, dependsOn: role === 'coordinator' ? dependencies : [] })) };
}

/** 未收齐专业成果时只冻结依赖，等待中的输入不能交给模型。 */
export function waitingRenewalInput(plan: AiCollaborationPlan, scopeId: string, tenantId: string, ownerId: string,
  goalHash: string, sourceHash: string) {
  const coordinator = plan.nodes.find(node => node.role === 'coordinator');
  if (!coordinator?.dependsOn.length) throw conflict();
  const inputRevision = plan.revision;
  return { inputRevision, inputHash: hash({ contractVersion: 'crm-renewal-waiting-v1', scopeId, tenantId, ownerId,
    collaborationId: plan.collaborationId, nodeId: coordinator.nodeId, planRevision: inputRevision, planHash: hash(plan),
    inputRevision, goalHash, dependsOn: coordinator.dependsOn, sourceHash }) };
}

export function createRenewalAssignments(input: {
  db: PrismaClient; bodyDatabase: PrismaClient; transactions: Participant['transactions'];
  assertDataAvailable(tx: Tx): Promise<void>;
  crm: Parameters<typeof createCrmRenewalTaskParticipant<Tx>>[0]; mapping: Participant['sources']['mapping'];
  /** 只注入同版Rental正式判断，不能来自客户端或CRM自行计时。 */
  orderReturn?: Parameters<typeof projectCrmRenewalReview>[3];
  knowledge?: Participant['sources']['knowledge'];
  configurationOn: NonNullable<Participant['configurationOn']>; subscriptions: RenewalSubscriptions; clock(): Date;
}) {
  const { db, bodyDatabase, transactions, clock, subscriptions } = input;
  const entitlements = new PrismaSubscriptionBudgetReader(db, subscriptions, clock);
  const tasks = createCrmRenewalTaskParticipant(input.crm);
  const sources = createCrmRenewalSources({ mapping: input.mapping, knowledge: input.knowledge });
  function returns(original: Awaited<ReturnType<typeof sources.readOn>>) {
    if (!input.orderReturn) return;
    const review = projectCrmRenewalReview(original.objects, original.customerId,
      { expectedRevision: Number(original.objects.target.reference.revision) }, input.orderReturn);
    return assignedReturn.parse({ customerId: review.customerId, revision: review.revision,
      orders: review.orders.map(({ hash, workspaceId, orderId, revision, mappingRevision, returnDue }) =>
        ({ hash, workspaceId, orderId, revision, mappingRevision, returnDue })) });
  }
  async function entitlementOn(tx: Tx, tenantId: string) {
    await subscriptions.lockCategoryCommercialContext(tenantId, tx, [feature]);
    const current = await entitlements.readIn(tenantId, feature, tx, new AbortController().signal);
    const [entry] = current.entitlements;
    if (current.entitlements.length !== 1 || entry.code !== feature || !entry.available) throw denied();
    return current.revision;
  }
  async function currentOn(tx: Tx, authority: Authority, command: CrmRenewalPreparation) {
    const context = await authority.principalOn(tx);
    const principal = { tenantId: context.scope.tenantId, subjectId: context.actor.userId, audience: 'operator' as const };
    const scope = await tx.aiScope.findUnique({ where: { scopeKey: aiPersistenceScopeColumns(context.scope).scopeKey } });
    if (!scope || scope.kind !== 'TENANT' || scope.workspaceId !== null || scope.tenantId !== principal.tenantId) throw denied();
    const policy = await tx.aiCollaborationPolicy.findUnique({ where: { scopeId_templateId_templateVersion: {
      scopeId: scope.id, templateId: template.id, templateVersion: template.version } } });
    if (!policy?.enabled || policy.scopeKind !== 'TENANT' || policy.expiresAt <= clock()
      || hash(policy.configuration) !== policy.configurationHash) throw new CrmError('state_conflict', '请先核对租户的续租协作政策');
    const limits = parseAiCollaborationPolicy(policy.configuration);
    const knowledgeSelection = command.knowledge ?? [];
    const roles: CrmRenewalPreparationReview['roles'] = ['coordinator'];
    if (command.mode === 'multi') {
      // 以服务端模板次序生成图。显式选择中有任何一岗失权都须重新核对，不能悄悄改派。
      for (const role of ['customer_analysis', 'rental_analysis', 'policy_knowledge'] as const) {
        if (!limits.roles[role].enabled || role === 'policy_knowledge' && !knowledgeSelection.length) continue;
        if (!command.specialists || command.specialists.includes(role)) roles.push(role);
      }
    }
    if (!matchesCrmRenewalRoles(command, { roles, mode: command.mode }))
      throw new CrmError('state_conflict', '请重新核对可用的专业分析岗位与所选资料');
    const route = await readCollaborationTextRouteOn(tx, principal.tenantId);
    if (!route || limits.model.total.unit !== 'calls' || roles.some(name => limits.roles[name].routeRef !== route.routeRef
      || limits.roles[name].routeRevision !== route.routeRevision)) throw new CrmError('state_conflict', '请核对续租政策与当前已验证的企业文本模型');
    const professionals = roles.length - 1;
    if (limits.model.total.value < roles.length || limits.model.professionals.unit !== 'calls'
      || limits.model.professionals.value < professionals || limits.model.maximumReservations < roles.length
      || limits.resources.total.calls < roles.length || limits.resources.total.steps < roles.length + 1
      || limits.resources.professionals.calls < professionals || limits.resources.professionals.steps < professionals
      || limits.roles.coordinator.resources.steps < 2) throw new CrmError('state_conflict', '本次分工的模型或步骤额度不足');
    const entitlementRevision = await entitlementOn(tx, principal.tenantId);
    const configuration = await input.configurationOn(tx);
    if (hash(configuration) !== hash(command.configuration)) throw conflict();
    await tasks.verifyAssignmentOn(tx, principal, command.customerId);
    let visibleUntil = policy.expiresAt.getTime();
    const original = await sources.readOn(tx, principal, command.customerId, knowledgeSelection, command.selection,
      until => { visibleUntil = Math.min(visibleUntil, until); });
    if (visibleUntil <= clock().getTime()) throw denied();
    if (original.objects.target.reference.revision !== String(command.expectedRevision)) throw conflict();
    // 交办时展示并冻结租户指定模型。旧记录缺少该字段时只显示原策略版本。
    const returnBasis = returns(original);
    const payload = { command, sourceHash: original.hash, ...(returnBasis && { assignedReturn: returnBasis }),
      entitlementRevision, roles, policyExpiresAt: policy.expiresAt.toISOString(),
      organizationModel: { model: route.model, routeRevision: route.routeRevision } };
    const authorizationBindingHash = taskModelIdentity(context);
    const inputHash = hash({ contractVersion, payload, authorizationBindingHash, scopeId: scope.id,
      policyHash: policy.configurationHash, policyRevision: policy.revision });
    return { context, scopeId: scope.id, principal, policy, payload, authorizationBindingHash, inputHash, limits, original, visibleUntil };
  }

  async function conversations(authority: Authority, query: { conversationId?: string; beforeId?: string }) {
    return db.$transaction(async tx => {
      const context = await authority.principalOn(tx);
      const scope = await tx.aiScope.findUnique({ where: { scopeKey: aiPersistenceScopeColumns(context.scope).scopeKey } });
      const tenantId = context.scope.tenantId, ownerId = context.actor.userId;
      if (!scope || scope.kind !== 'TENANT' || scope.tenantId !== tenantId || scope.workspaceId !== null) throw denied();
      return renewalConversationsOn(tx, { scopeId: scope.id, tenantId, ownerId }, query,
        taskId => authority.readActionOn(tx, taskId, 'read_metadata'), clock);
    }, { isolationLevel: 'RepeatableRead', maxWait: 2500, timeout: 5000 });
  }

  async function priorOn(tx: Tx, authority: Authority, current: Awaited<ReturnType<typeof currentOn>>) {
    const { scopeId, principal, payload: { command } } = current;
    if (!command.continuation) return;
    const previous = await bindingOn(tx, authority, command.continuation.previousTaskId, 'history');
    if (previous.root.scopeId !== scopeId || previous.root.ownerId !== principal.subjectId) throw denied();
    return previousRenewalTurn(tx, { scopeId, tenantId: principal.tenantId, ownerId: principal.subjectId }, command,
      { inputRef: previous.inputRef, inputHash: previous.root.confirmedInputHash, customerId: previous.payload.command.customerId });
  }

  async function preflightOn(tx: Tx, authority: Authority, command: CrmRenewalPreparation) {
    const current = await currentOn(tx, authority, command);
    await priorOn(tx, authority, current);
    return current;
  }

  async function prepare(authority: Authority, raw: CrmRenewalPreparation): Promise<CrmRenewalPreparationReview> {
    const command = CrmRenewalPreparationSchema.parse(raw);
    const { policy, limits, inputHash, payload, original, visibleUntil } = await db.$transaction(tx => preflightOn(tx, authority, command),
      { isolationLevel: 'ReadCommitted', maxWait: 2500, timeout: 5000 });
    const now = clock();
    if (visibleUntil <= now.getTime()) throw denied();
    return { ...projectLimits(payload, limits, policy.revision, inputHash, now), visibleUntil: new Date(visibleUntil).toISOString(),
      knowledge: projectRenewalExcerpts(original.documents) };
  }

  /** 原身份摘要参与冻结指纹。本人只读时逐项复验当前读权，执行及核账仍须匹配原执行身份。 */
  async function bindingOn(tx: Tx, authority: Authority, taskId: string, purpose: 'history' | 'execution' = 'execution') {
      const context = await authority.readActionOn(tx, taskId, 'read_step_terminal');
      if (context.scope.kind !== 'tenant' || context.actor.kind !== 'user' || context.audience !== 'operator') throw denied();
      const tenantId = context.scope.tenantId, ownerId = context.actor.userId;
      const task = await tx.aiTask.findFirst({ where: { id: taskId, sceneCode: scene.code, sceneVersion: scene.version,
        audience: 'OPERATOR', ownerKind: 'USER', ownerId, archivedAt: null, scope: { kind: 'TENANT', tenantId, workspaceId: null } },
        select: { scopeId: true, inputRef: true, inputHash: true, inputRevision: true, creationKey: true,
          actionPolicies: { where: { operation: 'read_step_terminal' }, select: { expiresAt: true } } } });
      if (!task?.inputRef || !task.inputHash || !task.inputRevision || task.actionPolicies.length !== 1) throw denied();
      const { scopeId, inputRef, inputHash } = task;
      const root = await tx.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId, id: taskId } } });
      if (!root || root.rootTaskId !== taskId || root.ownerId !== ownerId || root.creationKey !== task.creationKey
        || root.confirmedInputHash !== inputHash || root.templateId !== template.id || root.templateVersion !== template.version) throw denied();
      const limits = readAiCollaborationOriginalPolicy(root);
      const row = await bindAiBodyStorageTransaction(bodyDatabase, tx).aiTaskOriginalRequest.findFirst({ where: {
        id: inputRef, scopeId, contractVersion, sceneCode: scene.code, sceneVersion: scene.version, audience: 'OPERATOR',
        ownerKind: 'USER', ownerId, revision: task.inputRevision, contentHash: inputHash, status: 'STORED', erasedAt: null } });
      if (!row || row.policyRevision !== root.policyRevision || row.policyHash !== root.policyHash
        || purpose === 'execution' && row.authorizationBindingHash !== taskModelIdentity(context)) throw denied();
      const { authorizationBindingHash, policyHash, policyRevision } = row;
      const payload = storedInput.parse(row.payload), { command } = payload;
      if (hash({ contractVersion, payload, authorizationBindingHash, scopeId, policyHash, policyRevision }) !== inputHash
        || command.mode !== root.mode || !matchesCrmRenewalRoles(command, { roles: payload.roles, mode: command.mode })) throw conflict();
      const principal = { tenantId, subjectId: ownerId, audience: 'operator' as const };
      const retentionUntil = task.actionPolicies[0].expiresAt;
      if (retentionUntil <= clock()) throw denied();
      return { context, principal, root, payload, limits, inputRef, inputRevision: task.inputRevision, retentionUntil,
        assignedAt: row.createdAt.toISOString(), authorizationBindingHash };
  }
  async function originalOn(tx: Tx, authority: Authority, taskId: string, purpose: 'history' | 'current' | 'resume') {
      const { context, principal, root, payload, limits, inputRef, inputRevision, retentionUntil, assignedAt, authorizationBindingHash } =
        await bindingOn(tx, authority, taskId, purpose === 'history' ? 'history' : 'execution');
      const { command } = payload, { tenantId, subjectId: ownerId } = principal;
      const { scopeId, policyRevision, policyHash, confirmedInputHash: inputHash } = root;
      // 技能目录检查包含新业务准入。历史成果沿冻结的版本核验，不能借此恢复执行。
      if (purpose !== 'history' && hash(await input.configurationOn(tx)) !== hash(command.configuration)) throw conflict();
      if (purpose === 'resume') {
        if (await entitlementOn(tx, tenantId) !== payload.entitlementRevision) throw conflict();
        await tasks.verifyAssignmentOn(tx, principal, command.customerId);
      }
      // 子任务和草稿沿用原保留期，短期知识授权只收窄本次正文交付。
      let visibleUntil = retentionUntil.getTime();
      const original = await sources.readOn(tx, principal, command.customerId, command.knowledge ?? [], command.selection,
        until => { visibleUntil = Math.min(visibleUntil, until); });
      if (original.hash !== payload.sourceHash) throw conflict();
      // 旧记录仍按原来源摘要复验。新记录另核原Rental结论，不因规则出口变化沿用旧建议。
      if (payload.assignedReturn) {
        const currentReturn = returns(original);
        if (!currentReturn || hash(currentReturn) !== hash(payload.assignedReturn)) throw conflict();
      }
      const orders = projectCrmRenewalReview(original.objects, command.customerId,
        { expectedRevision: command.expectedRevision }, input.orderReturn);
      await authority.readActionOn(tx, taskId, 'read_step_terminal');
      const now = clock();
      if (visibleUntil <= now.getTime()) throw denied();
      const basis = CrmRenewalBasisSchema.parse({ taskId, goal: command.goal, selection: command.selection, orders,
        ...(payload.assignedReturn && { assignedReturn: { ...payload.assignedReturn, assignedAt } }),
        ...(original.documents.selection.length ? { knowledge: projectRenewalExcerpts(original.documents) } : {}),
        operationId: renewalOperationId({ tenantId, ownerId, collaborationId: taskId, customerId: command.customerId }),
        customerName: original.objects.target.fields.name, limits: projectLimits(payload, limits, policyRevision, inputHash, now),
        visibleUntil: new Date(visibleUntil).toISOString() });
      // 只在同一原主体、目标、来源快照、技能、模型和预算下比较。办理方式、岗位清单由两次交办各自决定。
      const comparisonKey = payload.organizationModel && hash({ scopeId, authorizationBindingHash, policyHash, policyRevision,
        entitlementRevision: payload.entitlementRevision, model: payload.organizationModel, configuration: command.configuration,
        goal: command.goal, sourceHash: original.hash });
      return { basis, original, root, principal, context, limits, inputRef, inputRevision, comparisonKey, retentionUntil,
        configuration: command.configuration, entitlementRevision: payload.entitlementRevision };
  }
  async function basisOn(tx: Tx, authority: Authority, taskId: string, purpose: 'current' | 'resume') {
    return (await originalOn(tx, authority, taskId, purpose)).basis;
  }
  /** 仅提示原任务可否继续。已关闭的技能不遮住原收据，读取成功也不能代替派发前的复权。 */
  async function workBlockerOn(tx: Tx, authority: Authority, taskId: string) {
    try {
      const { context, root, payload } = await bindingOn(tx, authority, taskId);
      if (!('access' in context) || !context.access.permissions.includes('crm:agent:run')
        || hash(await input.configurationOn(tx)) !== hash(payload.command.configuration)) return 'skillUnavailable' as const;
      const policy = await tx.aiCollaborationPolicy.findUnique({ where: { scopeId_templateId_templateVersion: {
        scopeId: root.scopeId, templateId: root.templateId, templateVersion: root.templateVersion } } });
      if (!policy?.enabled || policy.scopeKind !== 'TENANT' || policy.revision !== root.policyRevision || policy.expiresAt <= clock()
        || policy.configurationHash !== root.policyHash || hash(policy.configuration) !== root.policyHash) return 'policyChanged' as const;
    } catch {
      return 'skillUnavailable' as const;
    }
  }
  async function basis(authority: Authority, taskId: string) {
    return db.$transaction(async tx => {
      const { basis, root } = await originalOn(tx, authority, taskId, 'history');
      const grant = await observeAiCollaborationSessionOn(tx, root, authority, clock);
      if (Date.parse(basis.visibleUntil) <= clock().getTime()) throw denied();
      return { ...basis, needsReauthorization: grant.state === 'renewal_required' && root.expiresAt > clock() };
    }, { isolationLevel: 'RepeatableRead', maxWait: 2500, timeout: 5000 });
  }

  /** 原操作只返回定位。撤回技能后仍按本人原任务读权核对，绝不打开正文或重发。 */
  async function lookup(authority: Authority, operationId: string) {
    const context = await authority.identities.resolve();
    const tenantId = context.scope.tenantId, ownerId = context.actor.userId;
    const inputRef = renewalInputRef({ tenantId, subjectId: ownerId }, operationId);
    const record = await db.aiTaskOriginalRequest.findFirst({ where: { id: inputRef, contractVersion,
      ownerId, ownerKind: 'USER', audience: 'OPERATOR', sceneCode: scene.code, sceneVersion: scene.version,
      requestKey: requestKey(operationId), scope: { kind: 'TENANT', tenantId, workspaceId: null } },
      select: { scopeId: true, contentHash: true, revision: true, policyHash: true, policyRevision: true } });
    if (!record) return { state: 'unknown' as const };
    const [task, duplicate] = await db.aiTask.findMany({ where: { scopeId: record.scopeId, inputRef, inputHash: record.contentHash,
      inputRevision: record.revision, sceneCode: scene.code, sceneVersion: scene.version,
      ownerId, ownerKind: 'USER', audience: 'OPERATOR', archivedAt: null }, select: { id: true, creationKey: true }, take: 2 });
    if (!task || duplicate) throw conflict();
    const root = await db.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId: record.scopeId, id: task.id } } });
    if (!root || root.rootTaskId !== root.id || root.ownerId !== ownerId || root.confirmedInputHash !== record.contentHash
      || root.policyHash !== record.policyHash || root.policyRevision !== record.policyRevision
      || root.templateId !== template.id || root.templateVersion !== template.version || root.scopeKind !== 'TENANT'
      || root.mode !== 'single' && root.mode !== 'multi') throw conflict();
    const mode: CrmRenewalAssignment['mode'] = root.mode;
    const expected = identifyAiCollaborationCreation({ tenantId, ownerId, operationKey: operationId, mode,
      scopeId: record.scopeId, inputHash: record.contentHash });
    if (task.creationKey !== expected.creationKey || root.creationKey !== expected.creationKey
      || root.creationFingerprint !== expected.creationFingerprint) throw conflict();
    await authority.actions.resolve(task.id, 'read_metadata');
    return { state: 'registered' as const, receipt: { operationId, taskId: task.id, mode, expiresAt: root.expiresAt.toISOString() } };
  }
  const requestKey = (operationId: string) => 'crm-renewal:' + operationId;
  async function assign(authority: Authority, raw: CrmRenewalAssignment) {
    const { reviewedHash, operationId, ...command } = CrmRenewalAssignmentSchema.parse(raw);
    // 首次提交已推进对话版本。相同交办重入只能返回原收据，不能再次领取上一轮。
    const recorded = await lookup(authority, operationId);
    if (recorded.state === 'registered') {
      const original = await db.$transaction(tx => bindingOn(tx, authority, recorded.receipt.taskId, 'history'),
        { isolationLevel: 'RepeatableRead', maxWait: 2500, timeout: 5000 });
      if (original.root.confirmedInputHash !== reviewedHash || hash(original.payload.command) !== hash(command)) throw conflict();
      return recorded.receipt;
    }
    // 只在进入原 Task 写事务前回报明确拒绝。写事务及其后的异常必须核对原操作。
    const initial = await db.$transaction(tx => preflightOn(tx, authority, command),
      { isolationLevel: 'ReadCommitted', maxWait: 2500, timeout: 5000 }).catch(error => {
        if (isRenewalPreflightConflict(error)) throw rejected();
        throw error;
      });
    if (initial.inputHash !== reviewedHash) throw rejected();
    const { principal, inputHash, scopeId, policy, limits } = initial;
    const { tenantId, subjectId: ownerId } = principal;
    const { mode } = command;
    const inputRef = renewalInputRef(principal, operationId);
    const at = clock(), readUntil = retentionDeadline(at, AI_RETENTION_POLICY.conversationDays);
    const policyDeadline = new Date(Math.min(policy.expiresAt.getTime(), at.getTime() + limits.maxWallMs));
    const { creationKey } = identifyAiCollaborationCreation({ tenantId, ownerId, mode, operationKey: operationId, scopeId, inputHash });
    const proposal = initialProposal(initial.payload.roles);
    // 专业成果尚未产生时只冻结负责人等待的依赖。汇总前须按原计划修订换入真实父成果清单。
    function nodeInputs(plan: AiCollaborationPlan) {
      const planHash = hash(plan);
      return new Map(plan.nodes.map(node => {
        if (node.dependsOn.length) return [node.nodeId, waitingRenewalInput(plan, scopeId, tenantId, ownerId, inputHash, initial.original.hash)] as const;
        const value = { scopeId, tenantId, ownerId, collaborationId: plan.collaborationId, nodeId: node.nodeId,
          planRevision: plan.revision, planHash, inputRevision: 1, goalHash: inputHash };
        const evidence = CrmRenewalSourceManifestSchema.parse({ ...value, contractVersion: 'crm-renewal-input-v1', sources: initial.original, parents: [] });
        return [node.nodeId, { inputRevision: 1, inputHash: hash(evidence) }] as const;
      }));
    }
    const collaboration = createPublicAiCollaborationPersistence({ db, authority, transactions, clock,
      assertDataAvailable: input.assertDataAvailable,
      async assertNodeInput(tx, root, node, source) {
        if (root.scopeId !== scopeId || root.ownerId !== ownerId || root.creationKey !== creationKey
          || root.confirmedInputHash !== inputHash || root.planRevision !== 0 || root.mode !== mode
          || root.policyHash !== policy.configurationHash || root.expiresAt <= clock()
          || !initial.payload.roles.includes(node.role) || node.generation !== 1 || source.inputRevision !== 1) throw denied();
        // 所有节点来自同一份服务端快照。原创建事务在写入完成后还会重读整个来源窗口。
        const task = await tx.aiTask.findFirst({ where: { id: root.id, scopeId, ownerId, inputRef, inputHash,
          creationKey, status: 'QUEUED', cancelRequestedAt: null }, select: { id: true } });
        if (!task) throw denied();
      } });
    const creation = bindPublicAiCollaborationTaskCreation({ collaboration,
      async select(_tx, ref) {
        if (ref !== inputRef) throw denied();
        return { kind: 'root', command: { operationKey: operationId, mode, policyDeadline, policyRevision: policy.revision },
          initialPlan: { proposal, inputs: nodeInputs } };
      },
      original: {
        async resolve(code, ref, tx) {
          if (code !== scene.code || ref !== inputRef || policyDeadline <= clock()) throw denied();
          const latest = tx ? await currentOn(tx, authority, command) : initial;
          if (latest.scopeId !== scopeId || latest.inputHash !== inputHash) throw conflict();
          return { context: latest.context, creationAllowed: true, sceneCode: scene.code, sceneVersion: scene.version,
            inputRef, inputRevision: 1, inputHash };
        },
        async assertCreationOpen(tx, request, grant) {
          if (grant.scopeId !== scopeId || grant.inputHash !== inputHash || request.creationKey !== creationKey) throw denied();
          const prior = await tx.aiTaskOriginalRequest.findUnique({ where: { id: inputRef },
            select: { contentHash: true, creationClosedAt: true, erasedAt: true, status: true } });
          if (prior && (prior.contentHash !== inputHash || prior.creationClosedAt || prior.erasedAt || prior.status !== 'STORED')) throw conflict();
        },
        async registerActions(tx, created) {
          if (created.inputRef !== inputRef || created.scopeId !== scopeId) throw denied();
          await bindAiBodyStorageTransaction(bodyDatabase, tx).aiTaskOriginalRequest.create({ data: {
            id: inputRef, scopeId, audience: 'OPERATOR', ownerKind: 'USER', ownerId, contractVersion,
            sceneCode: scene.code, sceneVersion: scene.version, requestKey: requestKey(operationId), revision: 1,
            payload: initial.payload, contentHash: inputHash, authorizationBindingHash: initial.authorizationBindingHash,
            policyRevision: policy.revision, policyHash: policy.configurationHash, createdAt: at, expiresAt: policyDeadline,
          }, select: { id: true } });
          const previous = await priorOn(tx, authority, initial);
          await registerRenewalTurn(tx, { tenantId, scopeId, ownerId }, command,
            { inputRef, inputHash, operationId, requestKey: requestKey(operationId), at }, previous);
          await registerRenewalActions(tx, scopeId, created.taskId, policyDeadline, readUntil);
          await input.crm.audit.recordCoreBusinessReceipt(tx, { tenantId, userId: ownerId, coreId: 'crm',
            targetType: 'crm-renewal-assignment', targetId: created.taskId, operationId, revision: 1,
            fingerprint: inputHash, state: 'metadata_created' });
        },
      },
    });
    const persistence = createPublicAiTaskPersistence({ db, actions: authority.actions, transactions, clock, creation,
      creationReceipt: { async resolve(code, ref) {
        if (code !== scene.code || ref !== inputRef) throw denied();
        const context = await authority.identities.resolve();
        const original = await db.aiTaskOriginalRequest.findFirst({ where: { id: inputRef, scopeId, ownerId, contractVersion,
          audience: 'OPERATOR', ownerKind: 'USER', requestKey: requestKey(operationId) }, select: { revision: true, contentHash: true } });
        if (!original || original.contentHash !== inputHash) throw conflict();
        return { context, sceneCode: code, sceneVersion: scene.version, inputRef, inputRevision: original.revision, inputHash };
      } } });
    const locator = { sceneCode: scene.code, inputRef, creationKey };
    const result = await persistence.create(authority.transaction, locator);
    const observed = await persistence.readCreation(locator);
    if (observed.task?.taskId !== result.taskId || observed.task.runId !== result.runId) throw conflict();
    const receipt = await lookup(authority, operationId);
    if (receipt.state !== 'registered' || receipt.receipt.taskId !== result.taskId) throw conflict();
    return receipt.receipt;
  }
  return { conversations, prepare, assign, lookup, basis, basisOn, originalOn, bindingOn, entitlementOn, workBlockerOn };
}
