/** Validates a proposal against a server-selected immutable template and the
 * persisted plan/dispatch facts. Acceptance and dispatch must share a storage
 * revision fence. This module performs no authorization, I/O or dispatch. */
import {
  AI_COLLABORATION_PLAN_VERSION, AI_COLLABORATION_ROLES,
  type AiCollaborationMode, type AiCollaborationNodeId, type AiCollaborationPlan,
  type AiCollaborationPlanNode, type AiCollaborationPlanProposal
} from '@rental-os/platform-contracts/ai-collaboration';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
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
export function identifyAiCollaborationCreation(input: z.input<typeof keyInput>) {
  const parsed = keyInput.safeParse(input);
  if (!parsed.success) throw invalid();
  const { tenantId, ownerId, operationKey, scopeId, mode, inputHash } = parsed.data;
  return Object.freeze({
    creationKey: `ai-collaboration:${requestFingerprint([tenantId, ownerId, operationKey])}`,
    creationFingerprint: originalFingerprint(scopeId, mode, inputHash)
  });
}

const isCreationKey = (value: string) => /^ai-collaboration:[a-f0-9]{64}$(?![\s\S])/u.test(value);
const originalFingerprint = (scopeId: string, mode: AiCollaborationMode, inputHash: string) =>
  requestFingerprint([template.id, template.version, scopeId, mode, inputHash]);
type RootTask = { id: string; scopeId: string; ownerId: string; inputRef: string | null; inputRevision: number | null;
  inputHash: string | null; creationKey: string | null; creationFingerprint: string | null };
type Root = { id: string; scopeId: string; scopeKind: string; ownerId: string; rootTaskId: string; templateId: string; templateVersion: number;
  mode: string; confirmedInputHash: string; creationKey: string; creationFingerprint: string };

/** Only after the Native has verified the original assignment and Task creation
 * evidence. Keep the external locator unique; seal the actual Task and original
 * input in the existing association digest, without persisting another goal. */
export function aiCollaborationCreationFingerprint(creationKey: string, mode: AiCollaborationMode, task: RootTask) {
  if (!isCreationKey(creationKey) || !task.inputHash || !task.creationKey) throw conflict();
  const original = originalFingerprint(task.scopeId, mode, task.inputHash);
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
    || root.confirmedInputHash !== task.inputHash || root.templateId !== template.id || root.templateVersion !== template.version
    || (root.mode !== 'single' && root.mode !== 'multi') || !task.creationKey
    || root.creationFingerprint !== aiCollaborationCreationFingerprint(root.creationKey, root.mode, task)) throw conflict();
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
