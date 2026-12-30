import { KnowledgePublicationService as PublicKnowledgePublicationService }
  from '@rental-os/ai-native-server/knowledge-persistence';
import type { KnowledgeDocumentService } from './knowledge-document.service';

/** Keep the Rental Nest token distinct from the public provider. */
export class KnowledgePublicationService extends PublicKnowledgePublicationService {
  constructor(documents: KnowledgeDocumentService) { super(documents); }
}
