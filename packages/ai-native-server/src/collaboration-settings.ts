/** Tenant settings reuse the original configuration principal/Native lease.
 * This application has no worker identity and no Core execution authority. */
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { CoreAiCollaborationReferenceSchema, CoreAiTenantRestrictionsSchema,
  type CoreAiCollaborationReference, type CoreAiTenantRestrictions } from '@rental-os/core-contracts/ai';
import { aiCollaborationTemplateIdentity, installedAiCollaboration, type AiCollaborationBinding } from './collaboration-plan';
import { parseAiCollaborationPolicy, parseInstalledAiCollaborationPolicy, readAiCollaborationPolicySnapshot, isAiCollaborationAssignee,
  type AiCollaborationPolicyConfiguration, type AiInstalledCollaborationPolicy } from './collaboration-policy';
import { beginTenantConfigurationTransaction, type TenantConfigurationContext,
  type TenantConfigurationTransactionParticipant } from './tenant-configuration-transactions';
import { AiTaskRepositoryError } from './task-errors';
import { AiCollaborationCommitUnknown } from './collaboration-persistence';
import { ProviderCapabilityReader } from '@rental-os/platform-server/ai-gateway';
import { readStoredTenantModelConfiguration } from './runtime/tenant-model-config.repository';
import { tenantModelMode, tenantModelServiceEnabled } from './runtime/model-config-compatibility';
import { parseAiProviderProfileRecord } from './runtime/provider-profile.repository';
import { aiPersistenceScopeColumns } from './runtime/persistence-scope';
import { listCapabilityEvidence } from './configuration/provider-capability-evidence';
import { PrismaTextCapabilityEvidenceReader } from './configuration/text-capability-evidence.reader';
import type { PublicAccountTaskAuthority } from './public-tenant-task-authority';

type Tx = Prisma.TransactionClient;
const save = z.object({ expectedRevision: z.number().int().min(0).max(4294967293), enabled: z.boolean(),
  operationId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$(?![\s\S])/u).optional(),
  expiresAt: z.date(), configuration: z.unknown() }).strict();
const operation = save.pick({ operationId: true }).required();
const disable = z.object({ expectedRevision: z.number().int().min(1).max(4294967293),
  operationId: save.shape.operationId }).strict();
const conflict = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
const invalid = () => new AiTaskRepositoryError('AI_INVALID_INPUT');

/** Read only the tenant's registered default route and current text verification.
 * The Gateway resolves the route again before each actual model call. */
export async function readCollaborationTextRouteOn(tx: Tx, tenantId: string) {
  if ('$transaction' in tx) throw invalid();
  const selected = await readStoredTenantModelConfiguration(tx, tenantId);
  if (!selected || tenantModelMode(selected) !== 'tenant_managed' || !tenantModelServiceEnabled(selected)
    || !selected.settings?.enabled || !selected.credentialsEncrypted) return null;
  const scope = await tx.aiScope.findFirst({ where: aiPersistenceScopeColumns({ kind: 'tenant', tenantId }), select: { id: true } });
  if (!scope) return null;
  const row = await tx.aiProviderProfile.findFirst({ where: { scopeId: scope.id, scopeKind: 'TENANT',
    profileKey: 'default', role: 'DEFAULT', serviceMode: 'tenant_managed', configRevision: selected.revision,
    model: selected.settings.model, protocol: selected.settings.protocol, enabled: true, disabledAt: null } });
  if (!row) return null;
  const profile = parseAiProviderProfileRecord(row);
  if (!profile.allowedCapabilities.includes('text')) return null;
  const reader = new ProviderCapabilityReader({ list: value => listCapabilityEvidence(tx, value) },
    { liveEvidenceVerifier: new PrismaTextCapabilityEvidenceReader(tx) });
  if (!(await reader.preflight(profile, ['text'])).allowed) return null;
  return { routeRef: profile.id, routeRevision: profile.configRevision, model: profile.model };
}

type SettingsInput<Policy> = {
  db: PrismaClient;
  participant: TenantConfigurationTransactionParticipant<Tx>;
  /** Request-bound current read/manage permission, checked before and after. */
  authorize(context: Readonly<TenantConfigurationContext>, operation: 'read' | 'write'): Promise<void>;
  /** Original member/role references, route, capability and tool registry checks. Missing registries
   * cannot be replaced by an enabled=true setting. No network probes here. */
  assertConfiguration(tx: Tx, context: Readonly<TenantConfigurationContext>, configuration: Policy): Promise<void>;
  clock?: () => Date;
};

