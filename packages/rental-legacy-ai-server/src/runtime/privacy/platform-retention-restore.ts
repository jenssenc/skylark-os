/** Bind the original Rental body view once. Signed pages are portable, permits are not. */
import { createHostPlatformRetention } from '@rental-os/ai-native-server/platform-retention';
import { AI_BODY_STORAGE } from './ai-body-storage.codec';
export { platformRetentionKinds, type AiPlatformRetentionRestorePermit } from '@rental-os/ai-native-server/platform-retention';

export const rentalRetention: ReturnType<typeof createHostPlatformRetention> = createHostPlatformRetention(AI_BODY_STORAGE);
export class AiPlatformRetentionRestoreVerifier extends rentalRetention.Verifier {}
export const { requirePermit: requirePlatformRestorePermit, signManifest: signPlatformRetentionManifest } = rentalRetention;
