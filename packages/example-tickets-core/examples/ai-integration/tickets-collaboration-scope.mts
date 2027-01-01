/** 同版工单协作的原 Native 依据。前台和后台各自注入当次真实 principalOn；
 * 本参加者不缓存授权，不创建 Task、调度或计量记录。 */
import { z } from 'zod';
import type { AiTask, Prisma } from '@prisma/client';
import type { AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { AI_COLLABORATION_PLAN_V2 } from '@rental-os/platform-contracts/ai-collaboration';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import type { createPublicTenantTaskAuthority } from '@rental-os/ai-native-server/public-tenant-task-authority';
import type { AiTaskRepositoryOperation } from '@rental-os/ai-native-server/task-persistence';
import type { AiTaskTransactionReference } from '@rental-os/ai-native-server/task-transactions';
import type { AiCollaborationSourceManifest } from '@rental-os/ai-native-server/collaboration-persistence';
import { installedAiCollaboration, identifyAiCollaborationCreation, aiCollaborationTemplateIdentity, verifyAiCollaborationPlanHistory,
  type AiCollaborationBinding, type AiInstalledCollaborationPlan } from '@rental-os/ai-native-server/collaboration-plan';
import { readInstalledAiCollaborationForMemberOn } from '@rental-os/ai-native-server/collaboration-settings';
import { aiTaskAccessFromContext } from '@rental-os/ai-native-server/task-observation';
import { TicketsAiAuthority, TicketsAiSceneError, TICKETS_AI_TRANSACTION, TICKETS_AI_RETENTION_MS,
  ticketsAiPrincipal, type TicketsBoundAuthority } from './tickets-authority.mjs';
import { ticketsReadCollaborationContract } from './tickets-collaboration.mjs';
import { TicketsCollaborationBasisSchema, createTicketsCollaborationBasisReader, createTicketsReadCollaborationSources } from './tickets-collaboration-sources.mjs';

type Tx = Prisma.TransactionClient;
type SceneInput = Parameters<typeof createPublicTenantTaskAuthority>[0];
type MemberRead = Parameters<typeof readInstalledAiCollaborationForMemberOn>[1]['readCollaborationRoleRestrictions'];
export type TicketsReadCollaborationInstallation = Readonly<{ binding: AiCollaborationBinding;
  readCollaborationRoleRestrictions: MemberRead }>;
export const TICKETS_COLLABORATION_PERMISSION = 'example-tickets:ticket:read';
export const TICKETS_COLLABORATION_OPERATIONS: readonly AiTaskRepositoryOperation[] = ['read_metadata', 'read_step_terminal', 'read_events',
  'claim_run', 'claim_recovery_run', 'release_run', 'transition_task'];
export const isTicketsCollaborationWork = (operation: AiTaskRepositoryOperation) => operation === 'claim_run' || operation === 'transition_task';
const denied = () => new TicketsAiSceneError('permission_denied', 'AI_ACCESS_DENIED');
const changed = () => new TicketsAiSceneError('basis_changed', 'AI_REVISION_CONFLICT');
const unavailable = () => new TicketsAiSceneError('original_evidence_unavailable');
// 原计划节点的定位，不是输入快照或派发权；每次都回原根、原计划和当前主体。
const nodeLocator = /^tickets-collaboration-node:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([A-Za-z0-9][A-Za-z0-9._:-]{0,63})$(?![\s\S])/u;
export function ticketsCollaborationNodeInputRef(rootTaskId: string, nodeId: string) {
  const reference = `tickets-collaboration-node:${rootTaskId}:${nodeId}`;
  if (!nodeLocator.test(reference) || nodeId === 'coordinator:1') throw denied();
  return reference;
}

/** authority 必须由原请求绑定或本次后台原会话绑定提供；不能由输入清单或先前请求恢复。 */
export function createTicketsReadCollaborationScope(input: { scene: TicketsAiAuthority; installation: TicketsReadCollaborationInstallation;
  authority: Pick<TicketsBoundAuthority, 'principalOn'>; readCollaborationMemberOn: SceneInput['readCollaborationMemberOn']; signal: AbortSignal }) {
  const { scene, installation: { binding, readCollaborationRoleRestrictions }, authority } = input;
  const contract = ticketsReadCollaborationContract(binding), identity = aiCollaborationTemplateIdentity(binding), selected = installedAiCollaboration(binding);
  const payloadSchema = z.object({ version: z.literal('example-tickets-collaboration-1'), command: contract.inputs.create,
    basis: TicketsCollaborationBasisSchema }).strict();
  const ownerFields = (who: Awaited<ReturnType<TicketsAiAuthority['owner']>>) => ({ scopeId: who.scopeId,
    ownerKind: 'USER' as const, audience: 'OPERATOR' as const, ownerId: who.actorId });
  const basis = createTicketsCollaborationBasisReader({ tickets: scene.tickets, authority, signal: input.signal, clock: scene.clock });
  async function sourceOn(tx: Tx, context: AiExecutionContext, inputRef: string) {
    const who = await scene.owner(tx, context);
    const row = await tx.aiTaskOriginalRequest.findFirst({ where: { ...ownerFields(who), id: inputRef, sceneCode: identity.id, sceneVersion: String(identity.version) } });
    if (!row || row.id !== inputRef || row.scopeId !== who.scopeId || row.ownerId !== who.actorId || row.ownerKind !== 'USER'
      || row.audience !== 'OPERATOR' || row.sceneCode !== identity.id || row.sceneVersion !== String(identity.version)
      || row.contractVersion !== 'example-tickets-collaboration-1' || row.status !== 'STORED' || row.erasedAt !== null
      || row.revision !== 1 || row.previousRequestId !== null) throw unavailable();
    const payload = payloadSchema.parse(row.payload);
    if (hash(payload) !== row.contentHash || hash(payload.basis.principal) !== hash(who.principal)
      || payload.command.operationId !== row.requestKey || payload.command.configurationRevision !== row.policyRevision
      || payload.command.source.ticketId !== payload.basis.command.ticketId || payload.command.source.originalOperationId !== payload.basis.command.operationId
      || payload.command.source.expectedRevision !== payload.basis.current.revision) throw unavailable();
    return { who, row, payload };
  }
  // 只复用本次直接调用在同一 Native 已读的行和原件；不跨复权或调用缓存。
  function checkedRootTask(row: AiTask, original: Awaited<ReturnType<typeof sourceOn>>) {
    if (row.inputRevision !== 1) throw denied();
    if (row.scopeId !== original.who.scopeId || row.ownerId !== original.who.actorId || row.inputHash !== original.row.contentHash
      || row.creationKey !== identifyAiCollaborationCreation({ tenantId: original.who.principal.tenantId, ownerId: row.ownerId, scopeId: row.scopeId,
        inputHash: row.inputHash, mode: 'multi', operationKey: original.payload.command.operationId }, binding).creationKey) throw unavailable();
    return { who: original.who, row: original.row, payload: original.payload, task: row };
  }
  async function rootTaskOn(tx: Tx, context: AiExecutionContext, taskId: string) {
    const access = aiTaskAccessFromContext(context, taskId, scene.clock());
    const row = await tx.aiTask.findFirst({ where: { ...access.where, id: taskId, archivedAt: null, sceneCode: identity.id, sceneVersion: String(identity.version) } });
    if (!row?.inputRef || row.sceneCode !== identity.id || row.sceneVersion !== String(identity.version)
      || row.id !== taskId || row.ownerKind !== 'USER' || row.audience !== 'OPERATOR' || row.inputRevision !== 1) throw denied();
    return checkedRootTask(row, await sourceOn(tx, context, row.inputRef));
  }
  const originalReadOn = async (tx: Tx, context: AiExecutionContext, original: Awaited<ReturnType<typeof sourceOn>>) => {
    if (original.row.createdAt.getTime() + TICKETS_AI_RETENTION_MS <= scene.clock().getTime()) throw unavailable();
    await basis.verifyOriginalOn(tx, context, original.payload.basis, 'readReceipt');
  };
  async function currentOn(tx: Tx, context: AiExecutionContext, original?: Awaited<ReturnType<typeof sourceOn>>) {
    if (typeof input.readCollaborationMemberOn !== 'function') throw new TicketsAiSceneError('authority_unavailable');
    const member = await readInstalledAiCollaborationForMemberOn(tx, { binding, authority, readCollaborationRoleRestrictions, clock: scene.clock });
    if (!member || member.nodes.length !== selected.nodes.length || hash(member.reference) !== hash(binding.reference)) throw denied();
    await scene.entitlement(tx, ticketsAiPrincipal(context).tenantId);
    if (original) {
      if (original.row.creationClosedAt || original.row.expiresAt <= scene.clock() || member.configurationRevision !== original.row.policyRevision
        || member.configurationRevision !== original.payload.command.configurationRevision) throw changed();
      await basis.assertOn(tx, context, original.payload.basis);
    }
    return member;
  }
  async function historyOn(tx: Tx, context: AiExecutionContext, taskId: string) {
    const original = await rootTaskOn(tx, context, taskId);
    const root = await tx.aiCollaboration.findUnique({ where: { scopeId_rootTaskId: { scopeId: original.who.scopeId, rootTaskId: taskId } } });
    if (!root || root.templateId !== identity.id || root.templateVersion !== identity.version) throw unavailable();
    const plans = await tx.aiCollaborationPlan.findMany({ where: { scopeId: root.scopeId, collaborationId: root.id },
      orderBy: { revision: 'asc' }, take: identity.limits.revisions + 1, include: { nodes: true } });
    const dispatches = await tx.aiCollaborationDispatch.findMany({ where: { scopeId: root.scopeId, collaborationId: root.id }, take: identity.limits.nodes + 1 });
    const history = verifyAiCollaborationPlanHistory({ root, task: original.task, saved: { plans, dispatches } });
    if (history.plan.contractVersion !== AI_COLLABORATION_PLAN_V2) throw unavailable();
    return { ...original, root, plans, dispatches, plan: history.plan };
  }
  async function inputOn(tx: Tx, context: AiExecutionContext, inputRef: string) {
    const locator = nodeLocator.exec(inputRef);
    if (!locator) {
      const original = await sourceOn(tx, context, inputRef);
      return { ...original, input: { inputRef, inputHash: original.row.contentHash, inputRevision: original.row.revision }, node: null, history: null };
    }
    const [, rootTaskId, nodeId] = locator;
    if (ticketsCollaborationNodeInputRef(rootTaskId, nodeId) !== inputRef) throw denied();
    const history = await historyOn(tx, context, rootTaskId), node = history.plan.nodes.find(item => item.nodeId === nodeId);
    const saved = history.plans.find(item => item.revision === history.root.planRevision)?.nodes.find(item => item.nodeId === nodeId);
    if (!node || !saved || saved.taskKey !== node.taskKey || saved.dispatchKey !== node.dispatchKey || saved.inputRevision < 1) throw unavailable();
    return { who: history.who, row: history.row, payload: history.payload, node, history,
      input: { inputRef, inputHash: saved.inputHash, inputRevision: saved.inputRevision } };
  }
  async function taskOn(tx: Tx, context: AiExecutionContext, taskId: string) {
    const access = aiTaskAccessFromContext(context, taskId, scene.clock());
    const row = await tx.aiTask.findFirst({ where: { ...access.where, id: taskId, archivedAt: null, sceneCode: identity.id, sceneVersion: String(identity.version) } });
    if (!row?.inputRef || row.sceneCode !== identity.id || row.sceneVersion !== String(identity.version) || row.id !== taskId
      || row.ownerKind !== 'USER' || row.audience !== 'OPERATOR') throw denied();
    const original = await inputOn(tx, context, row.inputRef);
    if (!original.node) return checkedRootTask(row, original);
    if (row.scopeId !== original.who.scopeId || row.ownerId !== original.who.actorId || row.creationKey !== original.node.taskKey
      || row.inputHash !== original.input.inputHash || row.inputRevision !== original.input.inputRevision
      || original.history.root.rootTaskId === row.id) throw unavailable();
    const dispatch = original.history.dispatches.find(item => item.nodeId === original.node!.nodeId);
    // registerActions 的同一个原创建事务先写 Task 政策再登记派发；不能要求尚未插入的关联。
    // 一旦有原派发，任何其他 Task/输入都拒绝；执行另由公共 worker 的原派发围栏限定。
    if (dispatch && (dispatch.taskId !== row.id || dispatch.dispatchKey !== original.node.dispatchKey
      || dispatch.inputHash !== row.inputHash || dispatch.inputRevision !== row.inputRevision)) throw unavailable();
    return { who: original.who, row: original.row, payload: original.payload, task: row };
  }
  async function parentsOn(tx: Tx, history: Awaited<ReturnType<typeof historyOn>>, plan: AiInstalledCollaborationPlan, nodeId: string) {
    const node = plan.nodes.find(node => node.nodeId === nodeId);
    if (!node) throw unavailable();
    const parents: AiCollaborationSourceManifest['parents'] = [];
    for (const dependency of node.dependsOn) {
      const dispatch = history.dispatches.find(dispatch => dispatch.nodeId === dependency), parent = plan.nodes.find(node => node.nodeId === dependency);
      const role = selected.nodes.find(slot => slot.id === parent?.role);
      if (!dispatch || !parent || !role) throw unavailable();
      const artifacts = await tx.aiTaskResultArtifact.findMany({ where: { scopeId: history.who.scopeId, taskId: dispatch.taskId,
        outcome: 'SUCCEEDED', completeMeasurement: true, step: { status: 'SUCCEEDED' } }, take: 2 });
      const artifact = artifacts[0];
      if (!artifact || artifacts.length !== 1 || hash(artifact.payload) !== artifact.contentHash) throw unavailable();
      parents.push({ nodeId: parent.nodeId, taskId: dispatch.taskId, resultId: artifact.id, inputHash: dispatch.inputHash, contentHash: artifact.contentHash,
        output: { coreId: role.reference.coreId, id: role.role.output.id, version: role.role.output.version, digest: role.role.output.digest } });
    }
    return parents;
  }
  const prepared = new Map<string, { basis: z.infer<typeof payloadSchema>['basis']; manifest: AiCollaborationSourceManifest }>();
  const sources = createTicketsReadCollaborationSources({ binding, basis, authority, originals: { async readOn(tx, subject, expected) {
    const context = await authority.principalOn(tx), original = await taskOn(tx, context, subject.collaborationId);
    if (subject.scopeId !== original.who.scopeId || subject.ownerId !== original.who.actorId) throw denied();
    const cached = expected ? prepared.get(expected.inputHash) : [...prepared.values()].find(item => item.manifest.collaborationId === subject.collaborationId
      && item.manifest.nodeId === subject.nodeId && item.manifest.scopeId === subject.scopeId);
    if (cached) { if (hash(cached.basis) !== hash(original.payload.basis)) throw changed(); return structuredClone(cached); }
    const history = await historyOn(tx, context, subject.collaborationId);
    for (const saved of history.plans) {
      const node = saved.nodes.find(node => node.nodeId === subject.nodeId && (!expected || node.inputRevision === expected.inputRevision && node.inputHash === expected.inputHash));
      if (!node) continue;
      const rebuilt = verifyAiCollaborationPlanHistory({ root: { ...history.root, planRevision: saved.revision }, task: history.task,
        saved: { plans: history.plans.filter(item => item.revision <= saved.revision), dispatches: history.dispatches.filter(item => item.planRevision <= saved.revision) } }).plan;
      if (rebuilt.contractVersion !== AI_COLLABORATION_PLAN_V2) throw unavailable();
      const material = sources.prepareInput({ scopeId: subject.scopeId, goalHash: original.row.contentHash, basis: original.payload.basis,
        plan: rebuilt, nodeId: subject.nodeId, parents: await parentsOn(tx, history, rebuilt, subject.nodeId) });
      if (material.manifest && material.input.inputHash === node.inputHash) return { basis: original.payload.basis, manifest: material.manifest };
    }
    throw unavailable();
  } } });
  return Object.freeze({ binding, contract, identity, selected: selected as ReturnType<typeof installedAiCollaboration>, payloadSchema, ownerFields, basis, sourceOn, inputOn, taskOn, originalReadOn, currentOn, historyOn, parentsOn, prepared, sources,
    async assertTaskAction(_reader: Parameters<NonNullable<SceneInput['assertTaskAction']>>[0], context: AiExecutionContext, taskId: string, operation: AiTaskRepositoryOperation, native?: Tx) {
      const check = async (tx: Tx) => {
        const original = await taskOn(tx, context, taskId);
        if (isTicketsCollaborationWork(operation)) await currentOn(tx, context, original); else await originalReadOn(tx, context, original);
      };
      return native ? check(native) : scene.database.$transaction(check, TICKETS_AI_TRANSACTION);
    },
    async assertReference(tx: Tx, context: AiExecutionContext, reference: AiTaskTransactionReference) {
      if (reference.kind === 'creation') {
        if (reference.sceneCode !== identity.id) throw denied();
        await currentOn(tx, context, await inputOn(tx, context, reference.inputRef));
      } else if (reference.kind === 'task' || reference.kind === 'task_control') await originalReadOn(tx, context, await taskOn(tx, context, reference.taskId));
      else throw denied();
    },
    async assertNodeInput(tx: Tx, row: { rootTaskId: string }) {
      const context = await authority.principalOn(tx); await originalReadOn(tx, context, await taskOn(tx, context, row.rootTaskId));
    },
    clear() { prepared.clear(); },
  });
}
