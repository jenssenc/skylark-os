/** Rental tenant charges require an operator. Workspace and platform identities
 * still use the shared accounting checks and original invocation receipts. */
import { PrismaGatewayAccountingFacts as SharedAccountingFacts } from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';
import { gatewayTenantBudgetPrincipal } from './gateway-budget-principal';
export { checkedAccountingCall, type GatewayActualUsagePricing, type GatewayAccountingFacts }
  from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';

export class PrismaGatewayAccountingFacts extends SharedAccountingFacts {
  protected override readonly tenantPrincipal = gatewayTenantBudgetPrincipal;
}
