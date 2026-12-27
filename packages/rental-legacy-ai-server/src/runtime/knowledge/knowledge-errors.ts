/** Preserve instanceof across Rental file handling, deletion and the public transaction. */
import { KnowledgeError } from '@rental-os/ai-native-server/knowledge-persistence';
export { KnowledgeError, KnowledgeCommitUnknownError } from '@rental-os/ai-native-server/knowledge-persistence';
export type KnowledgeErrorCode = KnowledgeError['code'];

export function unavailable(): never { throw new KnowledgeError('unavailable'); }
export function requiredPort(value: unknown, methods: string[]): void {
  if (!value || methods.some(method => typeof (value as { [key: string]: unknown })[method] !== 'function')) unavailable();
}
