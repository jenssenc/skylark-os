/** Rental 同库既有关系的增量核对。只从已核组合生成候选和诊断，不连库、不改原迁移或原删除动作。
 * 业务库的启用仍由数据发行、宿主观察和迁移原账决定。 */
const { createHash } = require("node:crypto");
const { postgresBtreePrefix } = require("../../packages/platform-core-host/src/postgres-structure.ts");
const source = "rental-core", migration = "rental.20261219000000-pg-initial";
const q = name => '"' + name.replaceAll('"', '""') + '"';
const list = names => names.map(q).join(", ");
const matches = (a, b) => a.length === b.length && a.every((key, i) => key === b[i]);
const required = (table, key) => table.columns.some(c => c.name === key && !c.nullable);
const isRental = rule => rule?.source === source && rule.migration === migration && rule.authority === "rental";
const nameFor = (purpose, table, keys) => "rental_scope_" + purpose + "_" + createHash("sha256")
  .update(JSON.stringify([table, keys])).digest("hex").slice(0, 16);

// 这里只固定原迁移待补强的边。? 表示原列可空。来源、作用域及主键从实际组合与逐表声明交叉核定。
function group(scope, deleteRule, updateRule, rows) {
  return rows.map(([child, column, parent, target = "id"]) => ({
    child, column: column.replace(/\?$/, ""), nullable: column.endsWith("?"), parent, target, scope, deleteRule, updateRule
  }));
}
const declared = [
  ...group("tenant", "CASCADE", "CASCADE", [
    ["client_channel_workspaces", "profileId", "client_channel_profiles"],
    ["client_wechat_identities", "channelId", "mini_program_channels"]
  ]),
  ...group("tenant", "SET NULL", "CASCADE", [
    ["customer_qualification_refs", "currentRevisionId?", "customer_qualification_revisions"],
    ["customer_qualification_revisions", "reviewId?", "customer_membership_reviews"]
  ]),
  ...group("space", "SET NULL", "CASCADE", [
    ["rental_fulfillment_locations", "operatorId?", "rental_fulfillment_operators"],
    ["rental_stock_dispositions", "inspectionId?", "rental_inspection_records"],
    ["rental_work_orders", "dispositionId?", "rental_stock_dispositions"],
    ["rental_work_orders", "orderId?", "rental_orders"]
  ]),
  ...group("space", "RESTRICT", "CASCADE", [
    ["rental_assets", "itemGroupId", "rental_item_groups"],
    ["rental_assets", "locationId", "rental_fulfillment_locations"],
    ["rental_stock_balances", "itemGroupId", "rental_item_groups"],
    ["rental_stock_balances", "locationId", "rental_fulfillment_locations"],
    ["rental_stock_ledger_entries", "itemGroupId", "rental_item_groups"],
    ["rental_stock_ledger_entries", "locationId", "rental_fulfillment_locations"],
    ["rental_orders", "fulfillmentLocationId", "rental_fulfillment_locations"],
    ["rental_reservations", "itemGroupId", "rental_item_groups"],
    ["rental_reservations", "locationId", "rental_fulfillment_locations"],
    ["rental_inspection_records", "templateId", "rental_inspection_templates"],
    ["rental_price_adjustment_plans", "planId", "rental_pricing_plans"],
    ["rental_customer_coupons", "templateId", "rental_coupon_templates"],
    ["rental_notification_logs", "templateId", "rental_notification_templates"]
  ]),
  ...group("space", "CASCADE", "CASCADE", [
    ["rental_asset_status_history", "assetId", "rental_assets"],
    ["rental_stock_dispositions", "orderId", "rental_orders"],
    ["rental_funding_events", "orderId", "rental_orders"],
    ["rental_offline_payment_registrations", "orderId", "rental_orders"],
    ["rental_payment_intents", "orderId", "rental_orders"],
    ["rental_payment_refunds", "paymentIntentId", "rental_payment_intents"],
    ["rental_order_extensions", "orderId", "rental_orders"],
    ["rental_reservations", "orderId", "rental_orders"],
    ["rental_inspection_records", "orderId", "rental_orders"],
    ["rental_rule_version_audits", "ruleVersionId", "rental_rule_versions"],
    ["rental_order_idempotency_records", "orderId?", "rental_orders"]
  ]),
  ...group("workspace", "RESTRICT", "RESTRICT", [
    ["rental_asset_control_types", "workspaceId", "business_workspaces"],
    ["rental_asset_controls", "workspaceId", "business_workspaces"],
    ["rental_asset_control_events", "workspaceId", "business_workspaces"],
    ["rental_asset_transfers", "workspaceId", "business_workspaces"],
    ["rental_asset_transfer_events", "workspaceId", "business_workspaces"],
    ["rental_asset_operating_profiles", "workspaceId", "business_workspaces"],
    ["rental_asset_operating_profile_events", "workspaceId", "business_workspaces"]
  ]),
  ...group("space", "RESTRICT", "RESTRICT", [
    ["rental_asset_controls", "assetId", "rental_assets"],
    ["rental_asset_transfers", "assetId", "rental_assets"],
    ["rental_asset_transfers", "activeAssetId?", "rental_assets"],
    ["rental_asset_transfer_events", "transferId", "rental_asset_transfers"],
    ["rental_asset_operating_profiles", "assetId", "rental_assets"],
    ["rental_asset_operating_profile_events", "assetId", "rental_asset_operating_profiles", "assetId"],
    ["rental_asset_acquisition_lines", "itemGroupId", "rental_item_groups"],
    ["rental_asset_acquisition_lines", "locationId", "rental_fulfillment_locations"],
    ["rental_operating_lot_roots", "claimId", "rental_asset_acquisition_claims"],
    ["rental_operating_lots", "itemGroupId", "rental_item_groups"],
    ["rental_operating_lots", "locationId", "rental_fulfillment_locations"],
    ["rental_receipt_costs", "id", "rental_asset_acquisition_claims"],
    ["rental_work_order_costs", "id", "rental_work_orders"]
  ])
];

