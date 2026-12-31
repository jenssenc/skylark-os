/** 限定的声明语法：只取常量、字面量和平台已知的 Zod 形状。没有 eval、模块执行或任意函数调度。 */
import ts from "typescript";
import { z } from "zod";
import { at, key, object, SourceSet, walk } from "./doctor-source";
import type { At, Rule } from "./doctor-report";
import { type CoreDomainBlueprint, CoreDomainBlueprintSchema } from "./blueprint";
import { CORE_BLUEPRINT_FILE } from "./blueprint-review";
import { canonical } from "./blueprint-business";
import { composeCoreResources, defineCoreResource, type CoreActionDefinitions, type CoreResource } from "./resource";

const invalid = () => { throw new Error("未支持的静态表达式"); };
type Env = ReadonlyMap<string, unknown>;
const isShape = (v: unknown): v is z.ZodRawShape => object(v) && Object.values(v).every(s => s instanceof z.ZodType);
function schema(name: string, args: unknown[], from?: z.ZodTypeAny) {
  const [a, b] = args;
  if (!from) {
    if (name === "string" && !args.length) return z.string();
    if (name === "number" && !args.length) return z.number();
    if (name === "boolean" && !args.length) return z.boolean();
    if (name === "literal" && ["string", "number", "boolean"].includes(typeof a)) return z.literal(a as string | number | boolean);
    if (name === "array" && a instanceof z.ZodType) return z.array(a);
    if (name === "object" && isShape(a)) return z.object(a);
    if (name === "enum" && Array.isArray(a) && a.length && a.every(v => typeof v === "string")) return z.enum(a as [string, ...string[]]);
    if (name === "discriminatedUnion" && typeof a === "string" && Array.isArray(b) && b.every(v => v instanceof z.ZodObject))
      return z.discriminatedUnion(a, b as [z.AnyZodObject, ...z.AnyZodObject[]]);
  } else {
    if (name === "optional") return from.optional();
    if (name === "nullable") return from.nullable();
    if (name === "default" && ["string", "number", "boolean"].includes(typeof a)) return from.default(a);
    if (name === "describe" && typeof a === "string") return from.describe(a);
    if (from instanceof z.ZodObject) {
      if (name === "strict") return from.strict();
      if (name === "extend" && isShape(a)) return from.extend(a);
      if (object(a) && Object.values(a).every(v => v === true)) {
        if (name === "omit") return from.omit(a as Record<string, true>);
        if (name === "pick") return from.pick(a as Record<string, true>);
      }
    }
    if (from instanceof z.ZodString) {
      if (name === "regex" && a instanceof RegExp) return from.regex(a);
      if (name === "length" && typeof a === "number") return from.length(a);
      if (name === "trim" || name === "email" || name === "url" || name === "datetime" || name === "uuid") return from[name]();
    }
    if (from instanceof z.ZodNumber && (name === "int" || name === "finite" || name === "safe" || name === "positive" || name === "nonnegative"))
      return from[name]();
    if ((from instanceof z.ZodString || from instanceof z.ZodNumber || from instanceof z.ZodArray)
      && (name === "min" || name === "max") && typeof a === "number") return from[name](a);
  }
  return invalid();
}

