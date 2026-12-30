/** Validates a proposal against a server-selected immutable template and the
 * persisted plan/dispatch facts. Acceptance and dispatch must share a storage
 * revision fence. This module performs no authorization, I/O or dispatch. */
import {
  AI_COLLABORATION_PLAN_VERSION, AI_COLLABORATION_PLAN_V2, AI_COLLABORATION_ROLES,
  type AiCollaborationPlanV2, type AiCollaborationPlanNodeV2, type AiCollaborationPlanProposalV2,
  type AiCollaborationMode, type AiCollaborationNodeId, type AiCollaborationPlan,
  type AiCollaborationPlanNode, type AiCollaborationPlanProposal
} from '@rental-os/platform-contracts/ai-collaboration';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { resolveCoreAiCollaborationTemplate, coreAiCollaborationTemplateReference, CoreReleaseVersionSchema,
  type CoreAiCollaborationSelection } from '@rental-os/core-contracts';
import { CORE_AI_CONTRIBUTION_VERSION, CoreAiCollaborationReferenceSchema, CoreAiCollaborationTemplateSchema,
  type CoreAiCollaborationReference, type CoreAiCollaborationTemplate } from '@rental-os/core-contracts/ai';
import { z } from 'zod';
import { AiTaskRepositoryError } from './task-errors';

const roleDefinitions = Object.freeze({
  coordinator: Object.freeze({ version: 1, input: 'renewal_scope_v1', output: 'renewal_plan_v1' }),
  customer_analysis: Object.freeze({ version: 1, input: 'authorized_customer_v1', output: 'customer_facts_v1' }),
  rental_analysis: Object.freeze({ version: 1, input: 'authorized_mapped_orders_v1', output: 'rental_facts_v1' }),
  policy_knowledge: Object.freeze({ version: 1, input: 'authorized_published_knowledge_v1', output: 'policy_facts_v1' })
});

/** These slots describe responsibilities and contracts. Actual tool routing
 * requires a separately registered, currently authorized host capability. */
export const AI_CRM_RENEWAL_TEMPLATE_V1 = Object.freeze({
  id: 'crm-customer-renewal',
  version: 1,
  defaultMode: 'single',
  roles: roleDefinitions,
  limits: Object.freeze({ professionalRoles: 3, supplementsPerRole: 1, nodes: 7, edges: 21, revisions: 8 })
} as const);

const template = AI_CRM_RENEWAL_TEMPLATE_V1;

type Reference = Readonly<CoreAiCollaborationReference>;
export type AiInstalledCollaborationPlan = AiCollaborationPlanV2<Reference>;
export type AiInstalledCollaborationNode = AiCollaborationPlanNodeV2<Reference>;
type Installed = Extract<CoreAiCollaborationSelection, { status: 'available' }>;
export type AiCollaborationBinding = Readonly<{
  reference: Reference; providerVersion: string; templateId: string; templateVersion: 2;
}>;
const installations = new WeakMap<AiCollaborationBinding, () => Installed>();

// Task/Invocation 的最短场景列为 64 字符。50 位 base36 容纳完整 256 位指纹；
// 正整数列只标识编码，真实版本和摘要始终从原快照读取，不转换或截短版本号。
const compact = (input: unknown) => BigInt('0x' + requestFingerprint(input)).toString(36).padStart(50, '0');
const scene = (reference: Reference) => 'ma.v2.' + compact(reference);
export const AI_COLLABORATION_V2_LIMITS = Object.freeze({ nodes: 256, revisions: 256 });
export function isAiCollaborationScene(code: string) {
  return code === template.id || /^ma\.v2\.[0-9a-z]{50}$(?![\s\S])/u.test(code);
}

