/** 只描述 Core 业务边界，复用清单、页面、事件与 AI 的正式声明。没有运行时执行器、宿主依赖或授权。 */
import { z } from "zod";
import { CoreManifestSchema, corePermissionCode } from "./manifest";
import { CoreActionAgentSchema, CoreAiCapabilitySchema, type CoreAiCapabilityReference } from "./ai";
import { CorePageDescriptorSchema } from "./admin";
import { assertCoreEventFields, CoreEventDefinitionSchema, CoreEventFieldNameSchema, CORE_EVENT_DEFINITION_LIMIT } from "./events";
import { CoreHttpRouteSchema } from "./http";

const manifest = CoreManifestSchema.innerType().shape;
const capability = CoreAiCapabilitySchema.innerType().shape;
const id = CorePageDescriptorSchema.shape.id;
const title = z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/u);
const distinct = <T extends z.ZodType<string>>(item: T, limit: number, min = 0) =>
  z.array(item).min(min).max(limit).refine(values => new Set(values).size === values.length, "声明不能重复");
export const CoreBlueprintPackageNameSchema = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z][a-z0-9]*(?:-[a-z0-9]+)*$(?![\s\S])/)
  .refine(value => !["node_modules", "favicon.ico"].includes(value));

const precision = z.object({ field: CoreEventFieldNameSchema, kind: z.enum(["money", "quantity"]),
  unit: title, precision: z.number().int().safe().positive(), scale: z.number().int().safe().nonnegative()
}).strict().refine(value => value.scale <= value.precision, { path: ["scale"], message: "小数位数超过总精度" });
const entity = z.object({
  id, name: title, keyPrefix: z.string().max(36).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$(?![\s\S])/),
  initialState: id, states: z.array(z.object({ id, terminal: z.boolean() }).strict()).min(1).max(128),
  precision: z.array(precision).max(128),
  // 仅新建表填本地名称；既有表和原收据从原迁移账接入，不反推命名。
  storage: z.object({ table: id, indexes: distinct(id, 128), constraints: distinct(id, 128) }).strict().optional()
}).strict();
const eventRef = CoreEventDefinitionSchema.pick({ type: true, version: true });
const action = z.object({
  actionId: id, version: capability.version, entity: id,
  inputSchema: id, outputSchema: id, sideEffect: capability.effectLevel, approvalPolicy: capability.approvalPolicy,
  approvalBasis: id.optional(), permissions: capability.permissions, scopeKinds: capability.scopeKinds,
  projectionPolicy: capability.projectionPolicy, preconditions: capability.preconditions,
  audiences: CoreHttpRouteSchema.innerType().shape.audiences,
  entries: distinct(z.enum(["gui", "http", "automation", "agent"]), 4),
  agent: CoreActionAgentSchema.optional(),
  from: distinct(id, 128), to: id.optional(), events: z.array(eventRef).max(64),
  purpose: CoreHttpRouteSchema.innerType().shape.purpose, idempotencyPolicy: capability.idempotencyPolicy,
  receiptReaderActionId: id.optional()
}).strict();
const page = CorePageDescriptorSchema.extend({
  host: z.enum(["admin", "staff", "client"]), container: id,
  actions: z.array(z.object({ actionId: id, slot: z.string().max(88).regex(/^(?:actions|navigation|tools|content:[a-z][a-z0-9.-]*)$(?![\s\S])/)
  }).strict()).max(128)
});
const declaration = z.object({
  format: z.literal("zelo-core-blueprint-1"), coreId: manifest.id, packageName: CoreBlueprintPackageNameSchema,
  version: manifest.version, scope: manifest.scope, entities: z.array(entity).min(1).max(256),
  permissions: z.array(manifest.permissions.element.extend({ grant: z.enum(["member", "tenant_admin"]) })).max(500),
  actions: z.array(action).max(2000), events: z.array(CoreEventDefinitionSchema).max(CORE_EVENT_DEFINITION_LIMIT),
  pages: z.array(page).max(500), pendingRules: distinct(title, 100),
  suggestions: z.array(z.object({ id, description: title, accepted: z.boolean().optional() }).strict()).max(100).optional()
}).strict();
export type CoreDomainBlueprint = z.infer<typeof declaration>;
export const coreSqlPrefix = (coreId: string) => "core_" + coreId.replace(/-/g, "_");
export const coreBlueprintSqlName = (coreId: string, localName: string) =>
  coreSqlPrefix(coreId) + "_" + localName.replace(/[.-]/g, "_");

