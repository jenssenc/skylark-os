/** 服务注册时绑定协作版本；只索引原 AI 登记，不加载代码或代替部署、成员与业务授权。 */
import {
  CoreAiCollaborationReferenceSchema, recoverableCoreAiCapabilities, resolveCoreAiPreset,
  type CoreAiCapability, type CoreAiCapabilityReference, type CoreAiCollaboration,
  type CoreAiCollaborationReference, type CoreAiCollaborationTemplate, type CoreAiContribution,
  type CoreAiConversationPreset, type CoreAiPreset, type CoreAiPresetReference,
} from "./ai";
import type { CoreRegistrationIssue, CoreServerRegistration } from "./server";

type Role = CoreAiCollaboration["roles"][number];
type Binding = Role["capabilities"][number];
type Registrations = ReadonlyMap<string, CoreServerRegistration>;
type Issue = (field: string, message: string) => undefined;
const key = ({ id, version }: CoreAiCapabilityReference) => JSON.stringify([id, version]);

// 根合同同样供无 Node 类型的客户端读取；仅计算时探测真实服务端的内置 SHA-256。
function digest(value: unknown): string {
  const unavailable = () => new Error("协作摘要需要服务端内置 SHA-256 能力");
  const globals: object = globalThis;
  const runtime: unknown = "process" in globals ? globals.process : undefined;
  if (!runtime || typeof runtime !== "object" || !("getBuiltinModule" in runtime)
    || typeof runtime.getBuiltinModule !== "function") throw unavailable();
  const crypto: unknown = runtime.getBuiltinModule("node:crypto");
  if (!crypto || typeof crypto !== "object" || !("createHash" in crypto)
    || typeof crypto.createHash !== "function") throw unavailable();
  const hash: unknown = crypto.createHash("sha256");
  if (!hash || typeof hash !== "object" || !("update" in hash) || typeof hash.update !== "function"
    || !("digest" in hash) || typeof hash.digest !== "function") throw unavailable();
  const payload = JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);
  hash.update(payload);
  const result: unknown = hash.digest("hex");
  if (typeof result !== "string" || !/^[a-f0-9]{64}$/u.test(result)) throw unavailable();
  return result;
}

type Provider = Pick<CoreAiContribution, "contractVersion" | "coreId" | "implementationVersion">;
const provider = ({ contractVersion, coreId, implementationVersion }: Provider) =>
  ({ contractVersion, coreId, implementationVersion });
const metadata = ({ inputSchema: _input, outputSchema: _output, ...declaration }: CoreAiCapability) => declaration;

/** 从原技能生成可选引用。作者显式选取需要的能力，不自动把技能全量授给角色。 */
export function coreAiCollaborationSkill(ai: CoreAiContribution, reference: CoreAiPresetReference): {
  preset: CoreAiConversationPreset; capabilities: Binding[];
} {
  const selected = resolveCoreAiPreset(ai, reference, {});
  return skillPins(ai, selected.preset, selected.capabilities);
}

function skillPins(ai: CoreAiContribution, preset: CoreAiPreset, capabilities: CoreAiCapability[]) {
  const source = provider(ai);
  return {
    preset: { coreId: ai.coreId, presetId: preset.id, templateVersion: preset.version,
      templateDigest: digest({ ...source, preset, capabilities: capabilities.map(metadata) }) },
    capabilities: capabilities.map(capability => ({
      capability: { id: capability.id, version: capability.version }, tool: { ...capability.tool },
      effectLevel: capability.effectLevel, digest: digest({ ...source, capability: metadata(capability) }),
    })),
  };
}

/** 摘要不执行或序列化 schema，原实现随包固定；成果结构另按提供方的版本及摘要核对。 */
export function coreAiCollaborationRoleReference(ai: CoreAiContribution, role: Role): CoreAiCollaborationReference {
  const { schema: _schema, ...output } = role.output;
  return { coreId: ai.coreId, id: role.id, version: role.version,
    digest: digest({ ...provider(ai), role: { ...role, output } }) };
}

/** 原装配和历史复核共用摘要算法。引用本身不能作为当前登记。 */
export function coreAiCollaborationTemplateReference(ai: Provider, template: CoreAiCollaborationTemplate): CoreAiCollaborationReference {
  return { coreId: ai.coreId, id: template.id, version: template.version, digest: digest({ ...provider(ai), template }) };
}

interface FixedRole {
  readonly reference: CoreAiCollaborationReference;
  readonly role: Role;
  readonly preset: CoreAiPreset;
  /** 仅本角色选中的原能力，包括原工具、刚性检查、审批、幂等和结果读取。 */
  readonly capabilities: readonly CoreAiCapability[];
}

