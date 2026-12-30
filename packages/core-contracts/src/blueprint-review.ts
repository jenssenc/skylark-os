/** Node 研发工具：只读本地声明和包内原清单。业务摘要不含展示文案、建议和输出顺序；
 * 生成指纹另核实际文件。这里不加载 Core 入口，不执行迁移、鉴权或业务动作。 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { CORE_CONTRACT_VERSION, CoreManifestSchema, CorePackagePathSchema, corePermissionCode } from "./manifest";
import { CoreDomainBlueprintSchema, blueprintReconcileRead, coreBlueprintSqlName, type CoreDomainBlueprint } from "./blueprint";
import { ordinaryPackageDirectory } from "./package-directory";

export const CORE_BLUEPRINT_FILE = "core.blueprint.json";
type Blueprint = CoreDomainBlueprint;
type Issue = { file: string; field: string; reason: string };
export class BlueprintError extends Error {
  constructor(readonly issues: Issue[]) { super("请核对本地蓝图及所选项目的声明"); }
}
function reject(file: string, field: string, reason: string): never {
  throw new BlueprintError([{ file, field, reason }]);
}

function readDeclaration<T>(path: string, schema: z.ZodType<T>, label: string): T {
  try {
    ordinaryPackageDirectory(dirname(path));
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return reject(label, "$", "仅接受 4 MiB 内的普通 JSON 文件");
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
    const result = schema.safeParse(value);
    if (!result.success) throw new BlueprintError(result.error.issues.map(i => ({ file: label, field: i.path.join(".") || "$",
      reason: i.code === "custom" ? i.message : i.code === "unrecognized_keys" ? "含未声明的字段" : "字段缺失、长度超限或不符合合同：" + i.code })));
    return result.data;
  } catch (error) {
    if (error instanceof BlueprintError) throw error;
    return reject(label, "$", "不能读取本地声明，请核对路径、链接和 UTF-8 JSON 格式");
  }
}

export function readBlueprint(workspace: string, file: string): Blueprint {
  const parsed = CorePackagePathSchema.safeParse(file);
  if (!parsed.success || !file.endsWith(".json") || /(?:^|\/)(?:\.[^/]+|node_modules|docs|output)(?:\/|$)/i.test(file))
    return reject("blueprint", "file", "请指定工作区内的公开 JSON 相对路径");
  return readDeclaration(resolve(workspace, file), CoreDomainBlueprintSchema, file);
}

const canonical = (value: unknown) => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);
const byKey = <T>(items: T[], key: (item: T) => string) => Object.fromEntries(items.map(item => [key(item), item]));
const sorted = <T>(values: T[]) => [...values].sort();

// 身份明确的清单项按键比较。检查点和一次动作内的事件保留顺序，不靠排序掩盖先后变化。
function businessView(b: Blueprint) {
  const code = (p: { resource: string; action: string }) => corePermissionCode(b.coreId, p);
  return {
    contractVersion: CORE_CONTRACT_VERSION, format: b.format, coreId: b.coreId, packageName: b.packageName,
    version: b.version, scope: b.scope, pendingRules: sorted(b.pendingRules),
    permissions: Object.fromEntries(b.permissions.map(p => [code(p), p.grant])),
    entities: byKey(b.entities.map(({ name: _name, states, precision, storage, ...entity }) => ({ ...entity,
      states: byKey(states, s => s.id), precision: byKey(precision, f => f.field), storage: storage && {
        table: storage.table, indexes: sorted(storage.indexes), constraints: sorted(storage.constraints) }
    })), e => e.id),
    actions: byKey(b.actions.map(a => ({ ...a, reconcileRead: blueprintReconcileRead(a), permissions: sorted(a.permissions), scopeKinds: sorted(a.scopeKinds),
      audiences: sorted(a.audiences), entries: sorted(a.entries), from: sorted(a.from) })), a => a.actionId),
    events: byKey(b.events.map(({ title: _title, fields, readPermissions, ...event }) => ({ ...event,
      fields: byKey(fields, f => f.id), readPermissions: sorted(readPermissions.map(code)) })), e => e.type + "@" + e.version),
    pages: byKey(b.pages.map(({ title: _title, menu, permissions, actions, ...page }) => ({ ...page,
      menu: !!menu, permissions: sorted(permissions.map(code)), actions: byKey(actions, a => a.actionId) })), p => p.host + ":" + p.id)
  };
}

export function blueprintHash(b: Blueprint) {
  return createHash("sha256").update(canonical(businessView(b))).digest("hex");
}

type Change = { field: string; before: unknown; after: unknown };
function changes(before: unknown, after: unknown, path = "", result: Change[] = []): Change[] {
  if (before === after) return result;
  if (before && after && typeof before === "object" && typeof after === "object") {
    const left = new Map(Object.entries(before)), right = new Map(Object.entries(after));
    for (const key of sorted([...new Set([...left.keys(), ...right.keys()])]))
      changes(left.get(key), right.get(key), path + "/" + key, result);
  } else result.push({ field: path, before, after });
  return result;
}

/** 存量只比较明确给出的包和清单，不执行动态工厂，不根据目录名或依赖推测已开放入口。 */
export function inspectBlueprintProject(b: Blueprint, directory: string) {
  const root = ordinaryPackageDirectory(directory);
  const present = (file: string) => !!lstatSync(join(root, file), { throwIfNoEntry: false });
  const known: string[] = [], unknown = ["实际路由、业务事务、原键读回、宿主插槽及当前授权"], conflicts: Issue[] = [];
  function compare(file: string, field: string, actual: unknown, expected: unknown) {
    if (canonical(actual) !== canonical(expected)) conflicts.push({ file, field, reason: "与蓝图不一致，请核对原声明和本次增量" });
    else known.push(file + ":" + field);
  }
  const pkg = readDeclaration(join(root, "package.json"), z.object({ name: z.string(), version: z.string() }).passthrough(), "package.json");
  compare("package.json", "name", pkg.name, b.packageName);
  compare("package.json", "version", pkg.version, b.version);
  if (present("core.scaffold.json")) {
    const scaffold = readDeclaration(join(root, "core.scaffold.json"), z.object({ id: z.string(), packageName: z.string() }).passthrough(), "core.scaffold.json");
    compare("core.scaffold.json", "id", scaffold.id, b.coreId);
    compare("core.scaffold.json", "packageName", scaffold.packageName, b.packageName);
  }
  const file = "core.manifest.json";
  const optional: string[] = [];
  if (present(file)) {
    const m = readDeclaration(join(root, file), CoreManifestSchema, file);
    compare(file, "id", m.id, b.coreId);
    compare(file, "version", m.version, b.version);
    compare(file, "scope", m.scope, b.scope);
    const existing = new Set(m.permissions.map(p => corePermissionCode(m.id, p)));
    const requested = new Set(b.permissions.map(p => corePermissionCode(b.coreId, p)));
    for (const code of requested) {
      if (existing.has(code)) known.push("permissions:" + code);
      else conflicts.push({ file, field: "permissions:" + code, reason: "原清单未登记此权限" });
    }
    for (const code of existing) if (!requested.has(code)) unknown.push("蓝图未覆盖原权限 " + code);
    for (const name of ["admin", "ai", "events"] as const) {
      if (m.entries[name]) known.push(file + ":entries." + name);
      else optional.push(name);
    }
  } else unknown.push("缺少静态 core.manifest.json，未核清单身份、作用域、权限及选装入口");
  const additions = [{ file: CORE_BLUEPRINT_FILE, action: present(CORE_BLUEPRINT_FILE) ? "conflict" : "create" }];
  return { known, unknown, optional, conflicts, additions };
}

