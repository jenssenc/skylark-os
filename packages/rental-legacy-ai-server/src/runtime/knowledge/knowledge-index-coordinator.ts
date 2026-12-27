import { KnowledgeIndexCoordinator as PublicKnowledgeIndexCoordinator, type KnowledgeIndexPort }
  from '@rental-os/ai-native-server/knowledge-persistence';
import type { KnowledgeDocumentService } from './knowledge-document.service';

/** Keep the Rental Nest token distinct from the public provider. */
export class KnowledgeIndexCoordinator extends PublicKnowledgeIndexCoordinator {
  constructor(documents: KnowledgeDocumentService, index: KnowledgeIndexPort) { super(documents, index); }
}
