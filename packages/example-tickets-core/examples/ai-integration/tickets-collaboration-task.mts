/** 工单双角色原交办参加者。业务依据沿 Core，Task/Run、计划和原号沿公共服务；
 * 不建立执行账、不发模型请求，不将创建或两次快查当作岗位成果。 */
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { AI_COLLABORATION_PLAN_V2 } from '@rental-os/platform-contracts/ai-collaboration';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { aiTaskOriginalGoalSpec } from '@rental-os/platform-contracts/ai-task-plan';
import { createPublicTenantTaskAuthority } from '@rental-os/ai-native-server/public-tenant-task-authority';
import { createPublicAiTaskPersistence, type AiTaskCreationAuthority } from '@rental-os/ai-native-server/task-persistence';
import { createAiTaskTransactionBoundary } from '@rental-os/ai-native-server/task-transactions';
import { createInstalledAiCollaborationPersistence, bindPublicAiCollaborationTaskCreation, aiCollaborationWorkerWakeup } from '@rental-os/ai-native-server/collaboration-persistence';
import { identifyAiCollaborationCreation, aiCollaborationOriginalReference, isAiCollaborationScene,
  type AiInstalledCollaborationPlan } from '@rental-os/ai-native-server/collaboration-plan';
import { aiTaskAccessFromContext, createPublicTaskObservation, createPublicTaskDeliveryEvidenceSource } from '@rental-os/ai-native-server/task-observation';
import { createPublicTaskDeliveryView } from '@rental-os/ai-native-server/task-delivery-presentation';
import { TICKETS_CORE_ID } from '@rental-os/example-tickets-core';
import { TICKETS_READ_COLLABORATION } from '@rental-os/example-tickets-core/ai-http';
import { TicketsAiAuthority, TicketsAiSceneError, TicketsAiUnknownError, TICKETS_AI_TRANSACTION,
  TICKETS_AI_RETENTION_MS, ticketsAiPrincipal, type TicketsBoundAuthority } from './tickets-authority.mjs';
import { createTicketsReadCollaborationScope, TICKETS_COLLABORATION_PERMISSION as permission, TICKETS_COLLABORATION_OPERATIONS as operations,
  isTicketsCollaborationWork, ticketsCollaborationNodeInputRef, type TicketsReadCollaborationInstallation } from './tickets-collaboration-scope.mjs';
import { createTicketsReadCollaborationControl } from './tickets-collaboration-control.mjs';
import { createTicketsReadCollaborationGoalEvidenceSources } from './tickets-collaboration-sources.mjs';
export type { TicketsReadCollaborationInstallation } from './tickets-collaboration-scope.mjs';

type Tx = Prisma.TransactionClient;
type SceneInput = Parameters<typeof createPublicTenantTaskAuthority>[0];
// 保留正式工厂的端口名称，声明产物不展开公共包内部仓储类型。
interface TicketsCollaborationPersistence extends ReturnType<typeof createInstalledAiCollaborationPersistence> {}
const denied = () => new TicketsAiSceneError('permission_denied', 'AI_ACCESS_DENIED');
const changed = () => new TicketsAiSceneError('basis_changed', 'AI_REVISION_CONFLICT');
const unavailable = () => new TicketsAiSceneError('original_evidence_unavailable');
/** 仅说明原版本无法由本安装解释；不交付正文或授予历史任务执行权。 */
export class TicketsCollaborationOriginalVersionUnavailableError extends TicketsAiSceneError {
  constructor() { super('original_evidence_unavailable'); }
}
type OriginalVersionTask = { id: string; scopeId: string; sceneCode: string; sceneVersion: string };
const originalVersionTaskSelect = { id: true, scopeId: true, sceneCode: true, sceneVersion: true } satisfies Prisma.AiTaskSelect;
async function needsOriginalVersionOn(tx: Tx, scene: TicketsAiAuthority, bound: TicketsBoundAuthority,
  context: Parameters<typeof ticketsAiPrincipal>[0], task: OriginalVersionTask, template: { coreId: string; id: string }) {
  if (!isAiCollaborationScene(task.sceneCode)) return false;
  const access = aiTaskAccessFromContext(context, task.id, scene.clock());
  const original = await tx.aiCollaboration.findUnique({ where: { scopeId_rootTaskId: { scopeId: task.scopeId, rootTaskId: task.id } } });
  if (!original || original.rootTaskId !== task.id || original.scopeId !== task.scopeId || original.scopeKind !== access.scope.kind
    || original.ownerId !== access.actorId || original.templateId !== task.sceneCode || String(original.templateVersion) !== task.sceneVersion) return false;
  // 原快照只识别本模板的历史任务，不以当前模板解释，也不把其他场景的同号当遗留。
  const reference = aiCollaborationOriginalReference(original);
  if (reference?.coreId !== template.coreId || reference.id !== template.id) return false;
  await scene.tickets.withTransaction(tx, service => service.assertOriginalTaskRead(ticketsAiPrincipal(context)));
  await bound.principalOn(tx);
  return true;
}

