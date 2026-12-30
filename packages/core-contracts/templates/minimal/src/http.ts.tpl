/** 条目动作及公共客户端。原权限表、Nest 路由、OpenAPI 和服务端只引用这一份动作与 DTO。 */
import { z } from "zod";
import { defineCoreBlueprint, type CoreDomainBlueprint } from "@rental-os/core-contracts/blueprint";
import { defineCoreAction, defineCoreResource, coreResourceHttp } from "@rental-os/core-contracts/resource";
import { CORE_ID, CORE_VERSION, IdSchema, ItemViewSchema, ListQuerySchema, ListResponseSchema,
  CreateItemSchema, UpdateItemSchema, ArchiveItemSchema, ReceiptSchema, ReceiptLookupSchema, type Permission } from "./contracts";

export const HTTP_BASE = "cores/{{CORE_ID}}";
const permissionNames: Record<Permission, string> = {
  read: "读取本人条目与原回执", create: "创建本人条目", update: "编辑本人条目", archive: "归档本人条目"
};
type Policy = CoreDomainBlueprint["actions"][number];
function policy(actionId: string, permission: Permission, outputSchema: string, purpose: Policy["purpose"] = "business"): Policy {
  const writes = permission !== "read", existing = permission === "update" || permission === "archive";
  return { actionId, version: CORE_VERSION, entity: "item", inputSchema: "item." + actionId + "-input", outputSchema,
    sideEffect: writes ? "commit" : "read", approvalPolicy: "none",
    permissions: (writes ? ["read", permission] : ["read"]).map(code => CORE_ID + ":item:" + code),
    scopeKinds: ["tenant"], projectionPolicy: "item.own", preconditions: existing ? ["item.owner", "item.revision"] : [],
    audiences: ["operator"], entries: ["gui", "http"], events: [], purpose,
    from: existing ? ["active"] : [], ...(writes && { to: permission === "archive" ? "archived" : "active",
      idempotencyPolicy: "item.operation", receiptReaderActionId: "receipt" }) };
}
const blueprint = defineCoreBlueprint({
  format: "zelo-core-blueprint-1", coreId: CORE_ID, packageName: "{{PACKAGE_NAME}}", version: CORE_VERSION,
  scope: { kind: "tenant" }, entities: [{ id: "item", name: "条目", keyPrefix: "item", initialState: "active",
    states: [{ id: "active", terminal: false }, { id: "archived", terminal: true }], precision: [] }],
  permissions: Object.entries(permissionNames).map(([action, name]) => ({ resource: "item", action, name, grant: "member" })),
  actions: [policy("list", "read", "item.list"), policy("get", "read", "item.view"),
    policy("receipt", "read", "item.lookup", "original_receipt"), policy("create", "create", "item.receipt"),
    policy("update", "update", "item.receipt"), policy("archive", "archive", "item.receipt")],
  events: [], pages: [], pendingRules: []
});

const read = { method: "GET", startsNewBusiness: false,
  errorCodes: { input_invalid: 400, denied: 403, not_found: 404, action_unavailable: 503 } } as const;
const write = { method: "POST", outputSchema: ReceiptSchema, startsNewBusiness: false,
  errorCodes: { ...read.errorCodes, OPERATION_PAYLOAD_MISMATCH: 409 } } as const;
const edit = { ...write, errorCodes: { ...write.errorCodes, revision_conflict: 409, state_conflict: 409 } } as const;
export const items = defineCoreResource({ blueprint, entity: "item", actions: {
  list: defineCoreAction({ ...read, path: "/items", summary: "读取本人的条目页与同范围总数",
    inputSchema: ListQuerySchema, outputSchema: ListResponseSchema }),
  get: defineCoreAction({ ...read, path: "/items/:itemId", summary: "读取本人的条目详情",
    inputSchema: z.object({ itemId: IdSchema }).strict(), outputSchema: ItemViewSchema }),
  receipt: defineCoreAction({ ...read, path: "/operations/:operationId", summary: "核对本人的原操作回执",
    inputSchema: z.object({ operationId: IdSchema }).strict(), outputSchema: ReceiptLookupSchema }),
  create: defineCoreAction({ ...write, path: "/items", summary: "创建条目", inputSchema: CreateItemSchema, startsNewBusiness: true }),
  update: defineCoreAction({ ...edit, path: "/items/:itemId/update", summary: "编辑未归档条目", inputSchema: UpdateItemSchema }),
  archive: defineCoreAction({ ...edit, path: "/items/:itemId/archive", summary: "归档条目并保留历史", inputSchema: ArchiveItemSchema })
} });
export const HTTP = items.actions;
export function createHttpContribution() { return coreResourceHttp(items); }
