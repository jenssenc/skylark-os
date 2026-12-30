/** 已装岗位的来源与交接。在同一个原生事务内复权，计划只留输入指纹，
 * 成果沿原 Step 与 Artifact 读回。这里不执行能力，也不写入业务或计量。 */
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { CoreAiCollaborationReferenceSchema as reference } from '@rental-os/core-contracts/ai';
import { CollaborationIdSchema, CollaborationReferenceSchema as objectRef, CollaborationRevisionSchema } from '@rental-os/core-contracts/collaboration';
import { CoreEventFieldNameSchema } from '@rental-os/core-contracts/events';
import type { CollaborationMemberReads } from '@rental-os/platform-server/collaboration';
import { hasEffectivePermission } from '@rental-os/platform-server/permission-match';
import { isGatewayIntent, prepareGatewayTextIntent } from '@rental-os/platform-server/ai-gateway';
import { AI_EXECUTION_CONTEXT_SCHEMAS, AI_GATEWAY_DRAFT_SCHEMAS, validateAiLeafSchemaValue,
  type AiGatewayResultDraft, type AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { AI_TEXT_MODEL_STEP_CODE, AI_TOOL_DRAFT_VERSION } from '@rental-os/platform-contracts/ai-task';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { AI_COLLABORATION_V2_LIMITS as limits, assertAiCollaborationTemplate, installedAiCollaboration,
  verifyAiCollaborationPlanHistory, type AiCollaborationBinding, type AiInstalledCollaborationNode as Node,
  type AiInstalledCollaborationPlan as Plan } from './collaboration-plan';
import { assertAiCollaborationPolicyPlan, readAiCollaborationPolicySnapshot, readClientCollaborationSourceLimits } from './collaboration-policy';
import { isAccountedOptionalFailureOn } from './collaboration-resource-budget';
import type { AiTaskResultSourceAuthority } from './runtime/runner/ai-task-result.repository';
import type { AiTenantModelSourceAuthority } from './public-tenant-gateway';
import type { PublicAccountTaskAuthority } from './public-tenant-task-authority';
import { taskModelInputBindingSchema, taskModelIdentity } from './runtime/model-input/task-model-input-binding';
import { aiPersistenceScopeColumns } from './runtime/persistence-scope';
import { aiStepActionId } from './runtime/task-step-registration.repository';
import { AiTaskRepositoryError } from './task-errors';

type Tx = Prisma.TransactionClient;
type Root = Readonly<Prisma.AiCollaborationGetPayload<{}>>;
type Input = Readonly<{ inputHash: string; inputRevision: number }>;
type Role = ReturnType<typeof installedAiCollaboration>['nodes'][number];
type Phase = 'plan' | 'handoff' | 'claim' | 'read' | 'recover' | 'model' | 'deliver';
const gatewaySchemas = { ...AI_EXECUTION_CONTEXT_SCHEMAS, ...AI_GATEWAY_DRAFT_SCHEMAS };
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$(?![\s\S])/u);
const digest = z.string().length(64).regex(/^[a-f0-9]+$/u);
const revision = z.number().int().min(1).max(2147483647);
const observation = z.object({ capabilityDigest: digest, object: objectRef,
  fields: z.array(CoreEventFieldNameSchema).min(1).max(32), projectionHash: digest }).strict();
const mapping = z.object({ id: CollaborationIdSchema, revision: CollaborationRevisionSchema,
  definitionId: CollaborationIdSchema, definitionVersion: CollaborationRevisionSchema,
  source: objectRef, target: objectRef, hash: digest }).strict();
const parent = z.object({ nodeId: id.max(64), taskId: id.max(36), resultId: id.max(36),
  inputHash: digest, contentHash: digest, output: reference, mapping: mapping.optional() }).strict();

/** 模型不能挑选自己的来源。原角色输入、模型输入和成果均绑定同一份服务端清单。
 * 缺失只记岗位，不保存无权对象的标识、计数或正文。 */