/** 只解析包内可达的 const 绑定。辅助声明限单一返回表达式和无写入的局部常量，动态路径留待核。 */
export class Declarations {
  readonly origins = new WeakMap<object, At>();
  private readonly bindings = new Map<string, ts.Expression | ts.FunctionDeclaration>();
  private readonly imports = new Map<string, string>();
  private readonly cache = new Map<ts.Node, unknown>();
  private steps = 0;
  constructor(readonly set: SourceSet, readonly sources: ts.SourceFile[]) {
    for (const src of sources) for (const stmt of src.statements) {
      const local = (name: string) => src.fileName + ":" + name;
      if (ts.isVariableStatement(stmt) && stmt.declarationList.flags & ts.NodeFlags.Const)
        for (const item of stmt.declarationList.declarations)
          if (ts.isIdentifier(item.name) && item.initializer) this.bindings.set(local(item.name.text), item.initializer);
      if (ts.isFunctionDeclaration(stmt) && stmt.name) this.bindings.set(local(stmt.name.text), stmt);
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text, file = set.relative(src.fileName, spec) ?? spec;
        const group = stmt.importClause?.namedBindings;
        if (group && ts.isNamedImports(group)) for (const item of group.elements)
          this.imports.set(local(item.name.text), file + ":" + (item.propertyName?.text ?? item.name.text));
        if (stmt.importClause?.name) this.imports.set(local(stmt.importClause.name.text), file + ":default");
      }
    }
  }
  ref(node: ts.Node) {
    const id = node.getSourceFile().fileName + ":" + key(node);
    return this.imports.get(id) ?? id;
  }
  value(node: ts.Node, env: Env = new Map(), depth = 0): unknown {
    if (!node || ++this.steps > 100000 || depth > 64) return invalid();
    const read = (n: ts.Node) => this.value(n, env, depth + 1);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))
      return read(node.expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isRegularExpressionLiteral(node) && node.text.endsWith("/") && node.text.length <= 512)
      return new RegExp(node.text.slice(1, -1));
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isIdentifier(node)) {
      if (env.has(node.text)) return env.get(node.text);
      const id = this.ref(node), target = this.bindings.get(id);
      if (id.endsWith(".json:default")) return this.set.json(id.slice(0, -8), "DOC-MANIFEST", true);
      if (!target || ts.isFunctionDeclaration(target)) return invalid();
      if (!this.cache.has(target)) this.cache.set(target, this.value(target, new Map(), depth + 1));
      return this.cache.get(target);
    }
    if (ts.isPropertyAccessExpression(node)) {
      const obj = read(node.expression), member = node.name.text;
      if (member === "shape" && obj instanceof z.ZodObject) return obj.shape;
      if (object(obj) && Object.hasOwn(obj, member) && !(obj instanceof z.ZodType)) return obj[member];
      return invalid();
    }
    if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(el => {
      if (!ts.isSpreadElement(el)) return [read(el)];
      const values = read(el.expression);
      return Array.isArray(values) && values.length <= 2000 ? values : invalid();
    });
    if (ts.isObjectLiteralExpression(node)) {
      const data: Record<string, unknown> = Object.create(null);
      for (const p of node.properties) {
        if (ts.isSpreadAssignment(p)) {
          const v = read(p.expression);
          if (v === false || v === null) continue;
          if (!object(v) || v instanceof z.ZodType) return invalid();
          Object.assign(data, v); continue;
        }
        const name = key(p.name);
        if (!name || ["__proto__", "constructor", "prototype"].includes(name)) return invalid();
        data[name] = ts.isPropertyAssignment(p) ? read(p.initializer) : ts.isShorthandPropertyAssignment(p) ? read(p.name) : invalid();
      }
      this.origins.set(data, at(node));
      return data;
    }
    if (ts.isConditionalExpression(node)) return read(node.condition) ? read(node.whenTrue) : read(node.whenFalse);
    if (ts.isBinaryExpression(node)) {
      const l = read(node.left), op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return l && read(node.right);
      if (op === ts.SyntaxKind.BarBarToken) return l || read(node.right);
      const r = read(node.right);
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) return l === r;
      if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return l !== r;
      if (op === ts.SyntaxKind.PlusToken && typeof l === "string" && typeof r === "string" && l.length + r.length < 4096) return l + r;
    }
    if (!ts.isCallExpression(node)) return invalid();
    const call = node.expression;
    if (ts.isPropertyAccessExpression(call)) {
      const method = call.name.text;
      if (key(call.expression) === "Object" && node.arguments.length === 1) {
        const v = read(node.arguments[0]);
        if (method === "freeze") return v;
        if (method === "entries" && object(v)) return Object.entries(v);
      }
      if (this.ref(call.expression) === "zod:z") return schema(method, node.arguments.map(read));
      const source = read(call.expression);
      if (source instanceof z.ZodType) return schema(method, node.arguments.map(read), source);
      const mapper = node.arguments[0];
      if (method === "map" && Array.isArray(source) && mapper && ts.isArrowFunction(mapper)
        && mapper.parameters.length === 1 && !ts.isBlock(mapper.body) && source.length <= 2000) {
        const binding = mapper.parameters[0].name;
        return source.map(part => {
          const inner = new Map(env);
          if (ts.isIdentifier(binding)) inner.set(binding.text, part);
          else if (ts.isArrayBindingPattern(binding) && Array.isArray(part)) {
            binding.elements.forEach((el, i) => {
              if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) return invalid();
              inner.set(el.name.text, part[i]);
            });
          } else return invalid();
          return this.value(mapper.body, inner, depth + 1);
        });
      }
      return invalid();
    }
    const id = this.ref(call);
    if (["@rental-os/core-contracts/blueprint:defineCoreBlueprint", "@rental-os/core-contracts/resource:defineCoreAction",
      "@rental-os/core-contracts/ai:defineCoreAgentDirectory"].includes(id)) return read(node.arguments[0]);
    const fn = this.bindings.get(id);
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body || !ts.isReturnStatement(fn.body.statements.at(-1)!)) return invalid();
    const local = new Map<string, unknown>();
    fn.parameters.forEach((p, i) => {
      if (!ts.isIdentifier(p.name)) return invalid();
      local.set(p.name.text, node.arguments[i] ? read(node.arguments[i]) : p.initializer ? read(p.initializer) : invalid());
    });
    for (const stmt of fn.body.statements) {
      if (ts.isReturnStatement(stmt) && stmt.expression) return this.value(stmt.expression, local, depth + 1);
      if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const)) return invalid();
      for (const item of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(item.name) || !item.initializer) return invalid();
        local.set(item.name.text, this.value(item.initializer, local, depth + 1));
      }
    }
    return invalid();
  }
}

