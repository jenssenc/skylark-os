/** Rental replays only workspace permits verified by this host. */
import { createWorkspaceRetentionRestoreHost } from '@rental-os/ai-native-server/platform-retention';
export { retentionKinds, retentionPublicKeyHash, type AiRestorePermit } from '@rental-os/ai-native-server/platform-retention';

const host = createWorkspaceRetentionRestoreHost();
export class AiRetentionRestoreVerifier extends host.Verifier {}
export const { requirePermit: requireRestorePermit, signManifest: signRetentionManifest } = host;
