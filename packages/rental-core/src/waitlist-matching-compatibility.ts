/** 需求硬条件只按客户可见的当前品类字段匹配。替代还要有原组合关系或已发布能力的正向依据。 */
import { clientItemAttributes } from "./category-client-projection";
import { cameraAccessoryFits, cameraAccessoryNeedsUnit, CAMERA_COMPATIBILITY_RULESET_VERSION,
  evaluateCameraCompatibility } from "./capabilities/camera-compatibility";
import { buildCapabilityEquipment } from "./equipment";
import { RentalInventoryMode, type RentalBundleComponent, type RentalCapabilityConfig, type RentalCapabilityEquipmentLine,
  type RentalItemGroup, type RentalQuoteSnapshotV1 } from "./contracts";
import type { RentalBusinessContext } from "./configuration-basis";
import type { WaitlistPlan } from "./waitlist-matching";
import type { WaitlistLine } from "./waitlist";

/** 原套装的每个必需位置只能被覆盖一次。与原换件入口一致，备选件按替代组配置的每套用量核对。 */
function kitChanges(original: RentalItemGroup, selected: RentalItemGroup) {
  const required = original.bundleComponents.filter(part => !part.optional);
  const replacements = selected.bundleComponents.filter(part => !part.optional);
  if (!required.length || replacements.length !== required.length) return;
  const byId = new Map(original.bundleComponents.map(part => [part.itemGroupId, part]));
  if (byId.size !== original.bundleComponents.length) return;
  const defaults = new Map<string, RentalBundleComponent>();
  for (const part of required) {
    if (!Number.isSafeInteger(part.quantity) || part.quantity <= 0) return;
    if (!part.substitutionGroup) continue;
    if (defaults.has(part.substitutionGroup)) return;
    defaults.set(part.substitutionGroup, part);
  }
  const used = new Set<string>();
  const changes: Array<{ from: RentalBundleComponent; to: RentalBundleComponent }> = [];
  for (const part of replacements) {
    const source = byId.get(part.itemGroupId);
    if (!source || source.quantity !== part.quantity) return;
    const root = source.optional ? source.substitutionGroup && defaults.get(source.substitutionGroup) : source;
    if (!root || used.has(root.itemGroupId)) return;
    used.add(root.itemGroupId);
    if (source.optional) changes.push({ from: root, to: part });
  }
  return changes;
}

/** 在展开数量、日期和地点之前排除目录已能确定的不适用型号。附件与主件仍须按实际选行共同核实。 */
export function fitsWaitlistLine(context: RentalBusinessContext, groups: Map<string, RentalItemGroup>,
  original: WaitlistLine, id: string, evidence?: Set<string>) {
  const selected = groups.get(id), expected = groups.get(original.itemGroupId);
  if (!selected || !expected || selected.status !== "enabled" || expected.status !== "enabled"
    || selected.tenantId !== context.profile.tenantId || expected.tenantId !== context.profile.tenantId
    || selected.categoryCode !== context.category.code || selected.categoryCode !== expected.categoryCode || selected.unit !== expected.unit
    || selected.inventoryMode !== expected.inventoryMode) return false;
  if (selected.inventoryMode === RentalInventoryMode.Bundle) {
    const required = selected.bundleComponents.filter(part => !part.optional);
    if (!required.length || required.some(part => {
      const component = groups.get(part.itemGroupId);
      return !component || !Number.isSafeInteger(part.quantity) || part.quantity <= 0
        || component.status !== "enabled" || component.tenantId !== selected.tenantId
        || component.categoryCode !== selected.categoryCode || component.inventoryMode === RentalInventoryMode.Bundle;
    })) return false;
  }
  if (original.pricingGroupId && !context.pricingGroups?.some(group => group.id === original.pricingGroupId
    && group.status === "enabled" && group.tenantId === selected.tenantId && group.memberItemGroupIds.includes(id))) return false;
  if (original.requirements) {
    const { attributes } = clientItemAttributes(context.category, selected.attributes);
    if (Object.entries(original.requirements).some(([key, value]) => !Object.hasOwn(attributes, key)
      || String(attributes[key]) !== value)) return false;
  }
  if (selected === expected || selected.inventoryMode !== RentalInventoryMode.Bundle) return true;
  const changes = kitChanges(expected, selected);
  if (!changes) return false;
  for (const { from, to } of changes) {
    const before = groups.get(from.itemGroupId), after = groups.get(to.itemGroupId);
    if (!before || !after || before.tenantId !== expected.tenantId || before.categoryCode !== expected.categoryCode
      || before.inventoryMode === RentalInventoryMode.Bundle) return false;
    const name = before.status === "enabled" ? before.name : "原必需件";
    evidence?.add(`行 ${original.lineId} 每套${name} ×${from.quantity} → ${after.name} ×${to.quantity}`);
  }
  return true;
}

