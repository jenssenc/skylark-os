/** 客户关系的最小合同。主体只定位身份；名称/标签/经营阶段属于本客户关系，不共享其他关系资料。 */
import { z } from "zod";
import { CoreAiConversationBindingSchema } from "@rental-os/core-contracts/ai";
import { CrmIdSchema, CrmMemberIdSchema, CrmRevisionSchema } from "./contract-values";

export const CrmPartyKindSchema = z.enum(["organization", "person"]);
export const CrmCustomerNameSchema = z.string().trim().min(1).max(160).regex(/^[^\u0000]*$/, "名称不能包含空字节");
export const CrmCustomerFieldsSchema = z.object({
  name: CrmCustomerNameSchema,
  sourceId: CrmIdSchema,
  lifecycle: z.enum(["prospect", "customer", "inactive"]),
  region: z.string().trim().max(120),
  industry: z.string().trim().max(120),
  tags: z.array(z.string().trim().min(1).max(40)).max(20)
}).strict();
export const CrmCustomerSchema = CrmCustomerFieldsSchema.extend({
  tenantId: CrmIdSchema, id: CrmIdSchema, partyId: CrmIdSchema, kind: CrmPartyKindSchema,
  ownerId: CrmMemberIdSchema, archived: z.boolean(), revision: CrmRevisionSchema,
  mergedIntoId: CrmIdSchema.optional(), mergedAt: z.string().datetime({ precision: 3 }).optional(),
  createdBy: CrmMemberIdSchema, updatedBy: CrmMemberIdSchema, createdAt: z.string().datetime(), updatedAt: z.string().datetime()
}).strict();
export type CrmCustomer = z.infer<typeof CrmCustomerSchema>;
// 续租准备只接受原版本和用户明确勾选的来源。日期字段由用户指定，不推定续租资格或应还日。
const renewalHash = z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/);
const renewalTime = z.string().datetime({ precision: 3 });
/** 仅声明关联资料的人工只读用途与最低角色条件。宿主核真实接线，原业务仍逐对象核权。 */
export const CRM_LINKED_BUSINESS_READS = {
  rental_returns: { coreId: "rental", permissions: ["rental:order:view"] },
  transport_contracts: { coreId: "multimodal", permissions: ["multimodal:enterprise:read", "multimodal:parties:read", "multimodal:orders:read"] },
  transport_fulfilment: { coreId: "multimodal", permissions: ["multimodal:enterprise:read", "multimodal:parties:read", "multimodal:orders:read", "multimodal:exceptions:read"] }
} as const;
export const CrmLinkedBusinessUseSchema = z.enum(["rental_returns", "transport_contracts", "transport_fulfilment"]);
export const CrmLinkedBusinessAvailabilityQuerySchema = z.object({ expectedRevision: CrmRevisionSchema, use: CrmLinkedBusinessUseSchema }).strict();
export const CrmLinkedBusinessAvailabilitySchema = z.object({ tenantId: CrmIdSchema, subjectId: CrmMemberIdSchema,
  customerId: CrmIdSchema, revision: CrmRevisionSchema, use: CrmLinkedBusinessUseSchema,
  state: z.enum(["available", "not_enabled", "not_assembled", "unavailable", "hidden"]), observationHash: renewalHash }).strict();
/** 选择键只定位本次可见合同，不能据此推导企业关系或取得运输读权。
 * 只显示原单确认、异常、签收的有限摘要。计数缺失表示覆盖不足。 */
export const CrmTransportQuerySchema = z.object({ expectedRevision: CrmRevisionSchema, selection: renewalHash.optional() }).strict();
const coverage = z.enum(["complete", "partial"]), transportTime = z.string().datetime();
const evidenceCoverage = z.enum(["complete", "partial", "unavailable"]);
const transportCount = z.number().int().nonnegative().safe().nullable();
/** 仅投影原合同时间与项目修订。当前预估、整单实际到货和跨 Core 项目关系另需原业务依据。 */
export const CrmTransportContractTimingSchema = z.object({
  project: z.object({ id: z.string().uuid(), configurationRevision: CrmRevisionSchema, scopeId: z.string().uuid(),
    scopeRevision: CrmRevisionSchema, segmentId: z.string().uuid().nullable(), fromAt: transportTime, untilAt: transportTime }).strict().nullable(),
  requestedArrivalAt: transportTime.nullable(), promisedArrivalAt: transportTime.nullable()
}).strict();
export const CrmTransportChoiceSchema = z.object({ selection: renewalHash, internalNumber: z.string().trim().min(1).max(80),
  enterpriseId: z.string().uuid(), orderId: z.string().uuid(), orderRevision: CrmRevisionSchema, acceptedAt: transportTime,
  orderUpdatedAt: transportTime.optional(), contractTiming: CrmTransportContractTimingSchema.optional() }).strict();
