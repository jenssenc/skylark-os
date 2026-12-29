/** 结单沿原成本历史及归零收据复权；不补造完整成本来源，不重算历史分摊或改写旧报告。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../contracts";
import { CostAllocationSchema, type BusinessReference, type CostAllocation, type TransportSettlementScope } from "./contracts";
import type { SettlementContext, SettlementContextRunner } from "./context";
import { assertCostReadIn, readCostHistoryIn } from "./cost-reversals/history";
import { moneyCents, positiveMoney, settlementConflict } from "./ledger";

const version = (values: readonly CostAllocation[]) => requestFingerprint([...values].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** 只保留本合同所分金额。共用成本的其他合同仍须同时复权，不随本报告展示。 */
export function transportCostLines(business: BusinessReference, values: readonly CostAllocation[]) {
  const costs = values.map(cost => {
    const entries = cost.allocations.filter(row => row.business.kind === business.kind && row.business.id === business.id);
    if (entries.length !== 1) return settlementConflict("成本分摊与本合同缺少唯一对应行");
    return { id: cost.id, category: cost.category, taxStatus: cost.taxStatus, occurredAt: cost.occurredAt,
      replacesId: cost.replacesId, amount: entries[0].amount };
  }).sort((a, b) => a.id.localeCompare(b.id));
  return { costs, directCost: costs.length ? positiveMoney(costs.reduce((total, row) => total + moneyCents(row.amount), 0n)) : null };
}

export async function assertTransportCostsIn(context: SettlementContext, runner: SettlementContextRunner, business: BusinessReference,
  scope: TransportSettlementScope) {
  const originals: CostAllocation[] = [];
  for (const row of scope.costs) {
    const history = await readCostHistoryIn(context, runner, row.id);
    originals.push(history[history.length - 1]);
  }
  const snapshot = transportCostLines(business, originals);
  if (new Set(scope.costs.map(row => row.id)).size !== scope.costs.length || snapshot.directCost !== scope.directCost
    || requestFingerprint(snapshot.costs) !== requestFingerprint(scope.costs)) settlementConflict("结单成本快照与原分摊版本不符");
}

export async function readCloseoutCostsIn(context: SettlementContext, runner: SettlementContextRunner, business: BusinessReference) {
  const repository = context.store.settlements, enterpriseId = context.enterprise.id;
  const read = async () => CostAllocationSchema.array().parse(await repository.businessCosts(enterpriseId, business));
  const values = await read(), histories = new Map<string, CostAllocation>(), seen = new Set<string>();
  for (const value of values) {
    if (value.tenantId !== context.access.tenantId || value.enterpriseId !== enterpriseId)
      throw new MultimodalError("denied", "结单原成本越出当前企业或租户");
    if (seen.has(value.id) || !value.allocations.some(line => line.business.kind === business.kind && line.business.id === business.id))
      settlementConflict("结单原成本重复或不属于本业务分摊");
    seen.add(value.id);
    const history = await readCostHistoryIn(context, runner, value.id);
    if (requestFingerprint(history[history.length - 1]) !== requestFingerprint(value))
      throw new MultimodalError("revision_conflict", "结单当前成本与原不可变历史不一致");
    for (const [index, original] of history.entries()) {
      const known = histories.get(original.id);
      if (known && requestFingerprint(known) !== requestFingerprint(original)) settlementConflict("结单原成本历史发生变化");
      histories.set(original.id, original);
      const successor = await repository.costReplacement(enterpriseId, original.id), expected = history[index + 1];
      if (expected ? !successor || requestFingerprint(successor) !== requestFingerprint(expected) : successor !== undefined)
        throw new MultimodalError("revision_conflict", "结单原成本已有其他后继，请重新读取当前版本");
    }
  }
  if (version(await read()) !== version(values)) throw new MultimodalError("revision_conflict", "结单成本范围已变化，请重新读取");
  for (const value of histories.values()) await assertCostReadIn(context, runner, value);
  // 归零保留原税务状态；只有本合同仍承担正金额时，才计入当前成本暂估提示。
  const estimated = values.some(value => value.taxStatus === "estimated" && value.allocations.some(line =>
    line.business.kind === business.kind && line.business.id === business.id && moneyCents(line.amount) > 0n));
  // 仍按原当前版本组成报告指纹，读取完整历史本身不重开既有报告。
  return { values, estimated };
}
