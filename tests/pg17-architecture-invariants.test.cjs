/**
 * PG v1.4 数据库架构不变量与反回归总门禁（§3.6、§7.2、§7.3）。
 * 覆盖：
 * 1. 保留 PG 17 原 732 表 / 1,180 外键基线，核逐表归属、继承原行、前导索引、标识符和 public.；
 * 2. 四大独立 Core（CRM/MM/Tickets/Records）零跨平台物理外键；
 * 3. v1.4 §7.2.1 L1 专属双边桥接精确外键台账（rental-core 107、ai-extension 1+9+16、rental-legacy-ai 5+16、平台 0 反向外键）；
 * 4. PgBouncer 事务池友好与反 2PC 门禁（零会话级建议锁、零 PREPARE TRANSACTION、零 TEMP TABLE、零运行期 SET search_path）；
 * 5. PG 17 SQL 陷阱反回归（零 CAST(... AS CHAR)、零 LOCK IN SHARE MODE、零大写 jsonb_typeof）；
 * 6. 全仓非豁免零 MySQL（.env.example / docker-compose / config / *.prisma / apps+packages 源码）与配置脚本语法门禁。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

function walk(dir, filter, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", "dist-ai", "dist-mcp", "generated", ".git", "output"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, filter, out);
    else if (filter(full, entry.name)) out.push(full);
  }
  return out;
}

// 源码导出作业在 npm ci 之前运行。纯数据直接取原出口；带宿主依赖的声明只读
// 固定字面量，未知形状、缺件或目录多出 SQL 都失败，不回退到同目录文件。
const { createHash } = require("node:crypto");
const { postgresMigrationStatements, postgresStructureFromMigrations } = require("../packages/platform-core-host/src/postgres-structure.ts");
const { sources, reconcileTables, checkInheritance } = require("../scripts/ops/postgres-table-ownership.cjs");
const { MULTIMODAL_MIGRATIONS } = require("../packages/multimodal-core/src/migrations.ts");
const read = file => fs.readFileSync(path.join(ROOT, file), "utf8");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function literal(text) {
  // 只接受 JSON 材料和清单中使用的无引号字段名。
  return JSON.parse(text.replace(/([{,]\s*)([A-Za-z][A-Za-z0-9]*)\s*:/g, '$1"$2":').replace(/,\s*([}\]])/g, "$1"));
}
function declaration(source, name) {
  const match = new RegExp(`^ *(?:export )?const ${name}\\s*=\\s*([^;]+);`, "m").exec(source);
  assert.ok(match, `缺少清单声明：${name}`);
  return match[1].trim().replace(/\s+as const$/, "");
}
function platformMigrations() {
  const source = read("apps/platform-api/src/platform-data.ts");
  return literal(declaration(source, "migrations")).map(({ id, name, sha256 }) => ({
    id, name, file: `prisma/migrations/${name}/migration.sql`, sha256
  }));
}
function aiMigrations(legacy) {
  const source = read(`packages/${legacy ? "rental-legacy-ai-data" : "ai-native-data"}/src/public-data.ts`);
  const assets = literal(declaration(source, "PUBLIC_AI_DATA_FILES").replace("...BASELINE_PG_PUBLIC_AI_DATA_FILES,", ""));
  if (!legacy) assets.unshift(...literal(declaration(source, "BASELINE_PG_PUBLIC_AI_DATA_FILES")));
  const names = legacy ? ["migration"] : declaration(source, "migrations").split(":").at(-1).trim().slice(1, -1).split(",").map(s => s.trim());
  const entries = names.map(name => literal(declaration(source, name).replace(/\.\.\.PUBLIC_AI_DATA_FILES\[(\d+)\]/g,
    (_, i) => JSON.stringify(assets[i]).slice(1, -1))));
  assert.deepEqual(entries.map(({ file, sha256 }) => ({ file, sha256 })), assets.filter(asset => asset.file.endsWith(".sql")));
  return entries;
}

function ticketMigrations() {
  const source = read("packages/example-tickets-core/src/manifest.ts");
  const list = source.match(/migrations:\s*(\[[\s\S]*?\])\s*\},\s*requires:/)?.[1];
  assert.ok(list, "缺少工单 Core 选装迁移");
  return literal(list.replace(/\.\.\.\(options\.mcp \? \[(\w+)\] : \[\]\)/, "$1")
    .replace(/\bTICKETS_\w+_MIGRATION\b/g, name => declaration(source, name).replace(/^Object\.freeze\((.*)\)$/s, "$1")));
}
function mcpMigrations() {
  const entries = literal(declaration(read("packages/mcp-server/src/data-capability.ts"), "migrations").replaceAll("'", '"'));
  assert.deepEqual(entries.map(({ file, sha256, requires }) => ({ file, sha256, requires })),
    JSON.parse(read("packages/mcp-server/data-contribution.json")).sql);
  return entries;
}
function bridgeMigration() {
  const source = read("packages/platform-core-host/src/platform-bridge-data.ts");
  const sql = source.match(/const migrationSql = `([^`]*)`;/)?.[1];
  const sha256 = declaration(source, "migrationSha256").slice(1, -1);
  assert.equal(digest(sql), sha256, "平台桥接内置材料与原文摘要不符");
  const [, id, file] = source.match(/return \{ id: '([^']+)', file: '([^']+)', sha256: migrationSha256, sql: bytes \}/) ?? [];
  return { id, file, sha256 };
}

const declared = new Set();
function material(name, directory, entries, expectedTables, baseline = entries.length) {
  assert.ok(entries.length && entries.length >= baseline, `${name} 迁移缺失`);
  const files = new Set();
  let previous = "";
  const scripts = entries.map(({ id, name: ledger, file, sha256, requires = [] }) => {
    const rel = `${directory}/${file}`;
    const order = ledger ?? id;
    assert.ok(id && order > previous && requires.every(dep => files.has(dep)), `${rel} 顺序或依赖错误`);
    assert.ok(!declared.has(rel) && path.posix.normalize(rel) === rel && file.endsWith(".sql"), `${rel} 路径无效或重复`);
    const bytes = fs.readFileSync(path.join(ROOT, rel));
    assert.equal(digest(bytes), sha256, `迁移原文摘要不符：${rel}`);
    files.add(file);
    declared.add(rel);
    previous = order;
    return bytes.toString("utf8");
  });
  const ids = entries.map(entry => entry.id);
  assert.deepEqual(ids.slice().sort(), Object.keys(sources[name] ?? {}).sort(), name + " 迁移与归属清单不符");
  return { name, scripts, ids, expectedTables, baseline };
}
const extension = read("apps/rental-api/src/ai-data-schema.ts");
const extensionFiles = literal(declaration(extension, "RENTAL_AI_EXTENSION_FILES"));
const extensionMigration = literal(declaration(extension, "RENTAL_AI_EXTENSION_MIGRATION")
  .replace(/\.\.\.RENTAL_AI_EXTENSION_FILES\[(\d+)\]/, (_, i) => JSON.stringify(extensionFiles[i]).slice(1, -1)));

const MODULES = [
  material("platform", "apps/platform-api", platformMigrations(), 75, 1),
  material("ai-native-public", "packages/ai-native-data", aiMigrations(false), 75, 1),
  material("rental-core", "packages/rental-core", literal(declaration(read("packages/rental-core/src/data.ts"), "RENTAL_DATA_MIGRATIONS")), 159, 1),
  material("rental-ai-ext", "apps/rental-api", [extensionMigration], 12),
  material("rental-legacy-ai", "packages/rental-legacy-ai-data", literal(declaration(read("packages/rental-legacy-ai-data/src/artifacts.ts"), "AI_NATIVE_DATA_MIGRATIONS")), 86, 1),
  material("crm-core", "packages/crm-core", literal(declaration(read("packages/crm-core/src/manifest.ts"), "CRM_MIGRATIONS")), 120, 1),
  material("multimodal-core", "packages/multimodal-core", MULTIMODAL_MIGRATIONS, 161, 1),
  material("example-tickets", "packages/example-tickets-core", ticketMigrations(), 8, 3),
  material("example-records", "packages/example-records-core", literal(declaration(read("packages/example-records-core/src/manifest.ts"), "MIGRATIONS")), 6, 2),
  material("mcp-server", "packages/mcp-server", mcpMigrations(), 30, 5),
  material("platform-bridge", "packages/platform-core-host", [bridgeMigration()], 0, 0),
  material("legacy-public", "packages/rental-legacy-ai-data", aiMigrations(true), 0, 0)
];
const readModuleSql = mod => mod.scripts.join("\n");
const requiredChecks = new Set(["迁移清单", "跨库外键", "生成 SQL"]);
if (process.env.CI === "true") test.after(() => assert.deepEqual([...requiredChecks], [], "存在未完成的迁移检查"));

// 沿宿主解释器核完整组合。历史混装、历史公共包和当前公共包有同名对象，不能合成一张全局表。
function auditStructure(modules, baseline) {
  const materials = modules.flatMap(mod => (baseline ? mod.scripts.slice(0, mod.baseline) : mod.scripts)
    .map((script, i) => ({ source: mod.name, id: mod.ids[i], statements: postgresMigrationStatements(script) })));
  const statements = materials.flatMap(m => m.statements);
  const structural = statements.filter(sql => !/^COMMENT ON COLUMN "[^"]+"\."[^"]+" IS '(?:''|[^'])*'$/u.test(sql))
    // 示例工单 003 使用 PG 小写裸标识符；仅在结构解释时补引号。
    .map(sql => sql.replace(/^ALTER TABLE (example_tickets) ADD COLUMN (category) /, 'ALTER TABLE "$1" ADD COLUMN "$2" '));
  const tables = postgresStructureFromMigrations([structural.join(";\n") + ";"]);
  const own = new Map(tables.map(table => [table.name, table]));
  // 建表材料决定主责，归属键和外键查安装完后置约束的最终结构。
  const checked = new Map();
  for (const { source, id, statements } of materials) {
    const created = statements.flatMap(sql => {
      const name = /^CREATE\s+TABLE\s+"((?:""|[^"])+)"/i.exec(sql)?.[1].replaceAll('""', '"');
      if (!name) return [];
      assert.ok(own.has(name) && !checked.has(name), source + " 建表来源不唯一：" + name);
      return [own.get(name)];
    });
    for (const [name, rule] of reconcileTables(source, id, created)) checked.set(name, rule);
  }
  assert.deepEqual(new Set(checked.keys()), new Set(own.keys()), "有表未核归属");
  const verify = checkInheritance(own, checked);
  if (!baseline && modules.some(mod => mod.name === "platform")) {
    auditInheritedRows(own, checked, verify, modules.some(mod => mod.name === "rental-core"));
  }
  for (const sql of statements) {
    assert.doesNotMatch(sql, /\bpublic\s*\./i);
    for (const [, id] of sql.matchAll(/"((?:""|[^"])+)"/g)) {
      assert.ok(Buffer.byteLength(id.replaceAll('""', '"')) <= 63, `标识符超长：${id}`);
    }
  }
  for (const table of tables) {
    for (const fk of table.foreignKeys) {
      const target = own.get(fk.targetTable);
      assert.ok(target, `外键目标不属于所选组合：${table.name}.${fk.name}`);
      assert.ok(table.indexes.some(ix => fk.columns.every((c, i) => ix.columns[i] === c)), `外键缺前导索引：${table.name}.${fk.name}`);
    }
  }
  return tables;
}

// 只投影核归属需要的列。按每个组合的真实外键和原主键找行，保留零行、多行及不同快照。
function auditInheritedRows(tables, registered, verify, hasRental) {
  const place = { tenantId: "tenant-a", workspaceId: "shop" };
  const owner = { scope: "container", ...place };
  const rows = {
    Role: [{ id: "role", tenantId: place.tenantId }], Permission: [{ id: "permission" }],
    ai_budget_reservations: [{ id: "hold", scopeId: "consumer", scopeKind: "workspace", ...place }],
    ai_budget_policies: [{ id: "policy", scopeId: "platform" }],
    ai_knowledge_documents: [{ id: "doc", ...place }, { id: "other", ...place }],
    ai_knowledge_versions: [{ id: "version", documentId: "doc" }]
  };
  const snapshot = data => (table, where) => data[table].filter(row => Object.keys(where).every(k => row[k] === where[k]));
  const lookup = snapshot(rows);
  for (const [name, row, expected, column] of [
    ["RolePermission", { roleId: "role", permissionId: "permission" }, { scope: "tenant", tenantId: place.tenantId }, "permissionId"],
    ["ai_budget_allocations", { reservationId: "hold", policyId: "policy" },
      { scope: "ai-scope", scopeId: "consumer", scopeKind: "workspace", ...place }, "policyId"]
  ]) {
    const input = { row, owner: expected, lookup, original: null };
    verify(name, input);
    const table = tables.get(name), ref = table.foreignKeys.find(fk => fk.columns[0] === column);
    assert.throws(() => verify(name, { ...input, lookup: snapshot({ ...rows, [ref.targetTable]: [] }) }), /父行缺失/);
    // 同一子表再指向同一目标，只有原声明那一列可以不决定归属。
    const extra = new Map(tables).set(name, { ...table,
      columns: [...table.columns, { ...table.columns.find(c => c.name === column), name: "otherId" }],
      foreignKeys: [...table.foreignKeys, { ...ref, name: "additional", columns: ["otherId"] }]
    });
    const checkExtra = checkInheritance(extra, registered);
    assert.throws(() => checkExtra(name, { ...input, row: { ...row, otherId: row[column] } }), /关联行归属冲突/);
  }
  const chunk = { id: "chunk", versionId: "version" };
  const input = { row: chunk, owner, lookup, original: { row: chunk, lookup } };
  verify("ai_knowledge_chunks", input);
  const changed = snapshot({ ...rows, ai_knowledge_versions: [{ id: "version", documentId: "other" }] });
  assert.throws(() => verify("ai_knowledge_chunks", { ...input, lookup: changed }), /原行换父/);
  if (!hasRental) return;

  const order = { id: "order", ...place }, line = { id: "line", orderId: order.id, itemGroupId: "group", pricingGroupId: null };
  const rental = {
    rental_orders: [order, { id: "next", ...place }], rental_order_lines: [line, { ...line, id: "line2", orderId: "next" }],
    rental_item_groups: [{ id: "group", ...place }, { id: "away", ...place, workspaceId: "other" }],
    rental_assets: [{ id: "local", ...place, locationId: "loc" }, { id: "foreign", ...place, tenantId: "tenant-b", locationId: "loc" }]
  };
  const row = { id: "allocation", orderId: order.id, orderLineId: line.id, itemGroupId: null, assetId: "local" };
  const original = { row, lookup: snapshot(rental) };
  const check = (change, current = rental) => verify("rental_allocations", { row: { ...row, ...change }, owner, original, lookup: snapshot(current) });
  check({});
  assert.throws(() => check({ orderId: "missing" }), /父行缺失/);
  assert.throws(() => check({}, { ...rental, rental_orders: [order, order] }), /重复/);
  assert.throws(() => check({ orderLineId: "line2" }), /指向不同父对象/);
  assert.throws(() => check({ orderId: "next", orderLineId: "line2" }), /原行换父/);
  assert.throws(() => check({ assetId: "foreign" }), /关联行归属冲突/);
  assert.throws(() => check({ itemGroupId: "away" }), /关联行归属冲突/);
}

test("§7.2 原 732 表、1,180 外键及全量增量、选装、后置迁移的结构、索引与继承归属", () => {
  const actual = ["apps", "packages"].flatMap(dir => walk(path.join(ROOT, dir), file => /\.sql$/i.test(file)))
    .map(file => path.relative(ROOT, file).split(path.sep).join("/"));
  assert.deepEqual(actual.sort(), [...declared].sort(), "实际 SQL 与已审迁移清单必须双向一致");
  let totalTables = 0, totalFks = 0;
  for (const mod of MODULES) {
    const original = mod.scripts.slice(0, mod.baseline).flatMap(postgresMigrationStatements).join("\n");
    const tables = original.match(/\bCREATE\s+TABLE\b/gi)?.length ?? 0;
    assert.equal(tables, mod.expectedTables, `${mod.name} 原基线表数变化`);
    totalTables += tables;
    totalFks += original.match(/\bREFERENCES\s+"/gi)?.length ?? 0;
  }
  assert.equal(totalTables, 732);
  assert.equal(totalFks, 1180);
  const byName = new Map(MODULES.map(mod => [mod.name, mod]));
  assert.deepEqual([...byName.keys()].sort(), Object.keys(sources).sort(), "模块与表归属来源不符");
  for (const names of [
    ["platform", "rental-core", "ai-native-public", "rental-ai-ext"],
    ["platform", "rental-core", "rental-legacy-ai"], ["platform", "legacy-public"],
    ["crm-core"], ["multimodal-core"], ["example-tickets"], ["example-records"], ["mcp-server"], ["platform-bridge"]
  ]) {
    const group = names.map(name => byName.get(name));
    if (group.every(mod => mod.baseline)) auditStructure(group, true);
    auditStructure(group, false);
  }
  requiredChecks.delete("迁移清单");
});

test("§7.2.1 精确跨库物理外键台账：四大独立 Core 为 0，L1 双边桥接与平台零反向外键严丝合缝", () => {
  const byName = Object.fromEntries(MODULES.map(m => [m.name, readModuleSql(m)]));
  const tableSet = sql => new Set([...sql.matchAll(/CREATE TABLE\s+"([^"]+)"/g)].map(m => m[1]));
  const refList = sql => [...sql.matchAll(/REFERENCES\s+"([^"]+)"/g)].map(m => m[1]);

  const platTables = tableSet(byName["platform"]);
  const aiPubTables = tableSet(byName["ai-native-public"]);
  const rentalTables = tableSet(byName["rental-core"]);

  // 1. 平台零反向外键
  for (const ref of refList(byName["platform"])) {
    assert.ok(platTables.has(ref), `平台迁移不得建立反向外键指向非平台表: ${ref}`);
  }

  // 2. 四大独立 Core：0 跨平台/跨 Core 物理外键
  for (const coreName of ["crm-core", "multimodal-core", "example-tickets", "example-records"]) {
    const own = tableSet(byName[coreName]);
    const cross = refList(byName[coreName]).filter(ref => !own.has(ref));
    assert.deepEqual(cross, [], `${coreName} 存在跨界物理外键: ${cross.join(", ")}`);
  }

  // 3. v1.4 L1 专属双边桥接精确计数（防止未经评审新增任何跨库外键）
  const rentalPlatFks = refList(byName["rental-core"]).filter(ref => platTables.has(ref));
  assert.equal(rentalPlatFks.length, 107, `rental-core 平台外键应严格保持 107 条，实际 ${rentalPlatFks.length}`);

  const extOwn = tableSet(byName["rental-ai-ext"]);
  const extRefs = refList(byName["rental-ai-ext"]);
  assert.equal(extRefs.filter(r => extOwn.has(r)).length, 4);
  assert.equal(extRefs.filter(r => platTables.has(r)).length, 1);
  assert.equal(extRefs.filter(r => aiPubTables.has(r)).length, 9);
  assert.equal(extRefs.filter(r => rentalTables.has(r)).length, 16);

  const legOwn = tableSet(byName["rental-legacy-ai"]);
  const legRefs = refList(byName["rental-legacy-ai"]);
  assert.equal(legRefs.filter(r => legOwn.has(r)).length, 107);
  assert.equal(legRefs.filter(r => platTables.has(r)).length, 5);
  assert.equal(legRefs.filter(r => rentalTables.has(r)).length, 16);
  requiredChecks.delete("跨库外键");
});

test("§7.2.6 PgBouncer 事务池友好与反 2PC 门禁 + PG 17 SQL 缺陷反回归", () => {
  const srcFiles = [
    ...walk(path.join(ROOT, "apps"), f => /\.(?:ts|mts)$/.test(f)),
    ...walk(path.join(ROOT, "packages"), f => /\.(?:ts|mts)$/.test(f))
  ];
  const violations = [];
  // 登记分库演练的原生成器及同库试点的策略候选；新增 DDL 来源必须显式进入核验。
  const generated = new Map([
    ["packages/core-host/src/postgres-outbox.ts", "postgresCoreOutboxMigration"],
    ["packages/core-host/src/postgres-tenant-policy.ts", "postgresTenantPolicyStatements"],
    ["packages/platform-core-host/src/platform-local-leases.ts", "postgresCoreLeaseWatermarkMigration"],
    ["packages/platform-server/src/modules/business-components/postgres.ts", "businessComponentsMigration"],
    ["packages/platform-core-host/src/platform-bridge-data.ts", "readPlatformBridgeMigration"]
  ]);
  for (const file of srcFiles) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    const source = fs.readFileSync(file, "utf8");
    if (rel.includes("/src/") && /\b(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|TYPE|INDEX)|ALTER\s+TABLE|DROP\s+TABLE)\s+["$\w]/i.test(source)) {
      const entry = generated.get(rel);
      assert.ok(entry && source.includes(`export function ${entry}(`), `发现未经核验的生成 SQL：${rel}`);
      generated.delete(rel);
    }
    const lines = source.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (/\bpg_(?:try_)?advisory_(?:un)?lock\s*\(/i.test(line)) violations.push(`[SESSION_LOCK] ${rel}:${idx + 1}`);
      if (/\bPREPARE\s+TRANSACTION\b/i.test(line)) violations.push(`[XA_2PC] ${rel}:${idx + 1}`);
      if (/\bCREATE\s+(?:TEMP|TEMPORARY)\s+TABLE\b/i.test(line)) violations.push(`[TEMP_TABLE] ${rel}:${idx + 1}`);
      if (/\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(line)) violations.push(`[MYSQL_LOCK_IN_SHARE] ${rel}:${idx + 1}`);
      if (/CAST\s*\([^)]+\s+AS\s+CHAR\s*\)/i.test(line)) violations.push(`[PG_AS_CHAR_TRUNC] ${rel}:${idx + 1}`);
      if (/jsonb_typeof\s*\([^)]+\)\s*(?:=|!=|<>|IN)\s*\(?\s*'(?:STRING|BOOLEAN|ARRAY|NULL|INTEGER|OBJECT|NUMBER)'/.test(line)) {
        violations.push(`[PG_JSONB_TYPEOF_CASE] ${rel}:${idx + 1}`);
      }
      if (/\bSET\s+(?:LOCAL\s+)?search_path\b/i.test(line) && !rel.includes("postgres-structure") && !rel.includes("installation")) {
        violations.push(`[RUNTIME_SEARCH_PATH] ${rel}:${idx + 1}`);
      }
    });
  }
  assert.deepEqual(violations, [], `检测到 PgBouncer/PG17 反模式:\n${violations.join("\n")}`);

  assert.deepEqual([...generated.keys()], [], "生成 SQL 来源缺失");
  // 所有迁移 SQL 也禁止 CAST(... AS CHAR)
  const sqlViolations = [];
  for (const mod of MODULES) {
    const sql = readModuleSql(mod);
    if (/CAST\s*\([^)]+\s+AS\s+CHAR\s*\)/i.test(sql)) sqlViolations.push(`${mod.name}: CAST(... AS CHAR)`);
  }
  assert.deepEqual(sqlViolations, []);
  requiredChecks.delete("生成 SQL");
});

test("§3.6 非豁免零 MySQL 门禁与全量 scripts/config 语法零错误", () => {
  const envExample = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
  assert.equal(/mysql|mariadb|3306/i.test(envExample), false, ".env.example 不得包含 mysql/mariadb/3306");

  const composeFiles = fs.readdirSync(ROOT).filter(f => /^docker-compose.*\.ya?ml$/i.test(f));
  for (const f of composeFiles) {
    const content = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.equal(/mysql|mariadb|3306/i.test(content), false, `${f} 不得包含 mysql/mariadb/3306`);
  }

  const prismaFiles = [
    ...walk(path.join(ROOT, "apps"), f => f.endsWith(".prisma")),
    ...walk(path.join(ROOT, "packages"), f => f.endsWith(".prisma"))
  ];
  assert.ok(prismaFiles.length >= 6);
  for (const pf of prismaFiles) {
    const content = fs.readFileSync(pf, "utf8");
    assert.equal(/provider\s*=\s*"mysql"/i.test(content), false, `${path.relative(ROOT, pf)} 仍含 provider = "mysql"`);
  }

  const jsFiles = [
    ...walk(path.join(ROOT, "config"), f => /\.(?:cjs|js|mjs)$/.test(f)),
    ...walk(path.join(ROOT, "scripts"), f => /\.(?:cjs|js|mjs)$/.test(f))
  ];
  assert.ok(jsFiles.length >= 50);
  for (const jf of jsFiles) {
    execFileSync(process.execPath, ["--check", jf], { stdio: "pipe" });
  }
});
