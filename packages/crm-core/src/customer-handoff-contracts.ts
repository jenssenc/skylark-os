/** 单客户交接方案。预览锁定对象及接收资格；原收据只返回操作结果，不保留客户资料读权。 */
import { z } from "zod";
import { CrmIdSchema, CrmMemberIdSchema, CrmRevisionSchema } from "./contract-values";
import { CrmMatterResponsibilitySchema, CrmMatterTransferSchema } from "./customer-matter-contracts";
import { CrmCustomerNameSchema } from "./customer-contracts";

export const CRM_HANDOFF_MAX_OPPORTUNITIES = 100;
export const CRM_HANDOFF_MAX_TASKS = 1000;
const instant = z.string().datetime({ precision: 3 });
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const note = z.string().trim().min(1).max(240);
export const CrmHandoffOutreachSchema = z.object({ coverage: z.enum(["available", "unavailable"]), reviewCount: z.number().int().nonnegative(),
  sending: z.array(z.object({ intentId: CrmIdSchema, operationId: CrmIdSchema,
    state: z.enum(["dispatch_fenced", "accepted", "not_accepted", "unknown"]), at: instant }).strict()).max(50), more: z.boolean() }).strict();
export const CrmHandoffInventoryQuerySchema = z.object({ memberId: CrmMemberIdSchema,
  filter: z.enum(["member", "pending", "attention"]), after: CrmIdSchema.optional(), limit: z.number().int().min(1).max(50) }).strict();
export type CrmHandoffInventoryQuery = z.infer<typeof CrmHandoffInventoryQuerySchema>;
export const CrmHandoffInventorySchema = z.object({ asOf: instant, accountState: z.enum(["active", "inactive", "unavailable"]),
  available: z.boolean(), rows: z.array(z.object({ customerId: CrmIdSchema, name: CrmCustomerNameSchema,
    handoffRequestId: CrmIdSchema.optional(),
    ownerId: CrmMemberIdSchema, revision: CrmRevisionSchema, openCount: z.number().int().nonnegative(),
    awaitingCount: z.number().int().nonnegative(), attentionCount: z.number().int().nonnegative(),
    nextAt: instant.nullable(), promiseAt: instant.nullable() }).strict()).max(50), next: CrmIdSchema.optional() }).strict();
export type CrmHandoffInventory = z.infer<typeof CrmHandoffInventorySchema>;
export const CrmHandoffAttentionSchema = z.object({ operationId: CrmIdSchema, expectedRevision: CrmRevisionSchema,
  matters: z.array(CrmMatterTransferSchema).min(1), checkAt: instant, reason: note }).strict();
export type CrmHandoffAttention = z.infer<typeof CrmHandoffAttentionSchema>;
export const CrmHandoffTaskKindSchema = z.enum(["customer", "opportunity"]);
const taskKey = z.object({ kind: CrmHandoffTaskKindSchema, taskId: CrmIdSchema, expectedRevision: CrmRevisionSchema }).strict();
export const CrmHandoffTaskDecisionSchema = z.discriminatedUnion("decision", [
  taskKey.extend({ decision: z.literal("retain") }),
  taskKey.extend({ decision: z.literal("transfer") }),
  taskKey.extend({ decision: z.literal("completed"), note }),
  taskKey.extend({ decision: z.literal("cancelled"), note })
]);
export const CrmCustomerHandoffPlanSchema = z.object({
  expectedRevision: CrmRevisionSchema, customerOwnerId: CrmMemberIdSchema, reason: note,
  opportunities: z.array(z.object({ opportunityId: CrmIdSchema, expectedRevision: CrmRevisionSchema,
    ownerId: CrmMemberIdSchema }).strict()).max(CRM_HANDOFF_MAX_OPPORTUNITIES),
  matters: z.array(CrmMatterTransferSchema).optional(),
  tasks: z.array(CrmHandoffTaskDecisionSchema).max(CRM_HANDOFF_MAX_TASKS)
}).strict();
export type CrmCustomerHandoffPlan = z.infer<typeof CrmCustomerHandoffPlanSchema>;
export const CommitCrmCustomerHandoffSchema = CrmCustomerHandoffPlanSchema.extend({ operationId: CrmIdSchema, previewFingerprint: fingerprint });
export const CrmCustomerHandoffScopeSchema = z.object({
  pendingRequest: z.object({ id: CrmIdSchema, revision: CrmRevisionSchema, recipientId: CrmMemberIdSchema }).strict().optional(),
  customer: z.object({ id: CrmIdSchema, name: CrmCustomerNameSchema, ownerId: CrmMemberIdSchema, revision: CrmRevisionSchema }).strict(),
  opportunities: z.array(z.object({ id: CrmIdSchema, title: z.string().min(1).max(160), ownerId: CrmMemberIdSchema,
    revision: CrmRevisionSchema, status: z.enum(["open", "won", "lost"]),
    contacts: z.array(z.object({ id: CrmIdSchema, displayName: CrmCustomerNameSchema, revision: CrmRevisionSchema }).strict()).max(50),
    points: z.array(z.object({ id: CrmIdSchema, contactId: CrmIdSchema.nullable(), kind: z.enum(["email", "phone"]),
      value: z.string().min(1).max(320), revision: CrmRevisionSchema }).strict()).max(500)
  }).strict()).max(CRM_HANDOFF_MAX_OPPORTUNITIES),
  tasks: z.array(z.object({ kind: CrmHandoffTaskKindSchema, id: CrmIdSchema, opportunityId: CrmIdSchema.optional(),
    assigneeId: CrmMemberIdSchema, title: z.string().min(1).max(160), revision: CrmRevisionSchema,
    dueAt: z.string().datetime() }).strict()).max(CRM_HANDOFF_MAX_TASKS),
  matters: z.array(CrmMatterResponsibilitySchema).optional(),
  outreach: CrmHandoffOutreachSchema.optional(),
  serviceHandoffRequired: z.boolean()
}).strict();
export type CrmCustomerHandoffScope = z.infer<typeof CrmCustomerHandoffScopeSchema>;
/** 仅服务器保存完整预览，候选接收人只取得当前资格允许的最小责任摘要。 */
export const CrmHandoffRequestSchema = z.object({ id: CrmIdSchema, customerId: CrmIdSchema, revision: CrmRevisionSchema,
  initiatorId: CrmMemberIdSchema, recipientId: CrmMemberIdSchema, at: instant, state: z.enum(["pending", "accepted", "declined", "superseded"]),
  plan: CrmCustomerHandoffPlanSchema, scope: CrmCustomerHandoffScopeSchema,
  members: z.array(z.object({ id: CrmMemberIdSchema, displayName: z.string(), assignmentRevision: CrmRevisionSchema, fingerprint: z.string() }).strict()),
  decision: z.object({ by: CrmMemberIdSchema, at: instant, reason: note, nextAt: instant }).strict().optional() }).strict();