type Path = (string | number)[];
type Report = (path: Path, message: string) => void;
type Entity = CoreDomainBlueprint["entities"][number];
type Action = CoreDomainBlueprint["actions"][number];
const eventKey = (event: z.infer<typeof eventRef>) => event.type + "@" + event.version;
const writes = (a: Action) => a.sideEffect === "draft" || a.sideEffect === "commit";

/** 逆向从所有终态找可完成的节点。仅有自环或闭环的非终态不能靠“有出边”过关。 */
function checkLifecycle(item: Entity, path: Path, actions: Action[], report: Report) {
  const states = new Map(item.states.map(s => [s.id, s]));
  if (!states.has(item.initialState)) report([...path, "initialState"], "初态未声明");
  const reachable = new Set([item.initialState]);
  const finished = new Set(item.states.filter(s => s.terminal).map(s => s.id));
  const forward = new Map<string, Set<string>>(), reverse = new Map<string, Set<string>>();
  function edge(edges: Map<string, Set<string>>, source: string, target: string) {
    if (!edges.has(source)) edges.set(source, new Set());
    edges.get(source)!.add(target);
  }
  actions.forEach((a, index) => {
    if (a.entity !== item.id) return;
    if (a.to && (!states.has(a.to) || !a.from.length && a.to !== item.initialState))
      report(["actions", index, "to"], "目标状态须已声明，无前态时只能进入初态");
    a.from.forEach((source, pos) => {
      if (!states.has(source) || a.to && states.get(source)?.terminal)
        report(["actions", index, "from", pos], "前态未声明或试图从终态继续转换");
      if (!a.to || !writes(a) || !a.entries.length) return;
      edge(forward, source, a.to);
      edge(reverse, a.to, source);
    });
  });
  for (const source of reachable) for (const next of forward.get(source) ?? []) reachable.add(next);
  for (const target of finished) for (const prev of reverse.get(target) ?? []) finished.add(prev);
  item.states.forEach((s, i) => {
    if (!s.terminal && (!reachable.has(s.id) || !finished.has(s.id)))
      report([...path, "states", i, "id"], "非终态必须能从初态抵达，并有已开放的推进或取消路径到达终态");
  });
}

