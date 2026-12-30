/** The controller and its injection token must come from the same module. */
export { AiPlatformModelSettingsController, AI_NATIVE_PLATFORM_MODEL_SETTINGS_REQUESTS,
  createPlatformModelSettingsOpenApi, PLATFORM_AI_MODEL_SETTINGS_PERMISSIONS, withPublicPlatformModelSettingsHttpAccess,
  createPublicPlatformModelSettingsRequests, PublicPlatformModelSettingsModule, type PublicPlatformModelSettingsHost }
  from '@rental-os/ai-native-server/public-platform-model-settings';
