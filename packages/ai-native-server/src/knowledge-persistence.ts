/** Public C06 relational storage, ACL-bound retrieval and original deletion.
 * Source ACL, file binding, deletion propagation and Gateway remain host ports. */
export { KnowledgeModule, composeKnowledgeServices, type KnowledgeModulePorts } from './runtime/knowledge/knowledge.module';
export { createPersistedKnowledgePorts, composePersistedKnowledge, type PersistentKnowledgeDependencies } from './runtime/knowledge/persisted-knowledge';
export { bindPrismaKnowledgeRetention, type KnowledgeSourceRetention } from './runtime/knowledge/knowledge-retention-participant';
export { KnowledgeError, KnowledgeCommitUnknownError } from './runtime/knowledge/knowledge-errors';
export { unavailable as throwKnowledgeUnavailable, requiredPort as assertKnowledgePort } from './runtime/knowledge/knowledge-errors';
export { knowledgePersistenceValidation } from './runtime/knowledge/knowledge-validation';
/** Host adapters use the same repository transactions and ACL checks as the composed services. */
export { PrismaKnowledgeRepository, type KnowledgePrismaClient } from './runtime/knowledge/prisma-knowledge.repository';
export { PrismaStructuredMemoryRepository, type MemoryPrismaClient } from './runtime/knowledge/prisma-memory.repository';
export { PrismaKnowledgeIndexAdapter, relationalIndexReceipt } from './runtime/knowledge/prisma-knowledge-index.adapter';
export { PrismaKnowledgeReadAdapter } from './runtime/knowledge/prisma-knowledge-read.adapter';
export { PrismaKnowledgeSelectionAdapter } from './runtime/knowledge/prisma-knowledge-selection.adapter';
export { KnowledgeTextParser } from './runtime/knowledge/knowledge-text-parser';
export { KnowledgeCache } from './runtime/knowledge/knowledge-cache';
export { KnowledgeDocumentService } from './runtime/knowledge/knowledge-document.service';
export { KnowledgePublicationService } from './runtime/knowledge/knowledge-publication.service';
export { KnowledgeSourceService } from './runtime/knowledge/knowledge-source.service';
export { KnowledgeRetrievalService } from './runtime/knowledge/knowledge-retrieval.service';
export { KnowledgeGatewayContext } from './runtime/knowledge/knowledge-gateway-context';
export { KnowledgeIndexCoordinator } from './runtime/knowledge/knowledge-index-coordinator';
export { StructuredMemoryService } from './runtime/knowledge/structured-memory.service';
export { authorizePublicKnowledgeReadOn, createPublicAiKnowledgeSourceReader, unselectedAiKnowledgeSources,
  type AiKnowledgeNativeSourceAuthority, type AiKnowledgeSelectableChunk, type AiKnowledgeSelectablePage,
  type AiKnowledgeSourceSnapshot, type AiKnowledgeSourceSubject } from './runtime/knowledge/knowledge-native-sources';
export type { KnowledgeDocumentRetention, KnowledgeDeletionOwner } from './runtime/knowledge/knowledge-document.service';
export type { KnowledgeAuthorizationPort, KnowledgeFilePort, KnowledgeSearchAuthorizationPort,
  KnowledgeContentPort, KnowledgeGrant, MemoryAuthorizationPort, KnowledgeUploadRevision,
  KnowledgeAction, KnowledgeAuthorizationRequest, KnowledgeClock, KnowledgeOperation, KnowledgeIndexJob,
  KnowledgeIndexPort, KnowledgeInvalidationPort, KnowledgeRecord, KnowledgeRepositoryPort, KnowledgeParserPort,
  KnowledgeDocumentConstraint, KnowledgeSearchPort, MemoryAction, MemoryConfirmation, MemoryConfirmationPort,
  MemoryRepositoryPort, StructuredMemoryPorts, KnowledgeDocumentPorts } from './runtime/knowledge/knowledge.ports';
