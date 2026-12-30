import { KnowledgeRetrievalService as PublicKnowledgeRetrievalService } from '@rental-os/ai-native-server/knowledge-persistence';

/** Separate Nest token. The host supplies its own authorized document and source readers. */
export class KnowledgeRetrievalService extends PublicKnowledgeRetrievalService {}