/** 由可信宿主按部署目录和企业选择绑定。只有原对象可供新工作使用，JSON 不能代替装配。 */
export function bindAiCollaborationTemplate(registrations: Parameters<typeof resolveCoreAiCollaborationTemplate>[0],
  reference: Reference): AiCollaborationBinding {
  const selected = resolveCoreAiCollaborationTemplate(registrations, reference);
  if (selected?.status !== 'available') throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  const providerVersion = registrations.get(selected.reference.coreId)!.manifest.version;
  const binding = Object.freeze({ reference: selected.reference, providerVersion,
    templateId: scene(selected.reference), templateVersion: 2 as const });
  installations.set(binding, () => {
    if (resolveCoreAiCollaborationTemplate(registrations, binding.reference) !== selected)
      throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
    return selected;
  });
  return binding;
}

export function installedAiCollaboration(binding: AiCollaborationBinding): Installed {
  const resolve = installations.get(binding);
  if (!resolve) throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  return resolve();
}

/** 配置、原 Task 和派发共用同一存储标识。只有未指定装配的旧入口才选择首期。 */
export function aiCollaborationTemplateIdentity(binding?: AiCollaborationBinding) {
  if (binding === undefined) return template;
  installedAiCollaboration(binding);
  return Object.freeze({ id: binding.templateId, version: binding.templateVersion, limits: AI_COLLABORATION_V2_LIMITS });
}

type StoredTemplate = { templateId: string; templateVersion: number; policySnapshot?: unknown; policyHash?: string | null };
/** 原账和已受权的历史读取不依赖当前安装。除首期准确版本外，缺原快照一律拒绝。 */
export function aiCollaborationOriginalReference(root: StoredTemplate): Reference | undefined {
  return originalTemplate(root)?.reference;
}

/** 授权列只有 64 位。完整用途留在原政策中，按原提供方、版本和完整用途核对，
 * 不截断、不从活动模板反推，也不改变首期已签发的用途。 */
export function aiCollaborationGrantPurpose(root: StoredTemplate): string {
  const saved = originalTemplate(root);
  return saved ? requestFingerprint(['ai-collaboration-grant-purpose-v2', saved.reference, saved.definition.purpose])
    : 'crm_customer_renewal';
}

function originalTemplate(root: StoredTemplate) {
  if (root.templateId === template.id && root.templateVersion === template.version) return;
  const policy = root.policySnapshot as { reference?: unknown; providerVersion?: unknown; template?: unknown } | null;
  const pin = CoreAiCollaborationReferenceSchema.safeParse(policy?.reference);
  const definition = CoreAiCollaborationTemplateSchema.safeParse(policy?.template);
  const providerVersion = CoreReleaseVersionSchema.safeParse(policy?.providerVersion);
  if (!pin.success || root.templateVersion !== 2 || root.templateId !== scene(pin.data)
    || !definition.success || !providerVersion.success
    || requestFingerprint(coreAiCollaborationTemplateReference({ coreId: pin.data.coreId,
      implementationVersion: providerVersion.data, contractVersion: CORE_AI_CONTRIBUTION_VERSION }, definition.data)) !== requestFingerprint(pin.data)
    || !root.policyHash || root.policyHash !== requestFingerprint(policy)) throw conflict();
  return { reference: Object.freeze(pin.data), definition: definition.data };
}

export function assertAiCollaborationTemplate(root: StoredTemplate, binding?: AiCollaborationBinding) {
  const reference = aiCollaborationOriginalReference(root);
  if (!binding) {
    if (reference) throw conflict();
    return;
  }
  if (!reference || installedAiCollaboration(binding).reference !== binding.reference
    || requestFingerprint(reference) !== requestFingerprint(binding.reference)) throw conflict();
}

