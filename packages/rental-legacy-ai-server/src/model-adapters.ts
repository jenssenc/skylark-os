/** The original work center uses independently certified Chat text bounds.
 * Registration, transport and protocol selection belong to the shared package. */
export { createIntentBoundModelAdapters as createPublicModelAdapters, NATIVE_MODEL_PROTOCOLS,
  type NativeModelProtocol, type PublicModelAdapter, type PublicModelAdapterOptions }
  from '@rental-os/ai-native-server/model-adapters';
