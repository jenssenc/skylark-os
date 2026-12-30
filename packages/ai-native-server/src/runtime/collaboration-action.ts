/** 协作岗位只传办理引用。业务意图、责任动作和业务键由原 Core 冻结；
 * 复用原任务、C05 和收据，不领取派发、不核销批准、不建第二份执行记录。 */
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { CoreAiCapabilityReferenceSchema, CoreAiCollaborationReferenceSchema, CoreAiToolReferenceSchema } from '@rental-os/core-contracts/ai';
import { parseNamespacedCoreProposalTarget, type AiProposalPayloadDraft } from '@rental-os/platform-contracts';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { AI_CRM_RENEWAL_TEMPLATE_V1, aiCollaborationOriginalReference, assertAiCollaborationTemplate,
  installedAiCollaboration, isAiCollaborationScene, type AiCollaborationBinding, type AiInstalledCollaborationPlan } from '../collaboration-plan';
import { readAiCollaborationPolicySnapshot, assertAiCollaborationPolicyPlan } from '../collaboration-policy';
import type { createInstalledAiCollaborationPersistence } from '../collaboration-persistence';
import type { PublicAccountTaskAuthority } from '../public-tenant-task-authority';
import { aiCollaborationSourceManifest } from '../collaboration-sources';
import { AiTaskRepositoryError } from '../task-errors';
import { aiStepActionId } from './task-step-registration.repository';
import { aiPersistenceScopeColumns } from './persistence-scope';
import type { DraftSaveBasis, DraftStepBinding, CapabilityApprovalProof, RuntimeCapabilityDescriptor, RuntimePresetDescriptor, RuntimePrincipalSnapshot } from './capability-execution-channel';
import { createAiProposalBinding, type ProposalCatalogue } from './proposal-binding';

type Tx = Prisma.TransactionClient;
type Dispatch = ReturnType<typeof createInstalledAiCollaborationPersistence>;
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const changed = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$(?![\s\S])/u);
const digest = z.string().length(64).regex(/^[a-f0-9]+$/u);
const locator = z.object({ tenantId: id, coreId: id, intentId: id }).strict();
// 相同意图的查询参数中刻意没有岗位、动作键、提案、修订、模板或持有者。
const intent = locator.extend({ revision: z.number().int().positive().max(2147483647), ownerId: id,
  scopeId: id.max(36), collaborationId: id.max(36), template: CoreAiCollaborationReferenceSchema,
  purpose: id, nodeId: id.max(64), taskId: id.max(36), registrationRef: id, sourceHash: digest,
  capability: CoreAiCapabilityReferenceSchema, capabilityDigest: digest, tool: CoreAiToolReferenceSchema,
  effectLevel: z.enum(['draft', 'commit']), target: z.object({ resourceType: id, resourceId: id, version: id }).strict(),
  idempotencyKey: id, payloadHash: digest,
});
export type AiCollaborationIntent = z.infer<typeof intent>;
type Locator = z.infer<typeof locator>;
type Request = Readonly<{ tenantId: string; taskId: string; runId: string; stepId: string; actionId?: string;
  capability: AiCollaborationIntent['capability']; idempotencyKey: string; payloadHash: string; expectedRevision?: number | string }>;
function actionIdOf(item: AiCollaborationIntent) {
  return aiStepActionId(aiPersistenceScopeColumns({ kind: 'tenant', tenantId: item.tenantId }), item.taskId, item.registrationRef);
}
export function installedCollaborationScene(code: string) {
  return isAiCollaborationScene(code) && code !== AI_CRM_RENEWAL_TEMPLATE_V1.id;
}

