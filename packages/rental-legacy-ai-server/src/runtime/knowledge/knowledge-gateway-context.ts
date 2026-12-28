import { KnowledgeGatewayContext as PublicKnowledgeGatewayContext } from '@rental-os/ai-native-server/knowledge-persistence';
import { factSchema, parse } from './knowledge-validation';

/** Reject facts outside Rental before recall, even when no document is ready. */
export class KnowledgeGatewayContext extends PublicKnowledgeGatewayContext {
  protected override parseInput(value: unknown) {
    const input = super.parseInput(value);
    for (const fact of input.facts) parse(factSchema, fact);
    return input;
  }
}
