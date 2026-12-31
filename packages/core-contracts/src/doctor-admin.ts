/** 只查后台登记入口可达的页面和样式。根容器、公共组件与内部业务布局分别判断。 */
import ts from "typescript";
import { at, checkExports, field, key, SourceSet, walk } from "./doctor-source";
import { type At, location } from "./doctor-report";
import type { CoreDomainBlueprint } from "./blueprint";
import type { CoreManifest } from "./manifest";
const rule = "DOC-UI-TOKEN";
const uiRef = "packages/platform-admin/src/core/README.md";
const shellFix = "Core 作者移除整页补偿，正文起点与页头间距归宿主；业务内容的留白放进独立分区。";
const publicFix = "Core 作者移除对内部节点和主题的覆盖，改用公开组件参数、操作槽和内容子区。";
const top = /^(?:padding|margin)(?:-top|-block(?:-start)?)?$|^top$|^inset-block-start$/;
const nonzero = (v: string) => /^-?(?:[1-9]\d*(?:\.\d+)?|0?\.\d*[1-9]\d*)(?:[a-z%]+|\s|!|$)/i.test(v)
  || /^var\(--(?:space-[1-9]|rental-spacing-[1-9])/.test(v);
const token = /^--(?:rental-|arc-|text-|bg-|surface-|space-|border(?:$|-)|primary(?:$|-)|color-)/;
const internal = /\.(?:arc-form-section(?:-[\w-]+)?|ant-(?:form|input|table|btn)(?:-[\w-]+)?|page-header-compact|app-shell|core-page-header)\b|\[data-(?:list-section|copilot-(?:detail|field))\b/;
type RootUse = { className: string; trace: At[] };

function styles(set: SourceSet, file: string, roots: RootUse[], visited: Set<string>) {
  if (visited.has(file)) return;
  visited.add(file);
  const source = set.text(file);
  if (source === undefined) return set.d.gap(rule, { file }, "缺少样式依赖");
  const text = source.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " "));
  for (const imported of text.matchAll(/@import\s+(?:url\()?['"]([^'"]+)['"]/g)) {
    const path = set.relative(file, imported[1]);
    if (path) styles(set, path, roots, visited);
    else set.d.gap(rule, location(file, text, imported.index!), "未解析样式引用，请提供同版包内文件", "unresolved");
  }
  const clean = text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, m => " ".repeat(m.length));
  if ((clean.match(/{/g)?.length ?? 0) !== (clean.match(/}/g)?.length ?? 0))
    set.d.gap(rule, { file }, "样式规则未闭合", "parse_failed");
  for (const match of clean.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim(), base = match.index! + match[1].length + 1;
    const members = selector.split(",").map(s => s.trim());
    const use = roots.find(r => members.some(s => s.replace(/::?(?:before|after)$/, "") === "." + r.className));
    const trace = use?.trace ?? set.traces.get(file) ?? [];
    if ((internal.test(selector) && (!file.endsWith(".module.css") || /:global|\[data-/.test(selector)))
      || members.some(s => /^(?:html|body|:root|#root)(?:\b|$)/.test(s))) {
      set.d.issue(rule, location(file, text, match.index! + match[1].search(/\S/)), "样式选择器越过业务内容区改写宿主或公共组件。",
        publicFix, "error", trace, [], uiRef);
    }
    for (const decl of match[2].matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) {
      const [, name, value] = decl, pos = location(file, text, base + decl.index!);
      if (token.test(name)) set.d.issue(rule, pos, "重定义公共主题令牌。", publicFix, "error", trace, [], uiRef);
      if (!use) continue;
      if (top.test(name) || /::?(?:before|after)$/.test(selector) && /^(?:height|block-size|min-height)$/.test(name)) {
        if (nonzero(value)) set.d.issue(rule, pos, "登记页根容器或占位元素改变正文起点。", shellFix, "error", trace,
          roots.filter(r => r.className === use.className).flatMap(r => r.trace.slice(0, 1)), uiRef);
        else if (!/^0(?:px|rem|em|%|\s|$)/.test(value)) set.d.gap(rule, pos, "根间距依赖动态值，须核实页头和正文的实际位置", "runtime");
      }
    }
  }
}

function unwrap(n: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
  return n;
}
function attribute(node: ts.JsxOpeningLikeElement, name: string) {
  for (const item of node.attributes.properties) if (ts.isJsxAttribute(item) && key(item.name) === name && item.initializer)
    return ts.isJsxExpression(item.initializer) ? item.initializer.expression : item.initializer;
}
function nearest(node: ts.Node): ts.Node | undefined {
  for (let parent = node.parent; parent; parent = parent.parent) if (ts.isFunctionLike(parent)) return parent;
}
function owner(node: ts.Node) {
  if (ts.isFunctionDeclaration(node)) return key(node.name);
  if (ts.isVariableDeclaration(node.parent)) return key(node.parent.name);
}

export function checkAdmin(set: SourceSet, entry: string, blueprint?: CoreDomainBlueprint, core?: CoreManifest) {
  const modules = set.graph(entry, rule), sheets = new Map<string, RootUse[]>();
  checkExports(set, modules, rule);
  const functions = new Map<string, ts.FunctionLikeDeclaration>();
  const registrations: { node: ts.Node; use: At }[] = [];
  const suggestions: { fn: ts.Node; ref: string }[] = [];
  const tags = new Map<string, At[]>();
  const permissions = new Set(core?.permissions.map(item => item.resource + ":" + item.action));
  const actionsById = new Map(blueprint?.actions.map(a => [a.actionId, a]));
  const bindings = new Map<ts.SourceFile, Map<string, { name: string; file: string }>>();
  const id = (file: string, name: string) => file + ":" + name;
  function target(node: ts.Node) {
    const src = node.getSourceFile(), name = key(node);
    if (!name) return;
    const imported = bindings.get(src)?.get(name);
    return imported ? id(imported.file, imported.name) : id(src.fileName, name);
  }
  for (const src of modules) {
    const imports = new Map<string, { name: string; file: string }>();
    bindings.set(src, imports);
    for (const stmt of src.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.importClause?.isTypeOnly) continue;
      const spec = stmt.moduleSpecifier.text, file = set.relative(src.fileName, spec) ?? spec;
      if (file.endsWith(".css")) sheets.set(file, []);
      if (stmt.importClause?.name) imports.set(stmt.importClause.name.text, { name: "default", file });
      const named = stmt.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) for (const imp of named.elements)
        imports.set(imp.name.text, { name: imp.propertyName?.text ?? imp.name.text, file });
    }
    // DTO 等纯依赖仍进图、核语法和转出，无页面或脚本入口时无需第二次访问全部语法节点。
    if (!/[<>]|\b(?:component|document|window|parentElement|parentNode|request|permissions|actionId)\b/.test(src.text)) continue;
    const list = new Map<ts.Node, Map<string, ts.JsxOpeningLikeElement>>();
    walk(src, node => {
      if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const name = owner(node);
        if (name) functions.set(id(src.fileName, name), node);
        if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) functions.set(id(src.fileName, "default"), node);
      }
      if (ts.isObjectLiteralExpression(node)) {
        const component = field(node, "component");
        const action = field(node, "actionId"), access = field(node, "permissions");
        if (component || action || field(node, "kind") && field(node, "id")) {
          if (core && access && ts.isArrayLiteralExpression(access)) for (const item of access.elements) {
            const resource = key(field(item, "resource")), verb = key(field(item, "action"));
            if (resource && verb && !permissions.has(resource + ":" + verb)) set.d.issue("DOC-AUTH", at(item),
              "页面或按钮引用清单外权限。", "核对原资源权限与页面、按钮的可见条件；执行及对象读权仍由服务端决定。",
              "error", set.traces.get(src.fileName));
          }
          if (blueprint && action && ts.isStringLiteralLike(action) && (access || field(node, "slot") || field(node, "execute"))) {
            const original = actionsById.get(action.text);
            if (!original?.entries.includes("gui") || !original.audiences.includes("operator")) set.d.issue("DOC-AUTH", at(action),
              "后台操作引用未向本端开放的动作。", "按登记动作、操作受众和原业务权限绑定，不由按钮扩展办理范围。",
              "error", set.traces.get(src.fileName));
          }
        }
        if (component && (field(node, "path") || node.properties.some(ts.isSpreadAssignment))) {
          registrations.push({ node: unwrap(component), use: at(component) });
          if (key(field(node, "purpose")) === "configuration" && field(node, "workEntry"))
            set.d.issue(rule, at(field(node, "workEntry")!), "配置页不能登记为工作台来源。", "撤下工作入口，保留配置页和独立设置授权。");
        }
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const name = target(node.tagName), fn = nearest(node);
        if (!name) return;
        if (!tags.has(name)) tags.set(name, []);
        tags.get(name)!.push(at(node));
        if (!fn || !name.startsWith("@rental-os/platform-admin/")) return;
        if (!list.has(fn)) list.set(fn, new Map());
        list.get(fn)!.set(name.split(":").at(-1)!, node);
        if (name.endsWith(":CorePage")) {
          const actions = attribute(node, "actions");
          if (actions && ts.isArrayLiteralExpression(actions)) {
            const seen = new Set<string>();
            for (const item of actions.elements) {
              const action = field(item, "id");
              if (!action || !ts.isStringLiteral(action)) continue;
              if (seen.has(action.text)) set.d.issue(rule, at(action), "公共操作槽重复登记同一动作。", "只在原页面操作槽登记一次，保留宿主收纳行为。");
              seen.add(action.text);
            }
          }
        }
      }
      if (ts.isCallExpression(node) || ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = ts.isCallExpression(node) ? node.expression : node.left;
        const path = left.getText(src);
        if (/^(?:document\.(?:documentElement|body)|.*\.(?:parentElement|parentNode))\.(?:style\.|className$|classList\.|setAttribute$)/.test(path)) {
          if (path.startsWith("document.")) set.d.issue(rule, at(left), "页面脚本改写全局样式或主题。", publicFix, "error", set.traces.get(src.fileName), [], uiRef);
          else set.d.gap(rule, at(left), "确认祖先节点是否属于宿主；实页核对跨页残留和明暗主题", "runtime");
        }
        if (!ts.isCallExpression(node)) return;
        if (/^(?:window|document)\.addEventListener$/.test(path))
          set.d.gap(rule, at(left), "核实全局监听的作用范围、卸载及重复触发", "runtime");
        const [url, options] = node.arguments;
        if (url && ts.isStringLiteral(url) && options && blueprint && /(?:^|\.)request$/.test(path)) {
          const action = blueprint.actions.find(a => a.actionId === key(field(options, "actionId")));
          if (action?.idempotencyPolicy && field(options, "retryAuthentication")?.kind === ts.SyntaxKind.TrueKeyword)
            set.d.issue(rule, at(options), "写入动作启用了自动重提。", "通过原动作客户端发送，失应答仅按原键读取收据。");
        }
      }
    });
    for (const [fn, parts] of list) {
      const name = owner(fn), table = parts.get("Table"), query = parts.get("QueryState");
      if (name && query && table && parts.has("ListSection") && !parts.has("CoreList") && attribute(table, "pagination") && attribute(query, "onRetry"))
        suggestions.push({ fn, ref: id(src.fileName, name) });
    }
  }
  for (const { fn, ref } of suggestions) {
    const uses = tags.get(ref) ?? [];
    if (new Set(uses.map(use => use.file)).size > 1) set.d.issue(rule, at(fn), "该共享封装已组合公共列表、分页和失败重试。",
      "可对照 @rental-os/platform-admin/core 的 CoreList。仅在卡片、标题、空态、切页撤下旧行与重试都保留时采用。",
      "warning", set.traces.get(fn.getSourceFile().fileName), uses, "packages/platform-admin/src/core/CoreList.tsx");
  }
  const seen = new Set<ts.Node>();
  function root(expr: ts.Node, trace: At[], depth = 0) {
    if (depth > 20) return;
    const node = unwrap(expr);
    const ref = ts.isCallExpression(node) ? node.expression : node;
    const fn = functions.get(target(ref) ?? "") ?? (ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? node : undefined);
    if (fn?.body) {
      if (seen.has(fn)) return;
      seen.add(fn);
      if (!ts.isBlock(fn.body)) return root(fn.body, trace, depth + 1);
      walk(fn.body, item => {
        if (ts.isReturnStatement(item) && item.expression && nearest(item) === fn) root(item.expression, trace, depth + 1);
      });
      return;
    }
    if (ts.isConditionalExpression(node)) { root(node.whenTrue, trace, depth + 1); root(node.whenFalse, trace, depth + 1); return; }
    const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : undefined;
    if (!tag) return;
    if (ts.isIdentifier(tag.tagName) && /^[A-Z]/.test(tag.tagName.text)) return root(tag.tagName, trace, depth + 1);
    const inline = attribute(tag, "style"), cls = attribute(tag, "className");
    if (inline && ts.isObjectLiteralExpression(inline)) for (const p of inline.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const name = key(p.name)?.replace(/[A-Z]/g, m => "-" + m.toLowerCase());
      if (name && token.test(name)) set.d.issue(rule, at(p), "重定义公共主题令牌。", publicFix, "error", trace, [], uiRef);
      if (name && top.test(name)) {
        const v = key(p.initializer) ?? p.initializer.getText();
        if (nonzero(v)) set.d.issue(rule, at(p), "内联样式改变整页正文起点。", shellFix, "error", trace, [], uiRef);
        else if (!/^0(?:px)?$/.test(v)) set.d.gap(rule, at(p), "动态内联样式须核实正文位置", "runtime");
      }
    }
    if (cls && ts.isPropertyAccessExpression(cls)) {
      const sheet = bindings.get(node.getSourceFile())?.get(key(cls.expression) ?? "")?.file;
      if (sheet) sheets.get(sheet)?.push({ className: cls.name.text, trace: [...trace, at(tag)] });
    } else if (cls && ts.isStringLiteral(cls)) {
      for (const [file, uses] of sheets) if (!file.endsWith(".module.css"))
        for (const name of cls.text.split(/\s+/)) uses.push({ className: name, trace: [...trace, at(tag)] });
    }
  }
  for (const r of registrations) root(r.node, [r.use]);
  if (!registrations.length) set.d.gap(rule, { file: entry }, "未定位登记页到组件的关系，须补齐原管理入口", "unresolved");
  const visited = new Set<string>();
  for (const [file, uses] of sheets) styles(set, file, uses, visited);
  set.d.gap(rule, { file: entry }, "实页核对宿主选装、明暗合成色、宽窄布局、焦点与切页；静态引用不代表已装配", "runtime");
}
