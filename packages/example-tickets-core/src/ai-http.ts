/** 工单可选任务的浏览器安全合同；HTTP、OpenAPI与页面共用，无Runtime/Node依赖。
 * schema只校验传输形状，原输入摘要、当前身份、批准与执行权继续由服务端核定。
 */
import { z } from "zod";
import { CoreAiCollaborationReferenceSchema } from "@rental-os/core-contracts/ai";
import { validateAiDevelopmentInput } from "@rental-os/core-contracts/development-ai";
import { AI_TASK_STATUSES_DRAFT, AI_STEP_STATUSES_DRAFT, AI_TASK_DRAFT_VERSION, AI_TASK_TRANSITION_REASONS_DRAFT,
  AI_STEP_TRANSITION_REASONS_DRAFT } from "@rental-os/platform-contracts/ai-task";
import { AI_TASK_ATTENTION_PAGE_SIZE, AI_TASK_DELIVERY_WINDOW } from "@rental-os/platform-contracts";
import { ChangeTicketStateSchema, TicketIdSchema, TicketSchema, TICKETS_CORE_ID } from "./contracts";
import { TicketReceiptSchema } from "./http";
import { TicketAiRouteStateSchema } from "./ai-status";
import { PLATFORM_DIAGNOSTIC_SCHEMAS, assertDiagnosticObservation, type DiagnosticObjectSnapshot } from '@rental-os/platform-contracts/diagnostics';
import { validateAiLeafSchemaValue } from '@rental-os/platform-contracts/ai-gateway';
import { isAiTaskDeliveryView, type AiTaskDeliveryViewDraft } from '@rental-os/platform-contracts/ai-task-delivery';

/** 消费05正式闭合schema，不在业务Core复制诊断DTO或放宽字段集合。 */
// 两个公共schema接口仅索引签名不同；转换器和校验器始终使用原对象、原字段集合。
export const TICKETS_TASK_DIAGNOSTICS_DOCUMENT = PLATFORM_DIAGNOSTIC_SCHEMAS.DiagnosticObjectSnapshot as unknown as Parameters<typeof validateAiLeafSchemaValue>[0];
export const TicketsTaskDiagnosticsSchema = z.custom<DiagnosticObjectSnapshot>(value => {
  if (!validateAiLeafSchemaValue(TICKETS_TASK_DIAGNOSTICS_DOCUMENT, value, {})) return false;
  try { (value as DiagnosticObjectSnapshot).observations.forEach(assertDiagnosticObservation); return true; }
  catch { return false; }
});
/** 原公共投影自行核闭合形状和结清条件；岗位完整计量不能替代整次交付核验。 */
export const TicketsTaskDeliveryViewSchema = z.custom<AiTaskDeliveryViewDraft>(value => {
  try {
    const taskId = (value as AiTaskDeliveryViewDraft | null)?.verification?.plans?.task?.taskId;
    return typeof taskId === "string" && isAiTaskDeliveryView(value, taskId);
  } catch { return false; }
});

const ref = z.string().uuid(), revision = z.number().int().min(1).max(4294967295), textHash = z.string().regex(/^[a-f0-9]{64}$/);
/** 仅按当前技能与原对象读权核对有限状态；读取一次不代表已按协作模板执行。 */
export const TICKETS_AI_READ_INPUTS = {
  readTicket: z.object({ ticketId: TicketIdSchema }).strict(),
  readReceipt: z.object({ operationId: TicketIdSchema }).strict(),
} as const;
const ticketReadState = TicketSchema.pick({ id: true, state: true, revision: true });
export const TICKETS_AI_READ_RESPONSES = {
  readTicket: ticketReadState,
  readReceipt: z.discriminatedUnion("status", [
    z.object({ status: z.literal("recorded"), operationId: TicketIdSchema, historicalSnapshot: z.literal(true), ticket: ticketReadState }).strict(),
    // 缺原收据不能证明未执行，也不能据此重发。
    z.object({ status: z.literal("unavailable") }).strict(),
  ]),
} as const;
/** 相对原 Core HTTP 前缀，与现有 TASK_HTTP 相同；不含调用方可替换的租户或服务地址。 */
export const TICKETS_AI_READ_HTTP = {
  readTicket: { path: "/ai/read-ticket", body: TICKETS_AI_READ_INPUTS.readTicket, response: TICKETS_AI_READ_RESPONSES.readTicket },
  readReceipt: { path: "/ai/read-receipt", body: TICKETS_AI_READ_INPUTS.readReceipt, response: TICKETS_AI_READ_RESPONSES.readReceipt },
} as const;
export type TicketsAiReadAction = keyof typeof TICKETS_AI_READ_INPUTS;
export type TicketsAiReadResponses = { [Action in TicketsAiReadAction]: z.infer<typeof TICKETS_AI_READ_RESPONSES[Action]> };
/** 此元数据与原计划/执行登记共用；发现入口不发布工具或授予权限。 */
export const TICKETS_START_TOOL = Object.freeze({ code: "example-tickets.ticket.start", version: "1", scene: "example-tickets.start" });
export const TicketsStartOutputSchema = z.object({ operationId: TicketIdSchema, ticketId: TicketIdSchema, replayed: z.boolean() }).strict();
/** 作者用原公开业务输入调试；正式Runner仍执行已保存source引用，不接客户端批准证明。 */
export const TICKETS_START_DEVELOPMENT = Object.freeze({ code: TICKETS_START_TOOL.code, version: TICKETS_START_TOOL.version,
  permissions: ["example-tickets:ticket:read", "example-tickets:ticket:start"], effect: "idempotent" as const,
  input: ChangeTicketStateSchema, output: TicketsStartOutputSchema });
