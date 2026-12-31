/** 工单双角色原交办参加者。业务依据沿 Core，Task/Run、计划和原号沿公共服务；
 * 不建立执行账、不发模型请求，不将创建或两次快查当作岗位成果。 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { AI_COLLABORATION_PLAN_V2 } from '@rental-os/platform-contracts/ai-collaboration';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { createPublicTenantTaskAuthority } from '@rental-os/ai-native-server/public-tenant-task-authority';
import { createPublicAiTaskPersistence, type AiTaskCreationAuthority, type AiTaskRepositoryOperation } from '@rental-os/ai-native-server/task-persistence';
import { createAiTaskTransactionBoundary, type AiTaskTransactionReference } from '@rental-os/ai-native-server/task-transactions';
import { createInstalledAiCollaborationPersistence, bindPublicAiCollaborationTaskCreation,
  type AiCollaborationSourceManifest } from '@rental-os/ai-native-server/collaboration-persistence';
import { installedAiCollaboration, identifyAiCollaborationCreation, aiCollaborationTemplateIdentity, verifyAiCollaborationPlanHistory,
  type AiCollaborationBinding, type AiInstalledCollaborationPlan } from '@rental-os/ai-native-server/collaboration-plan';
import { readInstalledAiCollaborationForMemberOn } from '@rental-os/ai-native-server/collaboration-settings';
import { aiTaskAccessFromContext } from '@rental-os/ai-native-server/task-observation';
import { TicketsAiAuthority, TicketsAiSceneError, TicketsAiUnknownError, TICKETS_AI_TRANSACTION,
  TICKETS_AI_RETENTION_MS, ticketsAiPrincipal, type TicketsBoundAuthority } from './tickets-authority.mjs';
import { ticketsReadCollaborationContract } from './tickets-collaboration.mjs';
import { TicketsCollaborationBasisSchema, createTicketsCollaborationBasisReader, createTicketsReadCollaborationSources } from './tickets-collaboration-sources.mjs';

type Tx = Prisma.TransactionClient;
type SceneInput = Parameters<typeof createPublicTenantTaskAuthority>[0];
type MemberRead = Parameters<typeof readInstalledAiCollaborationForMemberOn>[1]['readCollaborationRoleRestrictions'];
const permission = 'example-tickets:ticket:read';
const operations: readonly AiTaskRepositoryOperation[] = ['read_metadata', 'read_step_terminal', 'read_events',
  'claim_run', 'claim_recovery_run', 'release_run', 'transition_task'];
const work = new Set<AiTaskRepositoryOperation>(['claim_run', 'transition_task']);
const denied = () => new TicketsAiSceneError('permission_denied', 'AI_ACCESS_DENIED');
const changed = () => new TicketsAiSceneError('basis_changed', 'AI_REVISION_CONFLICT');
const unavailable = () => new TicketsAiSceneError('original_evidence_unavailable');

export type TicketsReadCollaborationInstallation = Readonly<{ binding: AiCollaborationBinding;
  readCollaborationRoleRestrictions: MemberRead }>;

/** 安装引用只由宿主原 catalogue 提供。每个请求另绑定签名身份和当前成员；
 * 停新后的 original 不读取新配置，不重新准备输入或创建 Task。 */