export const aiCollaborationSourceManifest = z.object({
  version: z.literal('ai-collaboration-sources-v1'), tenantId: id, scopeId: id.max(36), ownerId: id,
  audience: z.enum(['operator', 'client']), representationHash: digest.optional(),
  collaborationId: id.max(36), goalHash: digest, template: reference, role: reference,
  nodeId: id.max(64), planRevision: revision.max(limits.revisions), planHash: digest, inputRevision: revision,
  sources: z.array(observation).max(128), parents: z.array(parent).max(limits.nodes),
  missing: z.array(id).max(limits.nodes),
}).strict();
export type AiCollaborationSourceManifest = z.infer<typeof aiCollaborationSourceManifest>;
type Manifest = AiCollaborationSourceManifest;
type Parent = Manifest['parents'][number];
type SourceContext = Readonly<{
  tenantId: string; scopeId: string; ownerId: string; audience: Manifest['audience'];
  collaborationId: string; taskId?: string; nodeId: string; purpose: string; phase: Phase;
  template: AiCollaborationBinding['reference']; role: Node['reference'];
}>;

type Transfer = Readonly<{ from: SourceContext; to: SourceContext; parent: Parent; handoffKey: string }>;
/** 每个岗位从所属 Core 的已核输入取清单，并按当前主体、字段、用途和对象版本重读。
 * 投影只在双方均复权后执行；接收方不能用对方的权限代办。 */
export interface AiCollaborationSourceParticipant {
  role: Node['reference'];
  readInputOn(tx: Tx, subject: SourceContext, input: Input): Promise<unknown>;
  observeOn(tx: Tx, subject: SourceContext, source: Manifest['sources'][number]): Promise<{
    object: Manifest['sources'][number]['object']; fields: Record<string, unknown>;
  }>;
  assertTransferOn(tx: Tx, side: 'send' | 'receive', request: Transfer): Promise<void>;
  /** 按原模型或工具记录提取待验的岗位输出，不得在此新做一次分析。 */
  projectOn(tx: Tx, subject: SourceContext, result: Readonly<{
    taskId: string; runId: string; stepId: string; resultId: string; payload: Prisma.JsonValue;
  }>): Promise<unknown>;
}
export type AiCollaborationSourcePorts = {
  participants: readonly AiCollaborationSourceParticipant[];
  /** 按具体关系定义选择已装的普通成员读口；不得使用管理员映射目录。 */
  memberReads?(definitionId: string, version: number): Pick<CollaborationMemberReads<Tx>, 'readTargetOn'>;
  /** 原客户任务授权之外，另核本人／企业代表、原协作与具体用途。 */
  client?: {
    /** 原客户权威在同一事务核本人或代表关系、企业、关系版本和此任务的参与资格。
     * 返回本次协作共用的原关系摘要，不能从调用参数或模型清单取回。 */
    representationOn(tx: Tx, subject: SourceContext): Promise<string>;
    mappedPairOn?(tx: Tx, request: Transfer): Promise<NonNullable<Parent['mapping']>>;
  };
};

// 只接受原请求或单次后台派发建立的账户权威。不得从 JSON 或同名方法取得读权。
const accounts = new WeakSet<object>();
export function registerCollaborationAccount(account: object) { accounts.add(account); }

export function pendingAiCollaborationInput(plan: Plan, node: Node) {
  if (!node.dependsOn.length) throw denied();
  return { inputRevision: plan.revision, inputHash: hash(['waiting_for_parents', plan, node.nodeId]) };
}

async function assertTransfer(tx: Tx, ports: AiCollaborationSourcePorts, transfer: Transfer,
  sender: AiCollaborationSourceParticipant, receiver: AiCollaborationSourceParticipant,
  original: Manifest, destination: Manifest) {
  const { from, to, parent } = transfer;
  const link = parent.mapping;
  if (from.role.coreId !== to.role.coreId) {
    if (!link || link.source.tenantId !== from.tenantId || link.target.tenantId !== to.tenantId) throw denied();
    // 关系可反查，但不能翻转原定义，或借同一对 Core 的另一笔映射。
    const forward = link.source.coreId === from.role.coreId;
    const [left, right] = forward ? [link.source, link.target] : [link.target, link.source];
    if (left.coreId !== from.role.coreId || right.coreId !== to.role.coreId
      || !original.sources.some(s => hash(s.object) === hash(left))
      || !destination.sources.some(s => hash(s.object) === hash(right))) throw denied();
    if (from.audience === 'operator') {
      const reads = ports.memberReads?.(link.definitionId, link.definitionVersion);
      if (!reads) throw unavailable();
      const current = await reads.readTargetOn(tx, { tenantId: from.tenantId, subjectId: from.ownerId,
        audience: 'operator' }, structuredClone(link.target), structuredClone(link.source));
      const [pair] = current.sources;
      if (current.sources.length !== 1 || !pair || hash({ ...pair.mapping, source: pair.source.reference,
        target: pair.target.reference, hash: pair.hash }) !== hash(link)) throw denied();
    } else {
      const pair = await ports.client?.mappedPairOn?.(tx, structuredClone(transfer));
      if (!pair || hash(pair) !== hash(link)) throw denied();
    }
  } else if (link) throw denied();
  await sender.assertTransferOn(tx, 'send', structuredClone(transfer));
  await receiver.assertTransferOn(tx, 'receive', structuredClone(transfer));
}

