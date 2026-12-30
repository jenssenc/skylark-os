import { KnowledgeDocumentService as PublicKnowledgeDocumentService, type KnowledgeDocumentPorts, type KnowledgeDocumentRetention }
  from '@rental-os/ai-native-server/knowledge-persistence';
export type { KnowledgeDocumentRetention, KnowledgeDeletionOwner } from '@rental-os/ai-native-server/knowledge-persistence';

/** Keep the Rental Nest token distinct from the public provider. */
export class KnowledgeDocumentService extends PublicKnowledgeDocumentService {
  constructor(ports: KnowledgeDocumentPorts, retention?: KnowledgeDocumentRetention) { super(ports, retention); }
}
