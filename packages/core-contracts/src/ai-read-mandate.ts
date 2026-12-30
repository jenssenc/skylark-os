/** 各 Core 的单对象只读委托共用原操作、计量和历史响应。对象、用途、触发条件由贡献方继续收紧。 */
import { z } from "zod";

const timestamp = z.string().datetime({ precision: 3 });
const payloadHash = z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/);
const revision = z.number().int().safe().positive();
const watchCalls = z.number().int().min(0).max(200);
const mandateIdSchema = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const mandateText = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/);
const mandateTriggerReadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("schedule"), scheduleId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/) }).strict(),
  z.object({ kind: z.literal("domain_event"), coreId: z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/),
    eventType: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
    eventVersion: z.number().int().min(1).max(100) }).strict(),
]);
const mandateQuotaSchema = z.object({
  maxCalls: z.number().int().min(1).max(1000000),
  maxInputTokens: z.number().int().nonnegative().max(100000000),
  maxOutputTokens: z.number().int().nonnegative().max(100000000),
  maxMoneyMinorUnits: z.number().int().nonnegative().optional(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/).optional(),
}).strict();
const mandateScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tenant"), tenantId: mandateIdSchema }).strict(),
  z.object({ kind: z.literal("container"), tenantId: mandateIdSchema,
    coreId: z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/),
    containerType: mandateIdSchema, containerId: mandateIdSchema }).strict(),
]);
export const CoreReadMandateDraftSchema = z.object({
  contractVersion: z.literal("ai-delegation-mandate-1"),
  mandateId: mandateIdSchema,
  tenantId: mandateIdSchema,
  scope: mandateScopeSchema,
  target: z.object({ tenantId: mandateIdSchema, coreId: z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/),
    objectType: mandateIdSchema, objectId: mandateIdSchema, revision: mandateIdSchema }).strict().optional(),
  revision: revision,
  title: mandateText(160),
  purpose: mandateText(500),
  principal: z.object({ userId: mandateIdSchema, audience: z.enum(["operator", "staff"]),
    rolePolicyDigest: payloadHash, grantAuditRef: mandateIdSchema }).strict(),
  presetRef: z.object({ coreId: z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/),
    presetId: mandateIdSchema, templateVersion: mandateIdSchema, templateDigest: payloadHash }).strict(),
  autonomyBoundary: z.enum(["read", "simulate", "draft", "commit"]),
  allowedCapabilities: z.array(z.object({ id: mandateIdSchema, version: mandateIdSchema }).strict()).min(1).max(64),
  triggerAllowlist: z.array(mandateTriggerReadSchema).min(1).max(32),
  budget: z.object({ periodWindow: z.enum(["hourly", "daily", "weekly", "monthly"]),
    perWakeup: mandateQuotaSchema, period: mandateQuotaSchema }).strict(),
  concurrency: z.object({ maxActiveRuns: z.number().int().min(1).max(100),
    maxTotalPendingTasks: z.number().int().min(1).max(1000),
    coalesceWindowMs: z.number().int().min(0).max(86400000),
    maxCoalescedEventsPerBatch: z.number().int().min(1).max(64) }).strict(),
  validFrom: timestamp,
  expiresAt: timestamp,
  status: z.enum(["active", "paused", "revoked", "expired"]),
  pauseReason: z.string().max(300).nullable(),
  revokedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict();
const mandateRound = z.object({ runId: mandateIdSchema, taskId: mandateIdSchema,
  review: z.enum(["result", "sources_changed"]).optional(),
  roundStatus: z.enum(["succeeded", "partial", "waiting_human", "failed", "unknown"]),
  receiptSummary: z.string().min(1).max(300), finishedAt: timestamp.nullable() }).strict();
export const CoreReadWakeupReceiptSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("observed"), mandateId: mandateIdSchema, eventKey: mandateIdSchema,
    wakeupId: mandateIdSchema, dispatchKey: mandateIdSchema, round: mandateRound }).strict(),
  z.object({ status: z.literal("unknown"), retryable: z.literal(false) }).strict(),
]);
/** 原待办对本人的可见状态。通知已读不表示已接手；不传岗位、候选人或原操作键。 */
export const CoreMandateHandoffViewSchema = z.object({
  firstDueAt: timestamp,
  nextDeadline: timestamp.nullable(),
  level: z.number().int().min(0).max(1000),
  status: z.enum(["waiting", "offered", "restricted", "accepted", "unknown"]),
  notification: z.enum(["none", "delivered", "read", "failed", "unknown"]),
  ownerLabel: mandateText(160).nullable(),
  acceptedAt: timestamp.nullable(),
}).strict();
export type CoreMandateHandoffView = z.infer<typeof CoreMandateHandoffViewSchema>;

