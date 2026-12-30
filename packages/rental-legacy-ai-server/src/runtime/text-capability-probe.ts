/** Reuse the public probe format; Rental still authorizes and dispatches each request. */
export { TEXT_PROBE_METHOD, STREAM_PROBE_METHOD, STRUCTURED_PROBE_METHOD, TOOLS_PROBE_METHOD,
  REASONING_PROBE_METHOD, EMBEDDING_PROBE_METHOD, TEXT_PROBE_SCENE, TEXT_CAPABILITY_PROBE_TOOL, TEXT_PROBE_TTL_MS,
  hasObjectiveProbeMethod, textProbeCapability, textProbeMode, textProbeMethod, textProbeRouteScene,
  textProbeRequirements, textProbeExecutionProtocol, canExecuteTextProbe, isPlatformProbeContext,
  probeDigest, textProbeCommandSchema, probeContextSchema, probeUsageSchema, embeddingProbeUsageSchema,
  textProbeProfileIdSchema, textProbeDescriptorSchema, textProbeObservationSchema,
  textDigest, textProbeIntent, textProbePreparation, textProbeConfiguration, matchesProbeProfile, textProbeEvidenceHash,
  type TextProbeCapability, type TextProbeCommand, type TextProbeContext, type TextProbeDescriptor,
  type TextProbeObservation, type TextProbeReceipt }
  from '@rental-os/ai-native-server/model-configuration';