export function validateTicketsAiInput(value: unknown) {
  return validateAiDevelopmentInput({ source: { module: "@rental-os/example-tickets-core", file: "src/contracts.ts", symbol: "ChangeTicketStateSchema" },
    schema: ChangeTicketStateSchema, value });
}
export const TicketsStartOriginalSchema = z.object({ version: z.literal("example-tickets-start-1"),
  principal: z.object({ tenantId: TicketIdSchema, subjectId: TicketIdSchema, audience: z.literal("operator") }).strict(),
  command: ChangeTicketStateSchema, fact: TicketSchema }).strict().superRefine((value, context) => {
    if (value.fact.tenantId !== value.principal.tenantId || value.fact.id !== value.command.ticketId
      || value.fact.revision !== value.command.expectedRevision)
      context.addIssue({ code: z.ZodIssueCode.custom, message: "工单原输入与受权事实不一致" });
  });
export const TicketsStartBindingDataSchema = z.object({
  source: z.object({ recordId: ref, revision: z.number().int().positive().max(4294967294), contentHash: textHash }).strict(),
  original: TicketsStartOriginalSchema }).strict();
const taskRef = z.object({ taskId: ref }).strict(), sourceRef = z.object({ inputRef: ref }).strict();
const taskCursor = z.string().min(1).max(512);
const taskList = z.object({ createdFrom: z.string().datetime({ offset: true }).optional(), createdBefore: z.string().datetime({ offset: true }).optional(),
  status: z.enum(AI_TASK_STATUSES_DRAFT).optional(), statuses: z.array(z.enum(AI_TASK_STATUSES_DRAFT)).min(1).max(AI_TASK_STATUSES_DRAFT.length).optional(),
  query: z.string().trim().min(1).max(160).optional(), taskIds: z.array(ref).min(1).max(20).optional(),
  cursor: taskCursor.optional(), limit: z.number().int().min(1).max(50).default(20) }).strict();
const taskAttentionList = taskList.pick({ createdFrom: true, createdBefore: true, status: true, query: true, cursor: true })
  .extend({ sceneCode: z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$(?![\s\S])/).optional() });
// 工单的 C05 提案待确认时，原 Task 仍是 running；异常来自当前原 Step。
export const TICKETS_AI_TASK_ATTENTION = Object.freeze({ attentionKinds: ["approval", "exception"] as const, approvalWhileRunning: true as const });
export const TicketsAiDecisionSchema = taskRef.extend({ proposalId: ref, proposalRevision: z.literal(1),
  reviewedPayloadHash: textHash, decision: z.enum(["approved", "rejected"]) }).strict();
