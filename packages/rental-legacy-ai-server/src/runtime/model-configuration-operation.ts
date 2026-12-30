/** Server storage only. The caller retains current permission, scope and transaction checks. */
export { modelConfigurationOperationKey, validModelConfigurationOperation, readModelConfigurationOperation,
  appendModelConfigurationOperation, type ModelConfigurationOperationWrite, type ModelConfigurationOperationOwner,
  type ModelConfigurationOperationDb }
  from '@rental-os/ai-native-server/model-configuration';
