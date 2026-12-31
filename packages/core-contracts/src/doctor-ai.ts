/** 只核原 AI 声明。技能与协作的版本、摘要和成果交接由同版登记器复核，不安装目录。 */
import ts from "typescript";
import { z } from "zod";
import { CoreAiContributionSchema, parseCoreAiContribution, recoverableCoreAiCapabilities, type CoreAiContribution } from "./ai";
import { inspectCoreAiCollaborations } from "./ai-collaboration-resolution";
import { type CoreManifest, corePermissionCode } from "./manifest";
import { type CoreRegistrationIssue } from "./server";
import { buildCoreAiContribution, type CoreAiBuildOptions } from "./resource-ai";
import type { CoreResource, CoreActionDefinitions } from "./resource";
import { canonical } from "./blueprint-business";
import { type At } from "./doctor-report";
import { at, field, object, SourceSet, walk } from "./doctor-source";
import { Declarations } from "./doctor-declarations";

const rule = "DOC-AI-SAFETY";
const fix = "Core 作者核对原能力、技能与工具的准确版本，保留强制检查点、审批及同一角色的原收据读口。";
type Resource = CoreResource<CoreActionDefinitions>;
export interface StaticAi {
  ai: CoreAiContribution;
  where(path: (string | number)[]): At;
}

export function checkAi(set: SourceSet, core: CoreManifest, files: ts.SourceFile[], resource?: Resource): StaticAi | undefined {
  if (!core.entries.ai) { set.d.skip(rule, "原清单未选 AI"); return; }
  const reader = new Declarations(set, files);
  const declarations: { input: ts.Expression; build: boolean }[] = [];
  for (const src of files) walk(src, node => {
    if (!ts.isCallExpression(node)) return;
    const name = reader.ref(node.expression);
    if (name === "@rental-os/core-contracts/server-sdk:buildCoreAiContribution" && node.arguments[2])
      declarations.push({ input: node.arguments[2], build: true });
    if (["@rental-os/core-contracts/ai:parseCoreAiContribution", "@rental-os/core-contracts:parseCoreAiContribution"].includes(name) && node.arguments[1])
      declarations.push({ input: node.arguments[1], build: false });
    const arg = node.arguments[0];
    if (arg && /^(?:eval|Function|fetch|exec|execSync|require|import)$/.test(node.expression.getText(src)) && !ts.isStringLiteralLike(arg)) {
      if (/^(?:model|llm|modelOutput|generated)\./i.test(arg.getText(src))) set.d.issue(rule, at(arg),
        "模型内容被用作执行目标。", "仅按受控工具和固定登记映射选择目标；参数沿原 DTO 校验。", "error", set.traces.get(src.fileName));
      else set.d.gap(rule, at(arg), "动态目标无法由原登记确认", "unresolved");
    }
  });
  if (declarations.length !== 1) {
    set.d.gap(rule, { file: core.entries.ai }, "未唯一定位同版 buildCoreAiContribution 或 parseCoreAiContribution 的原声明", "unresolved"); return;
  }
  const [{ input, build }] = declarations;
  let raw: unknown;
  try { raw = reader.value(input); }
  catch { set.d.gap(rule, at(input), "AI 参数或原 schema 不是可解析的静态声明", "unresolved"); return; }
  function where(path: (string | number)[]) {
    let node: ts.Node = input, prefix: (string | number)[] = [];
    for (const part of path) {
      const next: ts.Node | undefined = typeof part === "number" ? ts.isArrayLiteralExpression(node) && node.elements[part] || undefined
        : field(node, part);
      if (next) node = next;
      // record 键和翻译标签可来自作者输入；不回显原键。
      if (!["resourceLimits", "translations"].includes(String(prefix.at(-1)))) prefix.push(part);
      else break;
    }
    return { ...at(node), field: prefix.join(".") || "$" };
  }
  const permissions = new Set(core.permissions.map(p => corePermissionCode(core.id, p)));
  if (!object(raw)) { set.d.issue(rule, at(input), "AI 声明不是原合同对象。", fix); return; }
  let ai: CoreAiContribution;
  try {
    if (build) {
      if (!resource) { set.d.gap(rule, at(input), "未取得用于该次构建的同版原动作"); return; }
      if (Object.hasOwn(raw, "providers") || Object.hasOwn(raw, "published")) {
        set.d.gap(rule, at(input), "外部版本必须由所选宿主提供，不能从待查输入推定装配"); return;
      }
      ai = buildCoreAiContribution(core, resource, raw as unknown as CoreAiBuildOptions);
    } else {
      const parsed = CoreAiContributionSchema.parse(raw);
      for (const part of ["capabilities", "presets"] as const) parsed[part].forEach((c, i) => c.permissions.forEach((p, j) => {
        if (!permissions.has(p)) set.d.issue("DOC-AUTH", where([part, i, "permissions", j]), "AI 引用清单外权限。", "复用清单登记的权限及原角色上限。");
      }));
      ai = parseCoreAiContribution(core, parsed);
    }
  } catch (error) {
    if (error instanceof z.ZodError) for (const issue of error.issues) {
      const path = issue.path;
      set.d.issue(rule, where(path), issue.code === "custom" ? issue.message : "原 AI 字段缺失或违反同版合同。", fix);
    } else {
      const text = error instanceof Error ? error.message : "";
      const match = /\.ai\.collaboration\.((?:roles|templates)\.[0-9.\w]+)/.exec(text);
      const path = match ? ["collaboration", ...match[1].split(".").map(v => /^\d+$/.test(v) ? Number(v) : v)]
        : /角色|模板|协作/.test(text) ? ["collaboration", /模板/.test(text) ? "templates" : "roles"] : ["capabilities"];
      set.d.issue(rule, where(path), "未能按原登记绑定范围、版本、能力或角色。", fix);
    }
    return;
  }
  const valid = new Set(recoverableCoreAiCapabilities(ai.capabilities));
  const actions = resource?.blueprint.actions.filter(a => a.agent?.enabled) ?? [];
  const code = (a: typeof actions[number]) => core.id + "." + (a.actionId.includes(".") ? "" : a.entity + ".") + a.actionId;
  ai.capabilities.forEach((cap, i) => {
    const problem = (name: string) => set.d.issue(rule, where(["capabilities", i, name]),
      "能力的实际效果、检查点、批准或恢复引用不符合原动作。", fix);
    if (!valid.has(cap)) problem("reconcileRead");
    const action = actions.find(a => code(a) === cap.id && a.version === cap.version);
    if (!action) {
      if (resource) problem("id");
      else set.d.gap(rule, where(["capabilities", i]), "旧声明仅核原合同，不推断效果、工具已装配或可自动办理", "runtime");
      return;
    }
    const readerAction = actions.find(a => a.actionId === action.receiptReaderActionId);
    const expected = { effectLevel: action.sideEffect, permissions: action.permissions, preconditions: action.preconditions,
      projectionPolicy: action.projectionPolicy, scopeKinds: action.scopeKinds, approvalPolicy: action.approvalPolicy,
      purposes: action.agent?.enabled ? action.agent.purposes : [], idempotencyPolicy: action.idempotencyPolicy,
      reconcileRead: readerAction && { id: code(readerAction), version: readerAction.version },
      delegatedLowRisk: action.agent?.enabled && action.agent.delegatedLowRisk || undefined, tool: { code: cap.id, version: cap.version } };
    for (const name of Object.keys(expected) as Array<keyof typeof expected>)
      if (canonical(cap[name]) !== canonical(expected[name])) problem(name);
    if (readerAction && !ai.proposalTargets.includes("core:" + core.id + ":" + action.entity)) problem("approvalPolicy");
    ai.collaboration?.roles.forEach((role, j) => {
      if (role.capabilities.some(b => b.capability.id === cap.id && b.capability.version === cap.version)
        && role.audiences.some(a => !action.audiences.includes(a)))
        set.d.issue(rule, where(["collaboration", "roles", j, "audiences"]), "角色扩大原动作受众。", fix);
    });
  });
  return { ai, where };
}