/** 仅用原任务和原计划取证。历史读取不要求模板仍启用、角色有写权或批准仍有效。 */
async function originalOn(tx: Tx, item: AiCollaborationIntent) {
  const { scopeId, collaborationId, taskId, ownerId, nodeId } = item;
  const dispatch = await tx.aiCollaborationDispatch.findUnique({ where: { scopeId_taskId: { scopeId, taskId } },
    include: { collaboration: true, task: { select: { id: true, sceneCode: true, sceneVersion: true, ownerId: true,
      ownerKind: true, audience: true, archivedAt: true, scope: { select: { tenantId: true, workspaceId: true } } } } } });
  if (!dispatch || dispatch.scopeId !== scopeId || dispatch.taskId !== taskId || dispatch.collaborationId !== collaborationId
    || dispatch.nodeId !== nodeId || dispatch.inputHash !== item.sourceHash) throw changed();
  const { collaboration: root, task, planRevision: revision } = dispatch;
  if (root.id !== collaborationId || root.rootTaskId !== collaborationId || root.scopeId !== scopeId || root.ownerId !== ownerId
    || root.scopeKind !== 'TENANT' || root.templateVersion !== 2 || task.id !== taskId || task.ownerId !== ownerId
    || task.ownerKind !== 'USER' || task.audience !== 'OPERATOR' || task.scope.tenantId !== item.tenantId
    || task.scope.workspaceId !== null || task.archivedAt || task.sceneCode !== root.templateId || task.sceneVersion !== '2'
    || hash(aiCollaborationOriginalReference(root)) !== hash(item.template) || revision < 1 || revision > root.planRevision) throw denied();
  const saved = await tx.aiCollaborationPlan.findUnique({ where: { scopeId_collaborationId_revision: { scopeId, collaborationId, revision } } });
  const plan = saved?.content as unknown as AiInstalledCollaborationPlan;
  if (!saved || saved.scopeId !== scopeId || saved.collaborationId !== collaborationId || saved.revision !== revision
    || saved.contentHash !== hash(plan) || plan.revision !== revision || plan.collaborationId !== collaborationId
    || hash(plan.template) !== hash(item.template)) throw changed();
  const policy = readAiCollaborationPolicySnapshot(root);
  if (!('template' in policy) || policy.template.purpose !== item.purpose) throw denied();
  assertAiCollaborationPolicyPlan(policy, plan);
  const node = plan.nodes.find(n => n.nodeId === nodeId);
  const target = parseNamespacedCoreProposalTarget(item.target.resourceType);
  if (!node || node.reference.coreId !== item.coreId || node.dispatchKey !== dispatch.dispatchKey
    || !target || target.coreId !== item.coreId || !item.capability.id.startsWith(item.coreId + '.')) throw changed();
  return { root, node, dispatch, target, planHash: saved.contentHash };
}

type Step = Pick<Prisma.AiStepGetPayload<{}>, 'id' | 'scopeId' | 'taskId' | 'runId' | 'actionId' | 'inputRef' |
  'toolCode' | 'toolVersion' | 'requestFingerprint'>;
export async function originalCollaborationActionOn(tx: Tx, step: Step, ref: Request, effect: 'draft' | 'commit') {
  if ('$transaction' in tx || !step.inputRef || step.id !== ref.stepId || step.taskId !== ref.taskId || step.runId !== ref.runId
    || step.actionId !== ref.actionId) throw denied();
  const { scopeId, taskId, runId } = step;
  const input = await tx.aiTaskActionInput.findFirst({ where: { scopeId, taskId, runId, id: step.inputRef } });
  const payload = input?.payload as { collaborationAction?: unknown; sourceManifest?: unknown } | null;
  const parsed = intent.safeParse(payload?.collaborationAction), manifest = aiCollaborationSourceManifest.safeParse(payload?.sourceManifest).data;
  if (!parsed.success || !input || !manifest || input.scopeId !== scopeId || input.taskId !== taskId || input.runId !== runId
    || input.id !== step.inputRef || input.toolCode !== step.toolCode || input.toolVersion !== step.toolVersion
    || input.fingerprint !== step.requestFingerprint || hash(input.payload) !== input.fingerprint) throw changed();
  const item = parsed.data;
  if (item.tenantId !== ref.tenantId || item.scopeId !== scopeId || item.taskId !== taskId || item.effectLevel !== effect
    || item.registrationRef !== input.registrationRef || actionIdOf(item) !== step.actionId || item.tool.code !== step.toolCode
    || item.tool.version !== step.toolVersion || hash(item.capability) !== hash(ref.capability)
    || item.idempotencyKey !== ref.idempotencyKey || item.payloadHash !== ref.payloadHash || item.target.version !== String(ref.expectedRevision)
    || item.sourceHash !== hash(manifest) || manifest.scopeId !== scopeId || manifest.tenantId !== item.tenantId
    || manifest.nodeId !== item.nodeId || manifest.collaborationId !== item.collaborationId || manifest.ownerId !== item.ownerId
    || manifest.audience !== 'operator' || hash(manifest.template) !== hash(item.template)) throw changed();
  const original = await originalOn(tx, item);
  if (manifest.planRevision !== original.dispatch.planRevision || manifest.planHash !== original.planHash
    || manifest.goalHash !== original.root.confirmedInputHash || manifest.inputRevision !== original.dispatch.inputRevision
    || hash(manifest.role) !== hash(original.node.reference)) throw changed();
  return { ...original, item, inputDeadline: input.expiresAt.getTime() };
}