const revision = z.number().int().min(0).max(template.limits.revisions - 1);
const nodeIds = new Set<string>(AI_COLLABORATION_ROLES.flatMap(role => [`${role}:1`, `${role}:2`]));
const nodeIdSchema = z.custom<AiCollaborationNodeId>(value => typeof value === 'string' && nodeIds.has(value));
const nodeSchema = z.object({
  role: z.enum(AI_COLLABORATION_ROLES),
  roleVersion: z.literal(1),
  generation: z.union([z.literal(1), z.literal(2)]),
  required: z.boolean(),
  dependsOn: z.array(nodeIdSchema).max(template.limits.nodes - 1)
}).strict();
const planProposalSchema: z.ZodType<AiCollaborationPlanProposal> = z.object({
  contractVersion: z.literal(AI_COLLABORATION_PLAN_VERSION),
  templateId: z.literal(template.id),
  templateVersion: z.literal(template.version),
  expectedRevision: revision,
  nodes: z.array(nodeSchema).min(1).max(template.limits.nodes)
}).strict();

const locator = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$(?![\s\S])/u);
const keyInput = z.object({
  tenantId: locator,
  ownerId: locator,
  operationKey: locator.max(128),
  scopeId: locator,
  mode: z.enum(['single', 'multi']),
  // The host fingerprints the frozen, authorized goal and object/range input.
  inputHash: z.string().regex(/^[a-f0-9]{64}$/u)
}).strict();
const intentInput = z.object({
  collaborationId: locator,
  tenantId: locator,
  ownerId: locator,
  crmContainerId: locator,
  customerId: locator,
  // The owning ledger assigns a new intent only after resolving the old one.
  originalIntentId: locator
}).strict();

/** The operation locator remains unique even if the proposed goal, represented
 * scope or mode changes. It is not necessarily the Task's storage key. */
export function identifyAiCollaborationCreation(input: z.input<typeof keyInput>, binding?: AiCollaborationBinding) {
  const parsed = keyInput.safeParse(input);
  if (!parsed.success) throw invalid();
  const { tenantId, ownerId, operationKey, scopeId, mode, inputHash } = parsed.data;
  const creationKey = `ai-collaboration:${requestFingerprint([tenantId, ownerId, operationKey])}`;
  return Object.freeze({
    creationKey,
    creationFingerprint: originalFingerprint(scopeId, mode, inputHash, creationKey, ownerId,
      binding && installedAiCollaboration(binding).reference)
  });
}

const isCreationKey = (value: string) => /^ai-collaboration:[a-f0-9]{64}$(?![\s\S])/u.test(value);
const originalFingerprint = (scopeId: string, mode: AiCollaborationMode, inputHash: string,
  creationKey: string, ownerId: string, pin?: Reference) => pin
  ? requestFingerprint([AI_COLLABORATION_PLAN_V2, creationKey, ownerId, scopeId, mode, inputHash, pin])
  : requestFingerprint([template.id, template.version, scopeId, mode, inputHash]);
type RootTask = { id: string; scopeId: string; ownerId: string; inputRef: string | null; inputRevision: number | null;
  inputHash: string | null; creationKey: string | null; creationFingerprint: string | null };
type Root = StoredTemplate & { id: string; scopeId: string; scopeKind: string; ownerId: string; rootTaskId: string;
  mode: string; confirmedInputHash: string; creationKey: string; creationFingerprint: string };

/** Only after the Native has verified the original assignment and Task creation
 * evidence. Keep the external locator unique; seal the actual Task and original
 * input in the existing association digest, without persisting another goal. */
export function aiCollaborationCreationFingerprint(creationKey: string, mode: AiCollaborationMode, task: RootTask,
  binding?: AiCollaborationBinding) {
  return creationProof(creationKey, mode, task, binding && installedAiCollaboration(binding).reference);
}

function creationProof(creationKey: string, mode: AiCollaborationMode, task: RootTask, pin?: Reference) {
  if (!isCreationKey(creationKey) || !task.inputHash || !task.creationKey) throw conflict();
  const original = originalFingerprint(task.scopeId, mode, task.inputHash, creationKey, task.ownerId, pin);
  if (task.creationKey === creationKey) return original;
  if (!task.creationFingerprint || !task.inputRef || !task.inputRevision) throw conflict();
  return requestFingerprint(['ai-collaboration-assignment-1', creationKey, original, task.id, task.ownerId,
    task.creationKey, task.creationFingerprint, task.inputRef, task.inputRevision]);
}