/** 接手只能引用当前待办及修订。租户、委托、计时、接收岗位和人均从服务端取。 */
export const CoreMandateHandoffLocatorSchema = z.object({
  taskId: mandateIdSchema.max(36), taskRevision: revision, itemId: mandateIdSchema, itemRevision: revision,
}).strict();
export const CoreMandateHandoffCommandSchema = CoreMandateHandoffLocatorSchema.extend({
  operationId: mandateIdSchema.max(64), level: z.number().int().min(1).max(1000),
});
export const CoreMandateHandoffOfferSchema = CoreMandateHandoffCommandSchema.omit({ operationId: true }).extend({
  checkedAt: timestamp, validUntil: timestamp,
});
export type CoreMandateHandoffOffer = z.infer<typeof CoreMandateHandoffOfferSchema>;
export type CoreMandateHandoffLocator = z.infer<typeof CoreMandateHandoffLocatorSchema>;
export type CoreMandateHandoffCommand = z.infer<typeof CoreMandateHandoffCommandSchema>;
export const CoreMandateHandoffReceiptSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("accepted"), operationId: mandateIdSchema.max(64), acceptedAt: timestamp }).strict(),
  z.object({ status: z.literal("unknown"), operationId: mandateIdSchema.max(64), retryable: z.literal(false) }).strict(),
]);
export type CoreMandateHandoffReceipt = z.infer<typeof CoreMandateHandoffReceiptSchema>;

export const CoreReadMandateItemSchema = z.object({
  /** 服务端只投影已固化的计时依据。省略为旧来源，null 表示当前无法核实。 */
  continuity: z.object({ timeZone: mandateText(100),
    localTime: z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/).optional(),
    catchUpHours: z.number().int().safe().positive().optional(),
    handoff: CoreMandateHandoffViewSchema.nullable().optional(),
  }).strict().nullable().optional(),
  targetLabel: z.string().trim().min(1).max(160).optional(),
  canResume: z.boolean().optional(),
  coverage: z.object({ from: timestamp, through: timestamp, nextAt: timestamp.nullable(), firstDeadline: timestamp.nullable().optional(),
    awaiting: z.number().int().nonnegative(), missed: z.number().int().nonnegative(), unverified: z.number().int().nonnegative(),
    interrupted: z.number().int().nonnegative().optional(), historyTruncated: z.boolean().optional(),
    firstGapAt: timestamp.nullable(), partial: z.boolean() }).strict().optional(),
  mandate: CoreReadMandateDraftSchema,
  waitState: z.enum(["waiting_event", "waiting_schedule", "waiting_budget", "waiting_human_approval", "waiting_external_receipt",
    "running_round", "unknown_reconcile_required", "stopped"]),
  nextWakeupSummary: z.string().min(1).max(300),
  activeRunningCount: z.number().int().nonnegative(),
  waitingCount: z.number().int().nonnegative(),
  lastRound: mandateRound.nullable(),
  hasMoreWakeups: z.boolean().optional(),
  budgetUsage: z.object({ observed: z.boolean(),
    effectivePeriodCalls: watchCalls.nullable().optional(),
    period: z.object({ start: timestamp, end: timestamp }).strict().optional(),
    periodCallsUsed: z.number().int().nonnegative().nullable(),
    periodInputTokensUsed: z.number().int().nonnegative().nullable(),
    periodOutputTokensUsed: z.number().int().nonnegative().nullable(),
    periodMoneyMinorUnitsUsed: z.number().int().nonnegative().nullable(),
    currencyCode: z.string().regex(/^[A-Z]{3}$/).nullable() }).strict(),
  recentWakeups: z.array(z.object({ wakeupId: mandateIdSchema, eventKey: mandateIdSchema, occurredAt: timestamp,
    disposition: z.enum(["dispatched", "coalesced", "duplicate_ignored", "reconcile_required", "blocked_self_trigger",
      "rejected_unmatched_trigger", "rejected_mandate_inactive", "rejected_mandate_expired",
      "rejected_principal_unauthorized", "rejected_budget_exhausted", "rejected_budget_unavailable",
      "rejected_slot_busy", "rejected_pending_limit", "unavailable"]),
    dispatchKey: mandateIdSchema.optional(), summary: z.string().min(1).max(300) }).strict()).max(20),
  pendingUnknownOperation: z.object({ operationId: mandateIdSchema, expectedRevision: revision,
    action: z.enum(["pause", "resume", "revoke"]), submittedAt: timestamp }).strict().nullable().optional(),
}).strict();
export const CoreReadMandateQuerySchema = z.union([
  z.object({ statusFilter: z.enum(["all", "active_waiting", "paused", "ended"]),
    cursor: z.string().min(1).max(512).nullable().optional() }).strict(),
  z.object({ statusFilter: z.literal("all"), mandateId: mandateIdSchema }).strict(),
]);
export const CoreReadWakeupQuerySchema = z.object({ revision: revision, beforeEventKey: mandateIdSchema.optional() }).strict();
export const CoreReadWakeupPageSchema = z.object({ mandateId: mandateIdSchema, revision: revision,
  items: CoreReadMandateItemSchema.shape.recentWakeups.max(10), hasMore: z.boolean() }).strict();
