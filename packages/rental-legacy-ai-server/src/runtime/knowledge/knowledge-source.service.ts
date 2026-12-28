import { KnowledgeSourceService as PublicKnowledgeSourceService } from '@rental-os/ai-native-server/knowledge-persistence';
import { factSchema, parse } from './knowledge-validation';

/** Keep the Rental Nest token and its six fact kinds for direct source reads. */
export class KnowledgeSourceService extends PublicKnowledgeSourceService {
  protected override parseFact(value: unknown) { return parse(factSchema, value); }
}