/** 宿主复权后按原操作查协作行，再用同一事务的根 Task 核对关联。
 * 返回协调者实际 taskKey；识别旧记录不能只看前缀。重建各版计划时
 * 始终传 root.creationKey 和 rootBinding，不把 taskKey 当作原操作键。
 * 此核对不授予读取或执行权限，也不把历史 Task 补绑到新目标。 */
export function verifyAiCollaborationRootTask(root: Root, task: RootTask): string {
  if (root.scopeKind !== 'TENANT' || root.id !== task.id || root.rootTaskId !== task.id || root.ownerId !== task.ownerId || root.scopeId !== task.scopeId
    || root.confirmedInputHash !== task.inputHash
    || (root.mode !== 'single' && root.mode !== 'multi') || !task.creationKey
    || root.creationFingerprint !== creationProof(root.creationKey, root.mode, task, aiCollaborationOriginalReference(root))) throw conflict();
  return task.creationKey;
}

const invalid = () => new AiTaskRepositoryError('AI_INVALID_INPUT');
const conflict = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const coordinator: AiCollaborationNodeId = 'coordinator:1';
const baseNodeId = (node: AiCollaborationPlanNode): AiCollaborationNodeId => `${node.role}:1`;

/** Original collaboration intent key. The CRM adapter still applies its own
 * input fingerprint and approval/effect checks to the exact original action. */
export function identifyAiCollaborationCustomerTaskIntent(input: z.input<typeof intentInput>) {
  const parsed = intentInput.safeParse(input);
  if (!parsed.success) throw invalid();
  // CRM's original operation ID shares its 36-character identifier contract.
  return `ai_${requestFingerprint(['crm-customer-task-create', parsed.data]).slice(0, 32)}`;
}

