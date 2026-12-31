/** 人员交接只读清单。分类、责任与原依据由 Core 提供；查看和定位都不改派、不转移授权。 */
import { z } from "zod";
import { CorePageDescriptorSchema } from "./admin";
import { CoreOperationReferenceSchema, CoreScopeReferenceSchema } from "./lifecycle";
import { CoreObjectReferenceSchema } from "./reference";
import { CoreReleaseVersionSchema } from "./version";

const id = z.string().min(1).max(200);
const item = z.object({
  reference: CoreObjectReferenceSchema.extend({ revision: id }),
  ownerId: id,
  /** 仅原权威允许管理人查看的事项摘要，不含私聊、草稿正文、签名或令牌。 */
  summary: z.string().min(1).max(240),
  operation: CoreOperationReferenceSchema.optional(),
  /** 只定位本 Core 已登记页面。页面和原 HTTP 仍逐次核对象、接收资格及原操作。 */
  target: z.object({ pageId: CorePageDescriptorSchema.shape.id, params: z.record(id).optional() }).strict().optional()
}).strict();
const kind = z.enum(["pending_work", "approval", "delegation", "schedule", "service_dependency"]);
const allKinds = z.enum([...kind.options, "unknown_operation"]);
/** 用结构联合同时表达运行校验与 OpenAPI：仅核对必须带原键，未明操作不可改派。 */
export const CoreMemberHandoffItemSchema = z.discriminatedUnion("handling", [
  item.extend({ kind, handling: z.literal("reassignable") }),
  item.extend({ kind, handling: z.literal("reapproval_required") }),
  item.extend({ kind, handling: z.literal("nontransferable") }),
  item.extend({ kind: allKinds, handling: z.literal("manual_review") }),
  item.extend({ kind: allKinds, handling: z.literal("reconcile_only"), operation: CoreOperationReferenceSchema })
]);
export type CoreMemberHandoffItem = z.infer<typeof CoreMemberHandoffItemSchema>;

export const CORE_MEMBER_HANDOFF_MAX_ITEMS = 200;
export const CoreMemberHandoffResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), coverage: z.enum(["complete", "partial"]),
    /** 上限仅约束本次投影。超过上限的来源须返回部分覆盖，并保留原业务入口。 */
    items: z.array(CoreMemberHandoffItemSchema).max(CORE_MEMBER_HANDOFF_MAX_ITEMS) }).strict(),
  z.object({ status: z.literal("restricted") }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.enum(["unsupported", "scope_required", "not_ready", "source_unavailable", "revision_changed"]) }).strict()
]);
export type CoreMemberHandoffResult = z.infer<typeof CoreMemberHandoffResultSchema>;
export const CoreMemberHandoffObservationSchema = z.object({
  tenantId: id, userId: id, coreId: CoreScopeReferenceSchema.shape.coreId, version: CoreReleaseVersionSchema,
  scope: CoreScopeReferenceSchema, checkedAt: z.string().datetime(), result: CoreMemberHandoffResultSchema
}).strict();
export type CoreMemberHandoffObservation = z.infer<typeof CoreMemberHandoffObservationSchema>;
