/** 只复用租户级配置事务。经营空间授权仍由 Rental 的原参加者负责。 */
export { beginTenantConfigurationTransaction, createTenantConfigurationTransactions, mayManageTenantConfiguration,
  type TenantConfigurationContext, type TenantConfigurationTransactionParticipant, type AiConfigurationTransactionLease }
  from '@rental-os/ai-native-server/tenant-configuration-transactions';