export interface AiCollaborationActionPorts {
  /** 原 Core 按独立意图索引返回唯一责任动作。执行时锁定原意图并核对象、版本、字段和当前写权，
   * 查询时按请求岗位核转交用途和当前读权。不得用候选节点、模型输出或客户端键构造返回值。 */
  readIntentOn(tx: Tx, locator: Readonly<Locator>, purpose: 'propose' | 'execute' | 'receipt',
    consumer: Readonly<{ ownerId: string; taskId: string; nodeId: string; collaborationId: string }>): Promise<AiCollaborationIntent>;
  /** 成员使用原读权。受限 worker 的适配只允许其被派发的 Task。 */
  authority: Pick<PublicAccountTaskAuthority, 'readActionOn'>;
  /** 只有办理需要原装配和原领取。缺写口仍可在原成员请求中按原权查结果。 */
  work?: { binding: AiCollaborationBinding; claim: Awaited<ReturnType<Dispatch['claimDispatch']>>;
    collaboration: Pick<Dispatch, 'assertDispatchOn'>; catalogue?: ProposalCatalogue };
}
function lookup({ tenantId, coreId, intentId }: Locator) { return { tenantId, coreId, intentId }; }

export function createAiCollaborationActionAuthority(ports: AiCollaborationActionPorts) {
  const { authority, work } = ports;
  const read = ports.readIntentOn.bind(ports);
  const check = async (tx: Tx, taskId: string, key: Locator, mode: 'propose' | 'execute' | 'receipt') => {
    if ('$transaction' in tx) throw denied();
    const account = async (id: string) => {
      const context = await authority.readActionOn(tx, id, mode === 'receipt' ? 'read_step_terminal' : 'read_metadata');
      if (context.scope.kind !== 'tenant' || context.scope.tenantId !== key.tenantId || context.actor.kind !== 'user'
        || context.audience !== 'operator') throw denied();
      return context.actor.userId;
    };
    const ownerId = await account(taskId);
    const caller = await tx.aiCollaborationDispatch.findFirst({ where: { taskId, task: { ownerId, ownerKind: 'USER',
      audience: 'OPERATOR', archivedAt: null, scope: { tenantId: key.tenantId, workspaceId: null } } } });
    if (!caller || caller.taskId !== taskId) throw denied();
    const { nodeId, collaborationId, scopeId } = caller;
    const source = intent.safeParse(await read(tx, { ...key }, mode, { ownerId, taskId, nodeId, collaborationId }));
    if (!source.success) throw denied();
    const item = source.data;
    if (hash(lookup(item)) !== hash(key) || item.scopeId !== scopeId || item.ownerId !== ownerId
      || item.collaborationId !== collaborationId || await account(taskId) !== ownerId || await account(item.taskId) !== ownerId) throw denied();
    return item;
  };
  const service = Object.freeze({
    /** 重复建议只返回原步骤定位。此处不创建提案；同一 registrationRef 沿用原 Task 的唯一动作。 */
    async resolveOn(tx: Tx, taskId: string, value: Readonly<Locator>) {
      const key = locator.parse(value), item = await check(tx, taskId, key, 'propose');
      await originalOn(tx, item);
      const actionId = actionIdOf(item), { scopeId } = item;
      const step = await tx.aiStep.findFirst({ where: { scopeId, taskId: item.taskId, actionId },
        select: { id: true, runId: true, taskId: true, actionId: true } });
      if (step && (step.taskId !== item.taskId || step.actionId !== actionId)) throw changed();
      if (step || taskId !== item.taskId) return { mode: 'read_original' as const, taskId: item.taskId, actionId,
        stepId: step?.id ?? null, runId: step?.runId ?? null };
      return { mode: 'prepare' as const, actionId, collaborationAction: item };
    },
    /** 接收岗位只经原派发和 Core 的结果读权取得原动作定位，不传递执行权。 */
    async receiptReferenceOn(tx: Tx, taskId: string, value: Readonly<Locator>) {
      const key = locator.parse(value), item = await check(tx, taskId, key, 'receipt');
      const actionId = actionIdOf(item), { tenantId, scopeId, capability, idempotencyKey, payloadHash } = item;
      const step = await tx.aiStep.findFirst({ where: { scopeId, taskId: item.taskId, actionId } });
      if (!step || item.effectLevel !== 'commit') throw denied();
      const ref = { tenantId, taskId: item.taskId, runId: step.runId, stepId: step.id, actionId, capability,
        idempotencyKey, payloadHash, expectedRevision: item.target.version };
      const original = await originalCollaborationActionOn(tx, step, ref, 'commit');
      if (hash(original.item) !== hash(item)) throw changed();
      return ref;
    },
  });
  if (work) bindings.set(service, { ...work, check });
  return service;
}

