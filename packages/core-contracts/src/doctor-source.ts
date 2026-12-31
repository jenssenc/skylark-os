/** 只读本次选择的普通文件。编译器只消费已读字符串，不加载项目配置、依赖、插件或业务代码。 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { basename, posix, resolve } from "node:path";
import ts from "typescript";
import { CORE_ARCHIVE_LIMITS } from "./archive";
import { ordinaryPackageDirectory } from "./package-directory";
import { isRepositorySourcePath } from "./repository-source";
import { type At, type Rule, Diagnostics, publicPath } from "./doctor-report";

export const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function at(node: ts.Node): At {
  const src = node.getSourceFile(), start = src.getLineAndCharacterOfPosition(node.getStart(src));
  return { file: src.fileName, line: start.line + 1, column: start.character + 1 };
}
export function walk(node: ts.Node, visit: (child: ts.Node) => void) {
  visit(node);
  ts.forEachChild(node, child => { walk(child, visit); });
}
export function key(node: ts.Node | undefined) {
  return node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) ? node.text : undefined;
}
export function field(node: ts.Node | undefined, name: string) {
  if (!node || !ts.isObjectLiteralExpression(node)) return;
  for (const p of node.properties) if (ts.isPropertyAssignment(p) && key(p.name) === name) return p.initializer;
}
export class SourceSet {
  private readonly root: string;
  private readonly bytes = new Map<string, Uint8Array>();
  // 只在本次候选内记住探测失败的扩展名；下一次检查必须重新读取。
  private readonly absent = new Set<string>();
  private readonly resolved = new Map<string, string | undefined>();
  private total = 0;
  private readonly syntax = new Map<string, ts.SourceFile>();
  readonly traces = new Map<string, At[]>();
  constructor(directory: string, readonly d: Diagnostics, readonly fixed?: ReadonlyMap<string, Uint8Array>) {
    this.root = ordinaryPackageDirectory(directory);
  }
  read(file: string): Uint8Array | undefined {
    const cached = this.bytes.get(file);
    if (cached) return cached;
    if (this.absent.has(file)) return;
    this.absent.add(file);
    if (publicPath(file) !== file && ![".gitignore", ".gitattributes"].includes(file)) return;
    const path = resolve(this.root, file);
    if (!this.fixed && !isRepositorySourcePath(this.root, path)) return;
    const stat = this.fixed ? undefined : lstatSync(path, { throwIfNoEntry: false });
    const len = this.fixed ? this.fixed.get(file)?.length : stat?.isFile() && !stat.isSymbolicLink() ? stat.size : undefined;
    if (len === undefined) return;
    if (len > CORE_ARCHIVE_LIMITS.fileBytes || this.total + len > CORE_ARCHIVE_LIMITS.totalBytes
      || this.bytes.size >= CORE_ARCHIVE_LIMITS.files) throw new Error("输入超过单包上限");
    const data = this.fixed?.get(file) ?? readFileSync(path);
    if (data.length !== len) throw new Error("输入已变化");
    this.total += len;
    this.bytes.set(file, data);
    return data;
  }
  text(file: string) {
    const data = this.read(file);
    return data && new TextDecoder("utf-8", { fatal: true }).decode(data);
  }
  json(file: string, code: Rule, required = false): unknown {
    try {
      const text = this.text(file);
      if (text === undefined) {
        if (required) this.d.gap(code, { file }, "缺少可读的包内声明，请提供同一候选的原始文件");
        return;
      }
      if (text.length > 4 * 1024 * 1024) throw new Error();
      return JSON.parse(text);
    } catch { this.d.gap(code, { file }, "请检查文件类型、大小、UTF-8 编码和 JSON 语法", "parse_failed"); }
  }
  parse(file: string, code: Rule) {
    const prior = this.syntax.get(file);
    if (prior) return prior;
    const text = this.text(file);
    if (text === undefined) return;
    const src = ts.createSourceFile(file, text, { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone }, true);
    const errors = (src as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
    if (errors?.length) {
      const pos = src.getLineAndCharacterOfPosition(errors[0].start ?? 0);
      this.d.gap(code, { file, line: pos.line + 1, column: pos.character + 1 }, "源码无法完整解析，请核对首个语法错误", "parse_failed");
    }
    this.syntax.set(file, src);
    return src;
  }
  /** JSON 位置只跟随正式字段或下标，不转出未知键。缺字段时定位其父对象。 */
  where(file: string, path: (string | number)[], code: Rule): At {
    const first = this.parse(file, code)?.statements[0];
    let node = first && ts.isExpressionStatement(first) ? first.expression : undefined;
    for (const part of path) {
      if (!node) break;
      const next: ts.Expression | undefined = typeof part === "number" && ts.isArrayLiteralExpression(node)
        ? node.elements[part] : field(node, String(part));
      if (!next) break;
      node = next;
    }
    return { ...(node ? at(node) : { file }), field: path.join(".") || "$" };
  }
  relative(file: string, specifier: string) {
    if (!/^\.\.?\//.test(specifier)) return;
    const base = posix.join(posix.dirname(file), specifier);
    if (base.startsWith("../")) return;
    if (this.resolved.has(base)) return this.resolved.get(base);
    const variants = /\.(?:[cm]?[tj]sx?|css|json)$/.test(base) ? [base, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx")]
      : [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"].map(ext => base + ext);
    const target = variants.find(name => this.read(name));
    this.resolved.set(base, target);
    return target;
  }
  /** 只追登记入口可达的静态引用。跳过类型，以免将类型声明误算作运行时导出。 */
  graph(entry: string, code: Rule) {
    const pending = new Map<string, At[]>([[entry, []]]), sources: ts.SourceFile[] = [];
    for (const [file, trace] of pending) {
      this.traces.set(file, trace);
      if (/\.(?:css|json)$/.test(file)) continue;
      const src = this.parse(file, code);
      if (!src) { this.d.gap(code, { file }, "缺少登记入口或静态依赖"); continue; }
      sources.push(src);
      const follow = (arg: ts.Node | undefined, anchor: ts.Node) => {
        if (!arg || !ts.isStringLiteralLike(arg)) {
          this.d.gap(code, at(anchor), "动态引用未解析，请收敛为可核对的登记映射", "unresolved"); return;
        }
        if (!arg.text.startsWith(".")) return;
        const target = this.relative(file, arg.text);
        if (!target) this.d.gap(code, at(arg), "相对引用缺件、越界或格式未支持", "unresolved");
        else if (!pending.has(target)) pending.set(target, [...trace, at(arg)]);
      };
      for (const node of src.statements) {
        if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) follow(node.moduleSpecifier, node);
        if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) follow(node.moduleSpecifier, node);
      }
      if (/\b(?:import|require)\s*(?:\/|\()/.test(src.text)) walk(src, node => {
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || key(node.expression) === "require"))
          follow(node.arguments[0], node);
      });
    }
    return sources;
  }
  inputs(extra: { source?: string; version?: string; host?: string }) {
    const files = [...this.bytes.keys()].sort();
    return { ...extra, root: publicPath(basename(this.root)), files: files.map(publicPath),
      digest: sha(JSON.stringify(files.map(file => [file, sha(this.bytes.get(file)!)]))) };
  }
}

