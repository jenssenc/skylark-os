/** Public persisted model configuration. Reuses the original encrypted settings,
 * Profile CAS and operation receipts; the host supplies current action authority
 * and an explicit same-transaction participant. No HTTP or model dispatch starts. */
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { SecretBox } from '@rental-os/platform-server/secret-box';
import { prismaRuntime } from '@rental-os/platform-server/prisma-runtime';
import { ModelGatewayError } from '@rental-os/platform-server/ai-gateway';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { AiScopeRepository, type AiCurrentScopeAuthority } from './runtime/ai-scope.repository';
import { aiPersistenceScopeColumns } from './runtime/persistence-scope';
import { AiModelConfigurationResultUnknownError } from './runtime/model-config-compatibility';
import { TenantModelConfigService, type TenantModelConfigPorts } from './runtime/tenant-model-config.service';
import { PrismaTenantModelProfileRepository } from './configuration/tenant-model-profile.repository';
import { PrismaPlatformModelConnection, type PlatformConnectionAuthority } from './configuration/platform-model-connection';
import { createPublicTenantModelConnection } from './configuration/tenant-model-connection';
import { beginTenantConfigurationTransaction, type TenantConfigurationContext,
  type TenantConfigurationTransactionParticipant, type AiConfigurationTransactionLease } from './tenant-configuration-transactions';
import { beginPlatformAiManagementTransaction, type PlatformAiManagementTransactionParticipant } from './platform-transactions';

export type { TenantConfigurationContext, TenantConfigurationTransactionParticipant } from './tenant-configuration-transactions';
/** The host still supplies current authorization and joins the original profile transaction. */
export { TenantModelConfigService, tenantModelProtocols, tenantModelSettingsSchema,
  tenantModelCredentialReference, normalizeTenantModelBaseUrl, type TenantModelRecord,
  type TenantModelConfigPorts } from './runtime/tenant-model-config.service';
export { AiModelConfigurationResultUnknownError, AiModelConfigurationRevisionConflictError, tenantModelMode,
  tenantModelServiceEnabled } from './runtime/model-config-compatibility';
export { TenantModelConnectionResolver, createPublicTenantModelConnection } from './configuration/tenant-model-connection';
export { PrismaTenantModelProfileRepository } from './configuration/tenant-model-profile.repository';
export type { PlatformConnectionAuthority } from './configuration/platform-model-connection';
export { PrismaPlatformModelConnection, platformModelCredentialReference } from './configuration/platform-model-connection';
/** Host-side persistence ports. The authorized caller provides the original transaction and owner. */
export { PrismaTenantModelConfigRepository, checkedTenantModelRecord, readStoredTenantModelConfiguration,
  readLegacyModelConfiguration, type LegacyModelConfigurationBasis, type LegacyModelConfigurationSource }
  from './runtime/tenant-model-config.repository';
export { PrismaProviderProfileRepository, parseAiProviderProfileRecord }
  from './runtime/provider-profile.repository';
export { modelConfigurationOperationKey, validModelConfigurationOperation, readModelConfigurationOperation,
  appendModelConfigurationOperation, type ModelConfigurationOperationWrite, type ModelConfigurationOperationOwner,
  type ModelConfigurationOperationDb }
  from './runtime/model-configuration-operation';
/** Prepare deterministic probes and read existing Profile evidence. Dispatch, authorization and writes stay with the caller. */
export { TEXT_PROBE_METHOD, STREAM_PROBE_METHOD, STRUCTURED_PROBE_METHOD, TOOLS_PROBE_METHOD,
  REASONING_PROBE_METHOD, EMBEDDING_PROBE_METHOD, TEXT_PROBE_SCENE, TEXT_CAPABILITY_PROBE_TOOL, TEXT_PROBE_TTL_MS,
  hasObjectiveProbeMethod, textProbeCapability, textProbeMode, textProbeMethod, textProbeRouteScene,
  textProbeRequirements, textProbeExecutionProtocol, canExecuteTextProbe, isPlatformProbeContext,
  probeDigest, textProbeCommandSchema, probeContextSchema, probeUsageSchema, embeddingProbeUsageSchema,
  textProbeProfileIdSchema, textProbeDescriptorSchema, textProbeObservationSchema,
  textDigest, textProbeIntent, textProbePreparation, textProbeConfiguration, matchesProbeProfile, textProbeEvidenceHash,
  type TextProbeCapability, type TextProbeCommand, type TextProbeContext, type TextProbeDescriptor,
  type TextProbeObservation, type TextProbeReceipt }
  from './runtime/text-capability-probe';
