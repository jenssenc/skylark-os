/** One private permit registry per host and scope kind. Sharing signed pages
 * never grants access to another registry or authorizes a database restore. */
import { createHash, createPublicKey, type KeyObject } from 'node:crypto';
import { signManifestPages, verifyManifestPages } from './retention-manifest-pages';
import { AI_RETENTION_POLICY } from './retention-policy';

type RestoreManifest = { issuedAt: string; snapshotCreatedAt: string;
  tombstones: { kind: string; resourceId: string }[] };
export type RestorePermit<T extends RestoreManifest> = Readonly<{ keyHash: string; manifest: Readonly<T> }>;
type RestoreHost<T extends RestoreManifest, Scope> = Readonly<{
  Verifier: new (publicKey: string | KeyObject, clock?: () => Date) => { verify(value: unknown): RestorePermit<T> };
  requirePermit(permit: RestorePermit<T>, keyHash: string | undefined, scope: Scope, now: Date): Readonly<T>;
  signManifest(value: unknown, privateKey: KeyObject): ReturnType<typeof signManifestPages>;
}>;

const unavailable = () => Error('AI_RETENTION_RESTORE_UNAVAILABLE');
const maximumBackupAge = AI_RETENTION_POLICY.backupMaximumDays * 86_400_000;

export function retentionPublicKeyHash(key: string | KeyObject) {
  const publicKey = typeof key === 'string' ? createPublicKey(key) : key.type === 'public' ? key : createPublicKey(key);
  if (publicKey.asymmetricKeyType !== 'ed25519') throw unavailable();
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

function checkTime(manifest: RestoreManifest, now: Date, checkSnapshot: boolean) {
  const time = now.getTime(), issued = Date.parse(manifest.issuedAt);
  if (!Number.isFinite(time) || !Number.isFinite(issued) || issued > time || time - issued > 60_000) throw unavailable();
  if (checkSnapshot) {
    const created = Date.parse(manifest.snapshotCreatedAt);
    if (!Number.isFinite(created) || created > issued || time - created > maximumBackupAge) throw unavailable();
  }
}

/** Only the two fixed schema bindings are exposed to hosts. The trusted key
 * comes from server configuration, never from the manifest being verified. */
export function createRestorePermitHost<T extends RestoreManifest, Scope>(kind: 'platform' | 'workspace',
  parse: (value: unknown) => T, matchesScope: (manifest: Readonly<T>, scope: Scope) => boolean): RestoreHost<T, Scope> {
  const permits = new WeakSet<object>();
  class Verifier {
    constructor(private readonly publicKey: string | KeyObject, private readonly clock: () => Date = () => new Date()) {
      retentionPublicKeyHash(publicKey);
    }
    verify(value: unknown): RestorePermit<T> {
      try {
        const manifest = parse(verifyManifestPages(value, this.publicKey));
        checkTime(manifest, this.clock(), true);
        const markers = new Set(manifest.tombstones.map(row => `${row.kind}:${row.resourceId}`));
        if (markers.size !== manifest.tombstones.length) throw unavailable();
        manifest.tombstones.forEach(Object.freeze);
        Object.freeze(manifest.tombstones);
        const permit = Object.freeze({ keyHash: retentionPublicKeyHash(this.publicKey), manifest: Object.freeze(manifest) });
        permits.add(permit);
        return permit;
      } catch (error) {
        if (kind === 'platform') throw unavailable();
        throw error;
      }
    }
  }
  return Object.freeze({
    Verifier,
    requirePermit(permit: RestorePermit<T>, keyHash: string | undefined, scope: Scope, now: Date) {
      if (!permits.has(permit) || !keyHash || permit.keyHash !== keyHash || !matchesScope(permit.manifest, scope)) throw unavailable();
      // Frozen markers cannot change. Time can advance between replayed rows.
      // PLATFORM also rechecks the backup deadline on every use.
      checkTime(permit.manifest, now, kind === 'platform');
      return permit.manifest;
    },
    signManifest(value: unknown, privateKey: KeyObject) {
      if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw unavailable();
      return signManifestPages(parse(value), privateKey);
    },
  });
}