export function prepareAiCollaborationPlan(input: {
  collaborationId: string;
  rootCreationKey: string;
  /** Required for assignment-backed plans, including reconstruction. */
  rootBinding?: { root: Root; task: RootTask };
  mode: AiCollaborationMode;
  currentPlan: AiCollaborationPlan | null;
  /** Includes every node with a durable dispatch or an unknown dispatch outcome. */
  dispatchedNodes: ReadonlySet<AiCollaborationNodeId>;
  proposal: unknown;
}): AiCollaborationPlan {
  const { collaborationId, rootCreationKey, mode, currentPlan, dispatchedNodes } = input;
  // Read only the closed proposal shape. The model cannot supply task IDs,
  // authorization, source locators, model settings, tools or execution keys.
  const parsed = planProposalSchema.safeParse(input.proposal);
  if (!parsed.success || !locator.safeParse(collaborationId).success || !['single', 'multi'].includes(mode)
    || !isCreationKey(rootCreationKey)) throw invalid();
  const proposal = parsed.data;
  const binding = input.rootBinding;
  if (binding) assertAiCollaborationTemplate(binding.root);
  if (binding && (binding.root.id !== collaborationId || binding.root.mode !== mode
    || binding.root.creationKey !== rootCreationKey)) throw conflict();
  const rootTaskKey = binding ? verifyAiCollaborationRootTask(binding.root, binding.task) : rootCreationKey;
  if (proposal.expectedRevision !== (currentPlan?.revision ?? 0) || currentPlan && (
    currentPlan.collaborationId !== collaborationId || currentPlan.mode !== mode ||
    currentPlan.templateId !== proposal.templateId || currentPlan.templateVersion !== proposal.templateVersion ||
    currentPlan.contractVersion !== proposal.contractVersion ||
    currentPlan.nodes.find(node => node.nodeId === coordinator)?.taskKey !== rootTaskKey)) throw conflict();

  const nodes = new Map<AiCollaborationNodeId, AiCollaborationPlanNode>();
  let edges = 0;
  for (const candidate of proposal.nodes) {
    const { role, generation, required } = candidate;
    const nodeId: AiCollaborationNodeId = `${role}:${generation}`;
    const dependencies = new Set(candidate.dependsOn);
    if (nodes.has(nodeId) || dependencies.size !== candidate.dependsOn.length || dependencies.has(nodeId)
      || candidate.roleVersion !== template.roles[role].version || role === 'coordinator' && nodeId !== coordinator) throw invalid();
    edges += dependencies.size;
    const key = requestFingerprint([collaborationId, nodeId]);
    nodes.set(nodeId, Object.freeze({
      nodeId, role, roleVersion: candidate.roleVersion, generation, required,
      dependsOn: Object.freeze([...dependencies].sort()),
      taskKey: nodeId === coordinator ? rootTaskKey : `ai-collaboration-task:${key}`,
      dispatchKey: `ai-collaboration-dispatch:${key}`
    }));
  }

  const lead = nodes.get(coordinator);
  if (!lead?.required || lead.dependsOn.length !== nodes.size - 1 || edges > template.limits.edges
    || (mode === 'single') !== (nodes.size === 1)) throw invalid();

  const previousNodes = new Map(currentPlan?.nodes.map(node => [node.nodeId, node]));
  for (const nodeId of dispatchedNodes) {
    const previous = previousNodes.get(nodeId), proposed = nodes.get(nodeId);
    // Any work that may have started keeps the exact dependency and Task
    // binding. Repair adds a bounded supplement with its own stable key.
    if (!previous || !proposed || requestFingerprint(previous) !== requestFingerprint(proposed)) throw conflict();
  }

  const visiting = new Set<AiCollaborationNodeId>(), visited = new Set<AiCollaborationNodeId>();
  function visit(node: AiCollaborationPlanNode) {
    if (visited.has(node.nodeId)) return;
    if (visiting.has(node.nodeId)) throw invalid();
    visiting.add(node.nodeId);
    if (node.generation === 2 && !(dispatchedNodes.has(baseNodeId(node)) && node.dependsOn.includes(baseNodeId(node))))
      throw invalid();
    for (const id of node.dependsOn) {
      const dependency = nodes.get(id);
      // The coordinator can summarize optional failures. A required
      // specialist cannot make an optional result a prerequisite.
      if (!dependency || node.role !== 'coordinator' && node.required && !dependency.required) throw invalid();
      visit(dependency);
    }
    visiting.delete(node.nodeId);
    visited.add(node.nodeId);
  }
  visit(lead);

  return Object.freeze({
    contractVersion: proposal.contractVersion,
    collaborationId,
    templateId: template.id,
    templateVersion: template.version,
    mode,
    revision: proposal.expectedRevision + 1,
    nodes: Object.freeze([...nodes.values()].sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId === b.nodeId ? 0 : 1))
  });
}

const installedProposal: z.ZodType<AiCollaborationPlanProposalV2> = z.object({
  contractVersion: z.literal(AI_COLLABORATION_PLAN_V2),
  expectedRevision: z.number().int().min(0).max(AI_COLLABORATION_V2_LIMITS.revisions - 1),
  nodes: z.array(z.object({ role: z.string().min(1).max(80), generation: z.number().int().min(1).max(64) })
    .strict()).min(1).max(AI_COLLABORATION_V2_LIMITS.nodes)
}).strict();

/** 新计划只能来自当前装配。依赖沿已登记的交接关系生成，模型不能提供任务 ID、
 * 改动必需性、增加收件人或改写已派发的原凭据。生成本身不创建任务或预占用量。 */