function relationKeys(edge, child, parent, from, to) {
  const { scope, column, target } = edge;
  const workspace = owner => owner.scope === "container" && owner.keys.includes("workspaceId");
  const shared = ["tenantId"];
  if (scope === "space") shared.push("workspaceId");
  if (scope === "workspace" && (!workspace(from) || to.scope !== "tenant" || column !== "workspaceId"))
    throw new Error("经营空间引用与归属不符：" + child.name);
  if (scope === "tenant" && (workspace(from) && workspace(to) || ![from, to].every(owner => workspace(owner) || owner.scope === "tenant")))
    throw new Error("渠道或资质归属不符：" + child.name);
  for (const k of shared) {
    if (![from, to].every(rule => rule.keys.includes(k)) || ![child, parent].every(table => required(table, k)))
      throw new Error("缺少原归属键：" + child.name + "." + k);
  }
  // 租户当前资质可跨空间复用。修订的原审核有来源时才限定空间，不能把来源空值补成当前空间。
  if (edge.child === "customer_qualification_refs") shared.push("customerId", "qualificationType");
  let optionalScope;
  if (edge.child === "customer_qualification_revisions") {
    shared.push("customerId");
    if (!workspace(from) || !required(child, "workspaceId")
      || !parent.columns.some(col => col.name === "sourceWorkspaceId" && col.nullable))
      throw new Error("资质修订缺少原空间或审核来源声明");
    optionalScope = { column: "workspaceId", target: "sourceWorkspaceId" };
  }
  if (shared.some(k => !required(child, k) || !required(parent, k))) throw new Error("关联依据可空或缺失：" + child.name);
  return { columns: [...shared, column], targetColumns: [...shared, target], optionalScope };
}

function rentalRelations(tables, registered) {
  const pending = new Map(declared.map(edge => [edge.child + "." + edge.column, edge]));
  if (pending.size !== declared.length) throw new Error("重复申报 Rental 原关系");
  const relations = [];
  for (const child of tables.values()) {
    const from = registered.get(child.name);
    if (!isRental(from) || !from.keys.includes("tenantId")) continue;
    for (const fk of child.foreignKeys) {
      const to = registered.get(fk.targetTable);
      if (!isRental(to) || !to.keys.includes("tenantId") || fk.columns.some((c, i) => c === "tenantId" && fk.targetColumns[i] === c)) continue;
      const label = child.name + "." + fk.columns.join(","), edge = pending.get(label);
      if (!edge || edge.parent !== fk.targetTable || !matches(fk.targetColumns, [edge.target])
        || fk.deleteRule !== edge.deleteRule || fk.updateRule !== edge.updateRule
        || !child.columns.some(col => col.name === edge.column && col.nullable === edge.nullable))
        throw new Error("未核的 Rental 关系或动作变化：" + label + " → " + fk.targetTable);
      const parent = tables.get(edge.parent), identity = child.indexes.find(index => index.primary)?.columns;
      if (!parent || !identity?.length || !identity.every(c => required(child, c)) || !required(parent, edge.target)
        || !parent.indexes.some(ix => ix.unique && matches(ix.columns, fk.targetColumns)))
        throw new Error("缺少原行主键或父键不唯一：" + label);
      const keys = relationKeys(edge, child, parent, from, to);
      relations.push({ ...edge, ...keys, name: fk.name, identity, authority: from.authority });
      pending.delete(label);
    }
  }
  if (pending.size) throw new Error("原 Rental 关系缺失：" + [...pending.keys()].join(", "));
  return relations;
}

