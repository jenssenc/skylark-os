/** Server storage only. The caller retains current permission, scope and transaction checks. */
export { PrismaTenantModelConfigRepository, checkedTenantModelRecord, readStoredTenantModelConfiguration,
  readLegacyModelConfiguration, type LegacyModelConfigurationBasis, type LegacyModelConfigurationSource }
  from '@rental-os/ai-native-server/model-configuration';