export function prepareInstalledAiCollaborationPlan(input: {
  binding: AiCollaborationBinding;
  rootBinding: { root: Root; task: RootTask };
  currentPlan: AiInstalledCollaborationPlan | null;
  dispatchedNodes: ReadonlySet<string>;
  proposal: unknown;
}): AiInstalledCollaborationPlan {
  const { binding, rootBinding: { root } } = input;
  const { template: definition, reference } = installedAiCollaboration(binding);
  assertAiCollaborationTemplate(root, binding);
  return buildInstalledPlan(input, definition, reference, verifyAiCollaborationRootTask(root, input.rootBinding.task));
}

function buildInstalledPlan(input: Omit<Parameters<typeof prepareInstalledAiCollaborationPlan>[0], 'binding'>,
  definition: CoreAiCollaborationTemplate, reference: Reference, rootKey: string): AiInstalledCollaborationPlan {
  const { rootBinding: { root }, currentPlan, dispatchedNodes } = input;
  const parsed = installedProposal.safeParse(input.proposal);
  if (!parsed.success || !locator.safeParse(root.id).success || root.mode !== 'multi' && root.mode !== 'single')
    throw invalid();
  const { expectedRevision, nodes } = parsed.data;
  if (expectedRevision !== (currentPlan?.revision ?? 0) || currentPlan && (
    currentPlan.contractVersion !== AI_COLLABORATION_PLAN_V2 || currentPlan.collaborationId !== root.id
    || currentPlan.mode !== root.mode || requestFingerprint(currentPlan.template) !== requestFingerprint(reference)
    || currentPlan.nodes.find(node => node.nodeId === coordinator)?.taskKey !== rootKey)) throw conflict();

  const byRole = new Map(definition.nodes.map(slot => [slot.id, slot]));
  const generations = new Map<string, Map<number, string>>();
  for (const { role, generation } of nodes) {
    const slot = byRole.get(role), lead = role === definition.coordinator;
    const ids = generations.get(role) ?? new Map<number, string>();
    if (!slot || ids.has(generation) || generation > (lead ? 1 : definition.supplementsPerRole + 1)) throw invalid();
    const id = lead ? coordinator : installedRolePrefix(slot) + generation;
    ids.set(generation, id);
    generations.set(role, ids);
  }
  if (definition.nodes.some(slot => slot.required && !generations.has(slot.id))
    || (root.mode === 'single') !== (nodes.length === 1)) throw invalid();

  const result = new Map<string, AiInstalledCollaborationNode>();
  for (const { role, generation } of nodes) {
    const slot = byRole.get(role)!, ids = generations.get(role)!;
    const nodeId = ids.get(generation)!;
    const dependsOn: string[] = [];
    if (generation > 1) {
      const previous = ids.get(generation - 1);
      if (!previous || !dispatchedNodes.has(previous)) throw invalid();
      dependsOn.push(previous);
    }
    for (const dependency of slot.dependsOn) {
      if (slot.required && nodeId !== coordinator && !byRole.get(dependency)!.required) throw invalid();
      const members = generations.get(dependency);
      if (!members) continue;
      dependsOn.push(...members.values());
    }
    result.set(nodeId, Object.freeze({ nodeId, role, reference: slot.role, generation, required: slot.required,
      dependsOn: Object.freeze(dependsOn.sort()), ...installedKeys(root, rootKey, nodeId) }));
  }

  const old = new Map(currentPlan?.nodes.map(node => [node.nodeId, node]));
  for (const id of dispatchedNodes) {
    if (!old.has(id) || !result.has(id) || requestFingerprint(old.get(id)) !== requestFingerprint(result.get(id)))
      throw conflict();
  }
  // 去掉可选节点后，保留的每个分支仍须能把成果交回负责人。
  const reachable = new Set<string>([coordinator]);
  for (const id of reachable) for (const dependency of result.get(id)!.dependsOn) reachable.add(dependency);
  if (reachable.size !== nodes.length || result.size !== nodes.length) throw invalid();
  return Object.freeze({ contractVersion: AI_COLLABORATION_PLAN_V2, collaborationId: root.id, template: reference,
    mode: root.mode, revision: expectedRevision + 1,
    nodes: Object.freeze([...result.values()].sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId === b.nodeId ? 0 : 1)) });
}

