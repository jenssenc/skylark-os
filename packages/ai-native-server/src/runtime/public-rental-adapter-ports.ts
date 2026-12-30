/** Common participants used by the independent Rental adapter. This entry
 * contains only public implementations and never imports a Core. */
import { TaskCreationPersistenceRepository } from './task-creation-persistence.repository';

export { createAiTaskTransactionBoundary, type AiTaskTransactionAuthority, type AiTaskTransactionReference } from '../task-transactions';
export { beginPlatformAiManagementTransaction } from '../platform-transactions';
export { AiTaskRepositoryError } from '../task-errors';
export { aiTaskAccessFromContext, customerOnlyClientTaskAccess } from './task-owner-access';
export type { AiTaskCreationAuthority, AiTaskCreationReceiptAuthority } from './task-creation-persistence.repository';
export const createCustomerClientTaskCreation = TaskCreationPersistenceRepository.forCustomerClient;
export type { AiTaskRepositoryAuthority } from './task-persistence.repository';
export { TaskEventReader, type TaskEventDatabase } from './task-event-reader';
export { PlatformRetentionOperations, platformRetentionCleanupSchema, type PlatformRetentionIdentity } from './privacy/platform-retention';
export { createAiTaskBodyErasure } from './privacy/task-body-erasure';
export { createAiBodyStorageDatabase, createAiBodyStorageHost, AiBodyStorageUnknownError, AI_BODY_STORAGE_KINDS,
  type AiBodyStorageKind, type AiBodyStorageCursor, type AiBodyStorageMetadata, type AiBodyProtectionPage }
  from './privacy/prisma-ai-body-storage';
export { AI_BODY_STORAGE_VERSION, AI_BODY_TITLE_PLACEHOLDER, AiBodyStorageCodec, isAiBodyRecord, type AiBodyCipher }
  from './privacy/ai-body-storage.codec';

/** The opted-in host binds this token to the same selected Client's AI view. */
export const AI_NATIVE_BODY_DATABASE = Symbol('AI_NATIVE_BODY_DATABASE');