export type AiCollaborationActionAuthority = ReturnType<typeof createAiCollaborationActionAuthority>;
const bindings = new WeakMap<object, NonNullable<AiCollaborationActionPorts['work']> & {
  check(tx: Tx, taskId: string, key: Locator, mode: 'execute'): Promise<AiCollaborationIntent>;
}>();

type Original = Awaited<ReturnType<typeof originalCollaborationActionOn>>;
// 同一协作根已锁定。正文受保护，不能用 JSON 路径查询或凭空查放行。
// 只核该 Core 在本模板登记的写工具；用原任务步数上限限制读取，分批解封。
async function assertSoleOwner(tx: Tx, original: Original, step: Step, installed: ReturnType<typeof installedAiCollaboration>) {
  const { scopeId, collaborationId, coreId, intentId, idempotencyKey } = original.item;
  const tools = installed.nodes.filter(node => node.reference.coreId === coreId).flatMap(node => node.role.capabilities
    .filter(entry => entry.effectLevel === 'draft' || entry.effectLevel === 'commit')
    .map(({ tool }) => ({ toolCode: tool.code, toolVersion: tool.version })));
  const limit = readAiCollaborationPolicySnapshot(original.root).resources.total.steps;
  for (let skip = 0; skip < limit; skip += 16) {
    const take = Math.min(16, limit - skip);
    const rows = await tx.aiTaskActionInput.findMany({ where: { scopeId,
      run: { task: { collaborationDispatches: { some: { scopeId, collaborationId } } } },
      NOT: { taskId: step.taskId, runId: step.runId, id: step.inputRef! }, OR: tools },
      orderBy: [{ taskId: 'asc' }, { id: 'asc' }], skip, take, select: { payload: true, fingerprint: true } });
    for (const row of rows) {
      const other = intent.safeParse((row.payload as { collaborationAction?: unknown } | null)?.collaborationAction).data;
      if (!other || hash(row.payload) !== row.fingerprint || other.coreId === coreId
        && (other.intentId === intentId || other.idempotencyKey === idempotencyKey)) throw changed();
    }
    if (rows.length < take) return;
  }
  throw changed();
}