interface Unit { id: string; itemGroupId: string; attributes: Record<string, unknown> }
type EquipmentResult = "verified" | "incompatible" | "incomplete";
export interface WaitlistEquipmentReview {
  required: ReadonlyMap<string, number>;
  assetFields: readonly string[];
  verify(units: readonly Unit[]): EquipmentResult;
}
type Part = RentalCapabilityEquipmentLine & Pick<WaitlistLine, "lineId" | "parentLineId" | "requirements">
  & { needsCompanion: boolean };
const maxEquipmentSlots = 128;
const maxCombinations = 32;

function fitsOverrides(part: Part, unit: Unit) {
  if (part.attributes.role !== "body" || !part.requirements) return true;
  const { mount, powerDrawW } = part.requirements;
  const { assetMountOverride, assetPowerDrawW } = unit.attributes;
  if (mount && assetMountOverride != null && assetMountOverride !== "" && assetMountOverride !== mount) return false;
  return !powerDrawW || assetPowerDrawW == null || String(assetPowerDrawW) === powerDrawW;
}

/** 只在本次已核实的连续可用实物中找一组见证。不同需求行可以互换同型号单件，同一行内只枚举组合。 */
function cameraReview(parts: Part[], config: RentalCapabilityConfig, deadline: number,
  fields: RentalBusinessContext["category"]["businessModel"]["assetFields"]): WaitlistEquipmentReview {
  const explicit = new Set<string>();
  const attributes = new Set(["assetMountOverride", "assetPowerDrawW"]);
  for (const relation of Array.isArray(config.relations) ? config.relations : []) {
    for (const ref of [relation.source, relation.target]) {
      if (ref.kind === "asset" && ref.id) explicit.add(ref.id);
      if (ref.kind === "attribute" && ref.field) attributes.add(ref.field);
    }
  }
  const assetFields = fields.filter(field => field.scope === "asset" && attributes.has(field.code)).map(field => field.code);
  const required = new Map<string, number>();
  for (const part of parts) {
    if (part.inventoryMode === RentalInventoryMode.Serialized)
      required.set(part.itemGroupId, (required.get(part.itemGroupId) ?? 0) + part.quantity);
  }
  function verify(units: readonly Unit[]): EquipmentResult {
    if (Date.now() >= deadline) return "incomplete";
    // 只有规则明确点名单件时才按编号区分。等价单件仍逐一取用，不能把三十几台同一改装型号耗成三十几次搜索。
    const pools = new Map<string, Map<string, Unit[]>>();
    const seen = new Set<string>();
    for (const unit of units) {
      if (!unit.id || seen.has(unit.id) || !required.has(unit.itemGroupId)) return "incomplete";
      seen.add(unit.id);
      const pool = pools.get(unit.itemGroupId) ?? new Map<string, Unit[]>();
      const key = explicit.has(unit.id) ? "id:" + unit.id : JSON.stringify(unit.attributes);
      const equivalent = pool.get(key) ?? [];
      equivalent.push(unit);
      pool.set(key, equivalent);
      pools.set(unit.itemGroupId, pool);
    }
    const choices: Array<{ part: Part; spare: number; pool: Unit[][] }> = [];
    const selected = parts.filter(part => part.inventoryMode !== RentalInventoryMode.Serialized);
    for (const part of parts) {
      if (part.inventoryMode !== RentalInventoryMode.Serialized) continue;
      const pool = Array.from(pools.get(part.itemGroupId)?.values() ?? []).filter(rows => fitsOverrides(part, rows[0]));
      const spare = pool.reduce((count, rows) => count + rows.length, 0) - part.quantity;
      if (spare < 0) return "incompatible";
      choices.push({ part, spare, pool });
    }
    // 先给指定改装规格的行选实物，宽松行不能把唯一合适的一件提前耗掉。
    choices.sort((a, b) => a.spare - b.spare);
    const slots = choices.flatMap(({ part, pool }) => Array.from({ length: part.quantity }, (_, index) =>
      ({ part, pool, last: index === part.quantity - 1 })));
    // 多行争用同一批实物可能始终凑不齐一整套。部分组合也计入枚举预算。
    let attempts = 0, probes = 0;
    function search(position: number, first: number): EquipmentResult {
      if (attempts >= maxCombinations || Date.now() >= deadline) return "incomplete";
      if (position === slots.length) {
        attempts++;
        if (evaluateCameraCompatibility(selected, config).length) return "incompatible";
        for (const child of selected) {
          // 独立替代行若以同单适配作为替换依据，也须在最终实物上重验，不能拿本行另一件作证。
          if (child.needsCompanion && !selected.some(parent => parent.lineId !== child.lineId
            && cameraAccessoryFits(config, child, parent))) return "incompatible";
          if (!child.parentLineId) continue;
          const parents = selected.filter(row => row.lineId === child.parentLineId);
          if (!parents.length || !parents.every(parent => cameraAccessoryFits(config, child, parent))) return "incompatible";
        }
        return "verified";
      }
      const { part, last, pool } = slots[position];
      for (let index = first; index < pool.length; index++) {
        if (++probes > maxCombinations * maxEquipmentSlots || Date.now() >= deadline) return "incomplete";
        const unit = pool[index].at(-1);
        if (!unit) continue;
        const candidate = { ...part, quantity: 1, assetId: unit.id, attributes: { ...part.attributes, ...unit.attributes } };
        if (selected.some(row => row.lineId === part.parentLineId && !cameraAccessoryFits(config, candidate, row)
          || row.parentLineId === part.lineId && !cameraAccessoryFits(config, row, candidate))) continue;
        pool[index].pop();
        selected.push(candidate);
        const result = search(position + 1, last ? 0 : index);
        if (result !== "incompatible") return result;
        selected.pop();
        pool[index].push(unit);
      }
      return "incompatible";
    }
    return search(0, 0);
  }
  return { assetFields, required, verify };
}

