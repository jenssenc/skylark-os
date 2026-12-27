import { StructuredMemoryService as PublicStructuredMemoryService, type StructuredMemoryPorts }
  from '@rental-os/ai-native-server/knowledge-persistence';

/** Keep the Rental Nest token distinct from the public provider. */
export class StructuredMemoryService extends PublicStructuredMemoryService {
  constructor(ports: StructuredMemoryPorts) { super(ports); }
}