function checkAction(a: Action, i: number, actions: Map<string, Action>, blueprint: CoreDomainBlueprint, report: Report) {
  const issue = (key: keyof Action, message: string) => report(["actions", i, key], message);
  if (new Set(a.audiences).size !== a.audiences.length) issue("audiences", "受众不能重复");
  if (a.scopeKinds.some(kind => kind !== blueprint.scope.kind && !(blueprint.scope.kind === "container" && blueprint.scope.tenantScope)))
    issue("scopeKinds", "动作不能扩大 Core 声明的范围");
  if (a.approvalPolicy !== "none" && !a.approvalBasis) issue("approvalBasis", "须明确本动作的审批依据");
  if (a.purpose === "original_receipt" && (a.sideEffect !== "read" || a.approvalPolicy !== "none" || a.from.length))
    issue("purpose", "原结果只能按当前读权核对，不能要求重新批准或重过当前业务状态");
  const agent = a.agent;
  if (agent?.enabled) {
    if (!a.entries.includes("agent")) issue("entries", "须由原动作显式开放 Agent 入口");
    const persistent = agent.saves || agent.allocatesNumber || agent.reserves || agent.sends;
    if (writes(a) !== persistent) issue("sideEffect", "保存、分配业务号、占额与外发必须按真实效果声明");
    if (a.sideEffect === "draft" && (!agent.saves || agent.reserves || agent.sends))
      issue("agent", "草稿只可保存可审阅的版本，不能占额或外发");
    if (agent.delegatedLowRisk && (a.sideEffect !== "commit" || agent.risk !== "low" || a.approvalPolicy === "mandatory_proposal"))
      issue("agent", "只有非强制审批的低风险正式动作可声明委托上限");
    if (a.sideEffect === "commit" && ["high", "funds", "split"].includes(agent.risk) && a.approvalPolicy !== "mandatory_proposal")
      issue("approvalPolicy", "高风险、资金及拆单须逐笔批准");
    if (writes(a) && !a.preconditions.length) issue("preconditions", "须保留原写入的有序检查点");
  }
  if (!writes(a)) {
    if (a.to) issue("to", "读取或试算不能改变状态");
    if (a.events.length) issue("events", "读取或试算不能产生业务事件");
    if (a.receiptReaderActionId || a.idempotencyPolicy) issue("receiptReaderActionId", "读取或试算不应占用写入键或串接恢复动作");
    return;
  }
  if (!a.idempotencyPolicy) issue("idempotencyPolicy", "保存和提交均须绑定原操作键策略");
  const reader = a.receiptReaderActionId && actions.get(a.receiptReaderActionId);
  if (agent?.enabled && (!reader || !reader.agent?.enabled))
    issue("receiptReaderActionId", "Agent 写入须显式开放对应的原结果读口");
  if (!reader || reader.sideEffect !== "read" || reader.purpose !== "original_receipt" || reader.entity !== a.entity
      || reader.version !== a.version || a.scopeKinds.some(k => !reader.scopeKinds.includes(k))
      || a.entries.some(k => !reader.entries.includes(k)) || a.audiences.some(k => !reader.audiences.includes(k)))
    issue("receiptReaderActionId", "须指定同对象同版本的原结果读口，并覆盖写入的受众、范围和已选入口");
}

