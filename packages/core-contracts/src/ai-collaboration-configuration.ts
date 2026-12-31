/** 已登记协作模板的企业配置与本人读取合同。精确引用不是执行票据；
 * 政策、原号、当前分配和逐步复权仍由原协作设置、Task 与业务权威办理。 */
import { z } from "zod";
import { CoreIdSchema } from "./manifest";
import { CorePageDescriptorSchema, CorePageTextSchema } from "./admin";
import { CoreAiCollaborationReferenceSchema, CoreAiCollaborationTemplateSchema } from "./ai-collaboration";
import { CoreAiConversationPresetSchema, ChangeCoreAiTenantConfigurationSchema,
  CoreAiTenantConfigurationSchema } from "./ai";

const localId = CorePageDescriptorSchema.shape.id;
const revision = CoreAiTenantConfigurationSchema.shape.revision;
const expectedRevision = ChangeCoreAiTenantConfigurationSchema.shape.expectedRevision;
const operationId = ChangeCoreAiTenantConfigurationSchema.shape.operationId;
const assignees = ChangeCoreAiTenantConfigurationSchema.shape.assignees;
const positive = (maximum: number) => z.number().int().min(1).max(maximum);
export const coreAiCollaborationConfigurationKey = (reference: z.infer<typeof CoreAiCollaborationReferenceSchema>) =>
  JSON.stringify([reference.coreId, reference.id, reference.version, reference.digest]);

/** 沿原 Task 资源和 Gateway 数量分别表达，不换算金额、tokens 与 calls。 */
export const CoreAiCollaborationResourcesSchema = z.object({
  steps: positive(1000), calls: positive(256), active_ms: positive(86400000), output_bytes: positive(16777216),
}).strict();
export const CoreAiCollaborationQuantitySchema = z.discriminatedUnion("unit", [
  z.object({ unit: z.literal("tokens"), value: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict(),
  z.object({ unit: z.literal("calls"), value: z.number().int().min(0).max(4294967295) }).strict(),
  z.object({ unit: z.literal("money"), amount: z.string().regex(/^(0|[1-9][0-9]{0,17})\.[0-9]{6}$/),
    currency: z.string().regex(/^[A-Z]{3}$/), scale: z.literal(6) }).strict(),
]);
export const CoreAiCollaborationRoleLimitsSchema = z.object({
  enabled: z.boolean(), resources: CoreAiCollaborationResourcesSchema,
  contextBytes: positive(1048576), outputTokens: positive(131072), allowOptionalFailure: z.boolean(),
}).strict();
/** 仅企业可编辑的限制；模型路由、模板内容和提供方版本由原服务确定。
 * 与模板、必需岗位和原政策的交叉约束仍由同一设置权威校验。 */
export const CoreAiCollaborationLimitsSchema = z.object({
  defaultMode: z.literal("single"), maxConcurrent: positive(64), maxTenantConcurrent: positive(64),
  supplementsPerRole: z.number().int().min(0).max(63),
  maxQueueMs: positive(3600000), maxWallMs: positive(86400000), maxLeaseMs: positive(30000),
  maxReadRetries: z.number().int().min(0).max(3),
  resources: z.object({ total: CoreAiCollaborationResourcesSchema, professionals: CoreAiCollaborationResourcesSchema }).strict(),
  model: z.object({ total: CoreAiCollaborationQuantitySchema, professionals: CoreAiCollaborationQuantitySchema,
    maximumReservations: positive(256) }).strict(),
  roles: z.record(localId, CoreAiCollaborationRoleLimitsSchema).refine(value => Object.keys(value).length > 0
    && Object.keys(value).length <= 64, "协作岗位限制须对应原模板的1至64个节点"),
}).strict();
export type CoreAiCollaborationLimits = z.infer<typeof CoreAiCollaborationLimitsSchema>;

export const CoreAiCollaborationConfigurationQuerySchema = z.object({ reference: CoreAiCollaborationReferenceSchema }).strict();
export const CoreAiCollaborationConfigurationOperationQuerySchema = CoreAiCollaborationConfigurationQuerySchema.extend({ operationId }).strict();
export const ChangeCoreAiCollaborationConfigurationSchema = z.discriminatedUnion("action", [
  CoreAiCollaborationConfigurationOperationQuerySchema.extend({ action: z.literal("configure"), expectedRevision,
    enabled: z.boolean(), assignees, expiresAt: z.string().datetime(), limits: CoreAiCollaborationLimitsSchema }).strict(),
  CoreAiCollaborationConfigurationOperationQuerySchema.extend({ action: z.literal("disable"), expectedRevision }).strict(),
]);
export type ChangeCoreAiCollaborationConfiguration = z.infer<typeof ChangeCoreAiCollaborationConfigurationSchema>;
export const CoreAiCollaborationConfigurationSchema = CoreAiCollaborationConfigurationOperationQuerySchema.extend({
  revision, enabled: z.boolean(), assignees, expiresAt: z.string().datetime(), limits: CoreAiCollaborationLimitsSchema,
}).strict();
export type CoreAiCollaborationConfiguration = z.infer<typeof CoreAiCollaborationConfigurationSchema>;
export const CoreAiCollaborationConfigurationObservationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recorded"), configuration: CoreAiCollaborationConfigurationSchema }).strict(),
  z.object({ status: z.literal("unavailable") }).strict(),
]);
export type CoreAiCollaborationConfigurationObservation = z.infer<typeof CoreAiCollaborationConfigurationObservationSchema>;

