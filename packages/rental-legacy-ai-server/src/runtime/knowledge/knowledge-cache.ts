import { KnowledgeCache as PublicKnowledgeCache, type KnowledgeClock, type KnowledgeModulePorts }
  from '@rental-os/ai-native-server/knowledge-persistence';

/** Keep the Rental Nest token distinct from the public provider. */
export class KnowledgeCache extends PublicKnowledgeCache {
  constructor(clock: KnowledgeClock, limits: KnowledgeModulePorts['cache']) { super(clock, limits); }
}
