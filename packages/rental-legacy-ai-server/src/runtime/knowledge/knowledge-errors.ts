/** Preserve instanceof across Rental file handling, deletion and the public transaction. */
import type { KnowledgeError } from '@rental-os/ai-native-server/knowledge-persistence';
export { KnowledgeError, KnowledgeCommitUnknownError, throwKnowledgeUnavailable as unavailable,
  assertKnowledgePort as requiredPort } from '@rental-os/ai-native-server/knowledge-persistence';
export type KnowledgeErrorCode = KnowledgeError['code'];
