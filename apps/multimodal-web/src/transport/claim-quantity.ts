/** 用原异常货位复核索赔上限。只在同货物行、同单位内相加，责任及可赔数量仍由原业务核定。 */
import { z } from "zod";
import { cargoUnit, quantity } from "./delivery-review";

export const affectedPositions = z.array(z.object({ positionId: z.string().uuid(), lineId: z.string().uuid(),
  quantity: z.string(), unit: z.string() })).max(100);
type Position = z.infer<typeof affectedPositions>[number];
type Line = Omit<Position, "positionId">;

function display(amount: bigint) {
  const fraction = (amount % 1000000n).toString().padStart(6, "0").replace(/0+$/u, "");
  return String(amount / 1000000n) + (fraction ? "." + fraction : "");
}

export function groupAffected(rows: readonly Position[]) {
  const seen = new Set<string>();
  const groups = new Map<string, { unit: string; count: number; total: bigint }>();
  for (const row of rows) {
    const amount = quantity(row.quantity), group = groups.get(row.lineId);
    if (!amount || seen.has(row.positionId) || group && group.unit !== row.unit) return;
    seen.add(row.positionId);
    groups.set(row.lineId, { unit: row.unit, count: (group?.count ?? 0) + 1, total: (group?.total ?? 0n) + amount });
  }
  return groups;
}

export function affectedLabel(group: { unit: string; count: number; total: bigint }) {
  return (group.count > 1 ? group.count + " 个货位合计 " : "") + display(group.total) + cargoUnit(group.unit);
}

export function claimCargo<T extends Line>(cargo: readonly T[], affected: readonly Position[]) {
  const groups = groupAffected(affected);
  if (!groups || new Set(cargo.map(line => line.lineId)).size !== cargo.length
    || [...groups].some(([lineId, group]) => !cargo.some(row => row.lineId === lineId && row.unit === group.unit))) return;
  const result = [];
  for (const row of cargo) {
    const allocated = quantity(row.quantity), group = groups.get(row.lineId), unit = cargoUnit(row.unit);
    if (!allocated) return;
    const eligible = !affected.length || !!group;
    const limit = group && group.total < allocated ? group.total : allocated;
    const info = "合同分配 " + row.quantity + unit + " · " + (!eligible ? "不在本次异常范围"
      : (group ? "原异常涉及 " + affectedLabel(group) : "原异常未逐行登记数量") + " · 本次最多申请 " + display(limit) + unit);
    result.push({ ...row, eligible, limit: eligible ? display(limit) : undefined, info });
  }
  return result;
}