/** 风险数只来自每类至多五条已核权的原记录。本类不可核时留空，旧提供方缺观察时保持未知。
 * 两类覆盖分别核定，零不能证明全合同无风险。 */
const observedCount = z.number().int().min(0).max(5);
export const CrmTransportObservedWindowSchema = z.object({ openIncidents: observedCount.nullable(), disputedDeliveries: observedCount.nullable() }).strict();
// 只引用参加者已逐条核权的原记录。记录修订不授予原服务读权，也不代表本类全部记录。
const transportRecord = z.object({ id: z.string().uuid(), revision: CrmRevisionSchema }).strict();
export const CrmTransportSourceRecordsSchema = z.object({ partyId: z.string().uuid(),
  incident: transportRecord.nullable(), delivery: transportRecord.nullable() }).strict();
export const CrmTransportSummarySchema = z.object({ selection: renewalHash, enterpriseId: z.string().uuid(), orderId: z.string().uuid(),
  orderRevision: CrmRevisionSchema, orderUpdatedAt: transportTime, acceptedAt: transportTime, mappingRevision: CrmRevisionSchema,
  incidentCoverage: evidenceCoverage, openIncidents: transportCount, incidentState: z.enum(["open", "resolved"]).nullable(),
  incidentCategory: z.enum(["refusal", "shortage", "damage", "delay", "loss", "return", "other"]).nullable(),
  incidentOccurredAt: transportTime.nullable(), incidentResolvedAt: transportTime.nullable(),
  deliveryCoverage: evidenceCoverage, pendingDeliveries: transportCount, disputedDeliveries: transportCount,
  deliveryState: z.enum(["offered", "proxy_pending_verify", "proxy_disputed", "confirmed", "cancelled"]).nullable(),
  signedAt: transportTime.nullable(), contractTiming: CrmTransportContractTimingSchema.optional(),
  observedWindow: CrmTransportObservedWindowSchema.optional(), sourceRecords: CrmTransportSourceRecordsSchema.optional()
}).strict().superRefine((value, context) => {
  const incidentMissing = value.incidentCoverage === "unavailable", deliveryMissing = value.deliveryCoverage === "unavailable";
  if (incidentMissing && [value.openIncidents, value.incidentState, value.incidentCategory, value.incidentOccurredAt, value.incidentResolvedAt].some(field => field !== null)
    || deliveryMissing && [value.pendingDeliveries, value.disputedDeliveries, value.deliveryState, value.signedAt].some(field => field !== null)
    || value.observedWindow && (incidentMissing !== (value.observedWindow.openIncidents === null)
      || deliveryMissing !== (value.observedWindow.disputedDeliveries === null)))
    context.addIssue({ code: z.ZodIssueCode.custom, message: "不可核实的原来源须撤下状态、时间与计数" });
  if (value.sourceRecords && ((value.sourceRecords.incident === null) !== (value.incidentState === null)
    || (value.sourceRecords.delivery === null) !== (value.deliveryState === null)))
    context.addIssue({ code: z.ZodIssueCode.custom, message: "原记录引用须与本类已核状态一致" });
});
export const CrmTransportReviewSchema = z.object({ customerId: CrmIdSchema, revision: CrmRevisionSchema, observedAt: renewalTime,
  coverage, contracts: z.array(CrmTransportChoiceSchema).max(10), selected: CrmTransportSummarySchema.nullable() }).strict();
export type CrmTransportReview = z.infer<typeof CrmTransportReviewSchema>;
export const CrmRenewalOrderLookupSchema = z.object({
  workspaceId: z.string().min(1).max(191), orderId: z.string().min(1).max(191),
}).strict();
export const CrmRenewalSelectionSchema = z.object({
  observationHash: renewalHash,
  locatedOrder: CrmRenewalOrderLookupSchema.optional(),
  orders: z.array(renewalHash).min(1).max(10),
  timeField: z.enum(["endAt", "effectiveEndAt", "carrierRentalDueAt"]),
  from: renewalTime, until: renewalTime,
}).strict();
export type CrmRenewalSelection = z.infer<typeof CrmRenewalSelectionSchema>;
export const CrmRenewalQuerySchema = z.object({
  expectedRevision: CrmRevisionSchema, selection: CrmRenewalSelectionSchema.optional(),
  locatedOrder: CrmRenewalOrderLookupSchema.optional(),
  // 仅用作销售助手当前授权的版本前提，不接收会话身份、角色或工具。
  configuration: CoreAiConversationBindingSchema.pick({ templateVersion: true, templateDigest: true, configurationRevision: true }).optional(),
}).strict();
export const CrmRenewalCheckSchema = CrmRenewalQuerySchema.omit({ locatedOrder: true }).required({ selection: true });
export type CrmRenewalCheck = z.infer<typeof CrmRenewalCheckSchema>;
export const CrmRenewalReferenceSchema = CrmRenewalCheckSchema.omit({ configuration: true }).extend({
  customerId: CrmIdSchema, operationId: CrmIdSchema.optional(),
});
export const CrmRenewalReviewSchema = z.object({
  customerId: CrmIdSchema, revision: CrmRevisionSchema, observedAt: renewalTime,
  observationHash: renewalHash, mappingCoverage: z.enum(["complete", "partial"]),
  orders: z.array(z.object({
    hash: renewalHash, workspaceId: z.string().min(1).max(191), orderId: z.string().min(1).max(191),
    revision: renewalTime, mappingRevision: CrmRevisionSchema, status: z.string().min(1).max(64),
    startAt: renewalTime.nullable(), actualRentalStartAt: renewalTime.nullable(), completedAt: renewalTime.nullable(),
    endAt: renewalTime.nullable(), effectiveEndAt: renewalTime.nullable(), carrierRentalDueAt: renewalTime.nullable(),
    returnDue: z.union([z.object({ state: z.literal("pending"), at: renewalTime }).strict(),
      z.object({ state: z.enum(["not_pending", "unverified"]) }).strict()]).optional(),
  }).strict()).max(10),
}).strict();
export type CrmRenewalReview = z.infer<typeof CrmRenewalReviewSchema>;