export const TicketsAiRunCommandSchema = taskRef.extend({ runId: ref, expectedRevision: z.number().int().min(1).max(4294967294) }).strict();
export const TICKETS_AI_TASK_INPUTS = {
  status: z.object({ ticketId: TicketIdSchema, taskId: ref.optional() }).strict(),
  readFacts: ChangeTicketStateSchema,
  taskList: z.union([taskList, taskList.extend({ query: taskList.shape.query.unwrap(),
    searchSceneCodes: z.array(z.literal(TICKETS_START_TOOL.scene)).length(1) })]),
  taskAttention: z.union([taskRef, taskAttentionList, taskAttentionList.extend({ query: taskList.shape.query.unwrap(),
    searchSceneCodes: z.array(z.literal(TICKETS_START_TOOL.scene)).length(1) })]),
  taskDeliveries: z.object({}).strict(), taskDeliveryPreview: z.object({}).strict(),
  taskEvents: taskRef.extend({ after: z.string().regex(/^(0|[1-9][0-9]{0,19})$/).default("0"), limit: z.number().int().min(1).max(100).default(30) }).strict(),
  taskDiagnostics: taskRef,
  prepareInput: ChangeTicketStateSchema, originalInput: z.object({ operationId: TicketIdSchema }).strict(),
  createTask: sourceRef, originalTask: sourceRef, prepareApproval: TicketsAiRunCommandSchema,
  approval: taskRef, decide: TicketsAiDecisionSchema, execute: TicketsAiRunCommandSchema,
  observeInterrupted: TicketsAiRunCommandSchema, result: taskRef
} as const;
export type TicketsAiTaskAction = keyof typeof TICKETS_AI_TASK_INPUTS;
const originalTask = z.discriminatedUnion("state", [
  z.object({ state: z.literal("observed"), creationKey: z.string(), retryable: z.literal(false), nextAction: z.literal("read_original_task"),
    task: z.object({ taskId: ref, runId: ref, status: z.enum(AI_TASK_STATUSES_DRAFT), revision, replayed: z.boolean() }).strict() }).strict(),
  z.object({ state: z.literal("not_observed"), creationKey: z.string(), retryable: z.literal(false), nextAction: z.literal("reconcile"), task: z.null() }).strict(),
  z.object({ state: z.literal("unknown"), creationKey: z.string(), retryable: z.literal(false), nextAction: z.literal("reconcile"), task: z.null() }).strict()
]);
const approval = z.object({ taskId: ref, proposalId: ref, proposalRevision: z.literal(1), payloadHash: textHash,
  status: z.enum(["NOT_OBSERVED", "PENDING_CONFIRMATION", "CONFIRMED", "CANCELLED"]), original: TicketsStartOriginalSchema,
  decision: z.object({ approvalId: ref, decision: z.enum(["approved", "rejected"]), issuedAt: z.string().datetime(), expiresAt: z.string().datetime() }).strict().nullable(),
  retryable: z.literal(false), executionGranted: z.literal(false) }).strict();
const counts = { completedSteps: z.number().int().nonnegative(), cleanupFailed: z.number().int().nonnegative() };
const cursor = z.string().regex(/^(0|[1-9][0-9]{0,19})$/), eventBase = { contractVersion: z.literal(AI_TASK_DRAFT_VERSION), taskId: ref,
  cursor, taskRevision: revision, occurredAt: z.string().datetime() };