export const CoreAiCollaborationNodeSchema = z.object({
  id: localId, role: CoreAiCollaborationReferenceSchema, preset: CoreAiConversationPresetSchema,
  title: CorePageTextSchema, required: z.boolean(),
}).strict();
export const CoreAiCollaborationDirectoryEntrySchema = z.discriminatedUnion("status", [
  z.object({ reference: CoreAiCollaborationReferenceSchema, template: CoreAiCollaborationTemplateSchema,
    status: z.literal("available"), nodes: z.array(CoreAiCollaborationNodeSchema).min(1).max(64),
    configurationSupported: z.boolean(), executionGranted: z.literal(false) }).strict(),
  z.object({ reference: CoreAiCollaborationReferenceSchema, template: CoreAiCollaborationTemplateSchema,
    status: z.literal("missing_provider"), missingCoreIds: z.array(CoreIdSchema).min(1).max(100),
    configurationSupported: z.literal(false), executionGranted: z.literal(false) }).strict(),
]);
export type CoreAiCollaborationDirectoryEntry = z.infer<typeof CoreAiCollaborationDirectoryEntrySchema>;
export const CoreAiCollaborationDirectoryQuerySchema = z.object({ coreId: CoreIdSchema }).strict();
export const CoreAiCollaborationDirectorySchema = z.array(CoreAiCollaborationDirectoryEntrySchema).max(64);

/** 仅当前成员与当前生效配置的投影，无其他成员名单、会话、路由或业务正文。 */
export const CoreAiMemberCollaborationsSchema = z.object({
  tenantId: z.string().min(1).max(191), subjectId: z.string().min(1).max(191), coreId: CoreIdSchema,
  supported: z.boolean(),
  collaborations: z.array(z.object({
    reference: CoreAiCollaborationReferenceSchema, title: CorePageTextSchema, coordinator: localId,
    configurationRevision: revision, expiresAt: z.string().datetime(), limits: CoreAiCollaborationLimitsSchema,
    nodes: z.array(CoreAiCollaborationNodeSchema.extend({ configurationRevision: revision }).strict()).min(1).max(64),
    executionGranted: z.literal(false),
  }).strict()).max(64),
}).strict();
export type CoreAiMemberCollaborations = z.infer<typeof CoreAiMemberCollaborationsSchema>;
export type CoreAiMemberCollaboration = CoreAiMemberCollaborations["collaborations"][number];

/** 选装宿主连接原 settings 的受信应用口。各方法自己持有原身份/配置事务；
 * 目录和界面不得把配置投影变成执行授权，历史查询也不得重新借执行权。 */
export interface CoreAiCollaborationConfigurationAuthority {
  read(query: z.infer<typeof CoreAiCollaborationConfigurationQuerySchema>): Promise<CoreAiCollaborationConfigurationObservation>;
  change(command: ChangeCoreAiCollaborationConfiguration): Promise<CoreAiCollaborationConfiguration>;
  readOperation(query: z.infer<typeof CoreAiCollaborationConfigurationOperationQuerySchema>): Promise<CoreAiCollaborationConfigurationObservation>;
  members(query: z.infer<typeof CoreAiCollaborationDirectoryQuerySchema>): Promise<CoreAiMemberCollaborations>;
}