export function reviewBlueprint(b: Blueprint, before?: Blueprint, directory?: string) {
  const project = directory ? inspectBlueprintProject(b, directory) : undefined;
  const business = businessView(b);
  const differences = before ? changes(businessView(before), business) : [];
  const sqlNames = b.entities.flatMap(e => !e.storage ? [] : [e.storage.table, ...e.storage.indexes, ...e.storage.constraints]
    .map(name => ({ entity: e.id, name: coreBlueprintSqlName(b.coreId, name) })));
  const hash = blueprintHash(b);
  return { format: "zelo-core-blueprint-review-1", blueprintHash: hash, contractVersion: CORE_CONTRACT_VERSION,
    status: project?.conflicts.length ? "conflict" : "checked", scope: "declaration_only", business,
    ...(before && { beforeHash: blueprintHash(before) }), differences, needsConfirmation: !before || differences.length > 0,
    sqlNames, project, suggestions: b.suggestions ?? [] };
}

// 审阅文案按纯文本展示；不把声明中的自由文本当成 Markdown 链接、HTML 或命令。
const plain = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/([\\*_[\]{}|<>!&\x60#~:])/g, "\\$1");
export function renderBlueprintReview(b: Blueprint, review: ReturnType<typeof reviewBlueprint>) {
  const lines = ["# " + b.coreId + " · " + b.version + " 业务蓝图", "",
    "合同 " + review.contractVersion + " · blueprintHash: " + review.blueprintHash,
    "", "只核对声明。业务确认、生成计划和运行时批准分别办理。", "", "## 业务动作、审批与范围", "",
    "范围：" + (b.scope.kind === "tenant" ? "租户" : "容器 " + b.scope.containerType + (b.scope.tenantScope ? "，另含租户范围" : "，必须提供容器")), ""];
  for (const a of b.actions) {
    lines.push("- " + a.entity + " / " + a.actionId + "@" + a.version + "（" + a.sideEffect + "）：" + a.approvalPolicy
      + (a.approvalBasis ? "，依据 " + a.approvalBasis : "") + "；" + a.permissions.join("、")
      + "；" + a.audiences.join("、") + " / " + a.scopeKinds.join("、") + " / " + a.projectionPolicy
      + "；入口：" + (a.entries.join("、") || "未开放") + "；" + a.inputSchema + " → " + a.outputSchema
      + (a.preconditions.length ? "；检查：" + a.preconditions.join(" → ") : "")
      + (a.from.length || a.to ? "；状态：" + (a.from.join("、") || "新建") + " → " + (a.to ?? "保持") : "")
      + (a.receiptReaderActionId ? "；按 " + a.idempotencyPolicy + " 核对 " + a.receiptReaderActionId : "")
      + (a.events.length ? "；事件：" + a.events.map(e => e.type + "@" + e.version).join("、") : ""));
  }
  lines.push("", "## 待确认规则", "", ...b.pendingRules.map(r => "- " + plain(r)));
  if (!b.pendingRules.length) lines.push("未列出待确认项。");
  if (review.beforeHash) {
    lines.push("", "## 相对原蓝图的业务变化", "", "原摘要：" + review.beforeHash, "");
    if (!review.differences.length) lines.push("业务声明一致。");
    else lines.push("以下变化需重新确认：", "", ...review.differences.map(d =>
      "- " + d.field + "：" + plain(canonical(d.before) ?? "未声明") + " → " + plain(canonical(d.after) ?? "未声明")));
  }
  lines.push("", "## 对象与权限", "");
  for (const e of b.entities) lines.push("- " + plain(e.name) + "（" + e.id + "，前缀 " + plain(e.keyPrefix) + "），初态 "
    + e.initialState + "；" + e.states.map(s => s.id + (s.terminal ? "（终态）" : "")).join("、")
    + e.precision.map(p => "；" + p.field + " " + p.kind + "(" + p.precision + "," + p.scale + ") " + plain(p.unit)).join(""));
  for (const p of b.permissions) lines.push("- " + corePermissionCode(b.coreId, p) + "：" + plain(p.name)
    + (p.grant === "member" ? "（成员可分配）" : "（租户管理级）"));
  if (b.pages.length) lines.push("", "## 页面和操作", "", ...b.pages.map(p => "- " + p.host + " " + p.path + "（" + p.container
    + "），读权：" + (p.permissions.map(x => corePermissionCode(b.coreId, x)).join("、") || "沿宿主准入")
    + "；" + (p.actions.map(a => a.slot + " / " + a.actionId).join("、") || "无操作")));
  const project = review.project;
  if (project) lines.push("", "## 存量对照", "", ...project.known.map(s => "- 已核：" + s),
    ...project.optional.map(s => "- 原清单未选装：" + s), ...project.unknown.map(s => "- 待核：" + s),
    ...project.conflicts.map(i => "- 冲突：" + i.file + " / " + i.field + "：" + i.reason),
    ...project.additions.map(i => "- 增量预览：" + i.file + (i.action === "create" ? " 可新增" : " 已存在，不覆盖")));
  lines.push("", "## 可选复用建议", "", ...(b.suggestions ?? []).map(s => "- " + s.id + "：" + plain(s.description)
    + (s.accepted === undefined ? "" : s.accepted ? "（已采纳）" : "（未采纳）")));
  if (!b.suggestions?.length) lines.push("暂无。");
  return lines.join("\n") + "\n";
}
