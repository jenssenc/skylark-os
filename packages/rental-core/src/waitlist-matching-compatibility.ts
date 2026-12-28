/** 需求硬条件只按客户可见的当前品类字段匹配。替代还要有原组合关系或已发布能力的正向依据。 */
import { clientItemAttributes } from "./category-client-projection";
import { cameraAccessoryFits, CAMERA_COMPATIBILITY_RULESET_VERSION, evaluateCameraCompatibility } from "./capabilities/camera-compatibility";
import { buildCapabilityEquipment } from "./equipment";
import { RentalInventoryMode, type RentalItemGroup, type RentalQuoteSnapshotV1 } from "./contracts";
import type { RentalBusinessContext } from "./configuration-basis";
import type { WaitlistPlan } from "./waitlist-matching";

function sameKit(original: RentalItemGroup, selected: RentalItemGroup) {
  const required = original.bundleComponents.filter(part => !part.optional);
  const replacements = selected.bundleComponents.filter(part => !part.optional);
  if (!required.length || replacements.length !== required.length) return false;
  const byId = new Map(original.bundleComponents.map(part => [part.itemGroupId, part]));
  const used = new Set<string>();
  for (const part of replacements) {
    const source = byId.get(part.itemGroupId);
    if (!source || source.quantity !== part.quantity) return false;
    const root = source.optional ? required.find(row => row.substitutionGroup && row.substitutionGroup === source.substitutionGroup) : source;
    if (!root || used.has(root.itemGroupId)) return false;
    used.add(root.itemGroupId);
  }
  return true;
}

export function compatibleWaitlistPlan(context: RentalBusinessContext, groups: Map<string, RentalItemGroup>,
  plan: WaitlistPlan, quote: RentalQuoteSnapshotV1): string[] | null {
  if (quote.capabilityDecisions?.some(row => row.decision !== "allow")) return null;
  const fields = context.category.businessModel.assetFields;
  const camera = quote.capabilitySnapshot?.find(row => row.code === "camera_compatibility"
    && row.implementationVersion === CAMERA_COMPATIBILITY_RULESET_VERSION);
  const equipment = buildCapabilityEquipment(groups, plan.request.lines.map(line => ({ itemGroupId: line.itemGroupId!,
    quantity: line.quantity })), fields);
  const evidence = new Set<string>();
  const family = new Map<string, number[]>();
  for (const [i, row] of plan.originals.entries()) {
    const indexes = family.get(row.lineId) ?? [];
    indexes.push(i);
    family.set(row.lineId, indexes);
  }
  for (const [index, original] of plan.originals.entries()) {
    const line = equipment[index], selected = groups.get(line.itemGroupId), expected = groups.get(original.itemGroupId);
    if (!selected || !expected || selected.status !== "enabled" || expected.status !== "enabled"
      || selected.tenantId !== quote.tenantId || expected.tenantId !== quote.tenantId
      || selected.categoryCode !== expected.categoryCode || selected.unit !== expected.unit
      || selected.inventoryMode !== expected.inventoryMode) return null;
    if (original.requirements) {
      const { attributes } = clientItemAttributes(context.category, selected.attributes);
      if (Object.entries(original.requirements).some(([key, value]) => !Object.hasOwn(attributes, key)
        || String(attributes[key]) !== value)) return null;
      evidence.add("已按当前目录核对必要规格");
    }
    const changed = selected.id !== expected.id;
    if (changed && !original.alternativeItemGroupIds?.includes(selected.id)) return null;
    const parents = original.parentLineId ? family.get(original.parentLineId) : undefined;
    if (original.parentLineId && !parents) return null;
    if (parents && (changed || parents.some(i => equipment[i].itemGroupId !== plan.originals[i].itemGroupId))) {
      if (!camera || !line.attributes.role || line.attributes.role !== expected.attributes.role
        || !parents.every(i => cameraAccessoryFits(camera.config, line, equipment[i]))) return null;
      evidence.add("已核对所选主件及附件适配关系");
    }
    if (!changed) continue;
    if (selected.inventoryMode === RentalInventoryMode.Bundle) {
      if (!sameKit(expected, selected)) return null;
      evidence.add("套装必需件逐项相同或属于原替代组");
      continue;
    }
    if (parents) continue;
    // 定价组本身只说明计价关系。替代型号还须符合已发布的可分配范围和同类规格。
    const assignment = context.pricingGroups?.some(group => group.status === "enabled" && group.tenantId === quote.tenantId
      && (!original.pricingGroupId || original.pricingGroupId === group.id)
      && group.memberItemGroupIds.includes(expected.id) && group.memberItemGroupIds.includes(selected.id));
    const dependents = plan.originals.flatMap((child, i) => child.parentLineId === original.lineId ? [equipment[i]] : []);
    const compatible = camera && line.attributes.role && line.attributes.role === expected.attributes.role
      && (dependents.length ? dependents.every(child => cameraAccessoryFits(camera.config, child, line))
        : equipment.some(other => other !== line && cameraAccessoryFits(camera.config, line, other)));
    if (compatible) evidence.add("已按原摄影器材规则核对实际组合");
    else {
      if (!assignment) return null;
      const publicFields = clientItemAttributes(context.category, expected.attributes).attributes;
      const specs = Object.keys(publicFields).filter(key => key !== "brand" && key !== "model" && key !== "manufacturer");
      if (!specs.length || !specs.every(key => selected.attributes[key] === publicFields[key])) return null;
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