/** 仅供仍安装完整 AI 的原应用核对已知旧号。缺当前模板时不能构造 binding
 * 或交付成果；只有原根与当前原读权均可证明时才给既定的人工核对提示。 */
export async function assertTicketsMissingCollaborationOriginal(input: { scene: TicketsAiAuthority; bound: TicketsBoundAuthority;
  locator: { operationId: string } | { taskId: string } }): Promise<void> {
  const { scene, bound, locator } = input;
  await scene.database.$transaction(async tx => {
    const context = await bound.principalOn(tx), who = await scene.owner(tx, context);
    await scene.tickets.withTransaction(tx, service => service.assertOriginalTaskRead(who.principal));
    let task: OriginalVersionTask | null = null;
    if ('taskId' in locator) {
      const access = aiTaskAccessFromContext(context, locator.taskId, scene.clock());
      task = await tx.aiTask.findFirst({ where: access.where, select: originalVersionTaskSelect });
    } else {
      const owner = { scopeId: who.scopeId, audience: 'OPERATOR' as const, ownerKind: 'USER' as const, ownerId: who.actorId };
      const original = await tx.aiTaskOriginalRequest.findUnique({ where: { scopeId_audience_ownerKind_ownerId_requestKey: {
        ...owner, requestKey: locator.operationId } } });
      if (original) {
        const tasks = await tx.aiTask.findMany({ where: { ...owner, inputRef: original.id, archivedAt: null,
          sceneCode: original.sceneCode, sceneVersion: original.sceneVersion }, take: 2, select: originalVersionTaskSelect });
        if (tasks.length === 1) task = tasks[0];
      }
    }
    if (task && await needsOriginalVersionOn(tx, scene, bound, context, task, { coreId: TICKETS_CORE_ID, id: TICKETS_READ_COLLABORATION.id }))
      throw new TicketsCollaborationOriginalVersionUnavailableError();
    await bound.principalOn(tx);
  }, TICKETS_AI_TRANSACTION);
  bound.assertCurrent(); scene.active();
}
const nodeDispatch = aiCollaborationWorkerWakeup.omit({ scopeId: true, tenantId: true, taskId: true, dispatchKey: true, expectedFence: true });
type NodeDispatch = ReturnType<typeof nodeDispatch.parse>;
export type TicketsCollaborationWakeup = ReturnType<typeof aiCollaborationWorkerWakeup.parse>;

/** 安装引用只由宿主原 catalogue 提供。每个请求另绑定签名身份和当前成员；
 * 停新后的 original 不读取新配置，不重新准备输入或创建 Task。 */