export type CoreAiCollaborationSelection = {
  readonly reference: CoreAiCollaborationReference;
  readonly template: CoreAiCollaborationTemplate;
  readonly executionGranted: false;
} & (
  | { readonly status: "available"; readonly nodes: readonly (FixedRole & { readonly id: string })[] }
  | { readonly status: "missing_provider"; readonly missingCoreIds: readonly string[] }
);

const same = (a: CoreAiCollaborationReference, b: CoreAiCollaborationReference) =>
  a.coreId === b.coreId && a.id === b.id && a.version === b.version && a.digest === b.digest;
const shared = (source: FixedRole, consumer: string) =>
  source.reference.coreId === consumer || source.role.consumers.includes(consumer);

function bindRole(ai: CoreAiContribution, role: Role, issue: Issue): FixedRole | undefined {
  const { coreId, presetId, templateVersion, templateDigest } = role.preset;
  const assistant = ai.agentDirectory?.assistants.find(item => item.id === role.assistantId);
  if (!assistant?.skills.includes(presetId)) return issue("assistantId", "角色须绑定提供方已登记该技能的岗位");
  const ref = { coreId, presetId, templateVersion };
  const { preset, capabilities } = resolveCoreAiPreset(ai, ref, {});
  const expected = skillPins(ai, preset, capabilities);
  if (expected.preset.templateDigest !== templateDigest) return issue("preset.templateDigest", "岗位技能摘要不一致");
  const allowed = new Map(capabilities.map((capability, index) =>
    [key(capability), { capability, pin: expected.capabilities[index] }]));
  const selected: CoreAiCapability[] = [];
  for (const [index, binding] of role.capabilities.entries()) {
    const found = allowed.get(key(binding.capability));
    const path = "capabilities." + index;
    if (!found) return issue(path, "能力未在原技能中按同版声明");
    const { capability, pin } = found;
    if (binding.tool.code !== pin.tool.code || binding.tool.version !== pin.tool.version)
      return issue(path + ".tool", "工具与原能力登记不符");
    if (binding.digest !== pin.digest || binding.effectLevel !== pin.effectLevel)
      return issue(path, "能力摘要或实际效果不一致");
    if (!capability.purposes.includes(role.purpose) || !capability.scopeKinds.includes(role.scopeKind))
      return issue(path, "能力不支持本角色的用途或范围");
    selected.push(capability);
  }
  if (recoverableCoreAiCapabilities(selected).length !== selected.length)
    return issue("capabilities", "须保留同一角色下完整且无环的原结果读取链");
  return Object.freeze({ reference: Object.freeze(coreAiCollaborationRoleReference(ai, role)), role,
    preset, capabilities: Object.freeze(selected) });
}

type RoleIndex = Map<string, Map<string, FixedRole>>;
function bindTemplate(ai: CoreAiContribution, template: CoreAiCollaborationTemplate, roles: RoleIndex,
  issue: Issue): CoreAiCollaborationSelection | undefined {
  const { coreId } = ai;
  const missing = new Set<string>(), nodes = new Map<string, FixedRole & { readonly id: string }>();
  for (const [index, { id, role }] of template.nodes.entries()) {
    const supplied = roles.get(role.coreId);
    // 额外包在完整装配前会单独预检。只有缺提供方可以等待；本地缺引用或已装错版不能降级。
    if (!supplied && role.coreId !== coreId) { missing.add(role.coreId); continue; }
    const found = supplied?.get(key(role));
    const path = "nodes." + index + ".role";
    if (!found || !same(found.reference, role)) return issue(path, "角色未登记或版本、摘要不一致");
    if (!shared(found, coreId) || !found.role.audiences.includes(template.audience) || found.role.purpose !== template.purpose)
      return issue(path, "角色未向该模板提供方、受众或用途开放");
    nodes.set(id, Object.freeze({ id, ...found }));
  }
  for (const [index, node] of template.nodes.entries()) {
    const target = nodes.get(node.id);
    if (!target) continue;
    for (const [at, dependency] of node.dependsOn.entries()) {
      const source = nodes.get(dependency);
      if (!source) continue;
      const output = { coreId: source.reference.coreId, ...source.role.output };
      if (!shared(source, target.reference.coreId) || !target.role.accepts.some(ref => same(ref, output)))
        return issue("nodes." + index + ".dependsOn." + at, "未开放交接或接收方不接受该成果版本");
    }
  }
  const reference = Object.freeze(coreAiCollaborationTemplateReference(ai, template));
  const base = { reference, template, executionGranted: false as const };
  if (missing.size) return Object.freeze({ ...base, status: "missing_provider", missingCoreIds: Object.freeze([...missing]) });
  return Object.freeze({ ...base, status: "available", nodes: Object.freeze([...nodes.values()]) });
}

