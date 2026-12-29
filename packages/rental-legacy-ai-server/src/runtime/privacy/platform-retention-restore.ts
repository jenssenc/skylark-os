/** Rental PLATFORM permits remain local even when both hosts use the same key. */
import { createPlatformRetentionRestoreHost } from '@rental-os/ai-native-server/platform-retention';
export { platformRetentionKinds, type AiPlatformRetentionRestorePermit } from '@rental-os/ai-native-server/platform-retention';

const host = createPlatformRetentionRestoreHost();
export class AiPlatformRetentionRestoreVerifier extends host.Verifier {}
export const { requirePermit: requirePlatformRestorePermit, signManifest: signPlatformRetentionManifest } = host;