export async function bindTicketsReadCollaborationTask(input: { database: PrismaClient; scene: TicketsAiAuthority;
  installation: TicketsReadCollaborationInstallation; auth: SceneInput['auth']; principals: SceneInput['principals'];
  readCollaborationMemberOn: SceneInput['readCollaborationMemberOn']; assertDataAvailable: SceneInput['assertDataAvailable'];
  request: Parameters<ReturnType<typeof createPublicTenantTaskAuthority>['bind']>[0]; signal: AbortSignal;
  /** 仅转交本次原登记成功的服务端 wakeup；不是 HTTP 参数或重试口。 */
  onWakeup?: (wakeup: TicketsCollaborationWakeup) => void }) {
  const { database: db, scene, installation: { binding } } = input;
  const onWakeup = typeof input.onWakeup === 'function' ? input.onWakeup : undefined;
  const requireExecution = () => { if (!onWakeup) throw new TicketsAiSceneError('authority_unavailable'); };
  const transactions = createAiTaskTransactionBoundary<Tx>();
  const transaction = <T,>(consume: (tx: Tx) => Promise<T>) => db.$transaction(consume, TICKETS_AI_TRANSACTION);
  let bound: TicketsBoundAuthority;
  const scope = createTicketsReadCollaborationScope({ scene, installation: input.installation, signal: input.signal,
    authority: { principalOn: tx => bound.principalOn(tx) }, readCollaborationMemberOn: input.readCollaborationMemberOn });
  const { contract, identity, selected, payloadSchema, ownerFields, basis, sourceOn, inputOn, taskOn, originalReadOn,
    currentOn, historyOn, prepared, sources } = scope;
  // 无 orderBy 的查询不保证行序。按原节点身份比较同一组派发，保留所有
  // 原字段的对照，实际代次、持有者或修订变化仍须拒绝交付。
  const dispatchEvidence = (history: Awaited<ReturnType<typeof historyOn>>) => history.dispatches
    .map(dispatch => ({ ...dispatch, fence: String(dispatch.fence) }))
    .sort((left, right) => left.nodeId < right.nodeId ? -1 : left.nodeId > right.nodeId ? 1 : 0);
  bound = await createPublicTenantTaskAuthority({ db, auth: input.auth, principals: input.principals, clock: scene.clock,
    readCollaborationMemberOn: input.readCollaborationMemberOn, creationPermission: permission,
    entryPermission: operation => operations.includes(operation) ? permission : undefined, assertDataAvailable: input.assertDataAvailable,
    assertTaskAction: scope.assertTaskAction, assertReference: scope.assertReference }).bind(input.request, input.signal);
  const collaboration: TicketsCollaborationPersistence = createInstalledAiCollaborationPersistence({ db, binding, authority: bound, transactions,
    sources: sources.ports, clock: scene.clock, assertDataAvailable: input.assertDataAvailable, assertNodeInput: scope.assertNodeInput });
  const controls = createTicketsReadCollaborationControl({ scene, bound, scope, collaboration, contract, onWakeup });
  const resolve = (live: boolean) => async (sceneCode: string, inputRef: string, native?: Tx) => {
    if (sceneCode !== identity.id) throw denied();
    const read = async (tx: Tx) => {
      const context = await bound.principalOn(tx), original = await inputOn(tx, context, inputRef);
      if (live) await currentOn(tx, context, original); else await originalReadOn(tx, context, original);
      return { context, sceneCode: identity.id, sceneVersion: String(identity.version),
        ...original.input };
    };
    return native ? read(native) : transaction(read);
  };
  const originalCreation: AiTaskCreationAuthority = { async resolve(...args) {
    return { ...await resolve(true)(...args), creationAllowed: true };
  }, async assertCreationOpen(tx, command, grant) {
    const original = await inputOn(tx, grant.context, command.inputRef);
    await tx.$queryRaw`SELECT "id" FROM "ai_task_original_requests" WHERE "scopeId" = ${original.who.scopeId} AND "id" = ${original.row.id} FOR UPDATE`;
    const current = await inputOn(tx, grant.context, command.inputRef);
    if (current.input.inputHash !== grant.inputHash || current.input.inputRevision !== grant.inputRevision
      || current.row.contentHash !== original.row.contentHash) throw changed();
    await currentOn(tx, grant.context, current);
  }, async registerActions(tx, created) {
    const context = await bound.principalOn(tx), original = await inputOn(tx, context, created.inputRef);
    if (created.scopeId !== original.who.scopeId) throw denied();
    const inserted = await tx.aiTaskActionPolicy.createMany({ data: operations.map(operation => ({ scopeId: created.scopeId, taskId: created.taskId,
      operation, revision: 1, requiredPermissions: [permission], expiresAt: isTicketsCollaborationWork(operation) ? original.row.expiresAt
        : new Date(original.row.createdAt.getTime() + TICKETS_AI_RETENTION_MS) })) });
    if (inserted.count !== operations.length) throw unavailable();
  } };
  const creationFor = (dispatch?: NodeDispatch) => bindPublicAiCollaborationTaskCreation({ original: originalCreation, collaboration, async select(tx, inputRef) {
    const context = await bound.principalOn(tx), original = await inputOn(tx, context, inputRef);
    if (original.node) {
      if (!dispatch || dispatch.collaborationId !== original.history.root.id || dispatch.nodeId !== original.node.nodeId
        || dispatch.expectedRevision !== original.history.root.revision || dispatch.planRevision !== original.history.root.planRevision) throw changed();
      return { kind: 'node' as const, command: structuredClone(dispatch) };
    }
    if (dispatch) throw denied();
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
  const tasksFor = (dispatch?: NodeDispatch) => createPublicAiTaskPersistence({ db, actions: bound.actions, transactions, creation: creationFor(dispatch),
    creationReceipt: { resolve: resolve(false) }, resultSources: collaboration.sources.resultSources, clock: scene.clock });
  const tasks = tasksFor();
  // 岗位 Artifact、目标与整次原账分别核验。所有参加者沿同一选装数据视图，
  // 原 Task 读权逐次复核；没有原目标或完整成员证据时由公共读口保留缺项。
  const delivery = createPublicTaskDeliveryView(createPublicTaskObservation({ db, planDb: db, clock: scene.clock,
    actions: { resolve: (taskId, operation) => {
      if (operation === 'read_events') return transactions.withAiTaskTransactionAuthority(bound.transaction, () => transaction(tx =>
        transactions.withAiTaskTransaction(tx, { kind: 'task_control', taskId }, () => bound.actionOn(tx, taskId, operation))));
      if (operation !== 'read_metadata' && operation !== 'read_step_terminal') throw denied();
      return transaction(tx => bound.readActionOn(tx, taskId, operation));
    }, readMetadataInTransaction: (taskId, tx) => bound.readActionOn(tx, taskId, 'read_metadata') },
    list: bound.identities.resolve, resultKind: () => undefined,
    verification: { db, resultSources: collaboration.sources.resultSources,
      delivery: createPublicTaskDeliveryEvidenceSource({ clock: scene.clock,
        readAuthorityOn: (tx, taskId, operation) => bound.readActionOn(tx, taskId, operation) }),
      sources: createTicketsReadCollaborationGoalEvidenceSources({ binding, async readBasis(verification, kind) {
        return transaction(async tx => {
          const { taskId, plans } = verification, context = await bound.readActionOn(tx, taskId, 'read_step_terminal');
          const original = await taskOn(tx, context, taskId), source = await inputOn(tx, context, original.task.inputRef!);
          const history = source.history ?? await historyOn(tx, context, taskId);
          const dispatch = history.dispatches.find(item => item.taskId === taskId);
          const node = history.plan.nodes.find(item => item.nodeId === dispatch?.nodeId);
          const goal = aiTaskOriginalGoalSpec(plans), access = aiTaskAccessFromContext(context, taskId, scene.clock());
          if (access.bindingKey !== verification.access.bindingKey || original.task.revision !== plans.task.revision
            || String(original.task.eventCursor) !== plans.task.cursor || original.task.status.toLowerCase() !== plans.task.status
            || !node || node.role !== (kind === 'readTicket' ? 'ticket' : 'receipt')
            || !goal || hash(goal.source) !== hash({ inputRef: original.task.inputRef,
              inputRevision: original.task.inputRevision, inputHash: original.task.inputHash })) throw changed();
          await basis.verifyOriginalOn(tx, context, original.payload.basis, kind);
          if (aiTaskAccessFromContext(await bound.readActionOn(tx, taskId, 'read_step_terminal'), taskId, scene.clock()).bindingKey !== access.bindingKey) throw denied();
          return structuredClone(original.payload.basis);
        });
      } }) } }));
  const locator = (original: Awaited<ReturnType<typeof sourceOn>>) => ({ inputRef: original.row.id, sceneCode: identity.id,
    creationKey: identifyAiCollaborationCreation({ tenantId: original.who.principal.tenantId, ownerId: original.who.actorId,
      scopeId: original.who.scopeId, mode: 'multi', inputHash: original.row.contentHash, operationKey: original.payload.command.operationId }, binding).creationKey });
  async function observe(operationId: string) {
    const original = await transaction(async tx => {
      const context = await bound.principalOn(tx), who = await scene.owner(tx, context);
      await scene.tickets.withTransaction(tx, service => service.assertOriginalTaskRead(who.principal));
      const row = await tx.aiTaskOriginalRequest.findUnique({ where: { scopeId_audience_ownerKind_ownerId_requestKey: { ...ownerFields(who), requestKey: operationId } } });
      if (!row) { await bound.principalOn(tx); return null; }
      if (row.sceneCode !== identity.id || row.sceneVersion !== String(identity.version)) {
        const tasks = await tx.aiTask.findMany({ where: { ...ownerFields(who), inputRef: row.id, archivedAt: null,
          sceneCode: row.sceneCode, sceneVersion: row.sceneVersion }, take: 2, select: { id: true, scopeId: true, sceneCode: true, sceneVersion: true } });
        if (tasks.length === 1 && await needsOriginalVersionOn(tx, scene, bound, context, tasks[0], binding.reference))
          throw new TicketsCollaborationOriginalVersionUnavailableError();
        throw unavailable();
      }
      const original = await sourceOn(tx, context, row.id);
      await originalReadOn(tx, context, original); return original;
    });
    if (!original) return contract.responses.original.parse({ operationId, state: 'not_observed', task: null, retryable: false, nextAction: 'reconcile' });
    const observed = await tasks.readCreation(locator(original));
    if (observed.state !== 'observed') return contract.responses.original.parse({ operationId, state: observed.state, task: null, retryable: false, nextAction: 'reconcile' });
    // 原号只交付原任务定位和已存计划修订。现状输入失效由逐岗成果读取
    // 撤下对应正文，不能连同仍获权的历史收据定位一起丢失。
    const snapshot = () => transaction(async tx => {
      const context = await bound.readActionOn(tx, observed.task.taskId, 'read_metadata');
      const history = await historyOn(tx, context, observed.task.taskId);
      await originalReadOn(tx, context, history);
      if (history.row.id !== original.row.id || history.row.contentHash !== original.row.contentHash
        || history.task.revision !== observed.task.revision || history.task.status.toLowerCase() !== observed.task.status) throw changed();
      return history;
    });
    const saved = await snapshot();
    const evidence = (history: typeof saved) => [history.root, history.plan, history.who.binding,
      dispatchEvidence(history)];
    const { creationKey: _key, ...receipt } = observed;
    const result = contract.responses.original.parse({ operationId, ...receipt, task: { ...observed.task,
      sceneCode: identity.id, sceneVersion: String(identity.version) }, template: binding.reference, source: original.payload.command.source,
      configurationRevision: original.row.policyRevision, collaborationId: saved.root.id, collaborationRevision: saved.root.revision, planRevision: saved.plan.revision });
    if (hash(evidence(saved)) !== hash(evidence(await snapshot()))) throw changed();
    bound.assertCurrent(); scene.active(); return result;
  }
  /** 仅供宿主原调度参加者。没有 HTTP 创建子任务入口，没有第二份原请求或执行账。
   * 创建、动作政策、Run 和原派发由公共 Task 的同一个 Native 提交。重放只观察原号。 */
  async function registerNode(value: unknown) {
    const command = nodeDispatch.parse(value);
    const before = await transaction(async tx => {
      const context = await bound.principalOn(tx), history = await historyOn(tx, context, command.collaborationId);
      await originalReadOn(tx, context, history); return history;
    });
    const node = before.plan.nodes.find(item => item.nodeId === command.nodeId);
    if (!node) throw denied();
    const observeDispatch = async () => transaction(async tx => {
      const context = await bound.principalOn(tx), history = await historyOn(tx, context, command.collaborationId);
      await originalReadOn(tx, context, history);
      const dispatch = history.dispatches.find(item => item.nodeId === node.nodeId);
      if (!dispatch || dispatch.dispatchKey !== node.dispatchKey) throw unavailable();
      const participant = await taskOn(tx, context, dispatch.taskId);
      await originalReadOn(tx, context, participant);
      return { history, dispatch };
    });
    const previous = before.dispatches.find(item => item.nodeId === node.nodeId);
    if (previous) {
      const original = await observeDispatch();
      return { state: 'observed' as const, taskId: original.dispatch.taskId, wakeup: null, retryable: false as const };
    }
    if (before.root.revision !== command.expectedRevision || before.root.planRevision !== command.planRevision) throw changed();
    try {
      let replayed: boolean;
      if (node.nodeId === 'coordinator:1') {
        const registered = await transactions.withAiTaskTransactionAuthority(bound.transaction, () => transaction(tx =>
          transactions.withAiTaskTransaction(tx, { kind: 'task_control', taskId: before.root.rootTaskId }, () =>
            collaboration.registerDispatchOn(tx, { ...command, taskId: before.root.rootTaskId }))));
        replayed = registered.replayed;
      } else {
        const inputRef = ticketsCollaborationNodeInputRef(before.root.rootTaskId, node.nodeId);
        const registered = await tasksFor(command).create(bound.transaction, { inputRef, sceneCode: identity.id, creationKey: node.taskKey });
        replayed = registered.replayed;
      }
      const { history, dispatch } = await observeDispatch();
      // 原应答重放、竞争后的旧号或已经换过租约都不能产生第二次自动执行。
      if (replayed || dispatch.fence !== 1n || dispatch.holderId !== command.holderId
        || history.root.revision !== command.expectedRevision + 1 || history.root.planRevision !== command.planRevision
        || dispatch.planRevision !== command.planRevision || dispatch.leaseExpiresAt <= scene.clock()
        || dispatch.leaseExpiresAt.getTime() > command.leaseExpiresAt.getTime())
        return { state: 'observed' as const, taskId: dispatch.taskId, wakeup: null, retryable: false as const };
      return { state: 'registered' as const, taskId: dispatch.taskId, retryable: false as const,
        wakeup: aiCollaborationWorkerWakeup.parse({ ...command, scopeId: history.who.scopeId, tenantId: history.who.principal.tenantId,
          taskId: dispatch.taskId, dispatchKey: dispatch.dispatchKey, expectedRevision: history.root.revision,
          planRevision: history.root.planRevision, expectedFence: String(dispatch.fence), leaseExpiresAt: dispatch.leaseExpiresAt }) };
    } catch (error) { throw new TicketsAiUnknownError('registration', error); }
  }
  return Object.freeze({ contract, bound, tasks, collaboration, registerNode,
    controlState: controls.controlState, control: controls.control,
    /** 公共原列表、事件投递的动作参加者；不复用 start/C05 的输入断言。 */
    async readAction(taskId: string, operation: typeof operations[number], expected?: { taskId: string; revision: number; status: string }) {
      if (operation !== 'read_metadata' && operation !== 'read_step_terminal' && operation !== 'read_events') throw denied();
      return transactions.withAiTaskTransactionAuthority(bound.transaction, () => transaction(tx =>
        transactions.withAiTaskTransaction(tx, { kind: 'task_control', taskId }, async () => {
          const verify = async () => {
            const context = await bound.actionOn(tx, taskId, operation), original = await taskOn(tx, context, taskId);
            if (expected && (expected.taskId !== original.task.id || expected.revision !== original.task.revision
              || expected.status !== original.task.status.toLowerCase())) throw changed();
            await originalReadOn(tx, context, original);
            return { context, original };
          };
          const before = await verify(), after = await verify();
          const evidence = ({ task }: typeof before.original) => [task.id, task.revision, task.status, task.inputRef, task.inputRevision, task.inputHash, task.creationKey];
          if (before.original.who.binding !== after.original.who.binding || hash(evidence(before.original)) !== hash(evidence(after.original))
            || before.original.row.contentHash !== after.original.row.contentHash) throw changed();
          return after.context;
        })));
    },
    async ownsTask(taskId: string) { return transaction(async tx => {
      const context = await bound.principalOn(tx), access = aiTaskAccessFromContext(context, taskId, scene.clock());
      const row = await tx.aiTask.findFirst({ where: { ...access.where, id: taskId }, select: { id: true, scopeId: true, sceneCode: true, sceneVersion: true } });
      if (row && (row.sceneCode !== identity.id || row.sceneVersion !== String(identity.version))
        && await needsOriginalVersionOn(tx, scene, bound, context, row, binding.reference))
        throw new TicketsCollaborationOriginalVersionUnavailableError();
      await bound.principalOn(tx);
      return row?.sceneCode === identity.id && row.sceneVersion === String(identity.version);
    }); },
    async result(value: unknown) {
      const command = contract.task.inputs.result.parse(value), { taskId } = command;
      const snapshot = () => transaction(async tx => {
        const context = await bound.readActionOn(tx, taskId, 'read_step_terminal'), history = await historyOn(tx, context, taskId);
        await originalReadOn(tx, context, history); return history;
      });
      const evidence = (history: Awaited<ReturnType<typeof snapshot>>) => [history.root, history.plan,
        dispatchEvidence(history), history.row.contentHash, history.who.binding, binding.reference];
      if ('view' in command && command.view === 'delivery') {
        const deliverySnapshot = () => transaction(async tx => {
          const context = await bound.readActionOn(tx, taskId, 'read_step_terminal'), history = await historyOn(tx, context, taskId);
          await originalReadOn(tx, context, history);
          const members = [];
          for (const id of [...new Set([taskId, ...history.dispatches.map(item => item.taskId)])].sort()) {
            const current = await bound.readActionOn(tx, id, 'read_step_terminal'), original = await taskOn(tx, current, id);
            await originalReadOn(tx, current, original);
            if (aiTaskAccessFromContext(current, id, scene.clock()).bindingKey !== history.who.binding) throw denied();
            const task = original.task;
            members.push([task.id, task.revision, String(task.eventCursor), task.status, task.inputRef, task.inputRevision, task.inputHash, task.creationKey]);
          }
          return { history, members };
        });
        const before = await deliverySnapshot();
        const observed = await delivery.delivery({ taskId }, input.signal);
        const after = await deliverySnapshot(), originalTask = observed.verification.plans.task;
        if (hash(evidence(before.history)) !== hash(evidence(after.history)) || hash(before.members) !== hash(after.members)
          || originalTask.taskId !== taskId || originalTask.revision !== after.history.task.revision
          || originalTask.cursor !== String(after.history.task.eventCursor) || originalTask.status !== after.history.task.status.toLowerCase()) throw changed();
        bound.assertCurrent(); scene.active();
        return contract.responses.delivery.parse({ kind: 'read_collaboration_delivery', taskId,
          collaborationRevision: after.history.root.revision, planRevision: after.history.plan.revision, template: binding.reference, delivery: observed });
      }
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
      if (hash(evidence(before)) !== hash(evidence(after)) || after.task.revision !== rootMetadata.revision) throw changed();
      for (const node of nodes) if (node.task && hash(await tasks.readMetadata(node.task.taskId)) !== hash(node.task)) throw changed();
      for (const node of nodes) if (node.result?.output !== null && node.result) {
        const manifest = after.plan.nodes.find(item => item.role === node.id);
        if (!manifest) throw unavailable();
        try { await transaction(async tx => basis.verifyOriginalOn(tx, await bound.principalOn(tx), after.payload.basis,
          node.id === 'ticket' ? 'readTicket' : 'readReceipt')); }
        catch { node.result.output = null; }
      }
      const final = await snapshot();
      // 岗位元数据和对象复权仍会等待；末次原件变化时，不能交付先前的完成投影。
      if (hash(evidence(after)) !== hash(evidence(final)) || final.task.revision !== rootMetadata.revision) throw changed();
      return contract.task.responses.result.parse({ kind: 'read_collaboration', task: rootMetadata, collaborationId: final.root.id,
        collaborationRevision: final.root.revision, planRevision: final.plan.revision, template: binding.reference,
        source: final.payload.command.source, nodes, retryable: false, executionGranted: false });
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
          // 缺后台接点时只保留已受理原号的只读查回；拒绝必须早于原交办及 Task 落库。
          requireExecution();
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
        const created = preparedHere ? await tasks.create(bound.transaction, locator(original)) : null;
        const observed = await observe(command.operationId);
        // 只有本次确定新建的根才可交首岗。旧回执、丢应答和查回均不补派。
        if (created && !created.replayed && onWakeup && observed.state === 'observed') {
          const first = await transaction(async tx => {
            const context = await bound.principalOn(tx), history = await historyOn(tx, context, created.taskId);
            await currentOn(tx, context, history);
            const candidates = history.plan.nodes.filter(node => node.role === 'receipt' && node.dependsOn.length === 0
              && node.nodeId !== 'coordinator:1');
            if (history.root.rootTaskId !== created.taskId || history.task.id !== created.taskId
              || history.task.status !== 'QUEUED' || history.dispatches.length !== 0 || candidates.length !== 1) throw changed();
            const runs = await tx.aiRun.findMany({ where: { scopeId: history.who.scopeId, taskId: created.taskId }, take: 2 });
            if (runs.length !== 1 || runs[0].id !== created.runId || runs[0].status !== 'QUEUED' || runs[0].sequence !== 1
              || runs[0].fencingToken.toFixed(0) !== '0' || runs[0].leaseOwnerId !== null || runs[0].leaseExpiresAt !== null
              || runs[0].inputReceiptId || runs[0].resourceOriginRunId) throw changed();
            const leaseExpiresAt = new Date(Math.min(scene.clock().getTime() + 30_000, history.row.expiresAt.getTime(), history.root.expiresAt.getTime()));
            if (leaseExpiresAt.getTime() - scene.clock().getTime() < 1000) throw unavailable();
            return { collaborationId: history.root.id, expectedRevision: history.root.revision, planRevision: history.root.planRevision,
              nodeId: candidates[0].nodeId, holderId: 'tickets-collaboration:' + randomUUID(), leaseExpiresAt };
          });
          const registered = await registerNode(first);
          if (registered.wakeup) onWakeup(registered.wakeup);
        }
        return observed;
      } catch (error) { if (callbackCompleted) throw new TicketsAiUnknownError(undefined, error); throw error; }
    },
    original(value: unknown) { return observe(contract.inputs.original.parse(value).operationId); },
    async current() { requireExecution(); return transaction(async tx => {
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
    close() { scope.clear(); bound.close(); },
  });
}