/** 一次只看本人当前一小批客户。订单期限由原 Core 判断，不向首页复制单据或客户正文。 */
export const CrmReturnWindowQuerySchema = z.object({
  after: CrmIdSchema.optional(), search: z.string().trim().min(1).max(160).optional()
}).strict();
export const CrmReturnWindowSchema = z.object({
  observedAt: renewalTime, through: renewalTime, examined: z.number().int().min(0).max(5), next: CrmIdSchema.optional(),
  rows: z.array(z.object({ customerId: CrmIdSchema, name: CrmCustomerNameSchema, revision: CrmRevisionSchema,
    firstDue: renewalTime.nullable(), due: z.number().int().min(0).max(10),
    coverage: z.enum(["linked", "unverified"]) }).strict()).max(5)
}).strict();
export const CrmPartySchema = z.object({ tenantId: CrmIdSchema, id: CrmIdSchema,
  kind: CrmPartyKindSchema, name: CrmCustomerNameSchema, revision: CrmRevisionSchema,
  mergedIntoId: CrmIdSchema.optional(), mergedAt: z.string().datetime({ precision: 3 }).optional(),
  createdBy: CrmMemberIdSchema, updatedBy: CrmMemberIdSchema, createdAt: z.string().datetime(), updatedAt: z.string().datetime() }).strict();
export type CrmParty = z.infer<typeof CrmPartySchema>;
// 创建负责人由当前有效CRM成员身份产生；不能通过客户端ownerId/tenantId绕过分派资格。
export const CreateCrmCustomerSchema = CrmCustomerFieldsSchema.extend({ operationId: CrmIdSchema, kind: CrmPartyKindSchema }).strict();
export const UpdateCrmCustomerSchema = CrmCustomerFieldsSchema.extend({ operationId: CrmIdSchema, expectedRevision: CrmRevisionSchema }).strict();
export const CrmCustomerQuerySchema = z.object({
  search: z.string().trim().max(160).optional(),
  kind: CrmPartyKindSchema.optional(),
  lifecycle: z.enum(["prospect", "customer", "inactive"]).optional(),
  includeArchived: z.boolean().optional(),
  offset: z.number().int().min(0).max(1000000).default(0),
  limit: z.number().int().min(1).max(100).default(30)
}).strict();
export type CrmCustomerQuery = z.infer<typeof CrmCustomerQuerySchema>;
export const CrmCustomerOptionsSchema = z.object({ sources: z.array(z.object({ id: CrmIdSchema, name: z.string().min(1).max(80) }).strict()).max(100) }).strict();
export const CrmCustomerPageSchema = z.object({ rows: z.array(CrmCustomerSchema).max(100),
  total: z.number().int().safe().nonnegative() }).strict();
export type CrmCustomerPage = z.infer<typeof CrmCustomerPageSchema>;
export const CrmCustomerReceiptSchema = z.object({ operationId: CrmIdSchema,
  action: z.enum(["created", "updated", "archived", "unarchived"]), customerId: CrmIdSchema, revision: CrmRevisionSchema }).strict();
export type CrmCustomerReceipt = z.infer<typeof CrmCustomerReceiptSchema>;
export const CrmCustomerReceiptLookupSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recorded"), receipt: CrmCustomerReceiptSchema }).strict(),
  z.object({ status: z.literal("unavailable") }).strict()
]);
export type CrmCustomerReceiptLookup = z.infer<typeof CrmCustomerReceiptLookupSchema>;

export const CRM_CUSTOMER_PERMISSIONS = [
  { resource: "customer", action: "read", name: "读取获权 CRM 客户" },
  { resource: "customer", action: "create", name: "创建本人负责的 CRM 客户" },
  { resource: "customer", action: "update", name: "修改获权 CRM 客户资料" }
] as const;
