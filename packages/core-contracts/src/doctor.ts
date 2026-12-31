#!/usr/bin/env node
/** 离线诊断：每次重新读取候选及同版声明；不运行包、安装宿主、迁移或发布。 */
import ts from "typescript";
import { basename, dirname } from "node:path";
import { CORE_MANIFEST_FILE as manifestFile, CoreManifestSchema, corePermissionCode, type CoreManifest } from "./manifest";
import { corePackageFiles, inspectCorePackageFiles } from "./package";
import { checkCoreCombination, CoreHostVersionsSchema, type CoreHostVersions } from "./compatibility";
import { CoreReleaseVersionSchema } from "./version";
import { CORE_BLUEPRINT_FILE as blueprintFile } from "./blueprint-review";
import { canonical } from "./blueprint-business";
import { type CoreDomainBlueprint } from "./blueprint";
import { coreResourceOpenApi, coreResourceHttp } from "./resource";
import { registerCoreHttpRoutes } from "./http";
import { Diagnostics, renderDoctorReport, type Scope, type Rule } from "./doctor-report";
import { checkExports, object, sha, SourceSet } from "./doctor-source";
import { checkBlueprint, readResources } from "./doctor-declarations";
import { checkAdmin } from "./doctor-admin";
import { checkAi, checkCombination, type StaticAi } from "./doctor-ai";
import { checkSql } from "./doctor-sql";