export async function bindTicketsReadCollaborationTask(input: { database: PrismaClient; scene: TicketsAiAuthority;
  installation: TicketsReadCollaborationInstallation; auth: SceneInput['auth']; principals: SceneInput['principals'];
  readCollaborationMemberOn: SceneInput['readCollaborationMemberOn']; assertDataAvailable: SceneInput['assertDataAvailable'];
  request: Parameters<ReturnType<typeof createPublicTenantTaskAuthority>['bind']>[0]; signal: AbortSignal }) {
  const { database: db, scene, installation: { binding, readCollaborationRoleRestrictions } } = input;
  const contract = ticketsReadCollaborationContract(binding), identity = aiCollaborationTemplateIdentity(binding);
  const selected = installedAiCollaboration(binding), transactions = createAiTaskTransactionBoundary<Tx>();
  const payloadSchema = z.object({ version: z.literal('example-tickets-collaboration-1'),
    command: contract.inputs.create, basis: TicketsCollaborationBasisSchema }).strict();
  type Payload = z.infer<typeof payloadSchema>;
  const transaction = <T,>(consume: (tx: Tx) => Promise<T>) => db.$transaction(consume, TICKETS_AI_TRANSACTION);
  const ownerFields = (who: Awaited<ReturnType<TicketsAiAuthority['owner']>>) => ({ scopeId: who.scopeId,
    ownerKind: 'USER' as const, audience: 'OPERATOR' as const, ownerId: who.actorId });

  async function sourceOn(tx: Tx, context: AiExecutionContext, inputRef: string) {
    const who = await scene.owner(tx, context);
    const row = await tx.aiTaskOriginalRequest.findFirst({ where: { ...ownerFields(who), id: inputRef,
      sceneCode: identity.id, sceneVersion: String(identity.version) } });
    if (!row || row.id !== inputRef || row.scopeId !== who.scopeId || row.ownerId !== who.actorId || row.ownerKind !== 'USER'
      || row.audience !== 'OPERATOR' || row.sceneCode !== identity.id || row.sceneVersion !== String(identity.version)
      || row.contractVersion !== 'example-tickets-collaboration-1' || row.status !== 'STORED' || row.erasedAt !== null
      || row.revision !== 1 || row.previousRequestId !== null) throw unavailable();
    const payload = payloadSchema.parse(row.payload);
    if (hash(payload) !== row.contentHash || hash(payload.basis.principal) !== hash(who.principal)
      || payload.command.operationId !== row.requestKey || payload.command.configurationRevision !== row.policyRevision
      || payload.command.source.ticketId !== payload.basis.command.ticketId
      || payload.command.source.originalOperationId !== payload.basis.command.operationId
      || payload.command.source.expectedRevision !== payload.basis.current.revision) throw unavailable();
    return { who, row, payload };
  }
  async function taskOn(tx: Tx, context: AiExecutionContext, taskId: string) {
    const access = aiTaskAccessFromContext(context, taskId, scene.clock());
    const row = await tx.aiTask.findFirst({ where: { ...access.where, id: taskId, archivedAt: null,
      sceneCode: identity.id, sceneVersion: String(identity.version) } });
    if (!row?.inputRef || row.sceneCode !== identity.id || row.sceneVersion !== String(identity.version)
      || row.id !== taskId || row.ownerKind !== 'USER' || row.audience !== 'OPERATOR' || row.inputRevision !== 1) throw denied();
    const original = await sourceOn(tx, context, row.inputRef);
    if (row.scopeId !== original.who.scopeId || row.ownerId !== original.who.actorId || row.inputHash !== original.row.contentHash
      || row.creationKey !== identifyAiCollaborationCreation({ tenantId: original.who.principal.tenantId,
        ownerId: row.ownerId, scopeId: row.scopeId, inputHash: row.inputHash, mode: 'multi',
        operationKey: original.payload.command.operationId }, binding).creationKey) throw unavailable();
    return { ...original, task: row };
  }
  let bound: TicketsBoundAuthority;
  const basis = createTicketsCollaborationBasisReader({ tickets: scene.tickets,
    authority: { principalOn: tx => bound.principalOn(tx) }, signal: input.signal, clock: scene.clock });
  const originalReadOn = async (tx: Tx, context: AiExecutionContext, original: Awaited<ReturnType<typeof sourceOn>>) => {
    if (original.row.createdAt.getTime() + TICKETS_AI_RETENTION_MS <= scene.clock().getTime()) throw unavailable();
    await basis.verifyOriginalOn(tx, context, original.payload.basis, 'readReceipt');
  };
  async function currentOn(tx: Tx, context: AiExecutionContext, original?: Awaited<ReturnType<typeof sourceOn>>) {
    if (typeof input.readCollaborationMemberOn !== 'function') throw new TicketsAiSceneError('authority_unavailable');
    const member = await readInstalledAiCollaborationForMemberOn(tx, { binding, authority: bound, readCollaborationRoleRestrictions, clock: scene.clock });
    if (!member || member.nodes.length !== selected.nodes.length || hash(member.reference) !== hash(binding.reference)) throw denied();
    await scene.entitlement(tx, ticketsAiPrincipal(context).tenantId);
    if (original) {
      if (original.row.creationClosedAt || original.row.expiresAt <= scene.clock()
        || member.configurationRevision !== original.row.policyRevision
        || member.configurationRevision !== original.payload.command.configurationRevision) throw changed();
      await basis.assertOn(tx, context, original.payload.basis);
    }
    return member;
  }
  bound = await createPublicTenantTaskAuthority({ db, auth: input.auth, principals: input.principals, clock: scene.clock,
    readCollaborationMemberOn: input.readCollaborationMemberOn, creationPermission: permission,
    entryPermission: operation => operations.includes(operation) ? permission : undefined, assertDataAvailable: input.assertDataAvailable,
    async assertTaskAction(_reader, context, taskId, operation, native) {
      const check = async (tx: Tx) => {
        const original = await taskOn(tx, context, taskId);
        if (work.has(operation)) await currentOn(tx, context, original);
        else await originalReadOn(tx, context, original);
      };
      return native ? check(native) : transaction(check);
    },
    async assertReference(tx, context, reference: AiTaskTransactionReference) {
      if (reference.kind === 'creation') {
        if (reference.sceneCode !== identity.id) throw denied();
        await currentOn(tx, context, await sourceOn(tx, context, reference.inputRef));
      } else if (reference.kind === 'task' || reference.kind === 'task_control') {
        await originalReadOn(tx, context, await taskOn(tx, context, reference.taskId));
      } else throw denied();
    } }).bind(input.request, input.signal);
  const prepared = new Map<string, { basis: Payload['basis']; manifest: AiCollaborationSourceManifest }>();
  async function historyOn(tx: Tx, context: AiExecutionContext, taskId: string) {
    const original = await taskOn(tx, context, taskId);
    const root = await tx.aiCollaboration.findUnique({ where: { scopeId_rootTaskId: { scopeId: original.who.scopeId, rootTaskId: taskId } } });
    if (!root || root.templateId !== identity.id || root.templateVersion !== identity.version) throw unavailable();
    const plans = await tx.aiCollaborationPlan.findMany({ where: { scopeId: root.scopeId, collaborationId: root.id },
      orderBy: { revision: 'asc' }, take: identity.limits.revisions + 1, include: { nodes: true } });
    const dispatches = await tx.aiCollaborationDispatch.findMany({ where: { scopeId: root.scopeId, collaborationId: root.id }, take: identity.limits.nodes + 1 });
    const history = verifyAiCollaborationPlanHistory({ root, task: original.task, saved: { plans, dispatches } });
    if (history.plan.contractVersion !== AI_COLLABORATION_PLAN_V2) throw unavailable();
    return { ...original, root, plans, dispatches, plan: history.plan };
  }
  async function parentsOn(tx: Tx, history: Awaited<ReturnType<typeof historyOn>>, plan: AiInstalledCollaborationPlan, nodeId: string) {
    const node = plan.nodes.find(node => node.nodeId === nodeId);
    if (!node) throw unavailable();
    const parents: AiCollaborationSourceManifest['parents'] = [];
    for (const dependency of node.dependsOn) {
      const dispatch = history.dispatches.find(dispatch => dispatch.nodeId === dependency);
      const parent = plan.nodes.find(node => node.nodeId === dependency), role = selected.nodes.find(slot => slot.id === parent?.role);
      if (!dispatch || !parent || !role) throw unavailable();
      const artifacts = await tx.aiTaskResultArtifact.findMany({ where: { scopeId: history.who.scopeId, taskId: dispatch.taskId,
        outcome: 'SUCCEEDED', completeMeasurement: true, step: { status: 'SUCCEEDED' } }, take: 2 });
      const artifact = artifacts[0];
      if (!artifact || artifacts.length !== 1 || hash(artifact.payload) !== artifact.contentHash) throw unavailable();
      parents.push({ nodeId: parent.nodeId, taskId: dispatch.taskId, resultId: artifact.id, inputHash: dispatch.inputHash,
        contentHash: artifact.contentHash, output: { coreId: role.reference.coreId, id: role.role.output.id,
          version: role.role.output.version, digest: role.role.output.digest } });
    }
    return parents;
  }
  const sources = createTicketsReadCollaborationSources({ binding, basis, authority: bound, originals: { async readOn(tx, subject, expected) {
    const context = await bound.principalOn(tx), original = await taskOn(tx, context, subject.collaborationId);
    if (subject.scopeId !== original.who.scopeId || subject.ownerId !== original.who.actorId) throw denied();
    const cached = expected ? prepared.get(expected.inputHash) : [...prepared.values()].find(item => item.manifest.collaborationId === subject.collaborationId
      && item.manifest.nodeId === subject.nodeId && item.manifest.scopeId === subject.scopeId);
    if (cached) {
      if (hash(cached.basis) !== hash(original.payload.basis)) throw changed();
      return structuredClone(cached);
    }
    const history = await historyOn(tx, context, subject.collaborationId);
    for (const saved of history.plans) {
      const node = saved.nodes.find(node => node.nodeId === subject.nodeId && (!expected
        || node.inputRevision === expected.inputRevision && node.inputHash === expected.inputHash));
      if (!node) continue;
      const rebuilt = verifyAiCollaborationPlanHistory({ root: { ...history.root, planRevision: saved.revision }, task: history.task,
        saved: { plans: history.plans.filter(item => item.revision <= saved.revision),
          dispatches: history.dispatches.filter(item => item.planRevision <= saved.revision) } }).plan;
      if (rebuilt.contractVersion !== AI_COLLABORATION_PLAN_V2) throw unavailable();
      const plan = rebuilt;
      const material = sources.prepareInput({ scopeId: subject.scopeId, goalHash: original.row.contentHash,
        basis: original.payload.basis, plan, nodeId: subject.nodeId, parents: await parentsOn(tx, history, plan, subject.nodeId) });
      if (material.manifest && material.input.inputHash === node.inputHash) return { basis: original.payload.basis, manifest: material.manifest };
    }
    throw unavailable();
  } } });
  const collaboration = createInstalledAiCollaborationPersistence({ db, binding, authority: bound, transactions,
    sources: sources.ports, clock: scene.clock, assertDataAvailable: input.assertDataAvailable, async assertNodeInput(tx, row) {
      const context = await bound.principalOn(tx);
      await originalReadOn(tx, context, await taskOn(tx, context, row.rootTaskId));
    } });
  const resolve = (live: boolean) => async (sceneCode: string, inputRef: string, native?: Tx) => {
    if (sceneCode !== identity.id) throw denied();
    const read = async (tx: Tx) => {
      const context = await bound.principalOn(tx), original = await sourceOn(tx, context, inputRef);
      if (live) await currentOn(tx, context, original); else await originalReadOn(tx, context, original);
      return { context, sceneCode: identity.id, sceneVersion: String(identity.version),
        inputRef: original.row.id, inputRevision: original.row.revision, inputHash: original.row.contentHash };
    };
    return native ? read(native) : transaction(read);
  };
  const originalCreation: AiTaskCreationAuthority = { async resolve(...args) {
    return { ...await resolve(true)(...args), creationAllowed: true };
  }, async assertCreationOpen(tx, command, grant) {
    const original = await sourceOn(tx, grant.context, command.inputRef);
    await tx.$queryRaw`SELECT "id" FROM "ai_task_original_requests" WHERE "scopeId" = ${original.who.scopeId} AND "id" = ${original.row.id} FOR UPDATE`;
    const current = await sourceOn(tx, grant.context, command.inputRef);
    if (current.row.contentHash !== grant.inputHash || current.row.contentHash !== original.row.contentHash) throw changed();
    await currentOn(tx, grant.context, current);
  }, async registerActions(tx, created) {
    const context = await bound.principalOn(tx), original = await sourceOn(tx, context, created.inputRef);
    if (created.scopeId !== original.who.scopeId) throw denied();
    const inserted = await tx.aiTaskActionPolicy.createMany({ data: operations.map(operation => ({ scopeId: created.scopeId, taskId: created.taskId,
      operation, revision: 1, requiredPermissions: [permission], expiresAt: work.has(operation) ? original.row.expiresAt
        : new Date(original.row.createdAt.getTime() + TICKETS_AI_RETENTION_MS) })) });
    if (inserted.count !== operations.length) throw unavailable();
  } };
  const creation = bindPublicAiCollaborationTaskCreation({ original: originalCreation, collaboration, async select(tx, inputRef) {
    const context = await bound.principalOn(tx), original = await sourceOn(tx, context, inputRef);
    return { kind: 'root' as const, command: { operationKey: original.payload.command.operationId, mode: 'multi' as const,
      policyRevision: original.row.policyRevision, policyDeadline: original.row.expiresAt }, initialPlan: {
      proposal: { contractVersion: AI_COLLABORATION_PLAN_V2, expectedRevision: 0, nodes: selected.nodes.map(node => ({ role: node.id, generation: 1 })) },
      inputs(plan: AiInstalledCollaborationPlan) {
        return new Map(plan.nodes.map(node => {
          const material = sources.prepareInput({ scopeId: original.who.scopeId, goalHash: original.row.contentHash,
            basis: original.payload.basis, plan, nodeId: node.nodeId });
          if (material.manifest) prepared.set(material.input.inputHash, { basis: original.payload.basis, manifest: material.manifest });
          return [node.nodeId, material.input];
        }));
      } } };
  } });
  const tasks = createPublicAiTaskPersistence({ db, actions: bound.actions, transactions, creation,
    creationReceipt: { resolve: resolve(false) }, resultSources: collaboration.sources.resultSources, clock: scene.clock });
  const locator = (original: Awaited<ReturnType<typeof sourceOn>>) => ({ inputRef: original.row.id, sceneCode: identity.id,
    creationKey: identifyAiCollaborationCreation({ tenantId: original.who.principal.tenantId, ownerId: original.who.actorId,
      scopeId: original.who.scopeId, mode: 'multi', inputHash: original.row.contentHash, operationKey: original.payload.command.operationId }, binding).creationKey });
  async function observe(operationId: string) {
    const original = await transaction(async tx => {
      const context = await bound.principalOn(tx), who = await scene.owner(tx, context);
      await scene.tickets.withTransaction(tx, service => service.assertOriginalTaskRead(who.principal));
      const row = await tx.aiTaskOriginalRequest.findUnique({ where: { scopeId_audience_ownerKind_ownerId_requestKey: { ...ownerFields(who), requestKey: operationId } } });
      if (!row) { await bound.principalOn(tx); return null; }
      const original = await sourceOn(tx, context, row.id);
      await originalReadOn(tx, context, original); return original;
    });
    if (!original) return contract.responses.original.parse({ operationId, state: 'not_observed', task: null, retryable: false, nextAction: 'reconcile' });
    const observed = await tasks.readCreation(locator(original));
    if (observed.state !== 'observed') return contract.responses.original.parse({ operationId, state: observed.state, task: null, retryable: false, nextAction: 'reconcile' });
    const saved = await collaboration.read(observed.task.taskId);
    if (!saved.plan) throw unavailable();
    const { creationKey: _key, ...receipt } = observed;
    const result = contract.responses.original.parse({ operationId, ...receipt, task: { ...observed.task,
      sceneCode: identity.id, sceneVersion: String(identity.version) }, template: binding.reference, source: original.payload.command.source,
      configurationRevision: original.row.policyRevision, collaborationId: saved.collaborationId, collaborationRevision: saved.revision, planRevision: saved.plan.revision });
    await transaction(async tx => { const context = await bound.principalOn(tx); await originalReadOn(tx, context, await sourceOn(tx, context, original.row.id)); });
    bound.assertCurrent(); scene.active(); return result;
  }
  return Object.freeze({ contract, bound, tasks, collaboration,
    async ownsTask(taskId: string) { return transaction(async tx => {
      const context = await bound.principalOn(tx), access = aiTaskAccessFromContext(context, taskId, scene.clock());
      const row = await tx.aiTask.findFirst({ where: { ...access.where, id: taskId }, select: { sceneCode: true, sceneVersion: true } });
      await bound.principalOn(tx);
      return row?.sceneCode === identity.id && row.sceneVersion === String(identity.version);
    }); },
    async result(value: unknown) {
      const { taskId } = contract.task.inputs.result.parse(value);
      const snapshot = () => transaction(async tx => {
        const context = await bound.readActionOn(tx, taskId, 'read_step_terminal'), history = await historyOn(tx, context, taskId);
        await originalReadOn(tx, context, history); return history;
      });
      const before = await snapshot(), rootMetadata = await tasks.readMetadata(taskId);
      const nodes = [];
      // 槽位顺序沿浏览器正式合同；没有原派发或原成功计量时正文为空。
      for (const id of ['ticket', 'receipt'] as const) {
        const node = before.plan.nodes.find(node => node.role === id), dispatch = before.dispatches.find(dispatch => dispatch.nodeId === node?.nodeId);
        const role = contract.descriptor.roles[id];
        if (!node || !dispatch) { nodes.push({ id, role, task: null, runId: null, result: null }); continue; }
        const metadata = await tasks.readMetadata(dispatch.taskId);
        const runs = await transaction(tx => tx.aiRun.findMany({ where: { scopeId: before.who.scopeId, taskId: dispatch.taskId }, take: 2 }));
        if (runs.length !== 1) throw unavailable();
        let result = null;
        try {
          const page = await tasks.readRunResults({ taskId: dispatch.taskId, runId: runs[0].id, limit: 1 });
          if (page.hasMore || page.items.length > 1 || page.taskRevision !== metadata.revision) throw unavailable();
          const observed = page.items[0];
          if (observed?.observation === 'terminal_result' && observed.result) {
            const item = observed.result;
            result = { resultId: item.resultId, status: item.status, errorCode: item.errorCode, completeMeasurement: item.completeMeasurement,
              observedAt: item.observedAt, output: item.status === 'succeeded' && item.completeMeasurement ? item.payload : null };
          }
        } catch (error) {
          // 一岗来源失效只撤该岗派生正文；下面仍重核根读权及整批原绑定。
          if (!(error && typeof error === 'object' && 'code' in error
            && ['AI_ACCESS_DENIED', 'AI_RESOURCE_UNAVAILABLE'].includes(String(error.code)))) throw error;
        }
        nodes.push({ id, role, task: metadata, runId: runs[0].id, result });
      }
      const after = await snapshot();
      if (hash([before.root, before.plan, before.dispatches, before.row.contentHash])
        !== hash([after.root, after.plan, after.dispatches, after.row.contentHash]) || after.task.revision !== rootMetadata.revision) throw changed();
      for (const node of nodes) if (node.task && hash(await tasks.readMetadata(node.task.taskId)) !== hash(node.task)) throw changed();
      for (const node of nodes) if (node.result?.output !== null && node.result) {
        const manifest = after.plan.nodes.find(item => item.role === node.id);
        if (!manifest) throw unavailable();
        try { await transaction(async tx => basis.verifyOriginalOn(tx, await bound.principalOn(tx), after.payload.basis,
          node.id === 'ticket' ? 'readTicket' : 'readReceipt')); }
        catch { node.result.output = null; }
      }
      await snapshot();
      return contract.task.responses.result.parse({ kind: 'read_collaboration', task: rootMetadata, collaborationId: after.root.id,
        collaborationRevision: after.root.revision, planRevision: after.plan.revision, template: binding.reference,
        source: after.payload.command.source, nodes, retryable: false, executionGranted: false });
    },
    async create(value: unknown) {
      const command = contract.inputs.create.parse(value);
      let preparedHere = false, callbackCompleted = false;
      try {
        const original = await transaction(async tx => {
          const context = await bound.principalOn(tx), who = await scene.owner(tx, context);
          await tx.$queryRaw`SELECT "id" FROM "ai_scopes" WHERE "id" = ${who.scopeId} FOR UPDATE`;
          const key = { scopeId_audience_ownerKind_ownerId_requestKey: { ...ownerFields(who), requestKey: command.operationId } };
          const existing = await tx.aiTaskOriginalRequest.findUnique({ where: key });
          if (existing) {
            const original = await sourceOn(tx, context, existing.id);
            if (hash(original.payload.command) !== hash(command)) throw changed();
            await originalReadOn(tx, context, original); callbackCompleted = true; return original;
          }
          const member = await currentOn(tx, context);
          if (member.configurationRevision !== command.configurationRevision) throw changed();
          const frozen = await basis.readSourceOn(tx, context, command.source);
          const payload = payloadSchema.parse({ version: 'example-tickets-collaboration-1', command, basis: frozen });
          const now = scene.clock(), policy = await tx.aiCollaborationPolicy.findUnique({ where: { scopeId_templateId_templateVersion: {
            scopeId: who.scopeId, templateId: identity.id, templateVersion: identity.version } } });
          if (!policy?.enabled || policy.revision !== member.configurationRevision || policy.configurationHash !== hash(policy.configuration)
            || policy.expiresAt.getTime() !== member.expiresAt.getTime()) throw changed();
          const id = randomUUID();
          await tx.aiTaskOriginalRequest.create({ data: { ...ownerFields(who), id, contractVersion: payload.version, sceneCode: identity.id,
            sceneVersion: String(identity.version), requestKey: command.operationId, revision: 1, payload, contentHash: hash(payload),
            authorizationBindingHash: who.binding, policyRevision: policy.revision, policyHash: policy.configurationHash,
            expiresAt: new Date(Math.min(policy.expiresAt.getTime(), now.getTime() + member.limits.maxWallMs)), createdAt: now } });
          const original = await sourceOn(tx, await bound.principalOn(tx), id);
          await currentOn(tx, context, original); preparedHere = true; callbackCompleted = true; return original;
        });
        // 已有原号只查回。先前可能在输入保存或 Task 创建之后丢应答，不自动重发。
        if (preparedHere) await tasks.create(bound.transaction, locator(original));
        return await observe(command.operationId);
      } catch (error) { if (callbackCompleted) throw new TicketsAiUnknownError(undefined, error); throw error; }
    },
    original(value: unknown) { return observe(contract.inputs.original.parse(value).operationId); },
    async current() { return transaction(async tx => {
      const context = await bound.principalOn(tx), member = await currentOn(tx, context);
      const after = await bound.principalOn(tx);
      if (aiTaskAccessFromContext(context, 'tickets-collaboration-status', scene.clock()).bindingKey
        !== aiTaskAccessFromContext(after, 'tickets-collaboration-status', scene.clock()).bindingKey) throw denied();
      return member;
    }); },
    async assertOriginalReader() { return transaction(async tx => {
      const context = await bound.principalOn(tx);
      await scene.tickets.withTransaction(tx, service => service.assertOriginalTaskRead(ticketsAiPrincipal(context)));
      await bound.principalOn(tx);
    }); },
    close() { prepared.clear(); bound.close(); },
  });
}