export function createPublicAiCollaborationSettings(input: SettingsInput<AiCollaborationPolicyConfiguration>) {
  return settings(input, parseAiCollaborationPolicy);
}

/** 每个已选模板各有原配置修订，管理请求不能指定或替换服务端的装配。 */
export function createInstalledAiCollaborationSettings(input: SettingsInput<AiInstalledCollaborationPolicy> & {
  binding: AiCollaborationBinding;
}) {
  const { binding } = input;
  if (!binding) throw unavailable();
  return settings(input, value => parseInstalledAiCollaborationPolicy(value, binding), binding);
}

type SettingsAccess = Pick<SettingsInput<never>, 'db' | 'participant' | 'authorize'>;
type OperationOwner = { scopeId: string; scopeKind: 'TENANT'; targetId: string; actorId: string; workspaceId: null; tenantId: string };
const receipt = z.object({ contractVersion: z.literal('ai-collaboration-settings-operation-1'),
  operationId: operation.shape.operationId, action: z.enum(['save', 'disable']), templateId: z.string().min(1).max(128),
  templateVersion: z.number().int().positive(), reference: CoreAiCollaborationReferenceSchema.optional(),
  revision: z.number().int().positive(), enabled: z.boolean(), expiresAt: z.string().datetime(),
  configuration: z.unknown(), configurationHash: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
type SettingsReceipt = z.infer<typeof receipt>;
type OperationRow = Prisma.AiModelConfigurationOperationGetPayload<{}>;
// This existing scope-owned receipt table also serves model and budget settings.
// The namespace cannot collide with a 36-character model profile identifier.
const operationTarget = (tenantId: string, reference?: CoreAiCollaborationReference) => {
  const target = 'ai-native:collaboration-settings:' + (reference ? requestFingerprint(reference) : 'legacy-first-period');
  // Tenant-model receipts use the exact tenant ID as target, which may be long
  // and need not be a UUID. Preserve it and avoid that one real target exactly.
  return target === tenantId ? target + ':policy' : target;
};
const operationWhere = (owner: OperationOwner, operationId: string) => ({ scopeId_scopeKind_targetId_operationKey: {
  scopeId: owner.scopeId, scopeKind: owner.scopeKind, targetId: owner.targetId, operationKey: operationId } });
const operationOwner = (scopeId: string, context: Readonly<TenantConfigurationContext>, reference?: CoreAiCollaborationReference): OperationOwner => ({
  scopeId, scopeKind: 'TENANT', targetId: operationTarget(context.tenantId, reference), actorId: context.actorId,
  tenantId: context.tenantId, workspaceId: null });
function settingsCommandHash(owner: OperationOwner, action: SettingsReceipt['action'], operationId: string,
  expectedRevision: number, value?: Pick<SettingsReceipt, 'enabled' | 'expiresAt' | 'configuration'>) {
  return requestFingerprint({ contractVersion: 'ai-collaboration-settings-command-1', owner, action, operationId, expectedRevision,
    ...(action === 'save' && value ? { enabled: value.enabled, expiresAt: value.expiresAt, configuration: value.configuration } : {}) });
}
function checkedOperation(row: OperationRow, owner: OperationOwner, operationId: string, commandHash?: string) {
  const parsed = receipt.safeParse(row.result);
  if (!parsed.success || row.scopeId !== owner.scopeId || row.scopeKind !== owner.scopeKind || row.targetId !== owner.targetId
    || row.actorId !== owner.actorId || row.workspaceId !== null || row.operationKey !== operationId
    || !(row.recordedAt instanceof Date) || !Number.isFinite(row.recordedAt.getTime())) throw conflict();
  const saved = parsed.data;
  if (saved.operationId !== operationId || saved.revision !== row.resultRevision || row.expectedRevision < 0
    || row.resultRevision !== row.expectedRevision + 1 || operationTarget(owner.tenantId, saved.reference) !== owner.targetId
    || row.resultHash !== requestFingerprint(saved) || saved.configurationHash !== requestFingerprint(saved.configuration)
    || row.commandHash !== settingsCommandHash(owner, saved.action, operationId, row.expectedRevision, saved)
    || commandHash !== undefined && commandHash !== row.commandHash) throw conflict();
  const frozen = readAiCollaborationPolicySnapshot({ templateId: saved.templateId, templateVersion: saved.templateVersion,
    policySnapshot: saved.configuration as Prisma.JsonValue, policyHash: saved.configurationHash });
  if (('reference' in frozen ? requestFingerprint(frozen.reference) : undefined)
    !== (saved.reference ? requestFingerprint(saved.reference) : undefined)) throw conflict();
  return saved;
}
async function originalOperation(tx: Tx, owner: OperationOwner, operationId: string, commandHash?: string) {
  if (!tx.aiModelConfigurationOperation?.findUnique) throw unavailable();
  const row = structuredClone(await tx.aiModelConfigurationOperation.findUnique({ where: operationWhere(owner, operationId) }));
  // Original receipt rights are narrower than current configuration management.
  if (!row || row.actorId !== owner.actorId || row.workspaceId !== owner.workspaceId) {
    if (row && commandHash !== undefined) throw conflict();
    return null;
  }
  return checkedOperation(row, owner, operationId, commandHash);
}
async function appendOperation(tx: Tx, owner: OperationOwner, expectedRevision: number, commandHash: string, value: SettingsReceipt) {
  if (!tx.aiModelConfigurationOperation?.create) throw unavailable();
  const result = receipt.parse(value);
  const { tenantId: _tenant, ...stored } = owner;
  await tx.aiModelConfigurationOperation.create({ data: { ...stored, operationKey: result.operationId, expectedRevision,
    resultRevision: result.revision, commandHash, result: JSON.parse(JSON.stringify(result)), resultHash: requestFingerprint(result) } });
}

async function configurationTransaction<T>(input: SettingsAccess, context: TenantConfigurationContext, writes: boolean,
  work: (tx: Tx, scopeId: string, context: Readonly<TenantConfigurationContext>) => Promise<T>, verifyInstalled?: () => void) {
  if (typeof input.db?.$transaction !== 'function' || typeof input.participant?.begin !== 'function'
    || typeof input.authorize !== 'function') throw unavailable();
  const selected = Object.freeze({ ...context });
  if (!selected.tenantId || !selected.actorId || selected.workspaceId !== undefined) throw invalid();
  let completed = false;
  await input.authorize(selected, writes ? 'write' : 'read');
  try {
    const result = await input.db.$transaction(async tx => {
      const lease = await beginTenantConfigurationTransaction(tx, selected, input.participant);
      try {
        const scope = await tx.aiScope.findFirst({ where: aiPersistenceScopeColumns({ kind: 'tenant', tenantId: selected.tenantId }) });
        if (!scope || scope.tenantId !== selected.tenantId || scope.kind !== 'TENANT' || scope.workspaceId !== null) throw unavailable();
        await tx.$queryRaw`SELECT "id" FROM "ai_scopes" WHERE "id" = ${scope.id} FOR UPDATE`;
        const result = await work(tx, scope.id, selected);
        await lease.revalidate();
        verifyInstalled?.();
        completed = true;
        return result;
      } finally { lease.close(); }
    }, { isolationLevel: 'Serializable', maxWait: 2500, timeout: 5000 });
    await input.authorize(selected, writes ? 'write' : 'read');
    return result;
  } catch (error) {
    if (writes && (completed || !(error instanceof AiTaskRepositoryError))) throw new AiCollaborationCommitUnknown();
    throw error;
  }
}

/** A full reference only locates an original receipt. It cannot bind a template
 * for execution. This read remains usable after a provider upgrade or removal. */
export function readInstalledAiCollaborationSettingsOperation(input: SettingsAccess, context: TenantConfigurationContext, value: unknown) {
  const query = operation.extend({ reference: CoreAiCollaborationReferenceSchema }).strict().safeParse(value);
  if (!query.success) throw invalid();
  const { operationId, reference } = query.data;
  return configurationTransaction(input, context, false, async (tx, scopeId, selected) => {
    const result = await originalOperation(tx, operationOwner(scopeId, selected, reference), operationId);
    return { operationId, state: result ? 'recorded' as const : 'unknown' as const, result, automaticRetry: false as const };
  });
}

/** Server-side member observation, without configuration-management rights or
 * a Task. The caller still intersects each node's original preset/business
 * restrictions in this Native; this result is never an execution permit. */
export type AiCollaborationRoleRestrictions = { reference: CoreAiCollaborationReference; nodeId: string; role: CoreAiCollaborationReference;
  configuration: { revision: number; templateDigest: string }; limits: CoreAiTenantRestrictions;
  subject: { tenantId: string; subjectId: string; activeRoleIds: readonly string[] } };
export async function readInstalledAiCollaborationForMemberOn(tx: Tx, input: { binding: AiCollaborationBinding;
  authority: Pick<PublicAccountTaskAuthority, 'principalOn'>;
  readCollaborationRoleRestrictions(tx: Tx, reference: CoreAiCollaborationReference, nodeId: string): Promise<AiCollaborationRoleRestrictions>;
  clock?: () => Date }) {
  if (!tx || '$transaction' in tx || typeof input.authority?.principalOn !== 'function'
    || typeof input.readCollaborationRoleRestrictions !== 'function') throw unavailable();
  const { binding, authority } = input, template = aiCollaborationTemplateIdentity(binding);
  const context = await authority.principalOn(tx);
  if (context.audience !== 'operator' || context.actor.kind !== 'user' || context.scope.kind !== 'tenant') throw unavailable();
  const scope = await tx.aiScope.findFirst({ where: aiPersistenceScopeColumns(context.scope) });
  if (!scope || scope.kind !== 'TENANT' || scope.tenantId !== context.scope.tenantId || scope.workspaceId !== null) return null;
  // Settings writers hold this same scope row. Keep the assignment and policy
  // revision stable throughout the member's original read transaction.
  await tx.$queryRaw`SELECT "id" FROM "ai_scopes" WHERE "id" = ${scope.id} FOR SHARE`;
  const row = await tx.aiCollaborationPolicy.findUnique({ where: { scopeId_templateId_templateVersion: {
    scopeId: scope.id, templateId: template.id, templateVersion: template.version } } });
  if (!row || !row.enabled || row.expiresAt <= (input.clock ?? (() => new Date()))()) return null;
  if (row.scopeId !== scope.id || row.scopeKind !== 'TENANT' || row.templateId !== template.id
    || row.templateVersion !== template.version || row.configurationHash !== requestFingerprint(row.configuration)) throw unavailable();
  const policy = parseInstalledAiCollaborationPolicy(row.configuration, binding);
  if (!policy.assignees) return null;
  const installed = installedAiCollaboration(binding);
  const nodes = new Map<string, { nodeId: string; role: CoreAiCollaborationReference;
    preset: (typeof installed.nodes)[number]['role']['preset']; configurationRevision: number; restrictions: CoreAiTenantRestrictions }>();
  for (const node of installed.nodes) {
    if (!policy.roles[node.id]?.enabled) continue;
    let source: AiCollaborationRoleRestrictions;
    try {
      const observed = await input.readCollaborationRoleRestrictions(tx, installed.reference, node.id);
      // The original role selection also contains executable Zod schemas. Only
      // snapshot the evidence this reader consumes; never clone that selection.
      source = structuredClone({ reference: observed.reference, nodeId: observed.nodeId, role: observed.role,
        configuration: { revision: observed.configuration.revision, templateDigest: observed.configuration.templateDigest },
        limits: observed.limits, subject: observed.subject });
    }
    catch (error) {
      if (error instanceof AiTaskRepositoryError && error.code === 'AI_ACCESS_DENIED'
        || error && typeof error === 'object' && 'getStatus' in error
          && typeof error.getStatus === 'function' && error.getStatus() === 403) continue;
      throw error;
    }
    if (!source.subject || source.subject.tenantId !== context.scope.tenantId || source.subject.subjectId !== context.actor.userId
      || !Array.isArray(source.subject.activeRoleIds) || source.subject.activeRoleIds.some(roleId => typeof roleId !== 'string')
      || !source.configuration || source.nodeId !== node.id || requestFingerprint(source.reference) !== requestFingerprint(installed.reference)
      || requestFingerprint(source.role) !== requestFingerprint(node.reference) || !Number.isSafeInteger(source.configuration.revision)
      || source.configuration.revision < 1 || source.configuration.templateDigest !== node.role.preset.templateDigest) throw unavailable();
    if (!isAiCollaborationAssignee(policy.assignees, { id: context.actor.userId, roleIds: source.subject.activeRoleIds })) return null;
    nodes.set(node.id, { nodeId: node.id, role: structuredClone(node.reference), preset: structuredClone(node.role.preset),
      configurationRevision: source.configuration.revision, restrictions: CoreAiTenantRestrictionsSchema.parse(source.limits) });
  }
  // The original template permits its coordinator to summarize without an
  // optional specialist. Required specialists still need their own grant.
  if (installed.template.nodes.some(node => node.required && !nodes.has(node.id)) || !nodes.has(installed.template.coordinator)) return null;
  const verified = await authority.principalOn(tx);
  if (verified.scope.kind !== 'tenant' || verified.actor.kind !== 'user' || verified.audience !== 'operator'
    || verified.scope.tenantId !== context.scope.tenantId || verified.actor.userId !== context.actor.userId) throw unavailable();
  installedAiCollaboration(binding);
  const current = await tx.aiCollaborationPolicy.findUnique({ where: { scopeId_templateId_templateVersion: {
    scopeId: scope.id, templateId: template.id, templateVersion: template.version } } });
  if (!current || !current.enabled || current.revision !== row.revision || current.configurationHash !== row.configurationHash
    || current.expiresAt.getTime() !== row.expiresAt.getTime() || current.expiresAt <= (input.clock ?? (() => new Date()))()) return null;
  const { defaultMode, maxConcurrent, maxTenantConcurrent, supplementsPerRole, maxQueueMs, maxWallMs, maxLeaseMs, maxReadRetries, resources, model } = policy;
  const roles = Object.fromEntries([...nodes.keys()].map(nodeId => {
    const { routeRef: _route, routeRevision: _revision, ...limits } = policy.roles[nodeId]; return [nodeId, limits];
  }));
  return { reference: structuredClone(installed.reference), configurationRevision: row.revision, expiresAt: new Date(row.expiresAt),
    limits: { defaultMode, maxConcurrent, maxTenantConcurrent, supplementsPerRole, maxQueueMs, maxWallMs, maxLeaseMs, maxReadRetries, resources, model, roles },
    nodes: [...nodes.values()], executionGranted: false as const };
}

function settings<Policy>(input: SettingsInput<Policy>, parse: (value: unknown) => Policy, binding?: AiCollaborationBinding) {
  const template = aiCollaborationTemplateIdentity(binding);
  const reference = binding && structuredClone(binding.reference);
  if (typeof input.db?.$transaction !== 'function' || typeof input.participant?.begin !== 'function'
    || typeof input.authorize !== 'function' || typeof input.assertConfiguration !== 'function') throw unavailable();
  const clock = input.clock ?? (() => new Date());
  async function transaction<T>(context: TenantConfigurationContext, writes: boolean,
    work: (tx: Tx, scopeId: string, context: Readonly<TenantConfigurationContext>) => Promise<T>,
    requireInstalled = false) {
    return configurationTransaction(input, context, writes, work,
      requireInstalled && binding ? () => { installedAiCollaboration(binding); } : undefined);
  }
  const where = (scopeId: string) => ({ scopeId_templateId_templateVersion: {
    scopeId, templateId: template.id, templateVersion: template.version
  } });
  return Object.freeze({
    readOperation(context: TenantConfigurationContext, value: unknown) {
      const query = operation.strict().safeParse(value);
      if (!query.success) throw invalid();
      const { operationId } = query.data;
      return transaction(context, false, async (tx, scopeId, selected) => {
        const result = await originalOperation(tx, operationOwner(scopeId, selected, reference), operationId);
        return { operationId, state: result ? 'recorded' as const : 'unknown' as const, result, automaticRetry: false as const };
      });
    },
    /** Management counts use the same current tenant lease as policy reads.
     * A specialist is never counted as a second goal. No task bodies or identifiers leave this transaction. */
    operations(context: TenantConfigurationContext) {
      return transaction(context, false, async (tx, scopeId, selected) => {
        const tasks = { scopeId, scopeKind: 'TENANT', sceneCode: template.id, sceneVersion: String(template.version),
          audience: 'OPERATOR', ownerKind: 'USER' } as const;
        const root = { scopeId, templateId: template.id, templateVersion: template.version };
        const groups = await tx.aiTask.groupBy({ by: ['status'], where: {
          ...tasks, rootCollaborations: { some: root } }, _count: true });
        const statuses = new Map(groups.map(group => [group.status, group._count]));
        const specialists = await tx.aiTask.count({ where: { ...tasks, status: 'FAILED',
          collaborationDispatches: { some: { scopeId, collaboration: root, nodeId: { not: 'coordinator:1' } } } } });
        // Count original reservations and resource entries separately. Neither count measures money, tokens or calls.
        const reservations = { scopeId, scopeKind: 'TENANT', tenantId: selected.tenantId,
          workspaceId: null, sceneCode: template.id } as const;
        const gatewayHeld = await tx.aiBudgetReservation.count({ where: { ...reservations, status: 'reserved' } });
        const gatewayPending = await tx.aiBudgetReservation.count({ where: { ...reservations,
          status: { notIn: ['reserved', 'released', 'settled'] } } });
        const charges = await tx.aiTaskExecutionCharge.groupBy({ by: ['status'], where: {
          scopeId, status: { in: ['RESERVED', 'UNKNOWN'] }, run: { task: tasks } }, _count: true });
        const count = (status: (typeof groups)[number]['status']) => statuses.get(status) ?? 0;
        return { checkedAt: clock().toISOString(), total: groups.reduce((sum, group) => sum + group._count, 0),
          queued: count('QUEUED'), running: count('RUNNING'), awaitingInput: count('WAITING_INPUT'),
          awaitingConfirmation: count('WAITING_CONFIRMATION'), awaitingExternal: count('WAITING_EXTERNAL'),
          stopping: count('CANCEL_REQUESTED'), cancelled: count('CANCELLED'), succeeded: count('SUCCEEDED'),
          partial: count('PARTIALLY_SUCCEEDED'), failed: count('FAILED'), failedSpecialists: specialists,
          gatewayHeld, gatewayPending, resourceHeld: charges.find(row => row.status === 'RESERVED')?._count ?? 0,
          resourcePending: charges.find(row => row.status === 'UNKNOWN')?._count ?? 0 };
      });
    },
    read(context: TenantConfigurationContext, options?: { includeTextRoute: true }) {
      const includeTextRoute = options?.includeTextRoute === true;
      return transaction(context, false, async (tx, scopeId, selected) => {
        const route = includeTextRoute ? { route: await readCollaborationTextRouteOn(tx, selected.tenantId) } : {};
        const row = await tx.aiCollaborationPolicy.findUnique({ where: where(scopeId) });
        if (!row) return { ...route, configured: false as const, enabled: false as const, revision: 0 };
        if (row.scopeId !== scopeId || row.scopeKind !== 'TENANT' || row.templateId !== template.id
          || row.templateVersion !== template.version || row.configurationHash !== requestFingerprint(row.configuration)) throw unavailable();
        let operationId: string | undefined;
        if (tx.aiModelConfigurationOperation?.findUnique) {
          const owner = operationOwner(scopeId, selected, reference);
          const original = await tx.aiModelConfigurationOperation.findUnique({ where: { scopeId_scopeKind_targetId_resultRevision: {
            scopeId, scopeKind: 'TENANT', targetId: owner.targetId, resultRevision: row.revision } } });
          if (original) {
            // Current configuration readers may observe its last key. Only the
            // original author can use readOperation to receive a past result.
            const saved = checkedOperation(structuredClone(original), { ...owner, actorId: original.actorId }, original.operationKey);
            if (saved.revision !== row.revision || saved.configurationHash !== row.configurationHash || saved.enabled !== row.enabled
              || saved.expiresAt !== row.expiresAt.toISOString()) throw unavailable();
            operationId = saved.operationId;
          }
        }
        return { ...route, configured: true as const, enabled: row.enabled, revision: row.revision, ...(operationId ? { operationId } : {}),
          expiresAt: row.expiresAt, configuration: parse(row.configuration) };
      });
    },
    save(context: TenantConfigurationContext, value: unknown) {
      const parsed = save.safeParse(value);
      if (!parsed.success) throw invalid();
      const command = structuredClone(parsed.data), configuration = parse(command.configuration);
      if (binding && (!command.operationId || !parseInstalledAiCollaborationPolicy(configuration, binding, { requireAssignees: true }).assignees)) throw invalid();
      const configurationHash = requestFingerprint(configuration);
      return transaction(context, true, async (tx, scopeId, selected) => {
        const owner = operationOwner(scopeId, selected, reference);
        const commandHash = command.operationId && settingsCommandHash(owner, 'save', command.operationId, command.expectedRevision, {
          enabled: command.enabled, expiresAt: command.expiresAt.toISOString(), configuration });
        if (command.operationId && commandHash) {
          const result = await originalOperation(tx, owner, command.operationId, commandHash);
          if (result) return { revision: result.revision, replayed: true, operationId: command.operationId, result };
        }
        if (command.expiresAt <= clock()) throw invalid();
        const previous = await tx.aiCollaborationPolicy.findUnique({ where: where(scopeId) });
        if (!command.operationId && previous?.revision === command.expectedRevision + 1 && previous.configurationHash === configurationHash
          && previous.enabled === command.enabled && previous.expiresAt.getTime() === command.expiresAt.getTime())
          return { revision: previous.revision, replayed: true };
        if ((previous?.revision ?? 0) !== command.expectedRevision) throw conflict();
        await input.assertConfiguration(tx, selected, structuredClone(configuration));
        if (command.expiresAt <= clock()) throw invalid();
        const data = { enabled: command.enabled, expiresAt: command.expiresAt,
          configuration: JSON.parse(JSON.stringify(configuration)) as Prisma.InputJsonValue, configurationHash,
          revision: command.expectedRevision + 1 };
        if (previous) {
          const changed = await tx.aiCollaborationPolicy.updateMany({ where: { scopeId, templateId: template.id,
            templateVersion: template.version, revision: command.expectedRevision }, data });
          if (changed.count !== 1) throw conflict();
        } else await tx.aiCollaborationPolicy.create({ data: { ...data, scopeId, scopeKind: 'TENANT',
          templateId: template.id, templateVersion: template.version } });
        if (command.operationId && commandHash) {
          const result: SettingsReceipt = { contractVersion: 'ai-collaboration-settings-operation-1', action: 'save',
            operationId: command.operationId, templateId: template.id, templateVersion: template.version, ...(reference ? { reference } : {}),
            revision: data.revision, enabled: command.enabled, expiresAt: command.expiresAt.toISOString(),
            configuration, configurationHash };
          await appendOperation(tx, owner, command.expectedRevision, commandHash, result);
          return { revision: data.revision, replayed: false, operationId: command.operationId, result: structuredClone(result) };
        }
        return { revision: data.revision, replayed: false };
      }, true);
    },
    disable(context: TenantConfigurationContext, value: unknown) {
      const parsed = disable.safeParse(value);
      if (!parsed.success) throw invalid();
      const command = parsed.data;
      if (binding && !command.operationId) throw invalid();
      return transaction(context, true, async (tx, scopeId, selected) => {
        const owner = operationOwner(scopeId, selected, reference);
        const commandHash = command.operationId && settingsCommandHash(owner, 'disable', command.operationId, command.expectedRevision);
        if (command.operationId && commandHash) {
          const result = await originalOperation(tx, owner, command.operationId, commandHash);
          if (result) return { revision: result.revision, replayed: true, operationId: command.operationId, result };
        }
        const previous = await tx.aiCollaborationPolicy.findUnique({ where: where(scopeId) });
        if (!previous) throw unavailable();
        if (!command.operationId && !previous.enabled && previous.revision === command.expectedRevision + 1)
          return { revision: previous.revision, replayed: true };
        if (previous.revision !== command.expectedRevision) throw conflict();
        if (command.operationId && previous.configurationHash !== requestFingerprint(previous.configuration)) throw unavailable();
        const changed = await tx.aiCollaborationPolicy.updateMany({ where: { scopeId, templateId: template.id,
          templateVersion: template.version, revision: previous.revision }, data: { enabled: false, revision: { increment: 1 } } });
        if (changed.count !== 1) throw conflict();
        if (command.operationId && commandHash) {
          const result: SettingsReceipt = { contractVersion: 'ai-collaboration-settings-operation-1', action: 'disable',
            operationId: command.operationId, templateId: template.id, templateVersion: template.version, ...(reference ? { reference } : {}),
            revision: previous.revision + 1, enabled: false, expiresAt: previous.expiresAt.toISOString(),
            configuration: structuredClone(previous.configuration), configurationHash: previous.configurationHash };
          // Validate the exact frozen version, without requiring today's provider.
          readAiCollaborationPolicySnapshot({ templateId: template.id, templateVersion: template.version,
            policySnapshot: previous.configuration, policyHash: previous.configurationHash });
          await appendOperation(tx, owner, command.expectedRevision, commandHash, result);
          return { revision: result.revision, replayed: false, operationId: command.operationId, result };
        }
        return { revision: previous.revision + 1, replayed: false };
      });
    }
  });
}