const manifest = "DOC-MANIFEST", auth = "DOC-AUTH", api = "DOC-OPENAPI", aiRule = "DOC-AI-SAFETY";
const manifestFix = "Core 作者按原 CoreManifestSchema 修正登记，核对固定源码、构建入口和交包清单。";
export { renderDoctorReport, rulesVersion, type DoctorReport } from "./doctor-report";
function readManifest(set: SourceSet) {
  const data = set.json(manifestFile, manifest, true);
  if (data === undefined) return;
  const parsed = CoreManifestSchema.safeParse(data);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) set.d.issue(manifest, set.where(manifestFile, issue.path, manifest),
    "清单字段不符合接入合同或缺少必需声明。", manifestFix);
}
function moduleSource(set: SourceSet, entry: string, code: Rule) {
  if (!set.read(entry)) { set.d.gap(code, { file: entry }, "登记入口不存在或不能读取"); return []; }
  const source = entry.replace(/^dist\//, "src/").replace(/\.([cm]?)js$/, ".$1ts");
  const original = [source, source + "x"].find(path => set.read(path));
  if (!original && entry.startsWith("dist")) set.d.gap(code, { file: entry }, "缺少与产物对应的原源码，不能按编译产物判定源码通过");
  const files = set.graph(original ?? entry, code);
  if (!files.length) return files;
  checkExports(set, files, code);
  if (original && original !== entry) checkExports(set, set.graph(entry, code), code);
  return files;
}
function packageChecks(set: SourceSet, core: CoreManifest, host?: CoreHostVersions) {
  const files = new Map<string, Uint8Array>();
  for (const name of corePackageFiles(core)) {
    const data = set.read(name);
    if (data) files.set(name, data);
  }
  for (const item of inspectCorePackageFiles(files, host).issues) {
    if (item.code === "checksum_mismatch") continue; // SQL 按原声明定位。
    const code = item.file === core.entries.openapi ? api : manifest;
    const pos = item.file === manifestFile && item.field ? set.where(manifestFile, item.field.split("."), manifest) : { file: item.file };
    if (item.code === "file_unavailable") set.d.gap(code, pos, "清单或归档必需文件不齐，须从同一构建补全");
    else set.d.issue(code, pos, code === api ? "OpenAPI 格式、命名空间、引用或安全声明不符。" : "原包检查未通过：" + item.code,
      code === api ? "由原动作与本地 schema 重新生成同版接口片段。" : manifestFix);
  }
}

function actionChecks(set: SourceSet, core: CoreManifest, blueprint: CoreDomainBlueprint | undefined, bound: ReturnType<typeof readResources>) {
  if (blueprint) {
    if (blueprint.coreId !== core.id || blueprint.version !== core.version || canonical(blueprint.scope) !== canonical(core.scope))
      set.d.issue(manifest, { file: manifestFile, field: "scope" }, "蓝图与清单的身份、版本或范围不符。", manifestFix);
    const allowed = new Set(core.permissions.map(p => corePermissionCode(core.id, p)));
    blueprint.permissions.forEach((p, i) => {
      if (!allowed.has(corePermissionCode(core.id, p))) set.d.issue(auth, set.read(blueprintFile)
        ? set.where(blueprintFile, ["permissions", i], auth) : { file: manifestFile, field: "permissions" },
      "业务声明引用清单外权限。", "请核对原动作与清单的资源和操作码，不能从按钮反推授权。");
    });
  }
  if (!bound) {
    for (const code of [auth, "DOC-IDEMPOTENCY", api] as const)
      set.d.gap(code, { file: core.entries.server }, "未能从入口追到原动作、路由与 DTO；旧包需补原登记和恢复依据", "unresolved");
    return;
  }
  const { resource, origins } = bound;
  const registration = registerCoreHttpRoutes([{ manifest: core, contribution: coreResourceHttp(resource) }]);
  if (!registration.ok) for (const item of registration.issues) {
    const id = item.field.replace(/^routes\./, "").replace(/\.permissions$/, "");
    set.d.issue(auth, origins.get(id) ?? { file: core.entries.server }, "HTTP 登记存在权限、版本或路由冲突。",
      "核对 registerCoreHttpRoutes、受众和原清单权限。", "error", [{ file: manifestFile, field: "entries.server" }]);
  }
  set.d.gap(auth, { file: core.entries.server }, "实核当前主体、组织、店铺、履约对象及字段权限；静态声明不授予办理权", "runtime");
  set.d.gap("DOC-IDEMPOTENCY", { file: core.entries.server }, "原键消费、并发原子性和失应答须在原业务事务核验", "runtime");
  if (!set.d.selected.has(api)) return;
  const file = core.entries.openapi;
  if (!file) { set.d.gap(api, { file: manifestFile, field: "entries.openapi" }, "HTTP 动作缺少可对照的同版文档"); return; }
  const actual = set.json(file, api, true);
  if (!object(actual)) return;
  try {
    const expected = coreResourceOpenApi(resource);
    for (const section of ["paths", "schemas"] as const) {
      const provided = actual[section];
      if (canonical(expected[section]) === canonical(provided)) continue;
      const path = Object.keys(expected[section]).find(k => !object(provided) || canonical(expected[section][k]) !== canonical(provided[k]));
      const loc = set.where(file, path ? [section, path] : [section], api);
      set.d.issue(api, { ...loc, field: section }, "包内接口片段与当前动作或 DTO 不一致。",
        "请用同一版 coreResourceOpenApi 重新生成，核对请求、响应、权限和收据，不手改产物。", "error", [{ file: core.entries.server }]);
    }
  } catch { set.d.gap(api, { file }, "无法用原转换器完整表达当前 schema，请补同版映射", "unresolved"); }
}

export interface DoctorOptions {
  scope?: Scope; host?: CoreHostVersions; baseline?: CoreManifest;
  /** 显式宿主或提供方目录（包括空目录）都选择组合检查。两者均省略时只检查单包。 */
  providers?: readonly string[];
  /** 打包器交接本次选定的字节；不读工作目录中的其他源码替归档补缺。 */
  files?: ReadonlyMap<string, Uint8Array>;
}
export function diagnoseCore(directory: string, options: DoctorOptions = {}) {
  const d = new Diagnostics(options.scope ?? "all"), set = new SourceSet(directory, d, options.files);
  const host = options.host === undefined ? undefined : CoreHostVersionsSchema.parse(options.host);
  const combination = host !== undefined || options.providers !== undefined;
  const pkg = set.json("package.json", manifest);
  const version = object(pkg) && CoreReleaseVersionSchema.safeParse(pkg.version).success ? String(pkg.version) : undefined;
  const core = d.scope === "gui" && !set.read(manifestFile) ? undefined : readManifest(set);
  const data = set.json(blueprintFile, manifest);
  const declared = data === undefined ? undefined : checkBlueprint(set, data);
  let blueprint = declared;
  const providers: StaticAi[] = [], pins: string[] = [];
  if (core && d.scope !== "gui") {
    if (object(pkg) && (version !== core.version || declared && pkg.name !== declared.packageName))
      d.issue(manifest, { file: "package.json", field: "version" }, "包名或版本与同版声明不符。", manifestFix);
    if (d.scope === "all") packageChecks(set, core, host);
    else if (host) for (const issue of checkCoreCombination([core], host).issues)
      d.issue(manifest, { file: manifestFile, field: issue.field }, "所选宿主与声明不兼容。", manifestFix);
    if (!host) d.gap(manifest, { file: manifestFile, field: "compatibility" }, "仅核版本范围，未指定宿主版本和必需能力", "unresolved", false);
    const server = moduleSource(set, core.entries.server, manifest);
    for (const file of [core.entries.events, core.entries.jobs]) if (file && file !== core.entries.server) moduleSource(set, file, manifest);
    const bound = readResources(set, server, declared);
    blueprint ??= bound?.resource.blueprint;
    actionChecks(set, core, blueprint, bound);
    if (d.selected.has("DOC-SQL")) checkSql(set, core, !!blueprint?.actions.some(a => a.sideEffect === "commit" || a.sideEffect === "draft"), options.baseline);
    if (d.selected.has(aiRule)) {
      if (!core.entries.ai) d.skip(aiRule, "原清单未选 AI");
      else {
        const main = checkAi(set, core, moduleSource(set, core.entries.ai, aiRule), bound?.resource);
        if (main) {
          for (const [index, directory] of (options.providers ?? []).entries()) {
            const p = new SourceSet(directory, d), m = readManifest(p);
            if (!m) { pins.push(p.inputs({}).digest); continue; }
            if (host) for (const issue of checkCoreCombination([m], host).issues) {
              const pos = p.where(manifestFile, issue.field.split("."), manifest);
              d.issue(manifest, { ...pos, field: "providers." + index + "." + issue.field },
                "协作提供方与指定的宿主版本或能力不兼容。", manifestFix);
            }
            // 旧包可没有 AI，不把它当成已交付协作角色。是否缺件由模板逐个节点裁定。
            if (!m.entries.ai) { pins.push(p.inputs({}).digest); continue; }
            const resource = readResources(p, moduleSource(p, m.entries.server, manifest));
            const item = checkAi(p, m, moduleSource(p, m.entries.ai, aiRule), resource?.resource);
            if (item) providers.push(item);
            pins.push(p.inputs({}).digest);
          }
          checkCombination(set, main, combination ? providers : undefined);
        }
      }
    }
  } else if (!core && d.scope !== "gui") {
    for (const code of d.selected) if (code !== manifest && code !== "DOC-UI-TOKEN")
      d.gap(code, { file: manifestFile }, "缺少有效清单，尚未核实本项适用范围");
  }
  if (d.selected.has("DOC-UI-TOKEN")) {
    const entry = core?.entries.admin ?? (!core && set.read("admin/index.tsx") ? "admin/index.tsx" : undefined);
    if (entry) checkAdmin(set, entry, blueprint, core);
    else if (core) d.skip("DOC-UI-TOKEN", "清单未声明管理端");
    else d.gap("DOC-UI-TOKEN", { file: manifestFile }, "缺少管理端入口");
  }
  return d.report(set.inputs({ version: core?.version ?? version, source: core?.source.commit,
    host: combination ? sha(canonical({ host, pins })) : undefined }));
}

export class CoreDeliveryError extends Error {}

/** 必须以将要归档的同一批字节重新跑全项，不能把外部报告当成放行依据。 */
export function verifyCoreDelivery(directory: string, files: ReadonlyMap<string, Uint8Array>, host?: CoreHostVersions,
  providers?: readonly string[]) {
  const report = diagnoseCore(directory, { files, host, providers });
  if (!report.complete) throw new CoreDeliveryError(renderDoctorReport(report));
  return report;
}

export function runDoctor(args: string[]) {
  const json = args.includes("--json"), options: DoctorOptions = {};
  let directory: string | undefined;
  const usage = "zelo-core doctor <包目录> [--scope all|server|gui|ai] [--host 宿主版本.json] [--provider 提供方目录] [--baseline 原清单.json] [--json]";
  try {
    args = args.flatMap(s => s.startsWith("--scope=") ? ["--scope", s.slice(8)] : [s]);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--json") continue;
      if (!arg.startsWith("-") && !directory) { directory = arg; continue; }
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error();
      if (arg === "--scope" && !options.scope && ["all", "server", "gui", "ui", "ai"].includes(value)) options.scope = value === "ui" ? "gui" : value as Scope;
      else if (arg === "--provider") options.providers = [...(options.providers ?? []), value];
      else if ((arg === "--host" || arg === "--baseline") && value.endsWith(".json")) {
        const input = new SourceSet(dirname(value), new Diagnostics("all")).json(basename(value), manifest, true);
        if (arg === "--host" && !options.host) {
          options.host = CoreHostVersionsSchema.parse(input);
        } else if (arg === "--baseline" && !options.baseline) options.baseline = CoreManifestSchema.parse(input);
        else throw new Error();
      } else throw new Error();
    }
    if (!directory) throw new Error();
    const report = diagnoseCore(directory, options);
    process.stdout.write((json ? JSON.stringify(report) : renderDoctorReport(report)) + "\n");
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    const failure = { ok: false, complete: false, code: "doctor_failed", reason: "参数、输入或检查失败，请核对可读的普通包目录与同版声明。", usage };
    process.stdout.write((json ? JSON.stringify(failure) : failure.reason + "\n" + usage) + "\n");
    process.exitCode = 2;
  }
}
if (require.main === module) runDoctor(process.argv.slice(2));