async function approvalOn(tx: Tx, item: AiCollaborationIntent, step: Step,
  catalogue: ProposalCatalogue, proof: CapabilityApprovalProof) {
  const { scopeId, taskId } = item;
  if (!proof.proposalId || !proof.proposalRevision || !proof.proposalPayloadHash
    || proof.decidedBy !== item.ownerId || proof.payloadHash !== item.payloadHash || proof.status !== 'approved'
    || proof.target !== item.target.resourceType || proof.targetResourceId !== item.target.resourceId
    || String(proof.targetVersion) !== item.target.version || proof.actionId !== step.actionId) throw denied();
  const decision = await tx.aiApproval.findFirst({ where: { scopeId, taskId, id: proof.approvalId,
    proposalId: proof.proposalId, proposalRevision: proof.proposalRevision, decision: 'APPROVED',
    actorKind: 'USER', actorId: item.ownerId, audience: 'OPERATOR', payloadHash: proof.proposalPayloadHash,
    proposalVersion: { proposal: { status: 'CONFIRMED', currentRevision: proof.proposalRevision },
      actions: { some: { actionId: step.actionId, requestFingerprint: step.requestFingerprint } } } },
    include: { proposalVersion: true } });
  if (!decision || decision.decision !== 'APPROVED' || decision.actorId !== item.ownerId || decision.id !== proof.approvalId
    || decision.issuedAt.getTime() !== Date.parse(proof.decidedAt) || decision.payloadHash !== proof.proposalPayloadHash
    || decision.proposalVersion.payloadHash !== decision.payloadHash) throw denied();
  const proposal = decision.proposalVersion.payload as unknown as AiProposalPayloadDraft<string, string>;
  const binding = createAiProposalBinding(catalogue, { strictExtensibleTargets: true });
  if (binding.fingerprintAiProposalDraft(proposal) !== decision.payloadHash || proposal.taskId !== taskId
    || proposal.proposalId !== proof.proposalId || proposal.revision !== proof.proposalRevision
    || proposal.audience !== 'operator' || proposal.scope.kind !== 'tenant' || proposal.scope.tenantId !== item.tenantId
    || Date.parse(proposal.expiresAt) !== decision.proposalVersion.expiresAt.getTime()) throw changed();
  const action = proposal.actions.find(entry => entry.actionId === step.actionId);
  if (!action || action.toolCode !== step.toolCode || action.toolVersion !== step.toolVersion
    || action.input.recordId !== step.inputRef || action.input.contentHash !== step.requestFingerprint
    || action.input.revision !== item.revision || hash(action.target) !== hash(item.target)) throw changed();
  return { issued: decision.issuedAt.getTime(), until: Math.min(decision.expiresAt.getTime(), decision.proposalVersion.expiresAt.getTime()) };
}

