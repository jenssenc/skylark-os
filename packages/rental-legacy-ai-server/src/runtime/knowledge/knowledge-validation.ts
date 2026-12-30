/** Original Rental validation path; keep its closed fact schema for every
 * nested reference. Shared validation does not authorize a source read. */
import { z } from 'zod';
import { knowledgePersistenceValidation as validation } from '@rental-os/ai-native-server/knowledge-persistence';

// Historical deletion receipts retain their standalone, JSON-order fingerprint.
export { fingerprint } from '../../knowledge-fingerprint';
export const { id, scopeSchema, documentSourceSchema, draftInput, mutationInput, persistedKnowledgeChunkSchema,
  persistedKnowledgeChunkEvidenceSchema, preferenceSchema, confirmationSchema, memoryDraftSchema, knowledgeFailureSchema, knowledgeRecordSchema } = validation;
// Explicit function types keep emitted declarations on the formal package API.
export const parse: typeof validation.parse = validation.parse;
export const scopeKey: typeof validation.scopeKey = validation.scopeKey;
export const sameScope: typeof validation.sameScope = validation.sameScope;
export const actor: typeof validation.actor = validation.actor;
export const authorize: typeof validation.authorize = validation.authorize;
export const queueIndex: typeof validation.queueIndex = validation.queueIndex;
export const operationFingerprint: typeof validation.operationFingerprint = validation.operationFingerprint;
export const visible: typeof validation.visible = validation.visible;
export const validateChunks: typeof validation.validateChunks = validation.validateChunks;
export const readKnowledgeChunkEvidence: typeof validation.readKnowledgeChunkEvidence = validation.readKnowledgeChunkEvidence;
export const parsePersisted: typeof validation.parsePersisted = validation.parsePersisted;
export const memoryConfirmationHash: typeof validation.memoryConfirmationHash = validation.memoryConfirmationHash;
export const assertRecord: typeof validation.assertRecord = validation.assertRecord;

// Replacing this field retains its position and the original strict nested shape.
// Keep the ZodEnum type: Core fact names supported by the public host stay out.
export const factSchema = validation.factSchema.extend({
  resourceType: z.enum(['order', 'quote', 'configuration', 'report', 'inspection', 'knowledge'])
});
