/** 显式选装的公共协作装配。目录、配置和运行任务共用原数据库及 Native 权威，
 * 宿主不声明角色、不提供模型外发、不增加业务写口；普通入口不导入本模块。 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { coreAiCollaborationSkill, listCoreAiCollaborationTemplates } from '@rental-os/core-contracts';
import type { CoreAiCollaborationReference, CoreAiContribution } from '@rental-os/core-contracts/ai';
import type { CoreDeployedCatalogue } from '@rental-os/core-host';
import type { composePlatformCoreAiConfiguration } from '@rental-os/platform-core-host';
import type { PlatformPrincipalAuthority } from '@rental-os/platform-server';
import { AI_CONTRACT_DRAFT_VERSION, type AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { createInstalledAiCollaborationConfigurationAuthority } from '@rental-os/ai-native-server/collaboration-configuration';
import { bindAiCollaborationTemplate } from '@rental-os/ai-native-server/collaboration-plan';
import { readCollaborationTextRouteOn } from '@rental-os/ai-native-server/collaboration-settings';
import { createTenantConfigurationTransactions, type TenantConfigurationContext } from '@rental-os/ai-native-server/tenant-configuration-transactions';
import { createCapabilityExecutionCoordinator } from '@rental-os/ai-native-server/runtime/capability-execution-channel';
import { AiTaskRepositoryError } from '@rental-os/ai-native-server/task-errors';
import { TICKETS_READ_INPUTS, TICKETS_READ_TOOLS, readTicketsCapability, type TicketsReadAction,
  type TicketsAiReadRequests, type TicketsTransactionHost } from '@rental-os/example-tickets-core/ai';
import { TICKETS_READ_COLLABORATION } from '@rental-os/example-tickets-core/ai-http';

type Tx = Prisma.TransactionClient;
type MemberContext = Extract<AiExecutionContext, { actor: { kind: 'user' } }> & {
  audience: 'operator'; scope: { kind: 'tenant'; tenantId: string };
};
type Configuration = ReturnType<typeof composePlatformCoreAiConfiguration<Tx>>;
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');

export function createTicketsAiCollaborationHost(input: { database: PrismaClient; catalogue: CoreDeployedCatalogue;
  contribution: CoreAiContribution; tickets: TicketsTransactionHost; principals: Pick<PlatformPrincipalAuthority<Tx>, 'current' | 'lock'>;
  configuration(): Configuration; assertDataAvailable(tx: Pick<Tx, '$queryRaw'>): Promise<void> }) {
  const { database, principals, contribution } = input;
  if (input.catalogue.registrations.get(contribution.coreId)?.ai !== contribution) throw unavailable();
  // 目录已完成整包校验；缺提供方只使相应模板不可绑定，不阻断独立技能或其他模板。
  const bindings = listCoreAiCollaborationTemplates(input.catalogue.registrations)
    .filter(item => item.status === 'available')
    .map(item => bindAiCollaborationTemplate(input.catalogue.registrations, item.reference));
  const participant = createTenantConfigurationTransactions<Tx>({ principalAuthority: principals,
    requiredPermission: 'system:params:manage', assertDataAvailable: input.assertDataAvailable });
  const context = (): TenantConfigurationContext => {
    const actor = principals.current();
    if (actor.audience !== 'operator') throw denied();
    return { tenantId: actor.tenantId, actorId: actor.subjectId };
  };
  const authorize = async (subject: Readonly<TenantConfigurationContext>) => {
    if (hash(context()) !== hash(subject)) throw denied();
    await database.$transaction(async tx => { const lease = await participant.begin(tx, subject);
      try { await lease.revalidate(); } finally { lease.close(); } });
    if (hash(context()) !== hash(subject)) throw denied();
  };
  const withMember = <Result,>(coreId: string, work: (tx: Tx, authority: { principalOn(tx: Tx): Promise<MemberContext> }) => Promise<Result>) => {
    if (coreId !== contribution.coreId) throw unavailable();
    const actor = principals.current();
    if (actor.audience !== 'operator') throw denied();
    return database.$transaction(async tx => {
      const lease = await principals.lock(tx, actor, actor.tenantId);
      const principalOn = async (native: Tx): Promise<MemberContext> => {
        if (native !== tx || hash(principals.current()) !== hash(actor)) throw denied();
        await input.assertDataAvailable(tx);
        const user = await lease.revalidate();
        if (user.id !== actor.subjectId || user.tenantId !== actor.tenantId || user.isSaasAdmin || !user.isActive || user.mustChangePassword) throw denied();
        return { contractVersion: AI_CONTRACT_DRAFT_VERSION, requestId: 'tickets-member-read', authorizedAt: new Date().toISOString(),
          audience: 'operator', actor: { kind: 'user', userId: user.id }, scope: { kind: 'tenant', tenantId: user.tenantId },
          access: { permissions: [...user.permissions], dataScope: user.dataScope, locationScope: { mode: 'selected', locationIds: [] },
            ...(user.organizationId ? { organizationId: user.organizationId } : {}) } };
      };
      const before = await principalOn(tx), identity = (value: MemberContext) => hash({ actor: value.actor, scope: value.scope, audience: value.audience, access: value.access });
      const result = await work(tx, { principalOn });
      if (identity(await principalOn(tx)) !== identity(before)) throw denied();
      return result;
    }, { isolationLevel: 'ReadCommitted', timeout: 30_000 });
  };
  const configuration = createInstalledAiCollaborationConfigurationAuthority({ bindings, context, settings: {
    db: database, participant, authorize,
    async assertConfiguration(tx, subject, policy) {
      if (hash(subject) !== hash(context()) || policy.reference.coreId !== contribution.coreId) throw denied();
      const assignees = policy.assignees;
      if (!assignees) throw denied();
      const users = assignees.users.length ? await tx.user.findMany({ where: { tenantId: subject.tenantId, id: { in: assignees.users },
        isActive: true, isSaasAdmin: false }, select: { id: true } }) : [];
      const roles = assignees.roles.length ? await tx.role.findMany({ where: { tenantId: subject.tenantId, id: { in: assignees.roles },
        isActive: true }, select: { id: true } }) : [];
      const sameIds = (rows: { id: string }[], ids: readonly string[]) => rows.length === ids.length
        && new Set(rows.map(row => row.id)).size === ids.length && rows.every(row => ids.includes(row.id));
      if (!sameIds(users, assignees.users) || !sameIds(roles, assignees.roles)) throw denied();
      // 原 settings 要求有已核准的文本路线；这里只核其依据，不调用 Gateway，也不签发外发许可。
      const route = await readCollaborationTextRouteOn(tx, subject.tenantId);
      if (!route || Object.values(policy.roles).some(role => role.routeRef !== route.routeRef || role.routeRevision !== route.routeRevision)) throw unavailable();
    } }, members: { withRead: withMember, async readCollaborationRoleRestrictions(tx, reference, nodeId) {
      const selected = await input.configuration().readCollaborationRoleRestrictions(tx, reference, nodeId);
      // 原技能解析附带“未授执行权”元数据；settings 的限制合同只接限制字段。
      const { executionGranted, ...limits } = selected.limits;
      if (executionGranted !== false) throw unavailable();
      return { ...selected, limits };
    } } });
  const reads: TicketsAiReadRequests = { async consume(action, value, signal) {
    if (!Object.hasOwn(TICKETS_READ_TOOLS, action) || signal?.aborted) throw denied();
    const tool = TICKETS_READ_TOOLS[action], command = TICKETS_READ_INPUTS[action].parse(value);
    const preset = contribution.presets.find(preset => preset.id === tool.presetId);
    if (!preset || preset.modelPolicies.length || preset.capabilities.length !== 1) throw unavailable();
    return withMember(contribution.coreId, async (tx, authority) => {
      const reference = { coreId: contribution.coreId, presetId: preset.id, templateVersion: preset.version };
      const { templateDigest } = coreAiCollaborationSkill(contribution, reference).preset;
      const selected = () => input.configuration().readMemberRestrictions(tx, reference);
      const channel = createCapabilityExecutionCoordinator<Tx>({
        // 通道只持可冻结的运行描述；Core 的 Zod 输入/输出合同仍由原读取器使用。
        registeredCapabilities: contribution.capabilities.map(({ id, version, tool, effectLevel, permissions, scopeKinds,
          projectionPolicy, preconditions, approvalPolicy }) => ({ coreId: contribution.coreId, id, version, tool, effectLevel,
          permissions, scopeKinds, projectionPolicy, preconditions, approvalPolicy })),
        preset: { ...reference, templateDigest, permissions: preset.permissions, capabilities: preset.capabilities, requireApprovalFor: preset.requireApprovalFor },
        async readCurrentTenantConfig() { const selection = await selected(), row = selection.configuration;
          return { ...row, tenantId: context().tenantId, coreId: reference.coreId, allowedCapabilities: selection.capabilities.map(({ id, version }) => ({ id, version })) }; },
        async readCurrentPrincipal() { const current = await authority.principalOn(tx);
          if (current.actor.kind !== 'user' || current.scope.kind !== 'tenant') throw denied();
          const member = await principals.lock(tx, principals.current(), current.scope.tenantId);
          const user = await member.revalidate();
          return { tenantId: current.scope.tenantId, userId: current.actor.userId, executionIdentity: { audience: current.audience, actor: current.actor },
            roleIds: user.roleIds, effectivePermissions: [...current.access.permissions], businessScope: { kind: 'tenant' as const } }; },
        async readHostReadiness() { await input.assertDataAvailable(tx);
          return { assembledCapabilities: preset.capabilities, runtimeReady: true, dataReady: true,
            // 此 Core 明确没有模型策略或调用器，所需模型集合为空；不是假造供应商就绪。
            modelReady: preset.modelPolicies.length === 0 }; },
      });
      const observed = await channel.executeFastPath({ capability: { id: tool.id, version: tool.version }, input: command, signal },
        () => input.tickets.withTransaction(tx, service => readTicketsCapability(service, principals.current(), action, command)));
      // 配置/身份检查可能等待；交付前再按原对象核一次，变化不泄露旧正文，也不重发任何写入。
      const after = await input.tickets.withTransaction(tx, service => readTicketsCapability(service, principals.current(), action, command));
      if (hash(observed.output) !== hash(after)) throw unavailable();
      await selected();
      return observed.output;
    });
  } };
  const binding = bindings.find(binding => binding.reference.coreId === contribution.coreId
    && binding.reference.id === TICKETS_READ_COLLABORATION.id && binding.reference.version === TICKETS_READ_COLLABORATION.version);
  return { configuration, reads, readCollaboration: binding ? { binding,
    async readCollaborationRoleRestrictions(tx: Tx, reference: CoreAiCollaborationReference, nodeId: string) {
      const selected = await input.configuration().readCollaborationRoleRestrictions(tx, reference, nodeId);
      const { executionGranted, ...limits } = selected.limits;
      if (executionGranted !== false) throw unavailable();
      return { ...selected, limits };
    } } : undefined };
}
