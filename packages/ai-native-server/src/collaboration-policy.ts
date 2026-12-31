/** Finite tenant policy and its immutable per-collaboration snapshot. Settings
 * never grant business access. Original settlement reads the frozen policy even
 * after the live template is disabled or its authorization has expired. */
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { AI_COLLABORATION_ROLES, type AiCollaborationPlan } from '@rental-os/platform-contracts/ai-collaboration';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { CoreReleaseVersionSchema } from '@rental-os/core-contracts';
import { ChangeCoreAiTenantConfigurationSchema, CoreAiCollaborationReferenceSchema, CoreAiCollaborationTemplateSchema } from '@rental-os/core-contracts/ai';
import { AI_CRM_RENEWAL_TEMPLATE_V1 as template, aiCollaborationOriginalReference, installedAiCollaboration,
  type AiCollaborationBinding, type AiInstalledCollaborationPlan } from './collaboration-plan';
import { AiTaskRepositoryError } from './task-errors';
import { quantityAtoms, sameUnit } from './runtime/budget/budget-quantity';
import { createPublicAiCollaborationResourceBudget } from './collaboration-resource-budget';
import { createPublicAiCollaborationModelBudget } from './collaboration-model-budget';
import type { AiTaskTransactionBoundary } from './task-transactions';

type Tx = Prisma.TransactionClient;
type Root = Prisma.AiCollaborationGetPayload<{}>;
export type AiCollaborationPolicySource = Readonly<Pick<Root, 'templateId' | 'templateVersion' | 'policySnapshot' | 'policyHash'>>;
const integer = (max: number) => z.number().int().min(1).max(max);
const resources = z.object({ steps: integer(1000), calls: integer(256), active_ms: integer(86400000),
  output_bytes: integer(16777216) }).strict();