export type CrmHandoffRequest = z.infer<typeof CrmHandoffRequestSchema>;
export const CrmHandoffReceiveSchema = z.object({ operationId: CrmIdSchema, requestId: CrmIdSchema,
  expectedRevision: CrmRevisionSchema, decision: z.enum(["accept", "decline"]), checkAt: instant, reason: note }).strict();
export type CrmHandoffReceive = z.infer<typeof CrmHandoffReceiveSchema>;
export const CrmHandoffPendingSchema = z.object({ id: CrmIdSchema, revision: CrmRevisionSchema, customerId: CrmIdSchema,
  customerName: CrmCustomerNameSchema, recipientId: CrmMemberIdSchema, initiatorId: CrmMemberIdSchema,
  state: z.enum(["pending", "accepted", "declined", "superseded"]), needsReview: z.boolean(),
  matters: z.array(CrmMatterResponsibilitySchema), reason: note, at: instant,
  serviceHandoffRequired: z.boolean(),
  outreach: CrmHandoffOutreachSchema.optional(),
  decision: z.object({ by: CrmMemberIdSchema, at: instant, reason: note, nextAt: instant }).strict().optional() }).strict();
export const CrmCustomerHandoffPreviewSchema = z.object({
  scope: CrmCustomerHandoffScopeSchema, plan: CrmCustomerHandoffPlanSchema, previewFingerprint: fingerprint,
  members: z.array(z.object({ id: CrmMemberIdSchema, displayName: z.string().min(1).max(191) }).strict()).max(101),
  projectedOpportunities: z.array(CrmIdSchema).max(CRM_HANDOFF_MAX_OPPORTUNITIES)
}).strict();
export const CrmCustomerHandoffReceiptSchema = z.object({
  operationId: CrmIdSchema, customerId: CrmIdSchema, revision: CrmRevisionSchema, action: z.enum(["offered", "handed_over", "declined", "followup_recorded"]), at: instant,
  handoffRequestId: CrmIdSchema.optional(),
  opportunityCount: z.number().int().min(0).max(CRM_HANDOFF_MAX_OPPORTUNITIES),
  matterCount: z.number().int().nonnegative().optional(),
  taskCount: z.number().int().min(0).max(CRM_HANDOFF_MAX_TASKS)
}).strict();
export type CrmCustomerHandoffReceipt = z.infer<typeof CrmCustomerHandoffReceiptSchema>;
export const CrmCustomerHandoffReceiptLookupSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recorded"), receipt: CrmCustomerHandoffReceiptSchema }).strict(),
  z.object({ status: z.literal("unavailable") }).strict()
]);
export const CRM_CUSTOMER_HANDOFF_PERMISSIONS = [
  { resource: "customer", action: "transfer", name: "转交可管理客户及其跟进" },
  { resource: "opportunity", action: "transfer", name: "交接可管理商机并授权最小关系投影" },
  { resource: "opportunity", action: "transfer-tenant", name: "管理本租户客户交接中的非本人商机" }
] as const;