const event = z.discriminatedUnion("type", [
  z.object({ ...eventBase, type: z.literal("task.transition"), data: z.object({ from: z.enum(AI_TASK_STATUSES_DRAFT), to: z.enum(AI_TASK_STATUSES_DRAFT), reason: z.enum(AI_TASK_TRANSITION_REASONS_DRAFT) }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal("step.registered"), data: z.object({ stepId: ref, runId: ref, sequence: revision, stepRevision: z.literal(1) }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal("step.changed"), data: z.object({ stepId: ref, runId: ref, stepRevision: revision, status: z.enum(AI_STEP_STATUSES_DRAFT), reason: z.enum(AI_STEP_TRANSITION_REASONS_DRAFT) }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal("task.output_ready"), data: z.object({ resultId: ref }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal("task.input_refreshed"), data: z.object({ requestId: ref, previousRevision: revision, revision }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal("access.revoked"), data: z.object({ code: z.enum(["AI_ACCESS_DENIED", "AI_SCOPE_CHANGED"]) }).strict() }).strict()
]);
const outcome = z.union([
  z.object({ status: z.enum(["succeeded", "partially_succeeded", "paused", "cancel_requested", "cancelled", "unknown"]), ...counts }).strict(),
  z.object({ status: z.literal("unavailable"), ...counts, stopReason: z.literal("input_limit_reached").optional(), nextAction: z.literal("manual_handoff").optional() }).strict(),
  z.object({ status: z.literal("failed"), ...counts, errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/) }).strict()
]);
const result = z.object({ taskId: ref, runId: ref, taskStatus: z.enum(AI_TASK_STATUSES_DRAFT), taskRevision: revision,
  runStatus: z.enum(AI_TASK_STATUSES_DRAFT), runRevision: revision, operationId: TicketIdSchema, ticketId: TicketIdSchema,
  step: z.object({ stepId: ref, status: z.enum(AI_STEP_STATUSES_DRAFT), effect: z.enum(["none", "possible", "committed"]), revision, resultId: ref.nullable() }).strict().nullable(),
  approvalConsumption: z.enum(["not_observed", "reserved", "committed", "unknown", "failed_no_effect"]),
  business: z.enum(["committed", "not_confirmed"]), originalReceipt: TicketReceiptSchema.nullable(),
  resources: z.array(z.object({ kind: z.enum(["steps", "calls", "active_ms", "output_bytes"]), maximum: z.string().regex(/^[1-9][0-9]*$/),
    consumed: z.string().regex(/^(0|[1-9][0-9]*)$/), reserved: z.string().regex(/^(0|[1-9][0-9]*)$/) }).strict()).length(4).nullable(),
  retryable: z.literal(false), execution: z.literal("not_invoked"), taskReconciliationRequired: z.boolean(),
  result: z.object({ resultId: ref, status: z.enum(["succeeded", "failed", "unknown"]), errorCode: z.string().nullable(),
    completeMeasurement: z.boolean(), observedAt: z.string().datetime() }).strict().nullable() }).strict();
const taskMetadata = z.object({ taskId: ref, status: z.enum(AI_TASK_STATUSES_DRAFT), revision,
  sceneCode: z.literal(TICKETS_START_TOOL.scene), sceneVersion: z.literal(TICKETS_START_TOOL.version),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(), cancelRequestedAt: z.string().datetime().nullable() }).strict();
const taskAttentionOriginal = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approval"), id: ref, revision: z.literal(1), expiresAt: z.string().datetime() }).strict(),
  z.object({ kind: z.literal("exception"), id: ref, revision, expiresAt: z.null() }).strict(),
]);
const taskReadValidity = (limit: number) => z.object({ checkedAt: z.string().datetime(),
  items: z.array(z.object({ taskId: ref, metadataUntil: z.string().datetime() }).strict()).max(limit),
  nextCursorUntil: z.string().datetime().optional() }).strict().optional();
const taskDeliveryPage = z.object({ items: z.array(z.object({ task: taskMetadata, observations: z.array(z.object({
  kind: z.enum(["original_core_receipt", "unresolved"]), observedAt: z.string().datetime() }).strict()).min(1).max(2) }).strict())
  .max(AI_TASK_DELIVERY_WINDOW), incomplete: z.boolean(), hasMore: z.boolean(), readValidity: taskReadValidity(AI_TASK_DELIVERY_WINDOW) }).strict();
/** A locator for the same original result reader. The ticket revision is
 * from the immutable operation receipt, never the live ticket revision. */
export const TicketsTaskReceiptReferenceSchema = taskRef.extend({ runId: ref, stepId: ref, operationId: TicketIdSchema,
  receiptRevision: revision }).strict();
export type TicketsTaskReceiptReference = z.infer<typeof TicketsTaskReceiptReferenceSchema>;
export const TICKETS_AI_TASK_RESPONSES = { status: TicketAiRouteStateSchema,
  taskDiagnostics: TicketsTaskDiagnosticsSchema,
  taskList: z.object({ items: z.array(taskMetadata).max(50), nextCursor: taskCursor.nullable(), readValidity: taskReadValidity(50) }).strict(),
  taskAttention: z.object({ items: z.array(z.object({ task: taskMetadata, original: taskAttentionOriginal }).strict()).max(AI_TASK_ATTENTION_PAGE_SIZE),
    nextCursor: taskCursor.nullable(), incomplete: z.boolean(), readValidity: taskReadValidity(AI_TASK_ATTENTION_PAGE_SIZE) }).strict(),
  taskDeliveries: taskDeliveryPage,
  taskDeliveryPreview: z.object({ page: taskDeliveryPage,
    receiptReferences: z.array(TicketsTaskReceiptReferenceSchema).max(AI_TASK_DELIVERY_WINDOW) }).strict(),
  taskEvents: z.union([
    z.object({ contractVersion: z.literal(AI_TASK_DRAFT_VERSION), taskId: ref, events: z.array(event).max(100), nextCursor: cursor, hasMore: z.boolean() }).strict(),
    z.object({ contractVersion: z.literal(AI_TASK_DRAFT_VERSION), taskId: ref, status: z.literal("reset_required"), reason: z.enum(["cursor_expired", "unsupported_version"]) }).strict()
  ]),
  readFacts: z.object({ layer: z.literal("facts"), original: TicketsStartOriginalSchema, observedAt: z.string().datetime(),
    persisted: z.literal(false), executionGranted: z.literal(false) }).strict(), prepareInput: TicketsStartBindingDataSchema,
  originalInput: z.object({ binding: TicketsStartBindingDataSchema.nullable(), retryable: z.literal(false), absence: z.literal("not_proof_of_no_commit") }).strict(),
  createTask: originalTask, originalTask, prepareApproval: approval, approval, decide: approval, execute: outcome, observeInterrupted: outcome, result } as const;
export const TICKETS_AI_TASK_HTTP = Object.fromEntries(Object.entries(TICKETS_AI_TASK_INPUTS).map(([action, body]) =>
  [action, { path: `/ai/${action.replace(/[A-Z]/gu, letter => `-${letter.toLowerCase()}`)}`, body, response: TICKETS_AI_TASK_RESPONSES[action as TicketsAiTaskAction] }])) as {
    [Action in TicketsAiTaskAction]: { path: string; body: typeof TICKETS_AI_TASK_INPUTS[Action]; response: typeof TICKETS_AI_TASK_RESPONSES[Action] }
  };
export type TicketsAiTaskResponses = { [Action in TicketsAiTaskAction]: z.infer<typeof TICKETS_AI_TASK_RESPONSES[Action]> };

/** 双角色只读任务是独立选装场景，不改变原 start/C05。完整引用和场景须从
 * 同一已装配模板取得；浏览器描述不证明安装、当前分配或对象读取权限。 */
export const TICKETS_READ_COLLABORATION = Object.freeze({ id: "ticket-receipt-check", version: "1.0.0",
  ticketNode: "ticket", receiptNode: "receipt", coordinator: "ticket" });
const readCollaborationReference = CoreAiCollaborationReferenceSchema.extend({ coreId: z.literal(TICKETS_CORE_ID),
  id: z.literal(TICKETS_READ_COLLABORATION.id), version: z.literal(TICKETS_READ_COLLABORATION.version) });
export const TicketsReadCollaborationDescriptorSchema = z.object({
  reference: readCollaborationReference,
  // 这里只核正式编码形状。/ai 装配器从原 binding 取准确值，下面的合同逐值闭合。
  sceneCode: z.string().regex(/^ma\.v2\.[0-9a-z]{50}$(?![\s\S])/), sceneVersion: z.literal("2"),
  roles: z.object({
    ticket: CoreAiCollaborationReferenceSchema.extend({ coreId: z.literal(TICKETS_CORE_ID), id: z.literal("ticket-check"), version: z.literal("1.1.0") }),
    receipt: CoreAiCollaborationReferenceSchema.extend({ coreId: z.literal(TICKETS_CORE_ID), id: z.literal("receipt-check"), version: z.literal("1.0.0") }),
  }).strict(),
}).strict();
export type TicketsReadCollaborationDescriptor = z.infer<typeof TicketsReadCollaborationDescriptorSchema>;
/** 原选装宿主在当前获权读取内提供真实 binding 的有限描述。各段状态独立，
 * 停止新建不撤掉独立原读；就绪展示本身不签发创建、领取或执行权限。 */
export const TicketsReadCollaborationStatusInputSchema = z.object({}).strict();
export const TicketsReadCollaborationStatusSchema = z.object({ descriptor: TicketsReadCollaborationDescriptorSchema,
  create: TicketAiRouteStateSchema, original: TicketAiRouteStateSchema, result: TicketAiRouteStateSchema, executionGranted: z.literal(false) }).strict();
export const TICKETS_READ_COLLABORATION_STATUS_HTTP = { path: "/ai/read-collaboration-status",
  body: TicketsReadCollaborationStatusInputSchema, response: TicketsReadCollaborationStatusSchema } as const;
export type TicketsReadCollaborationStatus = z.infer<typeof TicketsReadCollaborationStatusSchema>;
/** 缺当前 binding 时仍可显式定位原号；没有 descriptor 就不能解释或交付成功正文。
 * 只读定位不证明原号存在、当前可新建或获准续接，HTTP 仍核当前原读权。 */
export const TICKETS_READ_COLLABORATION_ORIGINAL_HTTP = { path: "/ai/read-collaboration/original",
  body: TICKETS_AI_TASK_INPUTS.originalInput } as const;
export const TicketsReadCollaborationManualHandoffSchema = z.object({ code: z.literal("AI_RESOURCE_UNAVAILABLE"),
  retryable: z.literal(false), nextAction: z.literal("manual_handoff") }).strict();
export const TicketsReadCollaborationSourceSchema = z.object({ ticketId: TicketIdSchema,
  expectedRevision: ChangeTicketStateSchema.shape.expectedRevision, originalOperationId: TicketIdSchema }).strict();

/** 显式控制同一原协作，不接收持有者、租约或授权凭据。原任务、控制与唤醒
 * 分别核对；forwarded 仅表示交给原后台，不表示已领取、执行或产生成果。 */
export const TicketsCollaborationControlActionSchema = z.enum(["human_takeover", "resume"]);
export const TicketsCollaborationControlCommandSchema = taskRef.extend({ expectedRevision: revision, planRevision: revision,
  expectedControlRevision: z.number().int().min(0).max(4294967295), action: TicketsCollaborationControlActionSchema }).strict();
export const TicketsCollaborationControlStateSchema = taskRef.extend({ collaborationRevision: revision, planRevision: revision,
  controlRevision: z.number().int().min(0).max(4294967295),
  controlState: z.enum(["active", "paused", "taken_over_by_human", "cancelled"]), receiptTaskId: ref.nullable(),
  recovery: z.object({ state: z.enum(["available", "blocked"]), reason: z.enum(["never_started", "not_registered",
    "lease_active", "already_started", "unsettled", "window_closed", "authority_unavailable", "evidence_unavailable"]) }).strict(),
  retryable: z.literal(false), executionGranted: z.literal(false) }).strict();
export const TicketsCollaborationControlResultSchema = TicketsCollaborationControlStateSchema.extend({
  action: TicketsCollaborationControlActionSchema, wakeup: z.enum(["not_sent", "forwarded"]) }).strict();
export type TicketsCollaborationControlAction = z.infer<typeof TicketsCollaborationControlActionSchema>;
export type TicketsCollaborationControlCommand = z.infer<typeof TicketsCollaborationControlCommandSchema>;
export type TicketsCollaborationControlState = z.infer<typeof TicketsCollaborationControlStateSchema>;
export type TicketsCollaborationControlResult = z.infer<typeof TicketsCollaborationControlResultSchema>;

/** 只生成传输合同，不注册 HTTP 处理器。宿主须先接同单核验及原协作创建，
 * 再显式选用此合同；没有原服务时保持旧入口，不能以快查代替协作 Task。 */
export function createTicketsReadCollaborationContract(value: unknown) {
  const descriptor = TicketsReadCollaborationDescriptorSchema.parse(value), reference = descriptor.reference;
  const template = readCollaborationReference.extend({ digest: z.literal(reference.digest) });
  const collaborationMetadata = taskMetadata.extend({ sceneCode: z.literal(descriptor.sceneCode), sceneVersion: z.literal(descriptor.sceneVersion) });
  const metadata = z.union([taskMetadata, collaborationMetadata]);
  const scene = z.union([z.literal(TICKETS_START_TOOL.scene), z.literal(descriptor.sceneCode)]);
  const searchSceneCodes = z.array(scene).min(1).max(2).refine(values => new Set(values).size === values.length, "场景不能重复");
  const list = taskList.extend({ sceneCode: scene.optional() });
  const attentionList = taskAttentionList.extend({ sceneCode: scene.optional() });
  const deliveryInput = taskRef.extend({ view: z.literal("delivery") }).strict();
  const inputs = { ...TICKETS_AI_TASK_INPUTS,
    result: z.union([taskRef, deliveryInput]),
    taskList: z.union([list, list.extend({ query: taskList.shape.query.unwrap(), searchSceneCodes })]),
    taskAttention: z.union([taskRef, attentionList, attentionList.extend({ query: taskList.shape.query.unwrap(), searchSceneCodes })]),
  } as const;
  const deliveryItem = taskDeliveryPage.shape.items.element.extend({ task: metadata });
  const deliveries = taskDeliveryPage.extend({ items: z.array(deliveryItem).max(AI_TASK_DELIVERY_WINDOW) });
  const role = (value: z.infer<typeof CoreAiCollaborationReferenceSchema>) => CoreAiCollaborationReferenceSchema.extend({
    coreId: z.literal(value.coreId), id: z.literal(value.id), version: z.literal(value.version), digest: z.literal(value.digest) });
  const node = <Output extends z.ZodTypeAny>(id: "ticket" | "receipt", output: Output) => z.object({
    id: z.literal(id), role: role(descriptor.roles[id]), task: collaborationMetadata.nullable(), runId: ref.nullable(),
    result: result.shape.result.unwrap().extend({ output: output.nullable() }).strict().nullable(),
  }).strict().superRefine((item, context) => {
    if ((!item.task && (item.runId || item.result)) || item.result && (!item.runId
      || item.result.output !== null && (item.result.status !== "succeeded" || !item.result.completeMeasurement)))
      context.addIssue({ code: "custom", message: "岗位正文须有原任务、运行和完整成功计量结果" });
  });
  // 同一原 result 读口按准确场景投影。节点尚未派发、结果未知或计量不全时只保留
  // 原定位及空正文；两次快查、创建响应和当前工单状态都不能补造岗位成果。
  const collaborationResult = z.object({ kind: z.literal("read_collaboration"), task: collaborationMetadata,
    collaborationId: ref, collaborationRevision: revision, planRevision: revision, template, source: TicketsReadCollaborationSourceSchema,
    nodes: z.tuple([node("ticket", TICKETS_AI_READ_RESPONSES.readTicket), node("receipt", TICKETS_AI_READ_RESPONSES.readReceipt)]),
    retryable: z.literal(false), executionGranted: z.literal(false),
  }).strict().superRefine((observed, context) => {
    const [ticket, receipt] = observed.nodes, current = ticket.result?.output, original = receipt.result?.output;
    if (observed.collaborationId !== observed.task.taskId || ticket.task && JSON.stringify(ticket.task) !== JSON.stringify(observed.task)
      || receipt.task && receipt.task.taskId === observed.task.taskId
      || ticket.runId && ticket.runId === receipt.runId || ticket.result && ticket.result.resultId === receipt.result?.resultId
      || current && (current.id !== observed.source.ticketId || current.revision !== observed.source.expectedRevision)
      || original?.status === "recorded" && (original.operationId !== observed.source.originalOperationId || original.ticket.id !== observed.source.ticketId))
      context.addIssue({ code: "custom", message: "岗位结果、同一根任务与原工单依据不一致" });
  });
  // 同一原结果路径仅在显式选择 delivery 时返回独立投影。Task 修订、协作修订
  // 和协作计划修订各有来源，不能彼此代填；客户端另与已核岗位结果逐项对照。
  const delivery = z.object({ kind: z.literal("read_collaboration_delivery"), taskId: ref,
    collaborationRevision: revision, planRevision: revision, template, delivery: TicketsTaskDeliveryViewSchema,
  }).strict().superRefine((observed, context) => {
    const task = observed.delivery.verification.plans.task;
    if (task.taskId !== observed.taskId || task.sceneCode !== descriptor.sceneCode || task.sceneVersion !== descriptor.sceneVersion)
      context.addIssue({ code: "custom", message: "交付核验须属于同一原协作任务和场景" });
  });
  const responses = { ...TICKETS_AI_TASK_RESPONSES,
    taskList: TICKETS_AI_TASK_RESPONSES.taskList.extend({ items: z.array(metadata).max(50) }),
    taskAttention: TICKETS_AI_TASK_RESPONSES.taskAttention.extend({
      items: z.array(z.object({ task: metadata, original: taskAttentionOriginal }).strict()).max(AI_TASK_ATTENTION_PAGE_SIZE) }),
    taskDeliveries: deliveries,
    taskDeliveryPreview: TICKETS_AI_TASK_RESPONSES.taskDeliveryPreview.extend({ page: deliveries }),
    result: z.union([result, collaborationResult, delivery]),
  } as const;
  const http = Object.fromEntries(Object.entries(inputs).map(([action, body]) =>
    [action, { path: TICKETS_AI_TASK_HTTP[action as TicketsAiTaskAction].path, body, response: responses[action as TicketsAiTaskAction] }])) as {
      [Action in TicketsAiTaskAction]: { path: string; body: typeof inputs[Action]; response: typeof responses[Action] }
    };
  // 创建操作号与本人业务原操作号各有职责。同号查询只定位原创建，不携带当前配置或新输入。
  const original = TICKETS_READ_COLLABORATION_ORIGINAL_HTTP.body;
  const create = original.extend({ template, configurationRevision: revision, source: TicketsReadCollaborationSourceSchema }).strict();
  const observedTask = originalTask.options[0].shape.task.extend({ sceneCode: z.literal(descriptor.sceneCode),
    sceneVersion: z.literal(descriptor.sceneVersion) });
  const observation = z.discriminatedUnion("state", [
    originalTask.options[0].omit({ creationKey: true }).extend({ operationId: TicketIdSchema, task: observedTask, template, source: TicketsReadCollaborationSourceSchema,
      configurationRevision: revision, collaborationId: ref, collaborationRevision: revision, planRevision: revision }).strict(),
    originalTask.options[1].omit({ creationKey: true }).extend({ operationId: TicketIdSchema }).strict(),
    originalTask.options[2].omit({ creationKey: true }).extend({ operationId: TicketIdSchema }).strict(),
  ]).superRefine((result, context) => {
    if (result.state === "observed" && result.collaborationId !== result.task.taskId)
      context.addIssue({ code: "custom", message: "协作必须属于同一原根任务" });
  });
  return { descriptor, task: { inputs, responses, http },
    inputs: { create, original, delivery: deliveryInput, controlState: taskRef, control: TicketsCollaborationControlCommandSchema },
    responses: { create: observation, original: observation, delivery,
      controlState: TicketsCollaborationControlStateSchema, control: TicketsCollaborationControlResultSchema },
    http: { create: { path: "/ai/read-collaboration/create", body: create, response: observation },
      original: { ...TICKETS_READ_COLLABORATION_ORIGINAL_HTTP, response: observation },
      delivery: { path: TICKETS_AI_TASK_HTTP.result.path, body: deliveryInput, response: delivery },
      controlState: { path: "/ai/read-collaboration/control-state", body: taskRef, response: TicketsCollaborationControlStateSchema },
      control: { path: "/ai/read-collaboration/control", body: TicketsCollaborationControlCommandSchema, response: TicketsCollaborationControlResultSchema } } } as const;
}
export type TicketsReadCollaborationContract = ReturnType<typeof createTicketsReadCollaborationContract>;
export type TicketsReadCollaborationControlContract = {
  inputs: Pick<TicketsReadCollaborationContract["inputs"], "controlState" | "control">;
  responses: Pick<TicketsReadCollaborationContract["responses"], "controlState" | "control">;
  http: Pick<TicketsReadCollaborationContract["http"], "controlState" | "control">;
};
export type TicketsReadCollaborationCreation = z.infer<TicketsReadCollaborationContract["inputs"]["create"]>;
export type TicketsReadCollaborationObservation = z.infer<TicketsReadCollaborationContract["responses"]["original"]>;
export type TicketsReadCollaborationTaskResponses = {
  [Action in TicketsAiTaskAction]: z.infer<TicketsReadCollaborationContract["task"]["responses"][Action]>
};
export type TicketsReadCollaborationResult = Extract<TicketsReadCollaborationTaskResponses["result"], { kind: "read_collaboration" }>;
export type TicketsReadCollaborationDelivery = z.infer<TicketsReadCollaborationContract["responses"]["delivery"]>;

export function ticketsOriginalReceiptReference(value: TicketsAiTaskResponses["result"]): TicketsTaskReceiptReference | undefined {
  const receipt = value.originalReceipt;
  if (value.business !== "committed" || value.approvalConsumption !== "committed" || !value.step || !receipt
    || receipt.operationId !== value.operationId || receipt.ticket.id !== value.ticketId) return;
  return TicketsTaskReceiptReferenceSchema.parse({ taskId: value.taskId, runId: value.runId, stepId: value.step.stepId,
    operationId: receipt.operationId, receiptRevision: receipt.ticket.revision });
}

export function matchesTicketsOriginalReceipt(value: TicketsAiTaskResponses["result"], expected: TicketsTaskReceiptReference) {
  const current = ticketsOriginalReceiptReference(value);
  return !!current && current.taskId === expected.taskId && current.runId === expected.runId && current.stepId === expected.stepId
    && current.operationId === expected.operationId && current.receiptRevision === expected.receiptRevision;
}
