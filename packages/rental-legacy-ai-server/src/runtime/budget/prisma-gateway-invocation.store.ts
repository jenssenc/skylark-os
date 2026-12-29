/** Frozen input and probe checks stay with this host. Registration, original
 * budget bindings and recovery use the operator-only tenant adapter. */
export { OperatorTenantInvocationStore as GatewayInvocationStore, readGatewayConfigurationProfile,
  type OperatorTenantInvocationChecks as GatewayInvocationChecks, type GatewayInvocationReader,
  type RegisterGatewayInvocation } from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';
