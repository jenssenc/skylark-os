/** Opt-in PLATFORM maintenance. Binds the original signed SaaS request and
 * selected data before using the existing erasure journal and restore receipts. */
import type { Prisma, PrismaClient } from '@prisma/client';
import type { SystemUserRow } from '@rental-os/platform-contracts';
import type { PlatformAuthService, PlatformPrincipalAuthority } from '@rental-os/platform-server';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { bindPlatformAiRequest } from './configuration/platform-ai-request';
import { PLATFORM_AI_MODEL_VIEW, PLATFORM_AI_MODEL_MANAGE } from './configuration/platform-model-settings-policy';
import { beginPlatformAiManagementTransaction, createPlatformAiManagementTransactions } from './platform-transactions';
import { AiTaskRepositoryError } from './task-errors';
import { createAiTaskBodyErasure } from './runtime/privacy/task-body-erasure';
import { createPlatformRetentionBinding, PlatformRetentionOperations } from './runtime/privacy/platform-retention';

export { AiRetentionUnknown, aiRetentionReceiptSchema, aiRetentionReceiptsSchema } from './runtime/privacy/retention-receipt';
export { platformRetentionCleanupSchema } from './runtime/privacy/platform-retention';
export { AiPlatformRetentionRestoreVerifier, type AiPlatformRetentionRestorePermit, platformRetentionKinds,
  createPlatformRetentionRestoreHost } from './runtime/privacy/platform-retention-restore';
export { retentionPublicKeyHash, type AiRestorePermit, retentionKinds,
  createWorkspaceRetentionRestoreHost } from './runtime/privacy/retention-restore';
export { PlatformRetentionOperations, type PlatformRetentionHost, type PlatformRetentionIdentity } from './runtime/privacy/platform-retention';
export { createAiTaskBodyErasure } from './runtime/privacy/task-body-erasure';
export { aiTaskHasUnresolvedEffects } from './runtime/task-unresolved-effects';
export { retentionHttpRequest, retentionHttpResponse, platformRetentionHttpRequest, platformRetentionHttpResponse }
  from './runtime/privacy/retention-http.contract';
export { logInterruptedRetention, retentionCandidate, retentionPageObservation, logRetentionPage }
  from './runtime/privacy/retention-page-observation';
/** Signed pages are portable. Each host verifies them into its own private permit registry. */
export { signManifestPages, verifyManifestPages } from './runtime/privacy/retention-manifest-pages';

type Tx = Prisma.TransactionClient;
type Reader = Pick<Tx, '$queryRaw'>;
const permissionKey = (user: Pick<SystemUserRow, 'permissions'>) => requestFingerprint([...user.permissions].sort());
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const erasePlatformBodies = createAiTaskBodyErasure([]).erasePlatformTaskBodies;

type PlatformRetentionInput = {
  db: PrismaClient;
  auth: Pick<PlatformAuthService, 'resolveAccessContext'>;
  principals: Pick<PlatformPrincipalAuthority<Tx>, 'lock'>;
  assertDataAvailable(db: Reader): Promise<void>;
  clock?: () => Date;
  restoreKeyHash?: string;
};

/** A host registers maintenance separately from ordinary AI use. Missing data,
 * expired sessions and withdrawn scope never become successful cleanup. */
export function createPublicPlatformRetention(input: PlatformRetentionInput) {
  return bindRequest(input, PlatformRetentionOperations);
}

/** Use this pair for the entire lifetime of an independent body storage view. */
export function createHostPlatformRetention(storageMarker: symbol) {
  const binding = createPlatformRetentionBinding(storageMarker);
  return Object.freeze({ ...binding, createPublicPlatformRetention: (input: PlatformRetentionInput) =>
    bindRequest(input, binding.PlatformRetentionOperations) });
}

function bindRequest(input: PlatformRetentionInput, Operations: typeof PlatformRetentionOperations) {
  if (typeof input?.assertDataAvailable !== 'function' || typeof input.db?.$transaction !== 'function'
    || typeof input.auth?.resolveAccessContext !== 'function' || typeof input.principals?.lock !== 'function') throw denied();
  const { db, auth, principals } = input;

  return Object.freeze({ async withRequest<T>(request: { headers: { authorization?: unknown } },
    action: 'observe' | 'maintain', work: (operations: PlatformRetentionOperations) => Promise<T>, signal?: AbortSignal) {
    if (!['observe', 'maintain'].includes(action) || typeof work !== 'function') throw denied();
    const permission = action === 'maintain' ? PLATFORM_AI_MODEL_MANAGE : PLATFORM_AI_MODEL_VIEW;
    const authority = bindPlatformAiRequest(auth, request, permission, signal);
    const { resolve, assertActive, close } = authority;
    try {
      const initial = await resolve();
      if (!('permissions' in initial)) throw denied();
      const key = permissionKey(initial);
      const identity = { async resolve() {
        assertActive(); await input.assertDataAvailable(db);
        const current = await resolve();
        if (!('permissions' in current) || current.actor.userId !== initial.actor.userId || permissionKey(current) !== key) throw denied();
        return current;
      } };
      const transactions = createPlatformAiManagementTransactions<Tx>({ principalAuthority: principals, requiredPermission: permission,
        async assertDataAvailable(tx) { assertActive(); await input.assertDataAvailable(tx); assertActive(); },
        assertCurrentUser(user) { if (permissionKey(user) !== key) throw denied(); } });
      return await work(new Operations(db, identity, {
        assertSelectedIdentity(_context, writing) {
          assertActive();
          if (writing && action !== 'maintain') throw denied();
        },
        async begin(tx, actorId) {
          if (action !== 'maintain') throw denied();
          const lease = await beginPlatformAiManagementTransaction(tx, actorId, transactions);
          if (!lease.currentUser) { lease.close(); throw denied(); }
          return lease;
        }, eraseTaskBodies: erasePlatformBodies
      }, input.clock, input.restoreKeyHash));
    } finally { close(); }
  } });
}
