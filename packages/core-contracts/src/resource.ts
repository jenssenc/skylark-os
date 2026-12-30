/** 由通过校验的蓝图绑定原 DTO，供宿主路由、OpenAPI 和各端请求共用。没有数据库、会话或 handler。 */
import { z } from "zod";
import { CoreDomainBlueprintSchema, type CoreDomainBlueprint } from "./blueprint";
import { businessView, canonical } from "./blueprint-business";
import { CoreHttpContributionSchema, CoreHttpRouteSchema, registerCoreHttpRoutes, type CoreHttpRoute } from "./http";
import { corePermissionCode, type CoreManifest } from "./manifest";
import { CoreOpenApiContributionSchema, type CoreOpenApiContribution } from "./openapi";
import { coreOpenApiSchema } from "./schema";

export type CoreActionPolicy = CoreDomainBlueprint["actions"][number];
type Method = Extract<CoreHttpRoute["method"], "GET" | "POST" | "PATCH" | "PUT" | "DELETE">;
export interface CoreActionDefinition {
  readonly method: Method;
  /** 与 CoreHttpRoute 相同的 Core 内路径，参数来自原输入的同名字段。 */
  readonly path: string;
  readonly summary: string;
  readonly startsNewBusiness: boolean;
  readonly inputSchema: z.AnyZodObject;
  readonly outputSchema: z.ZodTypeAny;
  readonly errorCodes: Readonly<Record<string, number>>;
}
export type CoreActionDefinitions = Record<string, CoreActionDefinition>;
export type CoreActionRequest = (path: string, options: {
  method: Lowercase<Method>; data?: unknown; params?: unknown; retryAuthentication?: false; signal?: AbortSignal;
}) => Promise<unknown>;
export interface TypedCoreClientDescriptor<A extends CoreActionDefinition> {
  readonly actionId: string;
  readonly method: A["method"];
  readonly path: string;
  readonly operationId: string;
  readonly policy: CoreActionPolicy;
  readonly definition: A;
  readonly route: CoreHttpRoute;
  parseHttp(params: unknown, payload: unknown): z.output<A["inputSchema"]>;
  call(request: CoreActionRequest, input: z.input<A["inputSchema"]>, signal?: AbortSignal): Promise<z.output<A["outputSchema"]>>;
}
export interface CoreResource<A extends CoreActionDefinitions> {
  readonly blueprint: CoreDomainBlueprint;
  readonly actions: { readonly [K in keyof A]: TypedCoreClientDescriptor<A[K]> };
}

// 只冻结经解析复制的声明；原 DTO 仍按作者提供的同一引用使用。
function freezePolicy(value: unknown) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.values(value).forEach(freezePolicy);
  Object.freeze(value);
}

const actionOrigins = new WeakMap<TypedCoreClientDescriptor<CoreActionDefinition>, string>();
const hostFields = new Set(["tenantId", "actorId", "userId", "subjectId", "sessionEpoch", "sessionId", "principal", "audience",
  "permissions", "role", "roles", "roleIds", "workspaceId", "containerId", "organizationId", "locationScope", "dataScope", "transaction"]);
const pathKeys = (path: string) => path.split("/").filter(part => part.startsWith(":")).map(part => part.slice(1));
export function defineCoreAction<const A extends CoreActionDefinition>(definition: A): A {
  const { inputSchema, path, method, errorCodes } = definition;
  if (!definition.summary.trim() || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)
    || inputSchema._def.unknownKeys !== "strict" || !(inputSchema._def.catchall instanceof z.ZodNever)
    || Object.keys(inputSchema.shape).some(key => hostFields.has(key))) throw new Error("须用严格业务输入；当前身份和范围只能由宿主核定");
  for (const key of pathKeys(path)) {
    if (!(inputSchema.shape[key] instanceof z.ZodString)) throw new Error("路径参数须对应原输入必填字符串字段");
  }
  if (Object.entries(errorCodes).some(([code, status]) => !/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(code)
    || !Number.isInteger(status) || status < 400 || status > 599)) throw new Error("动作错误与 HTTP 状态不符");
  return Object.freeze({ ...definition, errorCodes: Object.freeze({ ...errorCodes }) });
}

function parts(definition: CoreActionDefinition) {
  const keys = pathKeys(definition.path);
  const mask = Object.fromEntries(keys.map(key => [key, true as const]));
  return { keys, params: definition.inputSchema.pick(mask), payload: definition.inputSchema.omit(mask) };
}

