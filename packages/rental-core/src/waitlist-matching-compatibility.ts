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

/** 同一次目录观察内复用启用的价组成员及默认计价单位。正式试算和事务复核仍走原报价入口。 */
export function waitlistPricing(context: RentalBusinessContext) {
  const byGroup = new Map<string, Set<string>>();
  const byModel = new Map<string, string[]>();
  const defaults = new Map<string, WaitlistLine["pricingUnit"]>();
  for (const group of context.pricingGroups ?? []) {
    if (group.status !== "enabled" || group.tenantId !== context.profile.tenantId) continue;
    const members = new Set(group.memberItemGroupIds);
    byGroup.set(group.id, members);
    defaults.set(group.id, group.defaultPricingUnit);
    for (const id of members) {
      const parents = byModel.get(id) ?? [];
      parents.push(group.id);
      byModel.set(id, parents);
    }
  }
  const includes = (price: string, model: string) => byGroup.get(price)?.has(model) === true;
  return {
    includes,
    defaultUnit: (price?: string) => price ? defaults.get(price) : context.settings.pricing.defaultUnit,
    shared: (expected: string, selected: string, price?: string) => price
      ? includes(price, expected) && includes(price, selected)
      : byModel.get(expected)?.some(id => includes(id, selected)) === true
  };
}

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
  original: WaitlistLine, id: string, evidence?: Set<string>, pricing = waitlistPricing(context)) {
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
  if (original.pricingGroupId && !pricing.includes(original.pricingGroupId, id)) return false;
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
  & { needsCompanion: boolean; bundleId?: string };
const maxEquipmentSlots = 128;
const maxCombinations = 32;

function fitsOverrides(part: Part, unit: Unit) {
  if (part.attributes.role !== "body" || !part.requirements) return true;
  const { mount, powerDrawW } = part.requirements;
  const { assetMountOverride, assetPowerDrawW } = unit.attributes;
  if (mount && assetMountOverride != null && assetMountOverride !== "" && assetMountOverride !== mount) return false;
  return !powerDrawW || assetPowerDrawW == null || String(assetPowerDrawW) === powerDrawW;
}

/** 父、附件行填的是各自总量。按适配边配足较少一侧，余下的每件也必须有适配对象。
 * 例如两套各有自己的镜头可分别配对，不能把唯一适配的那支同时分给两台机身。
 * 数量件沿行容量匹配，避免将成批电池展开成逐件节点。 */
function coversPairs(children: Part[], family: Part[], fits: (child: Part, parent: Part) => boolean) {
  // 额外镜头要配给套装中的机身，不能要求它也适配套内电池。每种被选套装都须有目标，
  // 命中的型号保留全部实物，避免仅一台改装机兼容时把其余机身从需量中删掉。
  const columns = family.map(parent => ({ parent, links: children.map(child => fits(child, parent)) }));
  const targets = new Map<string, Set<string>>();
  for (const { parent, links } of columns) {
    if (!parent.bundleId) continue;
    const models = targets.get(parent.bundleId) ?? new Set<string>();
    if (links.includes(true)) models.add(parent.itemGroupId);
    targets.set(parent.bundleId, models);
  }
  if ([...targets.values()].some(models => !models.size)) return false;
  const selected = columns.filter(({ parent }) => !parent.bundleId || targets.get(parent.bundleId)!.has(parent.itemGroupId));
  const parents = selected.map(row => row.parent);
  const allowed = children.map((_, i) => selected.map(row => row.links[i]));
  if (allowed.some(row => !row.includes(true)) || parents.some((_, j) => !allowed.some(row => row[j]))) return false;
  if (children.length === 1 || parents.length === 1 || allowed.every(row => !row.includes(false))) return true;
  const count = (rows: Part[]) => rows.reduce((sum, row) => sum + row.quantity, 0);
  let needed = Math.min(count(children), count(parents));
  const firstParent = children.length + 1, sink = firstParent + parents.length;
  const remaining = Array.from({ length: sink + 1 }, () => new Float64Array(sink + 1));
  for (const [i, child] of children.entries()) {
    remaining[0][i + 1] = child.quantity;
    for (const [j, parent] of parents.entries()) {
      if (allowed[i][j]) remaining[i + 1][firstParent + j] = Math.min(child.quantity, parent.quantity);
    }
  }
  parents.forEach((parent, j) => { remaining[firstParent + j][sink] = parent.quantity; });
  // 反向边允许把已试配的通用附件让给别的主件，避免贪心占掉唯一兼容位置。
  while (needed > 0) {
    const previous = new Int32Array(sink + 1).fill(-1);
    const queue = [0];
    for (const from of queue) {
      if (previous[sink] !== -1) break;
      for (let to = 1; to <= sink; to++) {
        if (remaining[from][to] <= 0 || previous[to] !== -1) continue;
        previous[to] = from;
        queue.push(to);
      }
    }
    if (previous[sink] === -1) return false;
    let amount = needed;
    for (let to = sink; to; to = previous[to]) amount = Math.min(amount, remaining[previous[to]][to]);
    for (let to = sink; to; to = previous[to]) {
      const from = previous[to];
      remaining[from][to] -= amount;
      remaining[to][from] += amount;
    }
    needed -= amount;
  }
  return true;
}

function verifiedPairs(parts: Part[], config: RentalCapabilityConfig) {
  const families = new Map<string, Part[]>();
  const fits = (child: Part, parent: Part) => cameraAccessoryFits(config, child, parent, parts);
  for (const part of parts) {
    // 独立替代行不能拿本行的另一件作兼容依据。
    if (part.needsCompanion && !parts.some(other => other.lineId !== part.lineId && fits(part, other))) return false;
    const family = families.get(part.lineId);
    if (family) family.push(part);
    else families.set(part.lineId, [part]);
  }
  for (const children of families.values()) {
    const parentId = children[0].parentLineId;
    if (!parentId) continue;
    const parents = families.get(parentId);
    if (!parents || !coversPairs(children, parents, fits)) return false;
  }
  return true;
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
  function compatibleEquipment(selected: Part[]) {
    // 唯一实物和父附件需量已逐件核实。通用规则按等价型号累计数量，避免两台同款被当成两个未指定目标。
    // 规则点名的单件与不同改装属性始终独立，不能在合并时消掉单件关系或实际功率。
    const equipment = new Map<string, RentalCapabilityEquipmentLine>();
    for (const part of selected) {
      const assetId = part.assetId && explicit.has(part.assetId) ? part.assetId : undefined;
      const attributes = Object.entries(part.attributes).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      const key = JSON.stringify([part.itemGroupId, assetId, attributes]);
      const previous = equipment.get(key);
      if (previous) previous.quantity += part.quantity;
      else equipment.set(key, { ...part, assetId });
    }
    return !evaluateCameraCompatibility([...equipment.values()], config).length;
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
    const outstanding = new Map<string, number>();
    for (const part of parts) {
      if (part.inventoryMode !== RentalInventoryMode.Serialized) continue;
      outstanding.set(part.lineId, (outstanding.get(part.lineId) ?? 0) + part.quantity);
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
        const valid = verifiedPairs(selected, config) && compatibleEquipment(selected);
        if (Date.now() >= deadline) return "incomplete";
        return valid ? "verified" : "incompatible";
      }
      const { part, last, pool } = slots[position];
      for (let index = first; index < pool.length; index++) {
        if (++probes > maxCombinations * maxEquipmentSlots || Date.now() >= deadline) return "incomplete";
        const unit = pool[index].at(-1);
        if (!unit) continue;
        const candidate = { ...part, quantity: 1, assetId: unit.id, attributes: { ...part.attributes, ...unit.attributes } };
        // 父行还没配齐时，下一台可能才是这件附件的目标。只有父行已完整才可提前排除。
        if (part.parentLineId && !outstanding.get(part.parentLineId) && !selected.some(row =>
          row.lineId === part.parentLineId && cameraAccessoryFits(config, candidate, row, selected))) continue;
        const left = outstanding.get(part.lineId)!;
        outstanding.set(part.lineId, left - 1);
        pool[index].pop();
        selected.push(candidate);
        const result = search(position + 1, last ? 0 : index);
        if (result !== "incompatible") return result;
        selected.pop();
        pool[index].push(unit);
        outstanding.set(part.lineId, left);
      }
      return "incompatible";
    }
    return search(0, 0);
  }
  return { assetFields, required, verify };
}

