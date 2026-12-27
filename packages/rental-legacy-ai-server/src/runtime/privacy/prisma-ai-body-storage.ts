/** Preserve the Rental database identity and bind to the caller's original
 * transaction. Protection uses the same selected Client and its model graph. */
import { createAiBodyStorageHost } from '@rental-os/ai-native-server/runtime/public-rental-adapter-ports';
import { AI_BODY_STORAGE } from './ai-body-storage.codec';

export { AI_BODY_STORAGE_KINDS, AiBodyStorageUnknownError, type AiBodyStorageKind, type AiBodyStorageCursor,
  type AiBodyStorageMetadata } from '@rental-os/ai-native-server/runtime/public-rental-adapter-ports';
export const { createAiBodyStorageDatabase, bindAiBodyStorageTransaction, protectAiBodyStorageRows } =
  createAiBodyStorageHost(AI_BODY_STORAGE);
