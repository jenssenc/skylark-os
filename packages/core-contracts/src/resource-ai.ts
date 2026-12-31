/** 只由原动作派生 AI 声明。这里不装配工具、签发委托或执行回调；执行仍走原业务与批准事务。 */
import { CoreManifestSchema, type CoreManifest } from "./manifest";
import { CORE_AI_CONTRIBUTION_VERSION, parseCoreAiContribution, CORE_AI_COLLABORATION_VERSION,
  recoverableCoreAiCapabilities, type CoreAiCollaboration, type CoreAiCollaborationReference,
  type CoreAiCapability, type CoreAiContribution, type CoreAiCapabilityReference } from "./ai";
import { composeCoreResources, type CoreResource, type CoreActionDefinitions, type CoreActionPolicy } from "./resource";
import { blueprintReconcileRead } from "./blueprint";
import { businessView, canonical } from "./blueprint-business";
import { reviewAiToolDevelopmentChange } from "./development-ai";
import { coreAiCollaborationRoleReference, coreAiCollaborationSkill, inspectCoreAiCollaborations } from "./ai-collaboration-resolution";
import type { CoreRegistrationIssue, CoreServerRegistration } from "./server";

type Resource = CoreResource<CoreActionDefinitions>;
type Ref = CoreAiCapabilityReference;
const idOf = (coreId: string, action: CoreActionPolicy) =>
  coreId + "." + (action.actionId.includes(".") ? "" : action.entity + ".") + action.actionId;

/** 只接受同版资源的原合同；启用 Agent 不会自动补选收据、模板或其他入口。 */
function source(resource: Resource) {
  const { blueprint, actions } = composeCoreResources(resource);
  const selected = blueprint.actions.filter(a => a.agent?.enabled);
  const byId = new Map(selected.map(action => [action.actionId, action]));
  // 单段动作补实体名后可能与已有的完整动作同名，不能在升级或角色索引中覆盖彼此。
  if (new Set(selected.map(a => idOf(blueprint.coreId, a))).size !== selected.length)
    throw new Error("原动作映射到了相同的 Agent 工具，请明确各自的动作标识");
  for (const policy of selected) {
    if (!Object.hasOwn(actions, policy.actionId)) throw new Error(policy.actionId + " 缺少原业务动作与输入输出绑定");
  }
  return { blueprint, actions, selected, byId };
}

/** 同版变更不仅核对原 DTO，也保留检查点顺序、收据、适用受众和审批依据。 */
export function reviewCoreAiActions(published: Resource, candidate: Resource) {
  const before = source(published), after = source(candidate);
  if (before.blueprint.coreId !== after.blueprint.coreId) throw new Error("只能核对同一 Core 的工具版本");
  const prior = businessView(before.blueprint), candidateView = businessView(after.blueprint);
  const policy = (view: typeof prior, a: CoreActionPolicy) => {
    const action = view.actions[a.actionId];
    return canonical({ action, scope: view.scope, grants: action.permissions.map(code => view.permissions[code]) });
  };
  const describe = (src: typeof before, a: CoreActionPolicy) => {
    const { inputSchema, outputSchema } = src.actions[a.actionId].definition;
    return { code: idOf(src.blueprint.coreId, a), version: a.version, permissions: [...a.permissions].sort(),
      effect: a.idempotencyPolicy ? "idempotent" as const : "read" as const, input: inputSchema, output: outputSchema };
  };
  const changed = new Map(after.selected.map(a => [idOf(after.blueprint.coreId, a), a]));
  return before.selected.map(a => {
    const previous = describe(before, a), next = changed.get(previous.code);
    const ref = { id: previous.code, version: a.version };
    if (!next) return { ref, state: "original_only" as const, fields: [] };
    const review = reviewAiToolDevelopmentChange(previous, describe(after, next));
    const fields: string[] = [...review.fields];
    if (policy(prior, a) !== policy(candidateView, next)) fields.push("policy");
    const state = a.version === next.version && fields.length ? "version_conflict" as const : review.state;
    return { ref, state, fields, candidateVersion: next.version };
  });
}

type Role = CoreAiCollaboration["roles"][number];
type Template = CoreAiCollaboration["templates"][number];
type Node = Template["nodes"][number];
export interface CoreAiCollaborationOptions {
  roles: (Omit<Role, "preset" | "capabilities"> & {
    preset: Pick<Role["preset"], "presetId" | "templateVersion">;
    capabilities: Ref[];
  })[];
  templates: (Omit<Template, "nodes"> & { nodes: (Omit<Node, "role"> & {
    /** 本地角色从准确版本计算摘要；外部提供方须交付完整固定引用。 */
    role: Ref | CoreAiCollaborationReference;
  })[] })[];
}

export interface CoreAiBuildOptions {
  collaboration?: CoreAiCollaborationOptions;
  /** 省略表示单包预检；给出（含空目录）时核实候选模板的全部外部依赖。 */
  providers?: readonly Pick<CoreServerRegistration, "manifest" | "ai">[];
  published?: Resource;
  presets: CoreAiContribution["presets"];
  agentDirectory?: CoreAiContribution["agentDirectory"];
  artifactRenderers?: CoreAiContribution["artifactRenderers"];
}

