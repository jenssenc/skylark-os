/** Share only the HTTP transport. The legacy Nest graph and restore configuration
 * must keep distinct injection tokens, including when both hosts are installed. */
import { createHostPlatformRetentionController, type AiPlatformRetentionRequestFactory,
  type PlatformRetentionHttpController, type PlatformRetentionRequestScope }
  from '@rental-os/ai-native-server/runtime/platform-retention-http';
export { platformRetentionRestoreKeyHash, type AiPlatformRetentionRequestFactory, type PlatformRetentionRequest,
  type PlatformRetentionHttpController, type PlatformRetentionRequestScope }
  from '@rental-os/ai-native-server/runtime/platform-retention-http';

export const AI_PLATFORM_RETENTION_REQUESTS = Symbol('AI_PLATFORM_RETENTION_REQUESTS');
export const AI_NATIVE_RETENTION_RESTORE_CONFIGURATION = Symbol('AI_NATIVE_RETENTION_RESTORE_CONFIGURATION');
export const AI_NATIVE_PLATFORM_RETENTION_RESTORE_KEY_HASH = Symbol('AI_NATIVE_PLATFORM_RETENTION_RESTORE_KEY_HASH');

export function createPlatformRetentionController(withScope: PlatformRetentionRequestScope):
  new (create: AiPlatformRetentionRequestFactory) => PlatformRetentionHttpController {
  return createHostPlatformRetentionController(withScope, AI_PLATFORM_RETENTION_REQUESTS);
}