// 以子行原主键生成定位摘要；异常不导出客户资料，不猜测归属或修写历史。每条有问题的边独立留责。
function audit(edge) {
  const keys = edge.identity.map(k => "c." + q(k)).join(", ");
  const missing = "p." + q(edge.target) + " IS NULL";
  const conflicts = edge.columns.slice(0, -1).map(k => "c." + q(k) + " IS DISTINCT FROM p." + q(k));
  const reasons = conflicts.map((expr, i) => "WHEN " + expr + " THEN '" + edge.columns[i] + "'");
  if (edge.optionalScope) {
    const { column, target } = edge.optionalScope;
    const mismatch = "(p." + q(target) + " IS NOT NULL AND c." + q(column) + " IS DISTINCT FROM p." + q(target) + ")";
    conflicts.push(mismatch);
    reasons.push("WHEN " + mismatch + " THEN '" + target + "'");
  }
  return `SELECT '${edge.authority}' AS authority, '${edge.child}' AS child, '${edge.column}' AS column_name,
    '${edge.parent}' AS parent, CASE WHEN ${missing} THEN 'missing' ${reasons.join(" ")} END AS reason,
    encode(sha256(convert_to(jsonb_build_array('${edge.child}', ${keys})::text, 'UTF8')), 'hex') AS row_digest
    FROM ${q(edge.child)} c LEFT JOIN ${q(edge.parent)} p ON c.${q(edge.column)} = p.${q(edge.target)}
    WHERE c.${q(edge.column)} IS NOT NULL AND (${[missing, ...conflicts].join(" OR ")})`;
}

function candidate(tables, relations, optionalScopeGuard) {
  const additions = new Map(), constraints = [];
  function index(table, keys, unique) {
    const covers = ix => postgresBtreePrefix(ix, keys) && (!unique || ix.unique && ix.columns.length === keys.length);
    if (tables.get(table).indexes.some(covers)) return;
    const name = nameFor(unique ? "parent" : "child", table, keys);
    additions.set(name, `CREATE ${unique ? "UNIQUE " : ""}INDEX ${q(name)} ON ${q(table)} (${list(keys)})`);
  }
  for (const { child, parent, columns, targetColumns, deleteRule, updateRule } of relations) {
    index(parent, targetColumns, true);
    index(child, columns, false);
    // 原 FK 仍独占级联和置空动作；补键只在事务结束时验证最终归属。不能在父键更新时把租户/空间级联给子行，
    // 也不能对整组列 SET NULL。延迟核对使备份恢复后的约束安装次序不影响原删除语义。
    const fk = q(nameFor("fk", child, columns));
    const timing = updateRule === "CASCADE" || deleteRule !== "RESTRICT" ? " DEFERRABLE INITIALLY DEFERRED" : "";
    constraints.push(`ALTER TABLE ${q(child)} ADD CONSTRAINT ${fk} FOREIGN KEY (${list(columns)})`
      + ` REFERENCES ${q(parent)} (${list(targetColumns)}) ON DELETE NO ACTION ON UPDATE NO ACTION` + timing);
  }
  for (const { child, column, parent, optionalScope } of relations) {
    if (optionalScope) constraints.push(...optionalScopeGuard(child, column, optionalScope.column, parent, optionalScope.target).statements);
  }
  return [...additions.values(), ...constraints];
}

/** 只生成候选。宿主在已核原迁移的隔离库用同一事务先锁后查；存在异常则隔离整个候选，保留原行。
 * query 必须返回完整结果，结果缺失不能当作零异常。正式前向迁移仍需通过原版本、备份与物理观察门禁。 */
function rentalRelationPlan(tables, registered, optionalScopeGuard) {
  const relations = rentalRelations(tables, registered);
  const targets = [...new Set(relations.flatMap(edge => [edge.child, edge.parent]))].sort();
  const auditSql = relations.map(audit).join("\nUNION ALL\n");
  const statements = candidate(tables, relations, optionalScopeGuard);
  const lock = "LOCK TABLE " + list(targets) + " IN SHARE ROW EXCLUSIVE MODE";
  // previewSql 仅供原结构解释器核新旧组合；它不是已核过存量的发行材料。
  return { relations, auditSql, previewSql: statements.join(";\n") + ";", async prepareIn(query) {
    await query(lock);
    const issues = await query(auditSql);
    if (!Array.isArray(issues)) throw new Error("缺少原关系核对结果");
    return issues.length ? { state: "isolated", issues } : { state: "ready", statements: [...statements] };
  } };
}

module.exports = { rentalRelations, rentalRelationPlan };
