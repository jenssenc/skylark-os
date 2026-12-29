/** Keep the original intent-bound text pricing and native tool-result binding.
 * Rental supplies its order schema and never substitutes a public text quote. */
export { ChatCompletionsCodec as ChatCompletionsProtocolAdapter, type ModelProtocolMedia }
  from '@rental-os/ai-native-server/model-adapters';
export type { ModelJsonTransport } from './model-egress.transport';
