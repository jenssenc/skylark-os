/** 已安装协作模板的公开配置投影。复用原 settings 的身份事务与原号，
 * 不存配置、不建事务、不推断模板或路由，不把成员目录变成执行权。 */
import { ChangeCoreAiCollaborationConfigurationSchema, CoreAiCollaborationConfigurationQuerySchema,
  CoreAiCollaborationConfigurationOperationQuerySchema, CoreAiCollaborationDirectoryQuerySchema,
  CoreAiCollaborationConfigurationSchema, CoreAiCollaborationLimitsSchema, CoreAiMemberCollaborationsSchema,
  type ChangeCoreAiCollaborationConfiguration, type CoreAiCollaborationConfiguration,
  type CoreAiCollaborationConfigurationAuthority, type CoreAiMemberCollaboration }
  from '@rental-os/core-contracts/ai/collaboration-configuration';
import type { CoreAiCollaborationReference } from '@rental-os/core-contracts/ai';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { installedAiCollaboration, type AiCollaborationBinding } from './collaboration-plan';
import { parseInstalledAiCollaborationPolicy, readAiCollaborationPolicySnapshot,
  type AiInstalledCollaborationPolicy } from './collaboration-policy';
import { createInstalledAiCollaborationSettings, readInstalledAiCollaborationSettingsOperation,
  readInstalledAiCollaborationForMemberOn } from './collaboration-settings';
import type { TenantConfigurationContext } from './tenant-configuration-transactions';
import { AiTaskRepositoryError } from './task-errors';

const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
const conflict = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
type Configure = Extract<ChangeCoreAiCollaborationConfiguration, { action: 'configure' }>;
type OriginalOperation = NonNullable<Awaited<ReturnType<typeof readInstalledAiCollaborationSettingsOperation>>['result']>;
type SettingsInput = Omit<Parameters<typeof createInstalledAiCollaborationSettings>[0], 'binding'>;
type Native = Parameters<typeof readInstalledAiCollaborationForMemberOn>[0];
type MemberAuthority = Parameters<typeof readInstalledAiCollaborationForMemberOn>[1]['authority'];
type RoleReader = Parameters<typeof readInstalledAiCollaborationForMemberOn>[1]['readCollaborationRoleRestrictions'];

/** 静态装配口，配置事务沿原 settings，成员读取沿宿主已有的 Native。
 * withRead 须按请求核该 Core 的当前成员/范围并在返回前复权；不领取 Task 或执行租约。 */
export interface InstalledAiCollaborationConfigurationPorts {
  bindings: readonly AiCollaborationBinding[];
  settings: SettingsInput;
  context(): TenantConfigurationContext | Promise<TenantConfigurationContext>;
  members: {
    withRead<Result>(coreId: string, work: (tx: Native, authority: MemberAuthority) => Promise<Result>): Promise<Result>;
    readCollaborationRoleRestrictions: RoleReader;
  };
}