export { AUDIO_PROBE_METHOD, audioCapabilityChallenge } from './runtime/audio-capability-challenge';
export { VISION_PROBE_METHOD, visionCapabilityChallenge } from './runtime/vision-capability-challenge';
export { capabilityEvidenceProfileSchema, capabilityEvidenceFields, capabilityEvidenceDetails,
  parseCapabilityEvidenceRow, listCapabilityEvidence }
  from './configuration/provider-capability-evidence';

type ScopeDatabase = Pick<PrismaClient, '$transaction' | 'aiScope'>;

/** Read-only configuration use for an authorized tenant Task. Management
 * operations cannot borrow this authority, and absent settings stay disabled. */
export function createPublicTenantInvocationConfiguration(input: {
  db: ConstructorParameters<typeof PrismaTenantModelProfileRepository>[0] & ScopeDatabase;
  authority: AiCurrentScopeAuthority;
  secrets: SecretBox;
  authorize(context: Readonly<TenantConfigurationContext>): Promise<void>;
}) {
  if (typeof input?.authority?.resolve !== 'function' || typeof input.authorize !== 'function')
    throw new ModelGatewayError('CONFIG_INVALID');
  const authorize: TenantModelConfigPorts<{ tenantId: string; actorId: string }>['authorize'] = async (caller, action) => {
    if (action !== 'invoke') throw new ModelGatewayError('FORBIDDEN');
    const current = await input.authority.resolve();
    if (current.audience !== 'operator' || current.scope.kind !== 'tenant' || current.scope.tenantId !== caller.tenantId
      || current.actor.kind !== 'user' || current.actor.userId !== caller.actorId) throw new ModelGatewayError('FORBIDDEN');
    await input.authorize(caller);
  };
  const scopes = new AiScopeRepository(input.db, input.authority);
  const repository = new PrismaTenantModelProfileRepository(input.db, authorize, async () => { throw new ModelGatewayError('FORBIDDEN'); });
  const configuration = new TenantModelConfigService({ authorize, repository }, input.secrets, true);
  return Object.freeze({ selectionForInvocation: configuration.selectionForInvocation.bind(configuration),
    tenantConnection: createPublicTenantModelConnection(configuration, scopes) });
}
async function registerScope(db: ScopeDatabase, columns: ReturnType<typeof aiPersistenceScopeColumns>,
  begin: (transaction: Prisma.TransactionClient) => Promise<AiConfigurationTransactionLease>, current: () => Promise<void>) {
  await current();
  let callbackCompleted = false;
  try {
    await db.$transaction(async transaction => {
      const lease = await begin(transaction);
      try {
        const row = await transaction.aiScope.upsert({ where: { scopeKey: columns.scopeKey },
          create: { id: randomUUID(), ...columns }, update: {},
          select: { id: true, kind: true, scopeKey: true, tenantId: true, workspaceId: true } });
        if (!row || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,35}$/u.test(row.id)
          || Object.entries(columns).some(([key, value]) => row[key as keyof typeof row] !== value))
          throw new ModelGatewayError('FORBIDDEN');
        // The required participant owns authorization while the write holds a
        // connection. Keep the request's root reads outside this transaction.
        await lease.revalidate();
        callbackCompleted = true;
      } finally { lease.close(); }
    }, { isolationLevel: prismaRuntime.TransactionIsolationLevel.Serializable, maxWait: 2500, timeout: 5000 });
    await current();
  } catch (error) {
    if (callbackCompleted) throw new AiModelConfigurationResultUnknownError();
    throw error;
  }
}