// 部署目录会重建 Map 与登记外壳，仅保留已解析并冻结的 AI 对象。不同装配不能拼用。
interface Installed {
  readonly combination: object;
  readonly templates: ReadonlyMap<string, CoreAiCollaborationSelection>;
}
const installed = new WeakMap<CoreAiContribution, Installed>();

/** 仅由 registerCoreServers 在所有原贡献校验成功后调用；失败时不发布部分索引。 */
export function bindCoreAiCollaborations(registrations: Registrations, issues: CoreRegistrationIssue[]): void {
  const checked = inspectCoreAiCollaborations(registrations.values(), issues);
  if (!issues.length) checked.forEach((value, ai) => installed.set(ai, value));
}

/** 作者预检与宿主注册共用一套解析。预检不改变已装配目录，不给候选发布运行时索引。 */
export function inspectCoreAiCollaborations(registrations: Iterable<Pick<CoreServerRegistration, "ai">>,
  issues: CoreRegistrationIssue[]) {
  const sources = new Map<CoreAiContribution, CoreAiCollaboration>();
  const roles: RoleIndex = new Map();
  const report = (coreId: string, prefix: string): Issue => (field, message) => {
    issues.push({ code: "ai_contract", coreId, field: "ai.collaboration." + prefix + "." + field, message });
    return undefined;
  };
  for (const { ai } of registrations) {
    if (!ai?.collaboration) continue;
    sources.set(ai, ai.collaboration);
    const provided = new Map<string, FixedRole>();
    roles.set(ai.coreId, provided);
    ai.collaboration.roles.forEach((role, index) => {
      const issue = report(ai.coreId, "roles." + index);
      try {
        const bound = bindRole(ai, role, issue);
        if (bound) provided.set(key(role), bound);
      } catch { issue("preset", "无法核定本 Core 的原技能与能力版本"); }
    });
  }
  const checked = new Map<CoreAiContribution, Installed>();
  if (issues.length) return checked;
  const combination = {};
  for (const [ai, declaration] of sources) {
    const templates = new Map<string, CoreAiCollaborationSelection>();
    declaration.templates.forEach((template, index) => {
      const issue = report(ai.coreId, "templates." + index);
      try {
        const resolved = bindTemplate(ai, template, roles, issue);
        if (resolved) templates.set(key(template), resolved);
      } catch { issue("nodes", "无法核定协作模板版本"); }
    });
    checked.set(ai, { combination, templates });
  }
  return checked;
}

function installedFor(registrations: Registrations, coreId: string) {
  const entry = registrations.get(coreId);
  if (entry?.manifest.id === coreId && entry.ai?.coreId === coreId && entry.ai.implementationVersion === entry.manifest.version)
    return installed.get(entry.ai);
}

/** 只能按原四元引用查询。未知版本、摘要漂移和混入其他装配的角色都不可用。 */
export function resolveCoreAiCollaborationTemplate(registrations: Registrations,
  reference: unknown): CoreAiCollaborationSelection | undefined {
  const pin = CoreAiCollaborationReferenceSchema.safeParse(reference);
  if (!pin.success) return;
  const owner = installedFor(registrations, pin.data.coreId);
  const selected = owner?.templates.get(key(pin.data));
  if (!owner || !selected || !same(selected.reference, pin.data)) return;
  if (selected.status === "available" && selected.nodes.some(node =>
    installedFor(registrations, node.reference.coreId)?.combination !== owner.combination)) return;
  return selected;
}

/** 仅供可信宿主发现固定版本和缺件。目录不代表租户启用、成员可见或授权执行。 */
export function listCoreAiCollaborationTemplates(registrations: Registrations) {
  const entries = [];
  for (const coreId of registrations.keys()) {
    const owner = installedFor(registrations, coreId);
    if (!owner) continue;
    for (const { reference } of owner.templates.values()) {
      const selected = resolveCoreAiCollaborationTemplate(registrations, reference);
      if (selected) entries.push({ reference, status: selected.status,
        missingCoreIds: selected.status === "missing_provider" ? selected.missingCoreIds : [] });
    }
  }
  return entries;
}
