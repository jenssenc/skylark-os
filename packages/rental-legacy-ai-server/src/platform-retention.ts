/** The request factory must use the same permit registry as the Rental verifier. */
import type { createPublicPlatformRetention as createPublic } from '@rental-os/ai-native-server/platform-retention';
import { rentalRetention } from './runtime/privacy/platform-retention-restore';

export { AiRetentionUnknown, aiRetentionReceiptSchema, aiRetentionReceiptsSchema, retentionPublicKeyHash,
  createAiTaskBodyErasure } from '@rental-os/ai-native-server/platform-retention';
export { AiPlatformRetentionRestoreVerifier, type AiPlatformRetentionRestorePermit } from './runtime/privacy/platform-retention-restore';
export { PlatformRetentionOperations, platformRetentionCleanupSchema,
  type PlatformRetentionHost, type PlatformRetentionIdentity } from './runtime/privacy/platform-retention';
export const createPublicPlatformRetention: typeof createPublic = rentalRetention.createPublicPlatformRetention;
