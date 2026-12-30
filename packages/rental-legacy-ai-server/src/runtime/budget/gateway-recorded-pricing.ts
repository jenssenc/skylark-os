/** A standalone certified tokenizer can bind the frozen intent in the original
 * host. Counted material and public quotes retain the full input checks. */
import { OperatorTenantRecordedPricing, type GatewayInputBoundEvidence, type BudgetReserveCommand }
  from '@rental-os/ai-native-server/runtime/budget/public-budget-ledger';

export class GatewayRecordedPricing extends OperatorTenantRecordedPricing {
  protected override assertMoneyMaterial(bound: GatewayInputBoundEvidence, command: Readonly<BudgetReserveCommand>) {
    if (bound.countRequestHash !== undefined || command.countRequestHash !== undefined)
      super.assertMoneyMaterial(bound, command);
  }
}