export const CoreReadMandatePageSchema = z.object({
  checkedAt: timestamp.optional(),
  items: z.array(CoreReadMandateItemSchema).max(20),
  nextCursor: z.string().min(1).max(512).nullable(),
  hostReady: z.boolean(),
  watchEnabled: z.boolean().optional(),
}).strict();
export const CoreCreateReadMandateSchema = z.object({
  operationId: mandateIdSchema,
  target: z.object({ objectId: mandateIdSchema, revision: z.string().regex(/^[1-9][0-9]{0,14}$/) }).strict(),
  title: mandateText(160),
  purpose: mandateText(500),
  trigger: mandateTriggerReadSchema,
  periodWindow: z.enum(["hourly", "daily", "weekly", "monthly"]),
  perWakeupCalls: z.literal(1),
  periodCalls: z.number().int().min(1).max(200),
  perWakeupInputTokens: z.literal(0),
  periodInputTokens: z.literal(0),
  perWakeupOutputTokens: z.literal(0),
  periodOutputTokens: z.literal(0),
  maxActiveRuns: z.literal(1),
  maxTotalPendingTasks: z.number().int().min(1).max(20),
  coalesceWindowMs: z.number().int().min(0).max(3600000),
  maxCoalescedEventsPerBatch: z.number().int().min(1).max(20),
  expiresAt: timestamp,
}).strict();
const mandateCreated = z.object({ status: z.literal("ok"), mandateId: mandateIdSchema, operationId: mandateIdSchema,
  revision: z.literal(1), replayed: z.boolean() }).strict();
export const CoreCreateReadMandateReceiptSchema = z.discriminatedUnion("status", [
  mandateCreated,
  z.object({ status: z.literal("rejected"), reason: z.string().min(1).max(128) }).strict(),
]);
export const CoreReadMandateCreationLookupSchema = z.discriminatedUnion("status", [
  mandateCreated,
  z.object({ status: z.literal("unknown"), operationId: mandateIdSchema, retryable: z.literal(false) }).strict(),
]);
export const CoreReadMandateTransitionSchema = z.object({
  expectedRevision: revision,
  operationId: mandateIdSchema,
  action: z.enum(["pause", "resume", "revoke"]),
  reason: mandateText(300),
}).strict();
export const CoreReadMandateOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("observed"), tenantId: mandateIdSchema, mandateId: mandateIdSchema,
    operationId: mandateIdSchema, action: z.enum(["pause", "resume", "revoke"]),
    revision: revision, outcome: z.enum(["paused", "active", "revoked"]) }).strict(),
  z.object({ status: z.literal("unknown"), operationId: mandateIdSchema,
    retryable: z.literal(false), nextAction: z.literal("reconcile") }).strict(),
  z.object({ status: z.literal("unavailable") }).strict(),
  z.object({ status: z.literal("not_observed") }).strict(),
  z.object({ status: z.literal("rejected"), tenantId: mandateIdSchema, mandateId: mandateIdSchema,
    operationId: mandateIdSchema, action: z.enum(["pause", "resume", "revoke"]),
    expectedRevision: revision, reason: z.string().min(1).max(128) }).strict(),
]);