export type AiCollaborationStoredPlan = AiCollaborationPlan | AiInstalledCollaborationPlan;
type Material = Readonly<{ inputRevision: number; inputHash: string }>;
type SavedNode = Material & { nodeId: string; taskKey: string; dispatchKey: string };
export type AiCollaborationHistory = {
  plans: readonly { revision: number; content: unknown; contentHash: string; nodes: readonly SavedNode[] }[];
  dispatches: readonly (Material & { nodeId: string; taskId: string; planRevision: number; dispatchKey: string })[];
};

/** 读取前限制原作用域、协作行和数量。历史仅用于核对，不能提供新派发资格。 */
export function aiCollaborationHistoryLimits(root: StoredTemplate) {
  return originalTemplate(root) ? AI_COLLABORATION_V2_LIMITS : template.limits;
}

/** 逐版重建，只有在该版确已派发的节点才可证明下一版的补充分析。
 * 返回已派发成员；核收全部成果还须检查 members.size === plan.nodes.length 并逐项复权。 */
export function verifyAiCollaborationPlanHistory(input: {
  root: Root & { planRevision: number };
  task: RootTask & { sceneCode: string; sceneVersion: string };
  saved: AiCollaborationHistory;
}) {
  const { root, task, saved } = input;
  const original = originalTemplate(root), bounds = original ? AI_COLLABORATION_V2_LIMITS : template.limits;
  const rootKey = verifyAiCollaborationRootTask(root, task);
  if (task.sceneCode !== root.templateId || task.sceneVersion !== String(root.templateVersion)
    || root.mode !== 'single' && root.mode !== 'multi' || saved.plans.length !== root.planRevision
    || !saved.plans.length || saved.plans.length > bounds.revisions || saved.dispatches.length > bounds.nodes) throw conflict();
  const dispatched = new Map(saved.dispatches.map(d => [d.nodeId, d]));
  if (dispatched.size !== saved.dispatches.length) throw conflict();
  const members = new Map<string, Material & { taskKey: string }>();
  const dispatchedNodes = new Set<string>();
  let plan: AiCollaborationStoredPlan | null = null;
  for (const [index, version] of saved.plans.entries()) {
    const stored = version.content as AiCollaborationStoredPlan;
    if (version.revision !== index + 1 || !Array.isArray(stored?.nodes) || stored.nodes.length > bounds.nodes
      || stored.nodes.some(node => !node) || requestFingerprint(stored) !== version.contentHash) throw conflict();
    if (original) {
      if (stored.contractVersion !== AI_COLLABORATION_PLAN_V2 || plan && plan.contractVersion !== stored.contractVersion)
        throw conflict();
      plan = buildInstalledPlan({ rootBinding: { root, task }, currentPlan: plan, dispatchedNodes,
        proposal: { contractVersion: stored.contractVersion, expectedRevision: index,
          nodes: stored.nodes.map(({ role, generation }) => ({ role, generation })) }
      }, original.definition, original.reference, rootKey);
    } else {
      if (stored.contractVersion !== AI_COLLABORATION_PLAN_VERSION || plan && plan.contractVersion !== stored.contractVersion)
        throw conflict();
      plan = prepareAiCollaborationPlan({ rootBinding: { root, task }, collaborationId: root.id, rootCreationKey: root.creationKey,
        mode: root.mode, currentPlan: plan, dispatchedNodes: dispatchedNodes as ReadonlySet<AiCollaborationNodeId>,
        proposal: { contractVersion: stored.contractVersion, templateId: stored.templateId, templateVersion: stored.templateVersion,
          expectedRevision: index, nodes: stored.nodes.map(({ role, roleVersion, generation, required, dependsOn }) =>
            ({ role, roleVersion, generation, required, dependsOn })) } });
    }
    if (requestFingerprint(plan) !== version.contentHash || version.nodes.length !== plan.nodes.length) throw conflict();
    const sources = new Map(version.nodes.map(n => [n.nodeId, n]));
    for (const node of plan.nodes) {
      const source = sources.get(node.nodeId), dispatch = dispatched.get(node.nodeId);
      if (!source || source.taskKey !== node.taskKey || source.dispatchKey !== node.dispatchKey
        || !Number.isSafeInteger(source.inputRevision) || source.inputRevision < 1
        || !/^[a-f0-9]{64}$(?![\s\S])/u.test(source.inputHash)) throw conflict();
      if (!dispatch || dispatch.planRevision > version.revision) continue;
      if (dispatch.planRevision !== version.revision && !dispatchedNodes.has(node.nodeId)
        || dispatch.dispatchKey !== node.dispatchKey || dispatch.inputRevision !== source.inputRevision
        || dispatch.inputHash !== source.inputHash || (dispatch.taskId === task.id) !== (node.nodeId === coordinator)) throw conflict();
      dispatchedNodes.add(node.nodeId);
      if (version.revision === root.planRevision) members.set(dispatch.taskId,
        { taskKey: node.taskKey, inputRevision: source.inputRevision, inputHash: source.inputHash });
    }
  }
  if (!plan || dispatchedNodes.size !== dispatched.size || members.size !== dispatched.size) throw conflict();
  return { plan, members };
}

