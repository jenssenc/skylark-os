/** 平台删除标记的独立恢复凭证。固定服务端Ed25519公钥、原快照与
 * PLATFORM/null归属必须一致；工作空间凭证不可复用。签名和读取都不
 * 放行业务、模型或恢复库，重放成功后仍须原恢复屏障逐范围验证。 */
import { z } from 'zod';
import { AI_RETENTION_POLICY } from './retention-policy';
import { createRestorePermitHost, type RestorePermit } from './restore-permit';

const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const platformRetentionKinds = Object.freeze(['task', 'request'] as const);
const manifest = z.object({ version: z.literal('ai-platform-restore-tombstones-1'),
  policyVersion: z.literal(AI_RETENTION_POLICY.version), scopeKind: z.literal('PLATFORM'), scopeId: id.max(36),
  tenantId: z.null(), workspaceId: z.null(), snapshotId: z.string().uuid(), snapshotSha256: hash,
  snapshotCreatedAt: z.string().datetime(), issuedAt: z.string().datetime(), complete: z.literal(true),
  tombstones: z.array(z.object({ kind: z.enum(platformRetentionKinds), resourceId: id,
    targetHash: hash }).strict()) }).strict();
export type AiPlatformRetentionRestorePermit = RestorePermit<z.infer<typeof manifest>>;

export function createPlatformRetentionRestoreHost() {
  return createRestorePermitHost('platform', manifest.parse, (value, scopeId: string) => value.scopeId === scopeId);
}

const host = createPlatformRetentionRestoreHost();
export class AiPlatformRetentionRestoreVerifier extends host.Verifier {}
export const { requirePermit: requirePlatformRestorePermit, signManifest: signPlatformRetentionManifest } = host;
