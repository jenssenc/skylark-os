/** 只识别静态迁移中的关系、索引和键。不执行 SQL，不能从文件名或声明推断事务已经生效。 */
import { CORE_MANIFEST_FILE, type CoreManifest } from "./manifest";
import { coreSqlPrefix } from "./blueprint";
import { location } from "./doctor-report";
import { SourceSet, sha } from "./doctor-source";

const sql = "DOC-SQL";
const name = /"(?:[^"]|"")+"|[a-z_][\w$]*/i.source;
const ident = (s: string) => s.startsWith('"') ? s.slice(1, -1).replaceAll('""', '"') : s.toLowerCase();
const column = (s: string) => ident(s.trim().split(/\s+/)[0]);
const names = new RegExp("\\b(CREATE\\s+(?:UNIQUE\\s+)?(?:TABLE|INDEX)|CONSTRAINT|REFERENCES|ALTER\\s+TABLE|ON)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+|ONLY\\s+)?(" + name + ")(?:\\s*\\.\\s*(" + name + "))?", "gi");
const keys = new RegExp("\\b(?:PRIMARY\\s+KEY|UNIQUE(?:\\s+INDEX\\s+" + name + "\\s+ON\\s+" + name + ")?)\\s*\\(([^()]*)\\)", "gi");
const migrationFix = "Core 作者按清单顺序核对原迁移和摘要；已交付的历史不改写，新增迁移修正。";
export function checkSql(set: SourceSet, core: CoreManifest, writes: boolean, baseline?: CoreManifest) {
  const migrations = core.data.migrations, prefix = coreSqlPrefix(core.id) + "_";
  if (baseline && (baseline.id !== core.id || baseline.data.migrations.some((m, i) => m.id !== migrations[i]?.id
    || m.file !== migrations[i]?.file || m.sha256 !== migrations[i]?.sha256))) {
    set.d.issue(sql, { file: CORE_MANIFEST_FILE, field: "data.migrations" }, "原版本迁移不是当前清单的完整前缀。", migrationFix);
    return;
  }
  if (!migrations.length && !writes) { set.d.skip(sql, "没有声明迁移或持久化动作"); return; }
  let previous = -1, original = false, candidate = false;
  const created = new Set<string>();
  for (const [index, migration] of migrations.entries()) {
    const file = migration.file, source = set.text(file);
    const declared = set.where(CORE_MANIFEST_FILE, ["data", "migrations", index, "file"], sql);
    const history = index < (baseline?.data.migrations.length ?? 0);
    if (source === undefined) { set.d.gap(sql, declared, "缺少清单所列 SQL 文件"); continue; }
    if (sha(set.read(file)!) !== migration.sha256) set.d.issue(sql, declared, "迁移摘要已变化。", migrationFix);
    const serial = /(?:^|\/)(\d+)[._-]/.exec(file);
    if (serial) {
      if (!history && +serial[1] <= previous) set.d.issue(sql, declared, "迁移序号重复或倒序。", migrationFix);
      previous = +serial[1];
    }
    const text = source.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\$([\w]*)\$[\s\S]*?\$\1\$/g,
      m => m.replace(/[^\n]/g, " "));
    for (const stmt of text.matchAll(/[^;]+/g)) {
      const body = stmt[0], pos = (i: number) => location(file, source, stmt.index! + i);
      if (!body.trim()) continue;
      if (!history && !/^\s*(?:(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|ALTER\s+TABLE|COMMENT\s+ON|BEGIN|COMMIT)\b)/i.test(body))
        set.d.gap(sql, pos(body.search(/\S/)), "未解析的迁移语句，须由数据库负责人按原迁移补核", "unresolved");
      for (const match of body.matchAll(names)) {
        const kind = match[1].toUpperCase(), target = ident(match[3] ?? match[2]);
        if (kind === "ON" && !/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(body)) continue;
        const before = pos(match.index! + match[0].indexOf(match[2]));
        const local = !match[3] && (target.startsWith(prefix) || created.has(target));
        if (!history && Buffer.byteLength(target) > 63) set.d.issue(sql, before, "PostgreSQL 物理名称超过 63 字节。",
          "缩短本地标识，核对加上 Core 前缀后的表、索引与约束全名。", "error", [declared]);
        if (kind === "REFERENCES" && !local && !history) set.d.issue(sql, before, "外键指向本 Core 之外的物理表。",
          "跨域关系改用正式对象引用和原权威读取，不跨 Core 建物理外键。", "error", [declared]);
        else if (!history && !local) set.d.issue(sql, before, "新增表、索引、约束或修改目标不在本 Core 的命名空间。",
          "使用 coreSqlPrefix 派生完整名称；已有历史表请用同一 Core 的原发行清单核对。", "error", [declared]);
        if (kind.startsWith("CREATE") || kind === "CONSTRAINT") {
          if (created.has(target) && !history) set.d.issue(sql, before, "物理名称与先前声明重复。", migrationFix, "error", [declared]);
          created.add(target);
        }
      }
      if (!/\b(?:CREATE|ALTER)\s+(?:TABLE|UNIQUE\s+INDEX)\b/i.test(body)) continue;
      if (/\boperation_id\b/i.test(body)) candidate = true;
      for (const found of body.matchAll(keys)) {
        const columns = found[1].split(",").map(column);
        if (columns.length === 2 && columns[0] === "tenant_id" && columns[1] === "operation_id" && !/\bWHERE\b/i.test(body)) original = true;
      }
    }
  }
  if (writes && !original) {
    const where = { file: CORE_MANIFEST_FILE, field: "data.migrations" };
    if (candidate) set.d.issue(sql, where, "迁移含操作号但缺少租户与原操作号的完整唯一约束。",
      "复用原操作账及其唯一键，不附加动作或版本分裂同键冲突。核实列非空、唯一性及读回。 ".trim());
    else set.d.gap(sql, where, "未能从迁移核准原操作键，请核对原业务收据的表、键和读口；不要求另建表");
  }
}