const rootTask = { id: true, scopeId: true, ownerId: true, inputRef: true, inputRevision: true, inputHash: true,
  creationKey: true, creationFingerprint: true, sceneCode: true, sceneVersion: true, audience: true,
  ownerKind: true, archivedAt: true, scope: { select: { tenantId: true, workspaceId: true } } } as const;
const selection = { nodeId: true, dispatchKey: true, inputRevision: true, inputHash: true } as const;

// 仅在本次复权内共享原图和已核过的上游节点。相同父成果可经多条边传入，
// 每条边仍按各自接收岗位复权，不能把上一条边的同意带给下一位接收者。
async function historyOn(tx: Tx, scopeId: string, collaborationId: string, binding: AiCollaborationBinding) {
  const root = await tx.aiCollaboration.findUnique({ where: { scopeId_id: { scopeId, id: collaborationId } }, include: {
    rootTask: { select: rootTask },
    plans: { orderBy: { revision: 'asc' }, take: limits.revisions + 1, select: { revision: true, content: true, contentHash: true,
      nodes: { take: limits.nodes + 1, select: { ...selection, taskKey: true } } } },
    dispatches: { take: limits.nodes + 1, select: { ...selection, planRevision: true, taskId: true,
      task: { select: { ...rootTask, status: true, cancelRequestedAt: true } } } },
  } });
  if (!root || root.id !== collaborationId || root.scopeId !== scopeId || !root.rootTask.scope.tenantId) throw denied();
  assertAiCollaborationTemplate(root, binding);
  const { plan, members } = verifyAiCollaborationPlanHistory({ root, task: root.rootTask, saved: root });
  if (!('template' in plan)) throw denied();
  const audience = installedAiCollaboration(binding).template.audience;
  const valid = (task: typeof root.rootTask) => task.scopeId === root.scopeId && task.ownerKind === 'USER'
    && task.ownerId === root.ownerId && task.audience === audience.toUpperCase() && !task.archivedAt
    && task.scope.tenantId === root.rootTask.scope.tenantId && task.scope.workspaceId === null
    && task.sceneCode === root.templateId && task.sceneVersion === String(root.templateVersion);
  if (!valid(root.rootTask)) throw denied();
  for (const { taskId, task } of root.dispatches) {
    const saved = members.get(taskId);
    if (!valid(task) || task.id !== taskId || !saved || task.creationKey !== saved.taskKey
      || task.id !== root.id && (task.inputRevision !== saved.inputRevision || task.inputHash !== saved.inputHash)) throw denied();
  }
  return { root, plan };
}

type Path = Awaited<ReturnType<typeof historyOn>>;
type Work = { root: Root; plan: Plan; node: Node; input: Input; phase: Phase; path?: Path };
type Original = { taskId: string; resultId: string; contentHash: string; runId?: string; stepId?: string; actionId?: string };

async function originalInput(tx: Tx, step: Pick<Prisma.AiStepGetPayload<{}>, 'scopeId' | 'taskId' | 'runId' | 'inputRef'
  | 'requestFingerprint' | 'toolCode' | 'toolVersion' | 'actionId'>, manifest: Manifest) {
  if (!step.inputRef) throw denied();
  const key = { scopeId: step.scopeId, taskId: step.taskId, runId: step.runId, id: step.inputRef,
    toolCode: step.toolCode, toolVersion: step.toolVersion, fingerprint: step.requestFingerprint };
  const input = await tx.aiTaskActionInput.findFirst({ where: key });
  if (!input || Object.entries(key).some(([name, value]) => input[name as keyof typeof key] !== value)
    || aiStepActionId(aiPersistenceScopeColumns({ kind: 'tenant', tenantId: manifest.tenantId }),
      step.taskId, input.registrationRef) !== step.actionId) throw denied();
  const model = step.toolCode === AI_TEXT_MODEL_STEP_CODE;
  const frozen = model ? taskModelInputBindingSchema.safeParse(input.payload) : undefined;
  if (model && (step.toolVersion !== AI_TOOL_DRAFT_VERSION || !frozen?.success)) throw denied();
  const payload = input.payload as { sourceManifest?: unknown } | null;
  if (!payload?.sourceManifest || hash(payload.sourceManifest) !== hash(manifest)) throw denied();
  return { expiresAt: input.expiresAt, model: frozen?.data };
}