/** 在执行原回调前取证。批准只读；仍由所属 Core 在同一事务内消费一次。 */
export async function assertCollaborationWriteOn(tx: Tx, service: AiCollaborationActionAuthority | undefined,
  original: Original, step: Step, descriptor: RuntimeCapabilityDescriptor, preset: RuntimePresetDescriptor,
  principal: RuntimePrincipalSnapshot, proof: CapabilityApprovalProof | undefined, now: () => Date) {
  const held = service && bindings.get(service);
  const { root, node, dispatch, item, target } = original;
  if (!held || held.claim.replayed || held.claim.purpose !== 'new_work' || held.claim.nodeId !== item.nodeId || held.claim.taskId !== item.taskId
    || held.claim.dispatchKey !== node.dispatchKey || held.claim.collaborationId !== item.collaborationId
    || held.claim.holderId !== dispatch.holderId || held.claim.fence !== String(dispatch.fence)
    || held.claim.leaseExpiresAt.getTime() !== dispatch.leaseExpiresAt.getTime()
    || root.cancelRequestedAt || principal.tenantId !== item.tenantId || principal.userId !== item.ownerId
    || principal.workspaceId != null || principal.executionIdentity?.actor.kind !== 'user'
    || principal.executionIdentity.actor.userId !== item.ownerId || principal.executionIdentity.audience !== 'operator') throw denied();
  assertAiCollaborationTemplate(root, held.binding);
  const installed = installedAiCollaboration(held.binding);
  const role = installed.nodes.find(selected => selected.id === node.role);
  const pin = role?.role.capabilities.find(entry => entry.digest === item.capabilityDigest);
  const capability = role?.capabilities.find(entry => entry.id === item.capability.id && entry.version === item.capability.version);
  if (!role || hash(role.reference) !== hash(node.reference) || installed.template.audience !== 'operator'
    || !pin || !capability || pin.effectLevel !== item.effectLevel || hash(pin.capability) !== hash(item.capability)
    || hash(pin.tool) !== hash(item.tool) || role.role.scopeKind !== principal.businessScope?.kind
    || !capability.resourceTypes.includes(target.resource) || !capability.purposes.includes(item.purpose)
    || preset.coreId !== item.coreId || preset.presetId !== role.preset.id || preset.templateVersion !== role.preset.version
    || preset.templateDigest !== role.role.preset.templateDigest) throw denied();
  const { inputSchema, outputSchema, resourceTypes, purposes, ...metadata } = capability;
  const { proposalTarget, ...runtime } = descriptor;
  if (hash({ coreId: item.coreId, ...metadata }) !== hash(runtime) || proposalTarget && proposalTarget !== item.target.resourceType) throw changed();
  const approved = 'approved' in held.claim ? held.claim.approved : undefined;
  if (proof ? !approved || hash(approved) !== hash({ taskId: step.taskId, runId: step.runId, stepId: step.id,
    actionId: step.actionId, proposalId: proof.proposalId, proposalRevision: proof.proposalRevision,
    reviewedPayloadHash: proof.proposalPayloadHash, approvalId: proof.approvalId }) : approved !== undefined) throw denied();
  const reference = { kind: 'step' as const, stepId: step.id };
  await held.collaboration.assertDispatchOn(tx, held.claim, reference);
  await assertSoleOwner(tx, original, step, installed);
  if (hash(await held.check(tx, item.taskId, lookup(item), 'execute')) !== hash(item)) throw changed();
  if ((item.effectLevel === 'commit' || capability.approvalPolicy === 'mandatory_proposal'
    || preset.requireApprovalFor.some(ref => hash(ref) === hash(item.capability))) && !proof || proof && !held.catalogue) throw denied();
  const approval = proof && await approvalOn(tx, item, step, held.catalogue!, proof);
  await held.collaboration.assertDispatchOn(tx, held.claim, reference);
  const deadline = Math.min(original.inputDeadline, root.expiresAt.getTime(), dispatch.leaseExpiresAt.getTime(), approval?.until ?? Infinity);
  const current = () => {
    const at = now().getTime();
    if (!(at < deadline && at >= (approval?.issued ?? 0))) throw denied();
  };
  current();
  return current;
}

/** 草稿沿同一原步骤读口；非协作任务不需要岗位或模板。 */
export async function draftCollaborationActionOn(tx: Tx, binding: DraftStepBinding, basis: DraftSaveBasis) {
  const task = await tx.aiTask.findFirst({ where: { id: binding.taskId }, select: { sceneCode: true, scopeId: true } });
  if (!task) throw denied();
  if (!installedCollaborationScene(task.sceneCode)) return;
  const step = await tx.aiStep.findFirst({ where: { id: binding.stepId, scopeId: task.scopeId, taskId: binding.taskId } });
  if (!step || step.inputRef !== binding.inputRef || step.requestFingerprint !== binding.fingerprint) throw changed();
  const original = await originalCollaborationActionOn(tx, step, { ...binding, ...basis }, 'draft');
  if (original.item.ownerId !== binding.userId || original.root.templateId !== task.sceneCode) throw denied();
  return { step, original };
}