export const CoreDomainBlueprintSchema = declaration.superRefine((b, ctx) => {
  const report: Report = (path, message) => ctx.addIssue({ code: "custom", path, message });
  function index<T>(items: T[], key: (item: T) => string, path: Path, field: string) {
    const result = new Map<string, T>();
    items.forEach((item, i) => {
      const name = key(item);
      if (result.has(name)) report([...path, i, field], "重复声明");
      result.set(name, item);
    });
    return result;
  }
  const code = (p: { resource: string; action: string }) => corePermissionCode(b.coreId, p);
  const permissions = index(b.permissions, code, ["permissions"], "action");
  b.permissions.forEach((p, i) => {
    if (code(p).length > 191) report(["permissions", i, "action"], "完整权限码超过 191 字符，请缩短资源或动作名");
  });
  index(b.suggestions ?? [], suggestion => suggestion.id, ["suggestions"], "id");
  const checkPermissions = (codes: string[], path: Path) => codes.forEach((permission, i) => {
    if (!permissions.has(permission)) report([...path, i], "必须引用本 Core 已声明的权限");
  });
  const entities = index(b.entities, e => e.id, ["entities"], "id");
  const actions = index(b.actions, a => a.actionId, ["actions"], "actionId");
  const events = index(b.events, eventKey, ["events"], "type");
  const sql = new Set<string>();
  const checkName = (value: string, path: Path) => {
    const name = coreBlueprintSqlName(b.coreId, value);
    // Core ID 和本地标识已限制为 ASCII，单字符恰好一个字节。
    if (name.length > 63) report(path, "派生 PostgreSQL 名称超过 63 字节，请缩短 Core ID 或本地名称");
    if (sql.has(name)) report(path, "表、索引或约束的完整名称规范化后冲突");
    sql.add(name);
  };
  b.entities.forEach((e, i) => {
    const path: Path = ["entities", i];
    index(e.states, s => s.id, [...path, "states"], "id");
    index(e.precision, f => f.field, [...path, "precision"], "field");
    if (e.storage) {
      checkName(e.storage.table, [...path, "storage", "table"]);
      for (const group of ["indexes", "constraints"] as const)
        e.storage[group].forEach((name, j) => checkName(name, [...path, "storage", group, j]));
    }
    checkLifecycle(e, path, b.actions, report);
  });
  b.events.forEach((e, i) => {
    if (!entities.has(e.objectType)) report(["events", i, "objectType"], "事件缺少对应实体");
    checkPermissions(e.readPermissions.map(code), ["events", i, "readPermissions"]);
    index(e.fields, f => f.id, ["events", i, "fields"], "id");
    e.fields.forEach((field, j) => {
      try { assertCoreEventFields([field]); }
      catch { report(["events", i, "fields", j], "事件字段的长度或可选值与正式字段类型不符"); }
    });
  });
  b.actions.forEach((a, i) => {
    if (!entities.has(a.entity)) report(["actions", i, "entity"], "动作缺少对应实体");
    checkPermissions(a.permissions, ["actions", i, "permissions"]);
    index(a.events, eventKey, ["actions", i, "events"], "type");
    a.events.forEach((ref, j) => {
      if (events.get(eventKey(ref))?.objectType !== a.entity)
        report(["actions", i, "events", j], "事件缺失、版本不符或不属于当前实体");
    });
    checkAction(a, i, actions, b, report);
  });
  const pages = index(b.pages, p => p.host + ":" + p.id, ["pages"], "id");
  index(b.pages, p => p.host + ":" + p.path.replace(/:[a-zA-Z0-9]+/g, ":param"), ["pages"], "path");
  b.pages.forEach((p, i) => {
    checkPermissions(p.permissions.map(code), ["pages", i, "permissions"]);
    const seen = new Set([p.id]);
    let parent = p.parent;
    while (parent) {
      const next = pages.get(p.host + ":" + parent);
      if (!next || seen.has(parent)) { report(["pages", i, "parent"], "上级页面缺失或循环"); break; }
      seen.add(parent);
      parent = next.parent;
    }
    if (p.originalReadPage) {
      const target = pages.get(p.host + ":" + p.originalReadPage);
      const params = (path: string) => path.match(/:[a-zA-Z0-9]+/g)?.sort().join(",");
      if (p.purpose || target?.purpose !== "original_read" || params(p.path) !== params(target.path))
        report(["pages", i, "originalReadPage"], "须登记同宿主、相同对象参数的独立原记录读页");
    }
    if (p.workEntry && (p.purpose || p.path.includes(":"))) report(["pages", i, "workEntry"], "工作入口限无对象参数的普通页");
    index(p.actions, a => a.actionId, ["pages", i, "actions"], "actionId");
    p.actions.forEach(({ actionId }, j) => {
      const a = actions.get(actionId);
      if (!a || !a.entries.includes("gui") || !a.audiences.includes(p.host === "admin" ? "operator" : p.host)
          || p.purpose === "original_read" && a.sideEffect !== "read")
        report(["pages", i, "actions", j, "actionId"], "页面只能引用向本端开放的 GUI 动作，原读页仅可读取");
    });
  });
});

export function defineCoreBlueprint(input: CoreDomainBlueprint): CoreDomainBlueprint {
  return CoreDomainBlueprintSchema.parse(input);
}

/** 只为已通过校验的 Agent 写动作派生正式引用；实际收紧后仍由原能力登记器复核。 */
export function blueprintReconcileRead(action: Action): CoreAiCapabilityReference | undefined {
  if (writes(action) && action.entries.includes("agent") && action.receiptReaderActionId)
    return { id: action.receiptReaderActionId, version: action.version };
}