export function createPublicTenantModelConfiguration<Context extends TenantConfigurationContext>(input: {
  db: ConstructorParameters<typeof PrismaTenantModelProfileRepository>[0] & ScopeDatabase;
  authorize: TenantModelConfigPorts<Context>['authorize'];
  secrets: SecretBox;
  transactionParticipant: TenantConfigurationTransactionParticipant<Prisma.TransactionClient, Context>;
}) {
  if (typeof input?.authorize !== 'function' || typeof input.transactionParticipant?.begin !== 'function')
    throw new ModelGatewayError('PROVIDER_UNAVAILABLE');
  const begin = (transaction: Prisma.TransactionClient, context: Context) =>
    beginTenantConfigurationTransaction(transaction, context, input.transactionParticipant);
  const configuration = new TenantModelConfigService<Context>({ authorize: input.authorize,
    repository: new PrismaTenantModelProfileRepository<Context>(input.db, input.authorize, async (transaction, context) => ({
      ...await begin(transaction, context), revalidatesConfigurationInTransaction: true
    })) }, input.secrets);
  return Object.freeze({ configuration, async registerScope(value: Context) {
    const context = Object.freeze(structuredClone(value));
    const current = () => input.authorize(context, 'manage');
    // Configuration belongs to the tenant. A Core's workspace scope registration
    // stays in that Core's existing admission path and cannot be fabricated here.
    await registerScope(input.db, aiPersistenceScopeColumns({ kind: 'tenant', tenantId: context.tenantId }),
      transaction => begin(transaction, context), current);
  } });
}

export function createPublicPlatformModelConfiguration(input: {
  db: ConstructorParameters<typeof PrismaPlatformModelConnection>[0] & ScopeDatabase;
  authority: PlatformConnectionAuthority & AiCurrentScopeAuthority & { resolveRead(): ReturnType<AiCurrentScopeAuthority['resolve']> };
  secrets: SecretBox;
  /** Revalidates the same current principal, action and binding on the supplied transaction. */
  transactionParticipant: PlatformAiManagementTransactionParticipant<Prisma.TransactionClient>;
}) {
  if (typeof input?.transactionParticipant?.begin !== 'function' || typeof input.authority?.resolveRead !== 'function')
    throw new ModelGatewayError('PROVIDER_UNAVAILABLE');
  const begin = (transaction: Prisma.TransactionClient, actorId: string) =>
    beginPlatformAiManagementTransaction(transaction, actorId, input.transactionParticipant);
  const scopes = new AiScopeRepository(input.db, input.authority);
  const configuration = new PrismaPlatformModelConnection(input.db, scopes, input.authority, input.secrets,
    new AiScopeRepository(input.db, { resolve: () => input.authority.resolveRead() }), async (transaction, actorId, scopeId) => {
      const lease = await begin(transaction, actorId);
      const columns = aiPersistenceScopeColumns({ kind: 'platform' });
      return { close: lease.close, revalidatesConfigurationInTransaction: true,
        async revalidate() {
          // The public lease checks the stored principal on this transaction;
          // also bind the exact configuration scope captured by the read.
          const row = await transaction.aiScope.findFirst({ where: columns });
          if (!row || row.id !== scopeId || Object.entries(columns).some(([key, value]) => row[key as keyof typeof columns] !== value))
            throw new ModelGatewayError('FORBIDDEN');
          await lease.revalidate();
        } };
    });
  return Object.freeze({ configuration, async registerScope() {
    const resolve = async () => {
      const context = structuredClone(await input.authority.resolve());
      if (context.actor.kind !== 'saas_admin' || context.scope.kind !== 'platform' || context.audience !== 'operator')
        throw new ModelGatewayError('FORBIDDEN');
      const { requestId: _, authorizedAt: __, ...stable } = context;
      return { actorId: context.actor.userId, binding: requestFingerprint(stable) };
    };
    const before = await resolve();
    await registerScope(input.db, aiPersistenceScopeColumns({ kind: 'platform' }),
      transaction => begin(transaction, before.actorId), async () => {
        if ((await resolve()).binding !== before.binding) throw new ModelGatewayError('FORBIDDEN');
      });
  } });
}