export function compatibleWaitlistPlan(context: RentalBusinessContext, groups: Map<string, RentalItemGroup>,
  plan: WaitlistPlan, quote: RentalQuoteSnapshotV1, deadline: number): { basis: string[]; review?: WaitlistEquipmentReview } | "incomplete" | null {
  if (quote.capabilityDecisions?.some(row => row.decision !== "allow")) return null;
  const fields = context.category.businessModel.assetFields;
  const camera = quote.capabilitySnapshot?.find(row => row.code === "camera_compatibility");
  if (camera && camera.implementationVersion !== CAMERA_COMPATIBILITY_RULESET_VERSION) return null;
  const equipment = buildCapabilityEquipment(groups, plan.selections, fields);
  const evidence = new Set<string>();
  const needsCompanion = new Set<number>();
  const canPair = (child: number, parent: number) => camera && (cameraAccessoryFits(camera.config, equipment[child], equipment[parent])
    || cameraAccessoryNeedsUnit(camera.config, equipment[child], equipment[parent]));
  const family = new Map<string, number[]>();
  const children = new Map<string, number[]>();
  for (const [i, { original: row }] of plan.selections.entries()) {
    const indexes = family.get(row.lineId) ?? [];
    indexes.push(i);
    family.set(row.lineId, indexes);
    if (row.parentLineId) {
      const accessories = children.get(row.parentLineId) ?? [];
      accessories.push(i);
      children.set(row.parentLineId, accessories);
    }
  }
  for (const [index, { original }] of plan.selections.entries()) {
    const line = equipment[index], selected = groups.get(line.itemGroupId), expected = groups.get(original.itemGroupId);
    if (!selected || !expected || selected.tenantId !== quote.tenantId || !fitsWaitlistLine(context, groups, original, selected.id, evidence)) return null;
    if (original.requirements && Object.keys(original.requirements).length) evidence.add("已按当前目录核对必要规格");
    const changed = selected.id !== expected.id;
    if (changed && !original.alternativeItemGroupIds?.includes(selected.id)) return null;
    // 整单中其他主件适配，并不能证明指定的父行适配。原样方案也须核实客户声明的附件关系。
    if (original.parentLineId) {
      const parents = family.get(original.parentLineId);
      if (!parents || !camera || changed && (!line.attributes.role || line.attributes.role !== expected.attributes.role)
        || !parents.every(i => canPair(index, i))) return null;
      evidence.add("已核对所选主件及附件适配关系");
    }
    if (!changed) continue;
    const before = clientItemAttributes(context.category, expected.attributes);
    const after = clientItemAttributes(context.category, selected.attributes);
    const keys = new Set([...Object.keys(before.attributes), ...Object.keys(after.attributes)]);
    const specs = [...keys].filter(key => before.attributes[key] !== after.attributes[key]).map(key =>
      (before.attributeLabels[key] ?? after.attributeLabels[key]) + " " + (before.attributes[key] ?? "未登记") + " → " + (after.attributes[key] ?? "未登记"));
    evidence.add([expected.name + " → " + selected.name, ...specs].join("，"));
    if (selected.inventoryMode === RentalInventoryMode.Bundle) {
      evidence.add("套装必需件逐项相同或属于原替代组");
      continue;
    }
    if (original.parentLineId) continue;
    // 定价组本身只说明计价关系。替代型号还须符合已发布的可分配范围和同类规格。
    const assignment = context.pricingGroups?.some(group => group.status === "enabled" && group.tenantId === quote.tenantId
      && (!original.pricingGroupId || original.pricingGroupId === group.id)
      && group.memberItemGroupIds.includes(expected.id) && group.memberItemGroupIds.includes(selected.id));
    const dependents = children.get(original.lineId);
    const compatible = camera && line.attributes.role && line.attributes.role === expected.attributes.role
      && (dependents ? dependents.every(i => canPair(i, index))
        : plan.selections.some((other, i) => other.original.lineId !== original.lineId && canPair(index, i)));
    if (compatible) {
      if (!dependents) needsCompanion.add(index);
      evidence.add("已按原摄影器材规则核对实际组合");
    } else {
      if (!assignment) return null;
      const required = Object.keys(before.attributes).filter(key => key !== "brand" && key !== "model" && key !== "manufacturer");
      if (!required.length || !required.every(key => after.attributes[key] === before.attributes[key])) return null;
      evidence.add("在原可分配型号范围内且公开规格一致");
    }
  }
  // 报价 Hook 看到套装父行。候补还须复核本次实际出库的必需件与散租件组合。
  if (!camera) return { basis: [...evidence] };
  // 单件逐一占位，数量型按一条器材行计。先限制展开规模，避免在配对和单件读取后才发现超限。
  const parts: Part[] = [];
  let slots = 0;
  for (const [index, row] of equipment.entries()) {
    if (Date.now() >= deadline) return "incomplete";
    const { lineId, parentLineId, requirements } = plan.selections[index].original;
    const items = row.inventoryMode !== RentalInventoryMode.Bundle ? [row] : buildCapabilityEquipment(groups,
      groups.get(row.itemGroupId)!.bundleComponents.filter(part => !part.optional)
        .map(part => ({ itemGroupId: part.itemGroupId, quantity: row.quantity * part.quantity })), fields);
    for (const item of items) {
      slots += item.inventoryMode === RentalInventoryMode.Serialized ? item.quantity : 1;
      if (slots > maxEquipmentSlots || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return "incomplete";
      parts.push({ ...item, lineId, parentLineId, needsCompanion: needsCompanion.has(index),
        requirements: row.inventoryMode === RentalInventoryMode.Bundle ? undefined : requirements });
    }
  }
  if (equipment.some(row => row.inventoryMode === RentalInventoryMode.Bundle)
    && evaluateCameraCompatibility(parts, camera.config).length) return null;
  const review = parts.some(row => row.inventoryMode === RentalInventoryMode.Serialized)
    ? cameraReview(parts, camera.config, deadline, fields) : undefined;
  return { basis: [...evidence], review };
}
