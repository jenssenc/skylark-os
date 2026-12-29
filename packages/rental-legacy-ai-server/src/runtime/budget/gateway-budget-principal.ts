/** A tenant user here must be an operator. Workspace customers retain their own namespace. */
export { gatewayBudgetPrincipal, gatewayOperatorTenantBudgetPrincipal as gatewayTenantBudgetPrincipal,
  gatewayPlatformBudgetPrincipal, type GatewayPlatformBudgetPrincipal }
  from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';