export function checkBlueprint(set: SourceSet, data: unknown, where?: At) {
  const parsed = CoreDomainBlueprintSchema.safeParse(data);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) {
    const path = issue.path, key = String(path[2]);
    const agent = object(data) && Array.isArray(data.actions) && path[0] === "actions" && data.actions[Number(path[1])]?.agent?.enabled === true;
    const code: Rule = path.includes("storage") ? "DOC-SQL" : path[0] === "pages" && key !== "permissions" ? "DOC-UI-TOKEN"
      : ["permissions", "scopeKinds", "audiences"].includes(key) || path[0] === "permissions" ? "DOC-AUTH"
      : key === "agent" || agent ? "DOC-AI-SAFETY" : ["idempotencyPolicy", "receiptReaderActionId", "sideEffect", "purpose"].includes(key)
        ? "DOC-IDEMPOTENCY" : "DOC-MANIFEST";
    const loc = where ? { ...where, field: path.join(".") } : set.where(CORE_BLUEPRINT_FILE, path, code);
    set.d.issue(code, loc, issue.code === "custom" ? issue.message : "蓝图字段缺失或不符合原合同。",
      "Core 作者按同版 defineCoreBlueprint 修正该字段和对应的权限、入口或原结果引用。", "error", [], [], "packages/core-contracts/src/blueprint.ts");
  }
}

export function readResources(set: SourceSet, sources: ts.SourceFile[], declared?: CoreDomainBlueprint) {
  const definitions = new Declarations(set, sources), found: CoreResource<CoreActionDefinitions>[] = [];
  const origins = new Map<string, At>();
  for (const src of sources) walk(src, node => {
    if (!ts.isCallExpression(node) || definitions.ref(node.expression) !== "@rental-os/core-contracts/resource:defineCoreResource") return;
    const pos = at(node);
    let input: unknown;
    try { input = definitions.value(node.arguments[0]); }
    catch { set.d.gap("DOC-OPENAPI", pos, "动作或 DTO 含未解析表达式，需提供可静态核对的原声明", "unresolved"); return; }
    if (!object(input) || !object(input.actions) || typeof input.entity !== "string") {
      set.d.issue("DOC-MANIFEST", pos, "资源登记缺少实体或动作。", "按原 defineCoreResource 登记。"); return;
    }
    const blueprint = checkBlueprint(set, input.blueprint, pos);
    if (!blueprint) return;
    if (declared && canonical(blueprint) !== canonical(declared)) set.d.issue("DOC-MANIFEST", pos,
      "当前资源使用的蓝图与交付蓝图不同。", "使用同次生成的业务蓝图和动作声明。");
    for (const [name, action] of Object.entries(input.actions)) if (object(action)) origins.set(name, definitions.origins.get(action) ?? pos);
    try { found.push(defineCoreResource({ blueprint, entity: input.entity, actions: input.actions as CoreActionDefinitions })); }
    catch { set.d.issue("DOC-IDEMPOTENCY", pos, "原动作绑定失败，未能核准输入、操作键或冲突处理。",
      "按 defineCoreAction 核对严格 DTO、操作键、修订、收据及对应的 409 声明。"); }
  });
  if (!found.length) return;
  try { return { resource: composeCoreResources(...found), origins }; }
  catch { set.d.issue("DOC-MANIFEST", { file: sources[0].fileName }, "同一蓝图的资源集合重复、不完整或同名 DTO 不一致。",
    "核对每个开放 HTTP 动作的唯一原注册和共享 schema。"); }
}