export function createInstalledAiCollaborationConfigurationAuthority(
  input: InstalledAiCollaborationConfigurationPorts): CoreAiCollaborationConfigurationAuthority {
  if (!Array.isArray(input?.bindings) || typeof input.context !== 'function'
    || typeof input.members?.withRead !== 'function' || typeof input.members.readCollaborationRoleRestrictions !== 'function') throw unavailable();
  const clock = input.settings?.clock ?? (() => new Date());
  const installed = new Map(input.bindings.map(binding => [requestFingerprint(binding.reference),
    { binding, settings: createInstalledAiCollaborationSettings({ ...input.settings, binding }) }]));
  if (installed.size !== input.bindings.length) throw conflict();
  const context = async () => Object.freeze({ ...await input.context() });
  const selected = (reference: CoreAiCollaborationReference) => {
    const found = installed.get(requestFingerprint(reference));
    if (!found) throw unavailable();
    return found;
  };
  const original = (subject: TenantConfigurationContext, query: { reference: CoreAiCollaborationReference; operationId: string }) =>
    readInstalledAiCollaborationSettingsOperation(input.settings, subject, query);
  const memberPrincipal = async (tx: Native, authority: MemberAuthority) => {
    const current = await authority.principalOn(tx);
    if (current.audience !== 'operator' || current.actor.kind !== 'user' || current.scope.kind !== 'tenant')
      throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
    return { tenantId: current.scope.tenantId, subjectId: current.actor.userId,
      fingerprint: requestFingerprint({ actor: current.actor, scope: current.scope, audience: current.audience }) };
  };
  const memberTemplate = async (tx: Native, authority: MemberAuthority, binding: AiCollaborationBinding) => {
    const observation = await readInstalledAiCollaborationForMemberOn(tx, { binding, authority, clock,
      readCollaborationRoleRestrictions: input.members.readCollaborationRoleRestrictions });
    if (!observation) return null;
    const saved = structuredClone(observation), definition = installedAiCollaboration(binding);
    const nodes: CoreAiMemberCollaboration['nodes'] = [];
    if (requestFingerprint(saved.reference) !== requestFingerprint(binding.reference) || saved.executionGranted !== false) throw conflict();
    for (const source of saved.nodes) {
      const node = definition.nodes.find(item => item.id === source.nodeId);
      if (!node || requestFingerprint(source.role) !== requestFingerprint(node.reference)
        || requestFingerprint(source.preset) !== requestFingerprint(node.role.preset)) throw conflict();
      const required = definition.template.nodes.find(item => item.id === node.id)!.required;
      nodes.push({ id: node.id, role: node.reference, preset: node.role.preset, title: node.preset.title, required,
        configurationRevision: source.configurationRevision });
    }
    if (!nodes.some(node => node.id === definition.template.coordinator)) return null;
    const limits = CoreAiCollaborationLimitsSchema.parse(saved.limits);
    return { reference: binding.reference, title: definition.template.title, coordinator: definition.template.coordinator,
      configurationRevision: saved.configurationRevision, expiresAt: saved.expiresAt.toISOString(), limits, nodes, executionGranted: false as const };
  };
  return Object.freeze<CoreAiCollaborationConfigurationAuthority>({
    async read(value) {
      const query = CoreAiCollaborationConfigurationQuerySchema.parse(value);
      const { settings } = selected(query.reference), saved = await settings.read(await context());
      if (!saved.configured || !saved.operationId || saved.configuration.contractVersion !== 'ai-collaboration-policy-v2'
        || !saved.configuration.assignees) return { status: 'unavailable' as const };
      if (requestFingerprint(saved.configuration.reference) !== requestFingerprint(query.reference)) throw conflict();
      return { status: 'recorded' as const, configuration: CoreAiCollaborationConfigurationSchema.parse({
        reference: query.reference, operationId: saved.operationId, revision: saved.revision, enabled: saved.enabled,
        expiresAt: saved.expiresAt.toISOString(), assignees: saved.configuration.assignees, limits: publicLimits(saved.configuration) }) };
    },
    async change(value) {
      const command = ChangeCoreAiCollaborationConfigurationSchema.parse(value), subject = await context();
      const previous = await original(subject, { reference: command.reference, operationId: command.operationId });
      if (previous.state === 'recorded' && previous.result) return replayConfiguration(command, previous.result);
      const { binding, settings } = selected(command.reference);
      const changed = command.action === 'disable'
        ? await settings.disable(subject, { operationId: command.operationId, expectedRevision: command.expectedRevision })
        : await settings.save(subject, { operationId: command.operationId, expectedRevision: command.expectedRevision,
          enabled: command.enabled, expiresAt: new Date(command.expiresAt), configuration: configuredPolicy(command, binding,
            (await settings.read(subject, { includeTextRoute: true })).route) });
      if (!changed.result) throw unavailable();
      return replayConfiguration(command, changed.result);
    },
    async readOperation(value) {
      const query = CoreAiCollaborationConfigurationOperationQuerySchema.parse(value), saved = await original(await context(), query);
      if (saved.state !== 'recorded' || !saved.result) return { status: 'unavailable' as const };
      const configuration = originalConfiguration(saved.result);
      if (requestFingerprint(configuration.reference) !== requestFingerprint(query.reference)
        || configuration.operationId !== query.operationId) throw conflict();
      return { status: 'recorded' as const, configuration };
    },
    async members(value) {
      const query = CoreAiCollaborationDirectoryQuerySchema.parse(value);
      return input.members.withRead(query.coreId, async (tx, authority) => {
        const owner = await memberPrincipal(tx, authority), observations: CoreAiMemberCollaboration[] = [];
        for (const { binding } of installed.values()) {
          if (binding.reference.coreId !== query.coreId) continue;
          const current = await memberTemplate(tx, authority, binding);
          if (current) observations.push(current);
        }
        if ((await memberPrincipal(tx, authority)).fingerprint !== owner.fingerprint)
          throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
        // 分配和逐岗复权由原 settings 在同一 Native 核验，不另取一轮管理/执行权。
        const collaborations = observations.filter(value => new Date(value.expiresAt) > clock());
        return CoreAiMemberCollaborationsSchema.parse({ tenantId: owner.tenantId, subjectId: owner.subjectId, coreId: query.coreId,
          supported: true, collaborations });
      });
    },
  });
}

