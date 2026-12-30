/** Rental keeps its own permit registry and body marker. The journal, identity
 * revalidation and transaction protocol are shared with the public service. */
import type { PlatformRetentionOperations as PublicOperations } from '@rental-os/ai-native-server/platform-retention';
import { rentalRetention } from './platform-retention-restore';

export { platformRetentionCleanupSchema, type PlatformRetentionHost, type PlatformRetentionIdentity }
  from '@rental-os/ai-native-server/platform-retention';
export type PlatformRetentionOperations = PublicOperations;
export const PlatformRetentionOperations: typeof PublicOperations = rentalRetention.PlatformRetentionOperations;