/** 只解析值导出；重导出必须追到原符号，导出类型和编译器的 __esModule 标记不算入口。 */
export function checkExports(set: SourceSet, files: ts.SourceFile[], code: Rule) {
  const table = new Map(files.map(src => [src.fileName, src]));
  function exported(src: ts.SourceFile, wanted?: string, visited = new Set<string>()): boolean {
    const id = src.fileName + ":" + (wanted ?? "*");
    if (visited.has(id)) return false;
    visited.add(id);
    const matches = (name?: string) => !!name && (!wanted || wanted === name);
    function declares(stmt: ts.Statement, name?: string) {
      if (ts.isVariableStatement(stmt)) return stmt.declarationList.declarations.some(v => v.initializer && (name ? key(v.name) === name : !!key(v.name)));
      return (ts.isFunctionDeclaration(stmt) && !!stmt.body || ts.isEnumDeclaration(stmt) || ts.isClassDeclaration(stmt))
        && (!name || key(stmt.name) === name);
    }
    for (const stmt of src.statements) {
      if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
        const file = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) && set.relative(src.fileName, stmt.moduleSpecifier.text);
        const from = file && table.get(file);
        if (!stmt.exportClause && from && wanted !== "default" && exported(from, wanted, visited)) return true;
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) for (const el of stmt.exportClause.elements) {
          if (!matches(el.name.text) || el.isTypeOnly) continue;
          const name = (el.propertyName ?? el.name).text;
          if (from ? exported(from, name, visited) : !stmt.moduleSpecifier && src.statements.some(s => declares(s, name))) return true;
        }
      } else if (ts.isExportAssignment(stmt) && matches("default")) return true;
      else if (ts.canHaveModifiers(stmt)) {
        const mods = ts.getModifiers(stmt);
        if (mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) && !mods.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)
          && (mods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ? matches("default") : declares(stmt, wanted))) return true;
      }
      if (!ts.isExpressionStatement(stmt)) continue;
      const expr = stmt.expression;
      if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken && !ts.isVoidExpression(expr.right)) {
        const name = expr.left.getText(src);
        if (name === "module.exports" || /^(?:module\.)?exports\.[\w$]+$/.test(name) && matches(name.split(".").at(-1))) return true;
      }
      if (ts.isCallExpression(expr)) {
        const [first, second] = expr.arguments;
        if (expr.expression.getText(src) === "Object.defineProperty" && key(first) === "exports" && key(second) !== "__esModule" && matches(key(second))) return true;
        if (key(expr.expression) === "__exportStar" && first && ts.isCallExpression(first) && key(first.expression) === "require"
          && key(second) === "exports") {
          const spec = key(first.arguments[0]), file = spec && set.relative(src.fileName, spec), from = file && table.get(file);
          if (from && exported(from, wanted, visited)) return true;
        }
      }
    }
    return false;
  }
  if (!files.length) return;
  if (!exported(files[0])) set.d.gap(code, { file: files[0].fileName }, "没有可核准的运行时值导出，请核对声明、转出符号和实际入口", "unresolved");
  for (const src of files) for (const stmt of src.statements) {
    if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)
      || !stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) continue;
    const file = set.relative(src.fileName, stmt.moduleSpecifier.text), from = file && table.get(file);
    if (!from) continue;
    for (const item of stmt.exportClause.elements) if (!item.isTypeOnly && !exported(from, (item.propertyName ?? item.name).text))
      set.d.gap(code, at(item), "转出的值未在原模块解析到，请核对原文件和目标符号", "unresolved");
  }
}