const quantity = z.discriminatedUnion('unit', [
  z.object({ unit: z.literal('tokens'), value: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict(),
  z.object({ unit: z.literal('calls'), value: z.number().int().min(0).max(4294967295) }).strict(),
  z.object({ unit: z.literal('money'), amount: z.string().regex(/^(0|[1-9][0-9]{0,17})\.[0-9]{6}$/u),
    currency: z.string().regex(/^[A-Z]{3}$/u), scale: z.literal(6) }).strict()
]);
const role = z.object({ enabled: z.boolean(), resources, contextBytes: integer(1048576),
  outputTokens: integer(131072), routeRevision: integer(4294967294),
  // This names a server registry entry, never a provider URL or credential.
  routeRef: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
  allowOptionalFailure: z.boolean() }).strict();
const policySchema = z.object({
  contractVersion: z.literal('ai-collaboration-policy-v1'),
  // Multi becomes a default only in a later policy version with accepted
  // comparison evidence. Explicit multi requests remain available here.
  defaultMode: z.literal('single'),
  // Explicit opt-in on the frozen policy. Do not insert a default into older snapshots.
  supplementsPerRole: z.literal(1).optional(),
  maxConcurrent: integer(3), maxTenantConcurrent: integer(64),
  maxQueueMs: integer(3600000), maxWallMs: integer(86400000),
  maxLeaseMs: integer(30000), maxReadRetries: z.number().int().min(0).max(3),
  resources: z.object({ total: resources, professionals: resources }).strict(),
  model: z.object({ total: quantity, professionals: quantity, maximumReservations: integer(256) }).strict(),
  roles: z.object({ coordinator: role, customer_analysis: role, rental_analysis: role, policy_knowledge: role }).strict(),
  approval: z.literal('original_member_original_policy'),
  businessAction: z.literal('crm_customer_task_create_self_v1')
}).strict();
export type AiCollaborationPolicyConfiguration = z.infer<typeof policySchema>;
const installedPolicy = policySchema.omit({ businessAction: true }).extend({
  contractVersion: z.literal('ai-collaboration-policy-v2'),
  // Absence is retained only for reading an original snapshot. It never means
  // everyone, or assignment inherited from a role's conversation preset.
  assignees: ChangeCoreAiTenantConfigurationSchema.shape.assignees.optional(),
  providerVersion: CoreReleaseVersionSchema,
  reference: CoreAiCollaborationReferenceSchema,
  template: CoreAiCollaborationTemplateSchema,
  roles: z.record(role), maxConcurrent: integer(64), supplementsPerRole: z.number().int().min(0).max(63),
});
export type AiInstalledCollaborationPolicy = z.infer<typeof installedPolicy>;
export type AiCollaborationAssignees = NonNullable<AiInstalledCollaborationPolicy['assignees']>;
export type AiCollaborationPolicySnapshot = AiCollaborationPolicyConfiguration | AiInstalledCollaborationPolicy;
const invalid = () => new AiTaskRepositoryError('AI_INVALID_INPUT');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');

export function parseAiCollaborationPolicy(value: unknown): AiCollaborationPolicyConfiguration {
  const parsed = policySchema.safeParse(value);
  if (!parsed.success) throw invalid();
  const policy = parsed.data;
  validateLimits(policy, 'coordinator', AI_COLLABORATION_ROLES);
  if (policy.supplementsPerRole) {
    const specialists = AI_COLLABORATION_ROLES.filter(name => name !== 'coordinator' && policy.roles[name].enabled);
    if (!specialists.length || specialists.some(name => {
      const { steps, calls, active_ms, output_bytes } = policy.roles[name].resources;
      return steps < 2 || calls < 2 || active_ms < 4 || output_bytes < 2;
    })) throw invalid();
  }
  return policy;
}

/** 服务端装配决定模板。提交配置只能收紧上限，快照保存完整版本和原依赖，
 * 不能从浏览器或模型带入另一个模板。审批和业务动作始终由原能力决定。 */
export function parseInstalledAiCollaborationPolicy(value: unknown, binding: AiCollaborationBinding,
  options?: { requireAssignees: true }) {
  const selected = installedAiCollaboration(binding);
  const parsed = installedPolicy.safeParse(value);
  if (!parsed.success || parsed.data.providerVersion !== binding.providerVersion
    || requestFingerprint(parsed.data.reference) !== requestFingerprint(selected.reference)
    || requestFingerprint(parsed.data.template) !== requestFingerprint(selected.template)
    || options?.requireAssignees && !parsed.data.assignees) throw invalid();
  return validateInstalledPolicy(parsed.data);
}

/** Only current identities from the original principal lease may supply roleIds.
 * A template assignment narrows existing preset and business access. */
export function isAiCollaborationAssignee(assignees: AiCollaborationAssignees | undefined,
  subject: { id: string; roleIds: readonly string[] }) {
  return !!assignees && (assignees.users.includes(subject.id)
    || Array.isArray(subject.roleIds) && subject.roleIds.some(roleId => assignees.roles.includes(roleId)));
}

function validateInstalledPolicy(policy: AiInstalledCollaborationPolicy, audience: 'operator' | 'client' = 'operator') {
  const { template: definition, reference, roles } = policy;
  if (definition.id !== reference.id || definition.version !== reference.version || definition.audience !== audience
    || policy.maxConcurrent > definition.maxConcurrent || policy.supplementsPerRole > definition.supplementsPerRole
    || Object.keys(roles).length !== definition.nodes.length) throw invalid();
  for (const node of definition.nodes) {
    if (!Object.hasOwn(roles, node.id)) throw invalid();
    const limits = roles[node.id];
    if (node.required && (!limits.enabled || limits.allowOptionalFailure)) throw invalid();
  }
  validateLimits(policy, definition.coordinator, definition.nodes.map(slot => slot.id));
  return policy;
}

function validateLimits(policy: Omit<AiCollaborationPolicySnapshot, 'roles'> & { roles: Record<string, z.infer<typeof role>> },
  coordinator: string, names: readonly string[]) {
  const lead = policy.roles[coordinator];
  if (!lead.enabled || lead.allowOptionalFailure
    || policy.maxConcurrent > policy.maxTenantConcurrent || policy.maxQueueMs > policy.maxWallMs
    || policy.maxLeaseMs > policy.maxWallMs || policy.model.maximumReservations < policy.resources.total.calls
    || !sameUnit(policy.model.total, policy.model.professionals)
    || quantityAtoms(policy.model.professionals) >= quantityAtoms(policy.model.total)) throw invalid();
  for (const resource of Object.keys(policy.resources.total) as (keyof z.infer<typeof resources>)[]) {
    if (policy.resources.professionals[resource] >= policy.resources.total[resource]
      || lead.resources[resource] > policy.resources.total[resource] - policy.resources.professionals[resource]
      || names.some(name => name !== coordinator
        && policy.roles[name].resources[resource] > policy.resources.professionals[resource])) throw invalid();
  }
}

/** 结清原账不再要求当前安装；仍校验原引用、完整政策指纹与保存时相同的额度约束。 */
export function readAiCollaborationPolicySnapshot(root: AiCollaborationPolicySource): AiCollaborationPolicySnapshot {
  try {
    if (!aiCollaborationOriginalReference(root)) return readAiCollaborationOriginalPolicy(root);
    return validateInstalledPolicy(installedPolicy.parse(root.policySnapshot));
  } catch { throw unavailable(); }
}

/** 客户仅复核已存在的成果。取原模板和计划的岗位上限，不返回可装入设置或预算的政策。
 * 调度、新配置和原账仍只认各自的运营入口。此处不授予客户本人或代表关系。 */
export function readClientCollaborationSourceLimits(root: AiCollaborationPolicySource, binding: AiCollaborationBinding,
  plan: AiInstalledCollaborationPlan) {
  try {
    const selected = installedAiCollaboration(binding), original = aiCollaborationOriginalReference(root);
    if (!original || selected.template.audience !== 'client'
      || requestFingerprint(original) !== requestFingerprint(selected.reference)) throw unavailable();
    const policy = validateInstalledPolicy(installedPolicy.parse(root.policySnapshot), 'client');
    assertAiCollaborationPolicyPlan(policy, plan);
    return policy.roles;
  } catch { throw unavailable(); }
}

/** A live policy may stop work. It cannot replace a running root's policy or
 * turn an old limit into today's larger limit. */
export function readAiCollaborationOriginalPolicy(root: AiCollaborationPolicySource) {
  if (!root.policySnapshot || !root.policyHash || requestFingerprint(root.policySnapshot) !== root.policyHash) throw unavailable();
  try { return parseAiCollaborationPolicy(root.policySnapshot); } catch { throw unavailable(); }
}

/** 首次领取按原派发登记时刻计时，边界毫秒仍可领取。换会话和租约不重置排队时间。 */
export function collaborationQueueDeadline(createdAt: Date, maxQueueMs: number) {
  return new Date(createdAt.getTime() + maxQueueMs);
}

export function assertAiCollaborationPolicyPlan(policy: AiCollaborationPolicySnapshot,
  plan: AiCollaborationPlan | AiInstalledCollaborationPlan) {
  const legacy = policy.contractVersion === 'ai-collaboration-policy-v1';
  if (!legacy) {
    if (!('template' in plan) || requestFingerprint(plan.template) !== requestFingerprint(policy.reference)) throw invalid();
    const slots = new Map(policy.template.nodes.map(slot => [slot.id, slot]));
    for (const node of plan.nodes) {
      const selected = slots.get(node.role), limits = policy.roles[node.role];
      if (!selected || !limits?.enabled || requestFingerprint(selected.role) !== requestFingerprint(node.reference)
        || node.required !== selected.required || !node.required && !limits.allowOptionalFailure
        || node.generation > policy.supplementsPerRole + 1) throw invalid();
      // 每个补充与首代共用同一角色额度；不另发一份。
      if (limits.resources.steps < node.generation || limits.resources.calls < node.generation) throw unavailable();
    }
  } else if (!('templateId' in plan) || plan.templateId !== template.id || plan.templateVersion !== template.version
    || plan.nodes.some(node => !policy.roles[node.role]?.enabled
      || node.generation === 2 && (node.role === 'coordinator' || !policy.supplementsPerRole)
      || !node.required && !policy.roles[node.role].allowOptionalFailure)) throw invalid();
  // 首期每个节点有一次分析，负责人另有一步原待办。按整张图核初版和补充版，
  // 不把已保留的节点再扣一次；实际用量与未决占用仍由原 Run、Gateway 同事务裁定。
  const calls = plan.nodes.length, professionals = calls - 1;
  const { resources, model } = policy;
  if (legacy && policy.roles.coordinator.resources.steps < 2
    || resources.total.steps < calls + (legacy ? 1 : 0) || resources.total.calls < calls
    || resources.professionals.steps < professionals || resources.professionals.calls < professionals
    || model.maximumReservations < calls
    || model.total.unit === 'calls' && model.total.value < calls
    || model.professionals.unit === 'calls' && model.professionals.value < professionals) throw unavailable();
}

/** Uses the policy on the already locked original root; does not look up live
 * settings for settlement and never stores a parallel usage total. */
export function createPublicAiCollaborationBudgets(input: { db: PrismaClient; transactions: AiTaskTransactionBoundary<Tx> }) {
  const resourceBudget = createPublicAiCollaborationResourceBudget({ ...input, async readOriginalLimits(_tx, root) {
    const policy = readAiCollaborationPolicySnapshot(root);
    const counters = (value: z.infer<typeof resources>) => ({ steps: BigInt(value.steps), calls: BigInt(value.calls),
      active_ms: BigInt(value.active_ms), output_bytes: BigInt(value.output_bytes) });
    return { total: counters(policy.resources.total), professionals: counters(policy.resources.professionals),
      roles: Object.fromEntries(Object.entries(policy.roles).filter(([, value]) => value.enabled)
        .map(([role, value]) => [role, counters(value.resources)])) };
  } });
  const modelBudget = createPublicAiCollaborationModelBudget({ ...input, resourceBudget,
    async readOriginalLimits(_tx, root) { return readAiCollaborationPolicySnapshot(root).model; } });
  return Object.freeze({ resourceBudget, modelBudget });
}
