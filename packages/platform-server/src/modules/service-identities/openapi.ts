/** 服务身份管理文档沿正式Zod合同；业务操作只由静态宿主另供同源字段文档。 */
import { coreOpenApiSchema } from "@rental-os/core-contracts";
import { SERVICE_IDENTITY_REQUEST_SCHEMAS, ServiceIdentityIdSchema, CoreServiceOperationScopeSchema,
  PlatformServiceOperationScopeSchema } from "@rental-os/core-contracts/service-identities";
import { SERVICE_IDENTITIES_PATH, SERVICE_IDENTITIES_PERMISSION } from "@rental-os/platform-contracts/service-identities";

/** 只生成已登记的服务 POST 文档。请求和 data 来自 Core，外层沿 RequestIdInterceptor。 */
export function serviceOperationOpenApi(input: {
  summary: string; description?: string; request: Record<string, unknown>; result: Record<string, unknown>;
  success: string; invalid: string; notFound?: string; conflict?: string;
}) {
  return { post: { tags: ["ServiceIdentity"], security: [{ bearerAuth: [] }], "x-audience": "service",
    summary: input.summary, ...(input.description ? { description: input.description } : {}),
    parameters: [{ name: "x-zelo-tenant", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 191 } }],
    requestBody: { required: true, content: { "application/json": { schema: input.request } } },
    responses: {
      "201": { description: input.success, content: { "application/json": { schema: { type: "object", required: ["data", "requestId"],
        properties: { data: input.result, requestId: { type: "string", format: "uuid" } } } } } },
      "400": { description: input.invalid }, "401": { description: "原服务凭据无效" },
      "403": { description: "当前服务、负责人、Core、对象或字段不可用" },
      ...(input.notFound ? { "404": { description: input.notFound } } : {}),
      ...(input.conflict ? { "409": { description: input.conflict } } : {}),
      "503": { description: "服务身份权益或原参加者不可用" }
    }
  } };
}

export function createServiceIdentitiesOpenApi<T extends { paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, unknown> } }>(document: T): T {
  const result = structuredClone(document);
  for (const [name, schema] of Object.entries(SERVICE_IDENTITY_REQUEST_SCHEMAS)) {
    const key = `ServiceIdentity.${name}`;
    if (result.components.schemas[key]) throw new Error("service_openapi_schema_conflict");
    if (name === "Create" || name === "Update") {
      // Core原wire没有kind字段；本地显式投影两份严格同源合同，不放宽公共转换器。
      const source = SERVICE_IDENTITY_REQUEST_SCHEMAS[name], array = source.shape.scopes;
      const projected = coreOpenApiSchema(name === "Create" ? SERVICE_IDENTITY_REQUEST_SCHEMAS.Create.omit({ scopes: true })
        : SERVICE_IDENTITY_REQUEST_SCHEMAS.Update.omit({ scopes: true }));
      result.components.schemas[key] = { ...projected, required: [...projected.required as string[], "scopes"],
        properties: { ...projected.properties as Record<string, unknown>, scopes: { type: "array",
          minItems: array._def.minLength?.value, maxItems: array._def.maxLength?.value,
          items: { oneOf: [CoreServiceOperationScopeSchema, PlatformServiceOperationScopeSchema].map(coreOpenApiSchema) } } } };
    } else result.components.schemas[key] = coreOpenApiSchema(schema);
  }
  const operations: readonly [string, string, keyof typeof SERVICE_IDENTITY_REQUEST_SCHEMAS | null][] = [
    ["get", "", null], ["get", "/catalog", null], ["post", "", "Create"], ["put", "/{id}", "Update"],
    ["post", "/{id}/rotate", "Rotate"], ["post", "/{id}/revoke", "Revoke"],
    ["post", "/{id}/restore", "Restore"], ["post", "/release-expired", "Empty"]];
  for (const [method, suffix, request] of operations) {
    const path = `/api${SERVICE_IDENTITIES_PATH}${suffix}`; result.paths[path] ??= {};
    if (result.paths[path][method]) throw new Error("service_openapi_path_conflict");
    result.paths[path][method] = { tags: ["ServiceIdentity"], security: [{ bearerAuth: [] }],
      "x-audience": "operator", "x-permissions": [SERVICE_IDENTITIES_PERMISSION],
      parameters: suffix.includes("{id}") ? [{ name: "id", in: "path", required: true, schema: coreOpenApiSchema(ServiceIdentityIdSchema) }]
        : method === "get" && !suffix ? [{ name: "cursor", in: "query", required: false, schema: coreOpenApiSchema(ServiceIdentityIdSchema) }] : [],
      ...(request ? { requestBody: { required: true, content: { "application/json": { schema: { $ref: `#/components/schemas/ServiceIdentity.${request}` } } } } } : {}),
      responses: { [method === "post" ? "201" : "200"]: { description: "原响应信封；凭据只在创建/轮换成功时返回一次，列表不返回摘要/明文" },
        "400": { description: "输入无效" }, "401": { description: "原人类会话无效" }, "403": { description: "当前管理/Core/对象/字段权不足" },
        "409": { description: "修订、有效期或配额冲突" }, "503": { description: "当前服务身份权益或静态参加者不可用" } } };
  }
  return result;
}