async function artifactOn(tx: Tx, manifest: Manifest, proof: Original, role: Role, scene: string, outputTokens: number,
  permitted: (permissions: readonly string[]) => boolean) {
  const { scopeId, ownerId } = manifest, { taskId, resultId } = proof;
  const result = await tx.aiTaskResultArtifact.findFirst({ where: { scopeId, taskId, id: resultId } });
  if (!result || result.scopeId !== scopeId || result.taskId !== taskId || result.id !== resultId
    || result.outcome !== 'SUCCEEDED' || !result.completeMeasurement || result.errorCode !== null
    || result.contentHash !== proof.contentHash || result.contentHash !== hash(result.payload)
    || BigInt(Buffer.byteLength(JSON.stringify(result.payload))) !== result.outputBytes
    || proof.runId !== undefined && (result.runId !== proof.runId || result.stepId !== proof.stepId || result.actionId !== proof.actionId)) throw denied();
  const { runId, stepId, actionId } = result;
  const step = await tx.aiStep.findFirst({ where: { scopeId, taskId, id: stepId }, include: {
    run: { select: { id: true, taskId: true, scopeId: true, actorKind: true, actorId: true } } } });
  if (!step || step.id !== stepId || step.runId !== runId || step.scopeId !== scopeId || step.taskId !== taskId
    || step.status !== 'SUCCEEDED' || step.resultRef !== resultId || step.actionId !== actionId
    || step.requestFingerprint !== result.stepFingerprint || step.run.id !== runId || step.run.taskId !== taskId
    || step.run.scopeId !== scopeId || step.run.actorKind !== 'USER' || step.run.actorId !== ownerId) throw denied();

  const { model } = await originalInput(tx, step, manifest);
  if (model) {
    const call = await tx.aiGatewayInvocation.findUnique({ where: { scopeId_stepId: { scopeId, stepId } } });
    const body = result.payload as unknown as AiGatewayResultDraft;
    const { intent } = model;
    if (!call || call.scopeId !== scopeId || call.stepId !== stepId || call.actorId !== ownerId || call.taskId !== taskId
      || call.runId !== runId || call.actionId !== actionId || call.stepFingerprint !== step.requestFingerprint
      || call.intentHash !== step.requestFingerprint || call.mode !== model.mode || call.priceVersion !== model.priceVersion
      || call.sceneCode !== scene || !isGatewayIntent(intent) || intent.requestId !== call.callId
      || call.maxOutputTokens !== intent.maxOutputTokens || call.maxOutputTokens > outputTokens
      || prepareGatewayTextIntent(intent, { sceneCode: scene, maxOutputTokens: call.maxOutputTokens }, model.mode).intentHash !== call.intentHash
      || !validateAiLeafSchemaValue(gatewaySchemas.AiGatewayResultDraft, body, gatewaySchemas)
      || body.requestId !== call.callId || body.evidence !== 'live' || body.status !== 'completed' || !body.text.trim()
      || body.usage.kind !== 'reported' || !('tenantId' in body.actual) || body.actual.tenantId !== manifest.tenantId
      || hash(body.actual) !== call.configurationHash || hash(model.configuration) !== call.configurationHash
      || hash(call.configuration) !== call.configurationHash) throw denied();
  } else {
    const capability = role.capabilities.find(item => item.tool.code === step.toolCode && item.tool.version === step.toolVersion);
    if (!capability || !permitted(capability.permissions) || !['read', 'simulate'].includes(capability.effectLevel)) throw denied();
    try { capability.outputSchema.parse(structuredClone(result.payload)); } catch { throw denied(); }
  }
  return { taskId, resultId, runId, stepId, payload: result.payload };
}

function outputOf(role: Role) {
  const { id, version, digest } = role.role.output;
  return { coreId: role.reference.coreId, id, version, digest };
}

