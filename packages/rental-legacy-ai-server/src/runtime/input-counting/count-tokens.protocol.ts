/** Rental supports counted invocation only. Keep both ordinary and native inputs
 * on that policy, and leave the single charged request with the original service. */
import { ModelGatewayError, type ModelProtocolRequest, type ResolvedNativeToolResult } from '@rental-os/platform-server/ai-gateway';
import { prepareCountTokensMaterial as prepare, prepareNativeCountTokensMaterial as prepareNative,
  type CountTokensMaterial, type CountTokensProtocol, type CountTokensRequest,
  type ModelProtocolPolicy } from '@rental-os/ai-native-server/model-adapters';
import type { ModelJsonTransport } from '../model-egress.transport';

export { countTokensSupport, countTokensMaterialHash, responsesGenerationInputHash, messagesGenerationInputHash,
  anthropicCountTokensRequest, responsesCountTokensRequest, parseCountTokensResponse,
  type CountTokensProtocol, type CountTokensSupport, type CountTokensRequest, type CountTokensMaterial }
  from '@rental-os/ai-native-server/model-adapters';

export function prepareCountTokensMaterial(input: Readonly<ModelProtocolRequest>, policy: ModelProtocolPolicy<unknown>,
  protocol: CountTokensProtocol = 'anthropic_messages'): CountTokensMaterial {
  return prepare(input, policy, protocol, false);
}

export function prepareNativeCountTokensMaterial(input: Readonly<ModelProtocolRequest>, policy: ModelProtocolPolicy<unknown>,
  value: ResolvedNativeToolResult): CountTokensMaterial {
  return prepareNative(input, policy, value, false);
}

/** One bounded POST, no retry. The transport owns DNS pinning, redirect
 * refusal, timeouts and cancellation; this codec never fetches on its own. */
export async function postCountTokens(transport: ModelJsonTransport, request: CountTokensRequest,
  credential: string, signal: AbortSignal, maxResponseBytes: number): Promise<{ status: number; body: string }> {
  if (!transport || typeof transport.post !== 'function' || signal.aborted) throw new ModelGatewayError(signal?.aborted ? 'CANCELLED' : 'CONFIG_INVALID');
  const pathname = new URL(request.url).pathname;
  if (typeof credential !== 'string' || !/^[\x21-\x7e]{1,8192}$/u.test(credential)) throw new ModelGatewayError('CONFIG_INVALID');
  const responses = pathname.endsWith('/responses/input_tokens');
  if (responses ? request.headers.Authorization !== '' || 'x-api-key' in request.headers
    : !pathname.endsWith('/v1/messages/count_tokens') || request.headers['x-api-key'] !== '' || 'Authorization' in request.headers)
    throw new ModelGatewayError('CONFIG_INVALID');
  const headers: Record<string, string> = responses
    ? { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' }
    : { 'x-api-key': credential, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' };
  return transport.post({ url: request.url, headers,
    body: request.body, signal, maxResponseBytes, redirects: 'error' });
}