export function checkCombination(set: SourceSet, main: StaticAi, providers?: StaticAi[]) {
  const issues: CoreRegistrationIssue[] = [], ids = new Set<string>();
  const sources = [main, ...(providers ?? [])];
  for (const item of sources) {
    if (ids.has(item.ai.coreId)) { set.d.issue(rule, main.where(["collaboration"]), "同一宿主重复登记提供方。", fix); return; }
    ids.add(item.ai.coreId);
  }
  const resolved = inspectCoreAiCollaborations(sources, issues);
  for (const issue of issues) {
    const path = issue.field.split(".").slice(1).map(v => /^\d+$/.test(v) ? +v : v);
    set.d.issue(rule, main.where(issue.coreId === main.ai.coreId ? path : ["collaboration"]), issue.message, fix);
  }
  for (const template of resolved.get(main.ai)?.templates.values() ?? []) if (template.status === "missing_provider") {
    const index = main.ai.collaboration!.templates.indexOf(template.template);
    template.template.nodes.forEach((node, i) => {
      if (!template.missingCoreIds.includes(node.role.coreId)) return;
      const pos = main.where(["collaboration", "templates", index, "nodes", i, "role"]);
      if (!providers) set.d.gap(rule, pos, "未选组合目录，外部提供方、成果交接及权限未核", "unresolved", false);
      else if (node.required) set.d.issue(rule, pos, "所选宿主缺少必需的协作提供方。", "由宿主核对选装包、同版角色和成果摘要。");
      else set.d.gap(rule, pos, "所选宿主未装可选角色，依赖该角色的协作模板不可用；独立业务可继续检查", "unresolved", false);
    });
  }
}
