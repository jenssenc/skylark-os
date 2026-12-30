/** Reuse public storage and mandatory attachment binding. The Rental runtime keeps
 * its own fact validation and service classes when composing these ports. */
import { createPersistedKnowledgePorts, type PersistentKnowledgeDependencies } from '@rental-os/ai-native-server/knowledge-persistence';
import { composeKnowledgeServices } from './knowledge.module';

export { createPersistedKnowledgePorts, type PersistentKnowledgeDependencies };

export function composePersistedKnowledge(input: PersistentKnowledgeDependencies) {
  return composeKnowledgeServices(createPersistedKnowledgePorts(input));
}