type Verified = { subject: SourceContext; manifest: Manifest; participant: AiCollaborationSourceParticipant;
  output?: unknown; parents: { nodeId: string; handoffKey: string; output: unknown }[] };

/** 每次由宿主在原请求或后台绑定中构造。各读口只验证该次选中的模板，不按同名岗位回退。 */
export function createInstalledAiCollaborationSources(ports: AiCollaborationSourcePorts & { binding: AiCollaborationBinding; authority: PublicAccountTaskAuthority }) {
  const { binding, authority } = ports, selected = installedAiCollaboration(binding);
  const { audience, purpose } = selected.template;
  if (!accounts.has(authority) || authority.audience !== audience || audience === 'client' && !ports.client) throw denied();
  const providers = new Map(ports.participants.map(p => [hash(p.role), p]));
  if (providers.size !== ports.participants.length) throw unavailable();
  const roles = new Map(selected.nodes.map(role => [role.id, role]));

  function sourceLimits({ root, plan, phase, path }: Work) {
    if (audience === 'client') {
      if (!path || phase !== 'deliver' && phase !== 'handoff') throw denied();
      return readClientCollaborationSourceLimits(root, binding, plan);
    }
    const policy = readAiCollaborationPolicySnapshot(root);
    if (!('template' in policy)) throw denied();
    assertAiCollaborationPolicyPlan(policy, plan);
    return policy.roles;
  }

  async function verify(tx: Tx, work: Work, proof?: Original) {
    const { root, plan, phase } = work;
    const { scopeId, ownerId, id: collaborationId } = root;
    if (!tx || '$transaction' in tx || plan.collaborationId !== collaborationId || root.rootTaskId !== collaborationId
      || hash(plan.template) !== hash(binding.reference)) throw denied();
    assertAiCollaborationTemplate(root, binding);
    const roleLimits = sourceLimits(work);
    let representation: string | undefined;
    const original = await authority.readActionOn(tx, collaborationId, 'read_metadata');
    const authorize = (context: AiExecutionContext) => {
      if (context.actor.kind !== 'user' || context.actor.userId !== ownerId || context.scope.kind !== 'tenant'
        || context.audience !== audience || taskModelIdentity(context) !== taskModelIdentity(original)) throw denied();
      return context.scope.tenantId;
    };
    const tenantId = authorize(original);
    if (!('access' in original)) throw denied();
    const permitted = (codes: readonly string[]) => codes.every(code => hasEffectivePermission(original.access.permissions, code));
    let path = work.path;
    const graph = async () => path ??= await historyOn(tx, scopeId, collaborationId, binding);
    const checked = new Map<string, Verified>();
    const versions = new Set<string>();
    async function visit(node: Node, input: Input, result?: Original): Promise<Verified> {
      const { nodeId } = node;
      const key = hash([nodeId, input.inputRevision, input.inputHash, result ?? null]);
      const seen = checked.get(key);
      if (seen) return seen;
      if (versions.has(nodeId) || versions.size >= limits.nodes) throw denied();
      versions.add(nodeId);
      const role = roles.get(node.role), participant = providers.get(hash(node.reference));
      if (!role || hash(role.reference) !== hash(node.reference) || !participant || hash(participant.role) !== hash(role.reference)) throw denied();
      if (!permitted(role.preset.permissions)) throw denied();
      const dispatch = root.planRevision ? (await graph()).root.dispatches.find(row => row.nodeId === nodeId) : undefined;
      const taskId = dispatch?.taskId ?? (nodeId === 'coordinator:1' ? collaborationId : undefined);
      if (dispatch && (dispatch.inputHash !== input.inputHash || dispatch.inputRevision !== input.inputRevision
        || dispatch.dispatchKey !== node.dispatchKey) || result && (!dispatch || taskId !== result.taskId)) throw denied();
      if (taskId) authorize(await authority.readActionOn(tx, taskId, result ? 'read_step_terminal' : 'read_metadata'));
      const subject = Object.freeze({ tenantId, scopeId, ownerId, audience: authority.audience, collaborationId,
        taskId, nodeId, purpose, phase, template: binding.reference, role: role.reference });
      const saved = aiCollaborationSourceManifest.safeParse(await participant.readInputOn(tx, subject,
        { inputHash: input.inputHash, inputRevision: input.inputRevision }));
      if (!saved.success) throw denied();
      const manifest = saved.data;

      const version = manifest.planRevision === plan.revision ? { content: plan, contentHash: hash(plan) }
        : (await graph()).root.plans[manifest.planRevision - 1];
      if (Buffer.byteLength(JSON.stringify(manifest)) > 65536 || hash(manifest) !== input.inputHash || manifest.inputRevision !== input.inputRevision
        || !version || version.contentHash !== manifest.planHash || manifest.planRevision > plan.revision
        || !dispatch && manifest.planRevision !== plan.revision || dispatch && manifest.planRevision !== dispatch.planRevision
        || manifest.collaborationId !== collaborationId || manifest.goalHash !== root.confirmedInputHash
        || manifest.tenantId !== tenantId || manifest.ownerId !== ownerId || manifest.scopeId !== scopeId
        || manifest.audience !== audience || manifest.nodeId !== nodeId || hash(manifest.template) !== hash(binding.reference)
        || hash(manifest.role) !== hash(role.reference) || !manifest.sources.length && !manifest.parents.length) throw denied();
      const checkClient = async () => {
        if (audience === 'client') {
          if (!subject.taskId || !manifest.representationHash || representation && representation !== manifest.representationHash
            || await ports.client!.representationOn(tx, subject) !== manifest.representationHash) throw denied();
          representation = manifest.representationHash;
        } else if (manifest.representationHash !== undefined) throw denied();
      };
      await checkClient();
      const parents = new Map(manifest.parents.map(item => [item.nodeId, item]));
      if (parents.size !== manifest.parents.length || manifest.parents.some(link => !node.dependsOn.includes(link.nodeId))) throw denied();
      const definition = selected.template.nodes.find(slot => slot.id === node.role)!;
      const baseline = version.content as unknown as Plan;
      const missing = new Set(definition.dependsOn.filter(name => !baseline.nodes.some(item => item.role === name)));
      // 未选岗位按模板判断。已选但无成果的依赖须在本次输入冻结前派发，并有原失败及结清依据。
      // 缺项不构造空的交接成果，也不授权读取失败任务的正文。
      for (const id of node.dependsOn) {
        if (parents.has(id)) continue;
        const history = await graph();
        const upstream = history.plan.nodes.find(item => item.nodeId === id);
        const sent = history.root.dispatches.find(item => item.nodeId === id);
        if (!upstream || !sent || sent.planRevision >= manifest.planRevision) throw denied();
        authorize(await authority.readActionOn(tx, sent.taskId, 'read_metadata'));
        if (!await isAccountedOptionalFailureOn(tx, root, upstream, node, roleLimits[upstream.role], sent.task)) throw denied();
        missing.add(upstream.role);
      }
      if (hash([...manifest.missing].sort()) !== hash([...missing].sort())
        || [...missing].some(name => selected.template.nodes.find(slot => slot.id === name)?.required !== false)) throw denied();
      for (const source of manifest.sources) {
        const capability = role.role.capabilities.find(c => c.digest === source.capabilityDigest && c.effectLevel === 'read');
        if (!capability || source.object.coreId !== role.reference.coreId || source.object.tenantId !== tenantId
          || new Set(source.fields).size !== source.fields.length) throw denied();
        const registered = role.capabilities.find(c => c.id === capability.capability.id && c.version === capability.capability.version);
        if (!registered || !permitted(registered.permissions) || !!source.object.container !== (role.role.scopeKind === 'container')) throw denied();
        const current = await participant.observeOn(tx, subject, structuredClone(source));
        if (!current || hash(current.object) !== hash(source.object) || hash(current.fields) !== source.projectionHash
          || hash(Object.keys(current.fields).sort()) !== hash([...source.fields].sort())) throw denied();
      }

      const accepted: Verified['parents'] = [];
      for (const link of manifest.parents) {
        const history = await graph();
        const upstream = history.plan.nodes.find(item => item.nodeId === link.nodeId);
        const sent = history.root.dispatches.find(item => item.nodeId === link.nodeId);
        if (!upstream || !sent || sent.task.status !== 'SUCCEEDED' || sent.taskId !== link.taskId || sent.inputHash !== link.inputHash
          || sent.planRevision >= manifest.planRevision || hash(outputOf(roles.get(upstream.role)!)) !== hash(link.output)) throw denied();
        const previous = await visit(upstream, sent, { taskId: link.taskId, resultId: link.resultId, contentHash: link.contentHash });
        const handoffKey = hash(['ai-collaboration-handoff-v1', scopeId, collaborationId, link,
          nodeId, input.inputRevision, input.inputHash]);
        await assertTransfer(tx, ports, { from: previous.subject, to: subject, parent: link, handoffKey },
          previous.participant, participant, previous.manifest, manifest);
        accepted.push({ nodeId: link.nodeId, handoffKey, output: previous.output });
      }
      const bound = roleLimits[node.role];
      if (Buffer.byteLength(JSON.stringify(accepted)) > bound.contextBytes) throw denied();
      const item: Verified = { subject, manifest, participant, parents: accepted };
      if (result) {
        const artifact = await artifactOn(tx, manifest, result, role, root.templateId, bound.outputTokens, permitted);
        const value = await participant.projectOn(tx, subject, artifact);
        try { item.output = role.role.output.schema.parse(value); } catch { throw denied(); }
        if (item.output == null || Buffer.byteLength(JSON.stringify(item.output)) > bound.resources.output_bytes) throw denied();
      }
      await checkClient();
      if (taskId) authorize(await authority.readActionOn(tx, taskId, result ? 'read_step_terminal' : 'read_metadata'));
      checked.set(key, item);
      return item;
    }
    const result = await visit(work.node, work.input, proof);
    authorize(await authority.readActionOn(tx, collaborationId, 'read_metadata'));
    return result;
  }

  async function forTask(tx: Tx, scopeId: string, taskId: string, phase: Phase) {
    const authorized = await authority.readActionOn(tx, taskId, 'read_metadata');
    if (authorized.audience !== audience || authorized.actor.kind !== 'user' || authorized.scope.kind !== 'tenant') throw denied();
    const original = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_taskId: { scopeId, taskId } } });
    if (!original || original.taskId !== taskId || original.scopeId !== scopeId) throw denied();
    const path = await historyOn(tx, scopeId, original.collaborationId, binding);
    const { root, plan } = path;
    const node = plan.nodes.find(n => n.nodeId === original.nodeId);
    if (!node || root.ownerId !== authorized.actor.userId || root.rootTask.scope.tenantId !== authorized.scope.tenantId) throw denied();
    return { root, plan, node, phase, input: original, path };
  }
  const resultSources: AiTaskResultSourceAuthority = { async revalidateOn(tx, request) {
    const { result, taskId, scopeId } = request;
    if (request.sceneCode !== binding.templateId || request.sceneVersion !== String(binding.templateVersion)
      || request.actorKind !== 'USER' || request.audience !== audience.toUpperCase() || taskId !== result.taskId
      || result.status !== 'succeeded' || !result.completeMeasurement || hash(result.payload) !== result.contentHash) throw denied();
    const work = await forTask(tx, scopeId, taskId, 'deliver');
    if (work.root.ownerId !== request.actorId) throw denied();
    const { resultId, contentHash, runId, stepId, actionId } = result;
    await verify(tx, work, { taskId, resultId, contentHash, runId, stepId, actionId });
  } };
  const modelSources: AiTenantModelSourceAuthority = { async revalidateOn(tx, { step, context }) {
    const work = await forTask(tx, step.scopeId, step.taskId, 'model');
    const { manifest } = await verify(tx, work);
    const { model, expiresAt } = await originalInput(tx, step, manifest);
    if (!model || !(expiresAt.getTime() > Date.now()) || model.identityHash !== taskModelIdentity(context)
      || model.identityHash !== taskModelIdentity(await authority.readActionOn(tx, step.taskId, 'read_metadata'))) throw denied();
  } };

  return Object.freeze({ resultSources, modelSources,
    async assertNodeOn(tx: Tx, work: Omit<Work, 'path'>) {
      if (audience !== 'operator') throw denied();
      if (work.node.dependsOn.length && work.input.inputHash === pendingAiCollaborationInput(work.plan, work.node).inputHash) {
        if (work.input.inputRevision !== work.plan.revision || !['plan', 'read'].includes(work.phase)) throw denied();
        return;
      }
      await verify(tx, work);
    },
    /** 只给已派发接收岗位组装原输入；下游送模仍须经过 modelSources。 */
    async readHandoffOn(tx: Tx, scopeId: string, taskId: string) {
      const work = await forTask(tx, scopeId, taskId, 'handoff');
      const verified = await verify(tx, work);
      return { parents: verified.parents, missing: verified.manifest.missing };
    },
  });
}
