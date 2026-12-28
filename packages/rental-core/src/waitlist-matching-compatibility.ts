/** 需求硬条件只按客户可见的当前品类字段匹配。替代还要有原组合关系或已发布能力的正向依据。 */
import { clientItemAttributes } from "./category-client-projection";
import { cameraAccessoryFits, CAMERA_COMPATIBILITY_RULESET_VERSION, evaluateCameraCompatibility } from "./capabilities/camera-compatibility";
import { buildCapabilityEquipment } from "./equipment";
import { RentalInventoryMode, type RentalItemGroup, type RentalQuoteSnapshotV1 } from "./contracts";
import type { RentalBusinessContext } from "./configuration-basis";
import type { WaitlistPlan } from "./waitlist-matching";
import type { WaitlistLine } from "./waitlist";

function sameKit(original: RentalItemGroup, selected: RentalItemGroup) {
  const required = original.bundleComponents.filter(part => !part.optional);
  const replacements = selected.bundleComponents.filter(part => !part.optional);
  if (!required.length || replacements.length !== required.length) return false;
  const byId = new Map(original.bundleComponents.map(part => [part.itemGroupId, part]));
  const used = new Set<string>();
  for (const part of replacements) {
    const source = byId.get(part.itemGroupId);
    if (!source || source.quantity !== part.quantity) return false;
    const roots = source.optional ? required.filter(row => row.substitutionGroup && row.substitutionGroup === source.substitutionGroup) : [source];
    if (roots.length !== 1) return false;
    const root = roots[0];
    if (used.has(root.itemGroupId) || root.quantity !== part.quantity) return false;
    used.add(root.itemGroupId);
  }
  return true;
}

/** 在展开数量、日期和地点之前排除目录已能确定的不适用型号。附件与主件仍须按实际选行共同核实。 */
export function fitsWaitlistLine(context: RentalBusinessContext, groups: Map<string, RentalItemGroup>,
  original: WaitlistLine, id: string) {
  const selected = groups.get(id), expected = groups.get(original.itemGroupId);
  if (!selected || !expected || selected.status !== "enabled" || expected.status !== "enabled"
    || selected.tenantId !== context.profile.tenantId || expected.tenantId !== context.profile.tenantId
    || selected.categoryCode !== context.category.code || selected.categoryCode !== expected.categoryCode || selected.unit !== expected.unit
    || selected.inventoryMode !== expected.inventoryMode) return false;
  if (selected.inventoryMode === RentalInventoryMode.Bundle) {
    const required = selected.bundleComponents.filter(part => !part.optional);
    if (!required.length || required.some(part => {
      const component = groups.get(part.itemGroupId);
      return !component || component.status !== "enabled" || component.tenantId !== selected.tenantId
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
  return selected === expected || selected.inventoryMode !== RentalInventoryMode.Bundle || sameKit(expected, selected);
}

export function compatibleWaitlistPlan(context: RentalBusinessContext, groups: Map<string, RentalItemGroup>,
  plan: WaitlistPlan, quote: RentalQuoteSnapshotV1): string[] | null {
  if (quote.capabilityDecisions?.some(row => row.decision !== "allow")) return null;
  const fields = context.category.businessModel.assetFields;
  const camera = quote.capabilitySnapshot?.find(row => row.code === "camera_compatibility"
    && row.implementationVersion === CAMERA_COMPATIBILITY_RULESET_VERSION);
  const equipment = buildCapabilityEquipment(groups, plan.selections, fields);
  const evidence = new Set<string>();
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
    if (!selected || !expected || selected.tenantId !== quote.tenantId || !fitsWaitlistLine(context, groups, original, selected.id)) return null;
    if (original.requirements && Object.keys(original.requirements).length) evidence.add("已按当前目录核对必要规格");
    const changed = selected.id !== expected.id;
    if (changed && !original.alternativeItemGroupIds?.includes(selected.id)) return null;
    // 整单中其他主件适配，并不能证明指定的父行适配。原样方案也须核实客户声明的附件关系。
    if (original.parentLineId) {
      const parents = family.get(original.parentLineId);
      if (!parents || !camera || changed && (!line.attributes.role || line.attributes.role !== expected.attributes.role)
        || !parents.every(i => cameraAccessoryFits(camera.config, line, equipment[i]))) return null;
      evidence.add("已核对所选主件及附件适配关系");
    }
    if (!changed) continue;
    const before = clientItemAttributes(context.category, expected.attributes);
    const after = clientItemAttributes(context.category, selected.attributes);
    const changedFields = Object.keys(before.attributes).filter(key => Object.hasOwn(after.attributes, key)
      && before.attributes[key] !== after.attributes[key]);
    const specs = changedFields.map(key => before.attributeLabels[key] + " " + before.attributes[key] + " → " + after.attributes[key]);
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
      && (dependents ? dependents.every(i => cameraAccessoryFits(camera.config, equipment[i], line))
        : equipment.some(other => other !== line && cameraAccessoryFits(camera.config, line, other)));
    if (compatible) evidence.add("已按原摄影器材规则核对实际组合");
    else {
      if (!assignment) return null;
      const required = Object.keys(before.attributes).filter(key => key !== "brand" && key !== "model" && key !== "manufacturer");
      if (!required.length || !required.every(key => after.attributes[key] === before.attributes[key])) return null;
      evidence.add("在原可分配型号范围内且公开规格一致");
    }
  }
  // 报价 Hook 看到套装父行。候补还须复核本次实际出库的必需件与散租件组合。
  if (camera && equipment.some(row => row.inventoryMode === RentalInventoryMode.Bundle)) {
    const parts = equipment.flatMap(row => row.inventoryMode !== RentalInventoryMode.Bundle ? [row]
      : groups.get(row.itemGroupId)!.bundleComponents.filter(part => !part.optional)
        .map(part => ({ itemGroupId: part.itemGroupId, quantity: row.quantity * part.quantity })));
    if (evaluateCameraCompatibility(buildCapabilityEquipment(groups, parts, fields), camera.config).length) return null;
  }
  return [...evidence];
}