function bind<A extends CoreActionDefinition>(blueprint: CoreDomainBlueprint, policy: CoreActionPolicy, definition: A): TypedCoreClientDescriptor<A> {
  const { actionId, purpose, audiences, sideEffect } = policy;
  const { method, path, startsNewBusiness, inputSchema, outputSchema } = definition;
  const permissions = policy.permissions.map(code => {
    const match = blueprint.permissions.find(item => corePermissionCode(blueprint.coreId, item) === code);
    if (!match) throw new Error("动作权限未在本 Core 登记");
    return { resource: match.resource, action: match.action };
  });
  const route = CoreHttpRouteSchema.parse({ id: actionId, method, path, permissions, audiences, purpose, startsNewBusiness });
  freezePolicy(route);
  const writes = sideEffect === "commit" || sideEffect === "draft";
  const { operationId, expectedRevision } = inputSchema.shape;
  if (writes && (method === "GET" || !policy.idempotencyPolicy || !policy.receiptReaderActionId
    || definition.errorCodes.OPERATION_PAYLOAD_MISMATCH !== 409)) throw new Error("持久动作缺少写方法、原操作、冲突或恢复合同");
  if ((writes || purpose === "original_receipt") && (!(operationId instanceof z.ZodString) || operationId.safeParse("").success
    || operationId._def.coerce || operationId._def.checks.some(c => ["trim", "toLowerCase", "toUpperCase"].includes(c.kind))))
    throw new Error("写入和核回须使用原必填操作键");
  if (writes && policy.from.length && (!expectedRevision || expectedRevision.isOptional() || expectedRevision.isNullable()
    || definition.errorCodes.revision_conflict !== 409)) throw new Error("已有对象修改须绑定修订和 409 冲突");
  if (!writes && startsNewBusiness) throw new Error("读取或试算不得新增业务");
  const { keys, params, payload } = parts(definition);
  const client: TypedCoreClientDescriptor<A> = {
    actionId, policy, route, definition, method, path, operationId: blueprint.coreId + "." + actionId,
    parseHttp(rawParams, rawPayload) {
      return inputSchema.parse({ ...params.parse(rawParams), ...payload.parse(rawPayload) });
    },
    async call(request, input, signal) {
      const parsed = inputSchema.parse(input);
      const url = path.replace(/:([a-z][a-zA-Z0-9]*)/g, (_, key: string) => {
        const value = parsed[key];
        if (!value || value === "." || value === ".." || /[\\/?#\u0000-\u0020]/.test(value)) throw new Error("路径参数不合法");
        return encodeURIComponent(value);
      });
      const data = Object.fromEntries(Object.entries(parsed).filter(([key]) => !keys.includes(key)));
      const result = await request(url, { method: method.toLowerCase() as Lowercase<Method>, signal,
        ...(method === "GET" ? { params: data } : { data }), ...(writes && { retryAuthentication: false as const }) });
      return outputSchema.parse(result);
    }
  };
  return Object.freeze(client);
}

/** 声明键就是 actionId；只映射此实体显式开放的 HTTP 动作，复用同一 schema 引用。 */
export function defineCoreResource<A extends CoreActionDefinitions>(input: {
  blueprint: CoreDomainBlueprint; entity: string; actions: A;
}): CoreResource<A> {
  const blueprint = CoreDomainBlueprintSchema.parse(input.blueprint);
  freezePolicy(blueprint);
  const origin = canonical(businessView(blueprint));
  const selected = blueprint.actions.filter(a => a.entity === input.entity && a.entries.includes("http"));
  if (!selected.length || selected.length !== Object.keys(input.actions).length) throw new Error("动作集与蓝图开放的 HTTP 入口不符");
  const actions = Object.fromEntries(selected.map(policy => {
    if (!Object.hasOwn(input.actions, policy.actionId)) throw new Error("蓝图动作尚未接入");
    const definition = defineCoreAction(input.actions[policy.actionId]);
    const descriptor = bind(blueprint, policy, definition);
    actionOrigins.set(descriptor, origin);
    return [policy.actionId, descriptor];
  }));
  checkSchemas(Object.values(actions));
  return Object.freeze({ blueprint, actions: Object.freeze(actions) as CoreResource<A>["actions"] });
}

type Resource = CoreResource<CoreActionDefinitions>;
function checkSchemas(actions: readonly TypedCoreClientDescriptor<CoreActionDefinition>[]) {
  const schemas = new Map<string, z.ZodTypeAny>();
  for (const { policy, definition } of actions) for (const part of ["inputSchema", "outputSchema"] as const) {
    const id = policy[part];
    if (schemas.has(id) && schemas.get(id) !== definition[part]) throw new Error("同名动作 schema 须复用原合同");
    schemas.set(id, definition[part]);
  }
}

type Merged<R> = (R extends CoreResource<infer A> ? (actions: A) => void : never) extends (actions: infer I) => void
  ? I extends CoreActionDefinitions ? I : never : never;

/** 每个入口都核完整 HTTP 动作集；避免把同版本的两份业务声明或两套同名 DTO 拼成新合同。 */
export function composeCoreResources<const R extends readonly Resource[]>(...resources: R): CoreResource<Merged<R[number]>> {
  const blueprint = resources[0]?.blueprint;
  if (!blueprint) throw new Error("须提供 Core 资源");
  const business = canonical(businessView(blueprint));
  const expected = new Set(blueprint.actions.filter(a => a.entries.includes("http")).map(a => a.actionId));
  const entries = resources.flatMap(resource => {
    if (resource.blueprint !== blueprint && canonical(businessView(resource.blueprint)) !== business)
      throw new Error("资源必须来自同一业务蓝图");
    return Object.entries(resource.actions);
  });
  for (const [id, action] of entries) {
    if (actionOrigins.get(action) !== business) throw new Error("绑定的动作并非来自同一业务蓝图");
    if (action.actionId !== id || !expected.delete(id)) throw new Error("Core 动作重复或未登记");
  }
  if (expected.size) throw new Error("缺少蓝图中已开放的 HTTP 动作");
  checkSchemas(entries.map(([, action]) => action));
  const actions = Object.freeze(Object.fromEntries(entries)) as CoreResource<Merged<R[number]>>["actions"];
  return Object.freeze({ blueprint, actions });
}

export function coreResourceHttp(...resources: Resource[]) {
  const routes = Object.values(composeCoreResources(...resources).actions).map(action => action.route);
  const { coreId, version } = resources[0].blueprint;
  return CoreHttpContributionSchema.parse({ coreId, implementationVersion: version, routes });
}

/** 仍走宿主正式登记，包括跨资源的路径重叠、版本和清单权限检查。 */
export function registerCoreResources(manifest: CoreManifest, ...resources: Resource[]) {
  const contribution = coreResourceHttp(...resources);
  const registration = registerCoreHttpRoutes([{ manifest, contribution }]);
  if (!registration.ok) throw new Error(registration.issues[0].message);
  for (const { blueprint } of resources) {
    if (blueprint.scope.kind !== manifest.scope.kind || blueprint.scope.kind === "container" && (manifest.scope.kind !== "container"
      || blueprint.scope.containerType !== manifest.scope.containerType || blueprint.scope.tenantScope !== manifest.scope.tenantScope))
      throw new Error("蓝图和注册清单的绑定范围不一致");
  }
  return registration.registry;
}

/** 使用原 3.0 转换器。不能完整表示的约束须由作者显式处理，不能删除字段继续发布。 */
export function coreResourceOpenApi(...resources: Resource[]): CoreOpenApiContribution {
  const paths: CoreOpenApiContribution["paths"] = {}, schemas: CoreOpenApiContribution["schemas"] = {};
  const json = (name: string) => ({ "application/json": { schema: { $ref: "#/components/schemas/" + name } } });
  for (const { definition, operationId, method, path, policy } of Object.values(composeCoreResources(...resources).actions)) {
    const { params, payload } = parts(definition);
    const route = "/api/cores/" + resources[0].blueprint.coreId + (path === "/" ? "" : path.replace(/:([a-z][a-zA-Z0-9]*)/g, "{$1}"));
    const verb = method.toLowerCase(), item = paths[route] ??= {};
    if (item[verb]) throw new Error("同一路径方法不能生成多份接口");
    const parameters: unknown[] = [];
    for (const [where, schema] of [["path", params], ["query", method === "GET" ? payload : undefined]] as const) {
      if (!schema) continue;
      const converted = coreOpenApiSchema(schema), required = new Set(converted.required as string[] | undefined);
      for (const [name, value] of Object.entries(converted.properties as Record<string, unknown>))
        parameters.push({ name, in: where, required: where === "path" || required.has(name), schema: value });
    }
    const response = operationId + ".Response", request = operationId + ".Request";
    schemas[response] = { type: "object", required: ["data", "requestId"], properties: {
      data: coreOpenApiSchema(definition.outputSchema), requestId: { type: "string" }
    } };
    if (method !== "GET") schemas[request] = coreOpenApiSchema(payload);
    const responses: Record<string, unknown> = {
      200: { description: "授权范围内的结果", content: json(response) },
      401: { description: "原会话缺失或失效" }, 500: { description: "宿主或存储异常，写入失应答只核原收据" }
    };
    for (const status of new Set(Object.values(definition.errorCodes))) {
      const codes = Object.keys(definition.errorCodes).filter(code => definition.errorCodes[code] === status);
      const name = operationId + ".Error" + status;
      schemas[name] = { type: "object", required: ["code", "message"], properties: {
        code: { type: "string", enum: codes }, message: { type: "string" }
      } };
      responses[status] = { description: codes.join(" / "), content: json(name) };
    }
    item[verb] = { operationId, summary: definition.summary, security: [{ bearerAuth: [] }], responses,
      "x-core-permissions": policy.permissions, "x-requiredPermissions": policy.permissions, "x-core-audiences": policy.audiences,
      "x-core-purpose": policy.purpose, "x-core-starts-new-business": definition.startsNewBusiness,
      "x-core-action": { id: policy.actionId, version: policy.version, effect: policy.sideEffect,
        input: policy.inputSchema, output: policy.outputSchema, ...(policy.receiptReaderActionId && {
          idempotency: policy.idempotencyPolicy, receiptOperationId: resources[0].blueprint.coreId + "." + policy.receiptReaderActionId
        }) },
      ...(parameters.length && { parameters }), ...(method !== "GET" && { requestBody: { required: true, content: json(request) } }) };
  }
  return CoreOpenApiContributionSchema.parse({ paths, schemas });
}