export function compatibleWaitlistPlan(context: RentalBusinessContext, groups: Map<string, RentalItemGroup>,
  plan: WaitlistPlan, quote: RentalQuoteSnapshotV1, deadline: number,
  pricing = waitlistPricing(context)): { basis: string[]; review?: WaitlistEquipmentReview } | "incomplete" | null {
  if (quote.capabilityDecisions?.some(row => row.decision !== "allow")) return null;
  const fields = context.category.businessModel.assetFields;
  const camera = quote.capabilitySnapshot?.find(row => row.code === "camera_compatibility");
  if (camera && camera.implementationVersion !== CAMERA_COMPATIBILITY_RULESET_VERSION) return null;
  const equipment = buildCapabilityEquipment(groups, plan.selections, fields);
  const evidence = new Set<string>();
  // 报价看到套装父行，指定附件须沿本次实际必需件配对。目录排查与实物复核复用同一份展开。
  const expanded: Part[][] = [];
  let slots = 0;
  if (camera) for (const [index, row] of equipment.entries()) {
    if (Date.now() >= deadline) return "incomplete";
    const { lineId, parentLineId, requirements } = plan.selections[index].original;
    const bundle = row.inventoryMode === RentalInventoryMode.Bundle;
    const items = !bundle ? [row] : buildCapabilityEquipment(groups,
      groups.get(row.itemGroupId)!.bundleComponents.filter(part => !part.optional)
        .map(part => ({ itemGroupId: part.itemGroupId, quantity: row.quantity * part.quantity })), fields);
    if (!items.length) return null;
    const parts: Part[] = [];
    for (const item of items) {
      slots += item.inventoryMode === RentalInventoryMode.Serialized ? item.quantity : 1;
      if (slots > maxEquipmentSlots || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return "incomplete";
      parts.push({ ...item, lineId, parentLineId, needsCompanion: false,
        ...(bundle ? { bundleId: row.itemGroupId } : { requirements }) });
    }
    expanded.push(parts);
  }
  const canPair = (child: number, parent: number) => camera && expanded[child].every(accessory =>
    expanded[parent].some(target => cameraAccessoryFits(camera.config, accessory, target)
      || cameraAccessoryNeedsUnit(camera.config, accessory, target)));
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
    if (!selected || !expected || selected.tenantId !== quote.tenantId
      || !fitsWaitlistLine(context, groups, original, selected.id, evidence, pricing)) return null;
    if (original.requirements && Object.keys(original.requirements).length) evidence.add("已按当前目录核对必要规格");
    const changed = selected.id !== expected.id;
    if (changed && !original.alternativeItemGroupIds?.includes(selected.id)) return null;
    // 整单中其他主件适配，并不能证明指定的父行适配。原样方案也须核实客户声明的附件关系。
    if (original.parentLineId) {
      const parents = family.get(original.parentLineId);
      if (!parents || !camera || changed && selected.inventoryMode !== RentalInventoryMode.Bundle
        && (!line.attributes.role || line.attributes.role !== expected.attributes.role)
        || !parents.some(i => canPair(index, i))) return null;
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
    const assignment = pricing.shared(expected.id, selected.id, original.pricingGroupId);
    const dependents = children.get(original.lineId);
    const compatible = camera && line.attributes.role && line.attributes.role === expected.attributes.role
      && (dependents ? dependents.some(i => canPair(i, index))
        : plan.selections.some((other, i) => other.original.lineId !== original.lineId && canPair(index, i)));
    if (compatible) {
      if (!dependents) for (const part of expanded[index]) part.needsCompanion = true;
      evidence.add("已按原摄影器材规则核对实际组合");
    } else {
      // 当同单含机身时，不能凭同价、同卡口就把缺像场或配对凭据的镜头列为可替代。
      if (!assignment || expected.attributes.role === "lens" && equipment.some(row => row.attributes.role === "body"
        || groups.get(row.itemGroupId)?.bundleComponents.some(part => !part.optional
          && groups.get(part.itemGroupId)?.attributes.role === "body"))) return null;
      const required = Object.keys(before.attributes).filter(key => key !== "brand" && key !== "model" && key !== "manufacturer");
      if (!required.length || !required.every(key => after.attributes[key] === before.attributes[key])) return null;
      evidence.add("在原可分配型号范围内且公开规格一致");
    }
  }
  if (!camera) return { basis: [...evidence] };
  const parts = expanded.flat();
  const review = parts.some(row => row.inventoryMode === RentalInventoryMode.Serialized)
    ? cameraReview(parts, camera.config, deadline, fields) : undefined;
  // 档案级未命中单件关系不能截断实物核验。纯数量清单也须复核拆配后的实际总量。
  if (!review && (!verifiedPairs(parts, camera.config) || evaluateCameraCompatibility(parts, camera.config).length)) return null;
  return { basis: [...evidence], review };
}
