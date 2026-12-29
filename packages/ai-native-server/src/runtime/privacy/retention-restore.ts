/** Workspace manifests preserve the original tenant, workspace and deletion mode. */
import { z } from 'zod';
import { AI_RETENTION_POLICY } from './retention-policy';
import { createRestorePermitHost, type RestorePermit } from './restore-permit';
export { retentionPublicKeyHash } from './restore-permit';

export const retentionKinds = Object.freeze(['task', 'request', 'knowledge', 'memory', 'material', 'attachment', 'inspection_draft', 'notification_draft'] as const);
const hash = z.string().regex(/^[a-f0-9]{64}$/u), id = z.string().min(1).max(191);
const tombstone = z.object({ kind: z.enum(retentionKinds), resourceId: id, targetHash: hash,
  mode: z.enum(['erase', 'withdraw']).default('erase') }).strict();
const manifest = z.object({ version: z.literal('ai-restore-tombstones-1'), policyVersion: z.literal(AI_RETENTION_POLICY.version),
  tenantId: id, workspaceId: id, snapshotId: z.string().uuid(), snapshotSha256: hash, snapshotCreatedAt: z.string().datetime(),
  issuedAt: z.string().datetime(), complete: z.literal(true), tombstones: z.array(tombstone) }).strict();
export type AiRestorePermit = RestorePermit<z.infer<typeof manifest>>;

export function createWorkspaceRetentionRestoreHost() {
  return createRestorePermitHost('workspace', manifest.parse, (value, scope: { tenantId: string; workspaceId: string }) =>
    value.tenantId === scope.tenantId && value.workspaceId === scope.workspaceId);
}

const host = createWorkspaceRetentionRestoreHost();
export class AiRetentionRestoreVerifier extends host.Verifier {}
export const { requirePermit: requireRestorePermit, signManifest: signRetentionManifest } = host;