export function buildCoreAiContribution(manifest: CoreManifest, resource: Resource, options: CoreAiBuildOptions): CoreAiContribution {
  const core = CoreManifestSchema.parse(manifest);
  const { blueprint, actions, selected, byId } = source(resource);
  const { coreId, version: implementationVersion } = blueprint;
  if (!selected.length || canonical(core.scope) !== canonical(blueprint.scope))
    throw new Error("须显式选择同范围的原 Agent 动作");
  const conflict = options.published && reviewCoreAiActions(options.published, resource).find(item => item.state === "version_conflict");
  if (conflict) throw new Error(conflict.ref.id + " 同版工具合同冲突：" + conflict.fields.join("、"));
  const checks = new Map<string, Ref[]>(), targets = new Set<string>();
  const capabilities = selected.map((action): CoreAiCapability => {
    const { version, agent, permissions, scopeKinds, entity, sideEffect: effectLevel,
      preconditions, projectionPolicy, idempotencyPolicy, approvalPolicy } = action;
    if (!agent?.enabled) throw new Error("动作未开放");
    const { inputSchema, outputSchema } = actions[action.actionId].definition;
    const ref = { id: idOf(coreId, action), version };
    for (const checkpoint of preconditions) {
      if (!checks.has(checkpoint)) checks.set(checkpoint, []);
      checks.get(checkpoint)!.push(ref);
    }
    const original = blueprintReconcileRead(action);
    const reader = original && byId.get(original.id);
    if (original && !reader) throw new Error("缺少原结果只读动作");
    if (original) targets.add("core:" + coreId + ":" + entity);
    return { ...ref, tool: { code: ref.id, version }, inputSchema, outputSchema, permissions, scopeKinds,
      resourceTypes: [entity], purposes: agent.purposes, effectLevel, preconditions, projectionPolicy, approvalPolicy,
      ...(agent.delegatedLowRisk && { delegatedLowRisk: true }),
      ...(reader && { idempotencyPolicy, reconcileRead: { id: idOf(coreId, reader), version: reader.version } }) };
  });
  const base = parseCoreAiContribution(core, { coreId, implementationVersion, contractVersion: CORE_AI_CONTRIBUTION_VERSION,
    capabilities, checkpoints: Array.from(checks, ([id, capabilities]) => ({ id, capabilities })),
    proposalTargets: [...targets], presets: options.presets, artifactRenderers: options.artifactRenderers ?? [],
    ...(options.agentDirectory && { agentDirectory: options.agentDirectory }) });
  if (!options.collaboration) return base;
  const ai = parseCoreAiContribution(core, { ...base, collaboration: buildCollaboration(base, selected, options.collaboration) });
  const ids = new Set([coreId]);
  const others = (options.providers ?? []).map(provider => {
    const m = CoreManifestSchema.parse(provider.manifest);
    if (ids.has(m.id)) throw new Error("重复的协作提供方：" + m.id);
    ids.add(m.id);
    return { ai: provider.ai && parseCoreAiContribution(m, provider.ai) };
  });
  const issues: CoreRegistrationIssue[] = [];
  const checked = inspectCoreAiCollaborations([{ ai }, ...others], issues);
  if (issues.length) throw new Error(issues.map(i => i.coreId + "." + i.field + "：" + i.message).join("；"));
  if (options.providers) for (const item of checked.get(ai)!.templates.values()) {
    if (item.status === "missing_provider") throw new Error(item.reference.id + " 缺少协作提供方：" + item.missingCoreIds.join("、"));
  }
  return ai;
}

function buildCollaboration(base: CoreAiContribution, actions: CoreActionPolicy[], options: CoreAiCollaborationOptions) {
  const { coreId } = base;
  const allowed = new Map(actions.map(action => [idOf(coreId, action), action]));
  const roles: Role[] = options.roles.map(role => {
    const skill = coreAiCollaborationSkill(base, { ...role.preset, coreId });
    if (!base.agentDirectory?.assistants.some(a => a.id === role.assistantId && a.skills.includes(skill.preset.presetId)))
      throw new Error("协作角色缺少原岗位或技能");
    const capabilities = role.capabilities.map(ref => {
      const binding = skill.capabilities.find(b => b.capability.id === ref.id && b.capability.version === ref.version);
      const policy = allowed.get(ref.id);
      if (!binding || !policy?.agent?.enabled || !policy.scopeKinds.includes(role.scopeKind)
        || !policy.agent.purposes.includes(role.purpose) || role.audiences.some(a => !policy.audiences.includes(a)))
        throw new Error("角色不能扩大原动作的版本、范围、用途或受众");
      return binding;
    });
    const retained = base.capabilities.filter(c => role.capabilities.some(r => c.id === r.id && c.version === r.version));
    if (recoverableCoreAiCapabilities(retained).length !== capabilities.length) throw new Error("角色缺少同版原结果读口或重复选用动作");
    return { ...role, preset: skill.preset, capabilities };
  });
  const templates = options.templates.map(template => ({ ...template, nodes: template.nodes.map(node => {
    const ref = node.role;
    if ("coreId" in ref && ref.coreId !== coreId) return { ...node, role: ref };
    const role = roles.find(r => r.id === ref.id && r.version === ref.version);
    if (!role || !role.audiences.includes(template.audience) || role.purpose !== template.purpose)
      throw new Error("模板引用的本地角色版本、用途或受众不符");
    const pinned = coreAiCollaborationRoleReference(base, role);
    if ("coreId" in ref && ref.digest !== pinned.digest) throw new Error("本地角色摘要不符");
    return { ...node, role: pinned };
  }) }));
  return { version: CORE_AI_COLLABORATION_VERSION, roles, templates };
}