const installedRolePrefix = (slot: CoreAiCollaborationTemplate['nodes'][number]) => 'role-' + compact([slot.id, slot.role]) + ':';
function installedKeys(root: Root, rootKey: string, nodeId: string) {
  const hash = requestFingerprint([root.id, root.creationFingerprint, nodeId]);
  return { taskKey: nodeId === coordinator ? rootKey : 'ai-collaboration-task:' + hash,
    dispatchKey: 'ai-collaboration-dispatch:' + hash };
}

/** 计量锁内按已派发的原节点归集岗位。改稿保留派发身份，计量无须反复扫描整条版本链。
 * 此处只核岗位与原任务，不替代计划复核、授权或新派发的依赖检查。 */
export function installedAiCollaborationMeter(root: Root & { planRevision: number }, task: RootTask) {
  const original = originalTemplate(root);
  if (!original) return;
  const rootKey = verifyAiCollaborationRootTask(root, task), { definition } = original;
  const slots = new Map(definition.nodes.filter(slot => slot.id !== definition.coordinator)
    .map(slot => [installedRolePrefix(slot), slot.id]));
  return {
    coordinator: definition.coordinator,
    role(row: AiCollaborationHistory['dispatches'][number] & {
      task: Pick<RootTask, 'id' | 'creationKey' | 'inputHash' | 'inputRevision'>
    }) {
      const { nodeId } = row, lead = nodeId === coordinator;
      const start = nodeId.lastIndexOf(':') + 1, generation = Number(nodeId.slice(start));
      const role = lead ? definition.coordinator : slots.get(nodeId.slice(0, start));
      const keys = installedKeys(root, rootKey, nodeId);
      if (!role || !Number.isSafeInteger(generation) || generation < 1 || generation > definition.supplementsPerRole + 1
        || String(generation) !== nodeId.slice(start) || row.task.id !== row.taskId || lead !== (row.taskId === root.id)
        || row.dispatchKey !== keys.dispatchKey || row.task.creationKey !== keys.taskKey
        || !Number.isSafeInteger(row.planRevision) || row.planRevision < 1 || row.planRevision > root.planRevision
        || !lead && (row.task.inputHash !== row.inputHash || row.task.inputRevision !== row.inputRevision)) throw conflict();
      return role;
    }
  };
}