/** 模型路线来自原 settings 在当前租户读取的已登记路线，浏览器只能收紧公开限制。 */
function configuredPolicy(command: Configure, binding: AiCollaborationBinding,
  route: { routeRef: string; routeRevision: number } | null | undefined) {
  const selected = installedAiCollaboration(binding);
  if (requestFingerprint(selected.reference) !== requestFingerprint(command.reference)) throw conflict();
  if (!route || selected.template.audience !== 'operator') throw unavailable();
  return parseInstalledAiCollaborationPolicy({ ...command.limits, contractVersion: 'ai-collaboration-policy-v2',
    assignees: structuredClone(command.assignees), providerVersion: binding.providerVersion,
    reference: selected.reference, template: selected.template, approval: 'original_member_original_policy',
    roles: Object.fromEntries(Object.entries(command.limits.roles).map(([nodeId, limits]) => [nodeId, { ...limits,
      routeRef: route.routeRef, routeRevision: route.routeRevision }])) }, binding, { requireAssignees: true });
}

function publicLimits(policy: AiInstalledCollaborationPolicy) {
  return CoreAiCollaborationLimitsSchema.parse({ defaultMode: policy.defaultMode, maxConcurrent: policy.maxConcurrent,
    maxTenantConcurrent: policy.maxTenantConcurrent, supplementsPerRole: policy.supplementsPerRole,
    maxQueueMs: policy.maxQueueMs, maxWallMs: policy.maxWallMs, maxLeaseMs: policy.maxLeaseMs, maxReadRetries: policy.maxReadRetries,
    resources: policy.resources, model: policy.model, roles: Object.fromEntries(Object.entries(policy.roles)
      .map(([nodeId, { routeRef: _route, routeRevision: _revision, ...limits }]) => [nodeId, limits])) });
}

/** 原快照校验不依赖现装版本，升级/停用不把旧操作转成一份新配置。 */
function originalConfiguration(value: OriginalOperation): CoreAiCollaborationConfiguration {
  const policy = readAiCollaborationPolicySnapshot({ templateId: value.templateId, templateVersion: value.templateVersion,
    policySnapshot: JSON.parse(JSON.stringify(value.configuration)), policyHash: value.configurationHash });
  if (policy.contractVersion !== 'ai-collaboration-policy-v2' || !policy.assignees) throw unavailable();
  if (requestFingerprint(value.reference) !== requestFingerprint(policy.reference)) throw conflict();
  return CoreAiCollaborationConfigurationSchema.parse({ operationId: value.operationId, reference: policy.reference,
    revision: value.revision, enabled: value.enabled, expiresAt: value.expiresAt, assignees: policy.assignees, limits: publicLimits(policy) });
}

/** 重放比较原命令可编辑部分；不以今天的路由重建旧政策，也不补造一次保存。 */
function replayConfiguration(command: ChangeCoreAiCollaborationConfiguration, receipt: OriginalOperation) {
  const original = originalConfiguration(receipt);
  if (requestFingerprint(command.reference) !== requestFingerprint(original.reference)
    || command.operationId !== original.operationId || command.expectedRevision + 1 !== original.revision
    || (command.action === 'disable' ? receipt.action !== 'disable' || original.enabled
      : receipt.action !== 'save' || command.enabled !== original.enabled
        || new Date(command.expiresAt).getTime() !== new Date(original.expiresAt).getTime()
        || requestFingerprint(command.assignees) !== requestFingerprint(original.assignees)
        || requestFingerprint(command.limits) !== requestFingerprint(original.limits))) throw conflict();
  return original;
}
