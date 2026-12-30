/** 客户原话、员工明确作出的答复承诺、实际答复与解决依据分开记录。引用不授予原任务或单据权限。 */
import { z } from "zod";
import { CoreObjectReferenceSchema } from "@rental-os/core-contracts";
import { CrmMatterBusinessLinkSchema, CrmMatterBusinessSourceSchema } from "./customer-matter-business-contracts";
export * from "./customer-matter-business-contracts";
import { CrmCustomerNameSchema } from "./customer-contracts";
import { CrmLeadTaskDestinationSchema } from "./lead-task-contracts";
import { CrmIdSchema as id, CrmMemberIdSchema as member, CrmRevisionSchema as revision,
  CrmTaskReminderTimeSchema as instant, CrmTimeZoneSchema as zone } from "./contract-values";

const text = (limit: number) => z.string().trim().min(1).max(limit).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+$/);
const note = text(500);
export const CrmMatterScopeSchema = z.object({ objectType: z.enum(["customer", "lead"]), objectId: id }).strict();
export type CrmMatterScope = z.infer<typeof CrmMatterScopeSchema>;
// 交接和转化只携带版本、待办期限与暂停状态，不向其他岗位提供原话和答复正文。
export const CrmMatterResponsibilitySchema = z.object({ id, revision, state: z.enum(["open", "resolved"]),
  nextAt: instant.nullable(), promiseAt: instant.nullable(), marketingPaused: z.boolean(),
  pendingRequests: z.number().int().nonnegative().optional(), replyRecordedAt: instant.optional(),
  handoffState: z.enum(["awaiting", "accepted", "needs_attention"]).optional() }).strict();
export const CrmMatterTransferSchema = z.object({ id, expectedRevision: revision }).strict();
const reference = z.object({ kind: z.enum(["task", "document"]), reference: z.string().max(128).regex(/^[a-zA-Z0-9_.-]+$/), revision }).strict();
const waiting = z.array(z.enum(["customer", "internal", "business_result", "approval"])).min(1).max(4);
// CRM 只登记本项为何能独立结案。原任务是否受理、原单是否交付均不能由此接口认定。
const origin = z.object({ scope: CrmMatterScopeSchema, id, revision }).strict();
export const CrmMatterTaskSchema = origin;
export type CrmMatterTask = z.infer<typeof CrmMatterTaskSchema>;
// 原待办逐次核权。事项只携带最小核对结果，完成待办不证明行业交付。
const receivingTask = z.object({ source: origin.extend({ scope: CrmMatterScopeSchema.extend({ objectType: z.enum(["customer", "lead", "opportunity"]) }) }),
  state: z.enum(["pending", "completed", "cancelled"]), assigneeId: member, title: z.string().trim().min(1).max(160), dueAt: instant }).strict();
export const CrmMatterTaskObservationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unavailable") }).strict(),
  z.object({ status: z.literal("observed"), source: CrmMatterTaskSchema, title: z.string().trim().min(1).max(160),
    state: z.enum(["pending", "completed", "cancelled", "transferred"]), assigneeId: member, dueAt: instant,
    destination: CrmLeadTaskDestinationSchema.optional(), receiving: receivingTask.optional() }).strict()
]);
export type CrmMatterTaskObservation = z.infer<typeof CrmMatterTaskObservationSchema>;
const taskSnapshot = CrmMatterTaskObservationSchema.options[1].omit({ status: true, title: true, dueAt: true, receiving: true })
  .extend({ receiving: receivingTask.omit({ title: true, dueAt: true }).optional() });
export const CrmMatterTaskReviewSchema = z.object({ task: CrmMatterTaskSchema, observed: taskSnapshot,
  disposition: z.enum(["settled", "independent"]), reason: note }).strict();
export type CrmMatterTaskReview = z.infer<typeof CrmMatterTaskReviewSchema>;
export function crmMatterTaskKey(task: Pick<CrmMatterTask, "scope" | "id">) { return [task.scope.objectType, task.scope.objectId, task.id].join(":"); }
export function crmMatterTaskSnapshot(value: Extract<CrmMatterTaskObservation, { status: "observed" }>): CrmMatterTaskReview["observed"] {
  const { source, state, assigneeId, destination, receiving } = value;
  return { source, state, assigneeId, destination, receiving: receiving && { source: receiving.source, state: receiving.state, assigneeId: receiving.assigneeId } };
}
const closure = { references: z.array(reference.extend({ disposition: z.enum(["independent", "withdrawn"]), reason: note })).min(1).optional(),
  taskFollowup: note.optional(), taskReviews: z.array(CrmMatterTaskReviewSchema).min(1).optional() };
export const CrmMatterTaskEvidenceQuerySchema = z.object({ revision }).strict();
export const CrmMatterTaskEvidenceSchema = z.object({ matterId: id, revision, available: z.boolean(),
  rows: z.array(z.object({ task: CrmMatterTaskSchema, observation: CrmMatterTaskObservationSchema }).strict()) }).strict();
export type CrmMatterTaskEvidence = z.infer<typeof CrmMatterTaskEvidenceSchema>;
export const CrmMatterActivitySchema = origin;
export type CrmMatterActivity = z.infer<typeof CrmMatterActivitySchema>;
const continuationEnd = z.object({ matterId: id, requestId: id, expectedRevision: revision, revision }).strict();
// 同一主关联、本人两项原记录的接收事实。历史接收不授予当前读取或原岗位执行权。
export const CrmMatterContinuationSchema = z.object({ operationId: id, scope: CrmMatterScopeSchema,
  source: continuationEnd, target: continuationEnd, acceptedBy: member, at: instant, basis: note }).strict().superRefine((value, context) => {
    if (value.source.matterId === value.target.matterId || value.source.requestId === value.target.requestId
      || value.source.revision !== value.source.expectedRevision + 1 || value.target.revision !== value.target.expectedRevision + 1
      || value.target.requestId !== value.operationId)
      context.addIssue({ code: z.ZodIssueCode.custom, message: "另案接收须保留两项原记录及连续修订" });
  });
export type CrmMatterContinuation = z.infer<typeof CrmMatterContinuationSchema>;
export const CrmMatterReplyInputSchema = z.object({ recipient: note, channel: z.enum(["call", "meeting", "message", "communication"]),
  at: instant, summary: note, evidence: note, activity: CrmMatterActivitySchema.optional(),
  outreach: z.object({ intentId: id, contactId: id.optional() }).strict().optional() }).strict();
export const CrmMatterCustomerConfirmationSchema = z.object({ by: member, at: instant, recordedAt: instant,
  evidence: note, activity: CrmMatterActivitySchema }).strict();
export const CrmMatterReplyConfirmationSchema = CrmMatterCustomerConfirmationSchema.extend({
  operationId: id, expectedRevision: revision, replyId: id, replyRevision: revision, recipient: note
}).strict().superRefine((value, context) => {
  if (value.replyRevision > value.expectedRevision || value.at > value.recordedAt)
    context.addIssue({ code: z.ZodIssueCode.custom, message: "客户确认须引用本次事项之前的原答复及实际时间" });
});
export type CrmMatterReplyConfirmation = z.infer<typeof CrmMatterReplyConfirmationSchema>;
export const CrmMatterReplySchema = CrmMatterReplyInputSchema.extend({ id, revision, recordedBy: member, recordedAt: instant,
  confirmation: CrmMatterCustomerConfirmationSchema.optional() }).strict();
export type CrmMatterReply = z.infer<typeof CrmMatterReplySchema>;
export const CrmMatterCommitmentKindSchema = z.enum(["progress", "delivery"]);
export const CrmMatterMessageProofSchema = z.object({ intentId: id, dispatchOperationId: id, feedbackId: id, at: instant }).strict();
export type CrmMatterMessageProof = z.infer<typeof CrmMatterMessageProofSchema>;
export const CrmMatterFulfillmentInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("progress"), replyId: id, revision }).strict(),
  z.object({ kind: z.literal("delivery"), requestId: id, expectedSourceRevision: z.string().min(1).max(200),
    expectedResult: CoreObjectReferenceSchema.extend({ revision: z.string().min(1).max(200) }).strict() }).strict()
]);
export type CrmMatterFulfillmentInput = z.infer<typeof CrmMatterFulfillmentInputSchema>;
export const CrmMatterFulfillmentSchema = z.discriminatedUnion("kind", [
  CrmMatterFulfillmentInputSchema.options[0].extend({ at: instant,
    proof: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("activity"), activity: CrmMatterActivitySchema }).strict(),
      CrmMatterMessageProofSchema.extend({ kind: z.literal("message") })
    ]) }).strict(),
  CrmMatterFulfillmentInputSchema.options[1].extend({ at: instant,
    source: CoreObjectReferenceSchema.extend({ revision: z.string().min(1).max(200) }).strict() }).strict()
]);
export type CrmMatterFulfillment = z.infer<typeof CrmMatterFulfillmentSchema>;
const replyStage = z.object({ state: z.enum(["verified", "not_accepted", "pending", "unavailable", "not_applicable"]),
  at: instant.optional(), reference: id.optional() }).strict();
export const CrmMatterReplyEvidenceQuerySchema = z.object({ replyId: id, revision, replyRevision: revision.optional() }).strict();
export const CrmMatterReplyEvidenceSchema = z.object({ replyId: id, revision,
  employeeRecord: z.object({ by: member, at: instant }).strict(), channelAccepted: replyStage, delivered: replyStage,
  fulfillment: CrmMatterFulfillmentSchema.options[0].optional(),
  replyRevision: revision.optional(), recipient: note.optional(), confirmation: CrmMatterCustomerConfirmationSchema.optional(),
  confirmationRecord: CrmMatterReplyConfirmationSchema.optional(),
  confirmationEvidence: z.enum(["verified", "changed", "unavailable"]).optional(),
  customerConfirmation: z.enum(["employee_recorded", "unavailable"]) }).strict();
export type CrmMatterReplyEvidence = z.infer<typeof CrmMatterReplyEvidenceSchema>;
export const CrmMatterRequestSourceSchema = CoreObjectReferenceSchema.extend({ revision: z.string().min(1).max(200) });
const requestLink = z.object({ source: CrmMatterRequestSourceSchema, question: note, recipient: note,
  waitingFor: waiting.element, dueAt: instant, timeZone: zone, basis: note, requiredResult: z.boolean() }).strict();
export const CrmMatterRequestDispositionSchema = z.object({ kind: z.enum(["withdrawn", "independent", "result_verified", "transferred"]), by: member, at: instant, reason: note,
    continuationId: id.optional(),
    activity: CrmMatterActivitySchema.optional(), result: CoreObjectReferenceSchema.optional(),
    resultSource: CrmMatterRequestSourceSchema.optional(), observedAt: instant.optional() }).strict();
export const CrmMatterRequestFollowupSchema = requestLink.extend({ id, recordedBy: member, recordedAt: instant,
  disposition: CrmMatterRequestDispositionSchema.optional() }).strict().superRefine((value, context) => {
    if (value.disposition?.kind === "transferred" && !value.disposition.continuationId)
      context.addIssue({ code: z.ZodIssueCode.custom, message: "另案追办处置须能核对原接收" });
  });
export type CrmMatterRequestFollowup = z.infer<typeof CrmMatterRequestFollowupSchema>;
export function crmMatterRequestPending(item: CrmMatterRequestFollowup) {
  return !item.disposition || item.disposition.kind === "transferred" && item.requiredResult && !item.disposition.result;
}
export const CrmMatterWaitingTargetSchema = z.enum(["customer", "internal", "business_result", "approval", "blocker"]);
// 旧类别等待只保存本次解除依据。正式岗位请求始终引用原项，不复制一套请求或结果状态。
export const CrmMatterWaitingInputSchema = z.object({ target: CrmMatterWaitingTargetSchema, at: instant, reason: note,
  basis: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("communication"), disposition: z.enum(["withdrawn", "independent"]), activity: CrmMatterActivitySchema }).strict(),
    z.object({ kind: z.literal("request"), requestId: id, expectedSourceRevision: z.string().min(1).max(200),
      expectedDispositionAt: instant, expectedDispositionKind: CrmMatterRequestDispositionSchema.shape.kind }).strict()
  ]) }).strict();
export type CrmMatterWaitingInput = z.infer<typeof CrmMatterWaitingInputSchema>;
export const CrmMatterWaitingDispositionSchema = CrmMatterWaitingInputSchema.extend({ expectedRevision: revision, by: member,
  recordedAt: instant, blocker: note.optional() });
export type CrmMatterWaitingDisposition = z.infer<typeof CrmMatterWaitingDispositionSchema>;
export const CrmMatterRequestObservationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unavailable") }).strict(),
  z.object({ status: z.literal("observed"), source: CrmMatterRequestSourceSchema, observedAt: instant,
    state: z.enum(["submitted", "accepted", "needs_information", "returned", "refused", "answered"]),
    responsible: note, dueAt: instant.optional(), evidence: CrmMatterRequestSourceSchema.optional(), shareableSummary: note.optional(),
    delivery: z.object({ source: CrmMatterRequestSourceSchema, at: instant }).strict().optional() }).strict()
]);
export type CrmMatterRequestObservation = z.infer<typeof CrmMatterRequestObservationSchema>;
export const CrmMatterRequestEvidenceQuerySchema = z.object({ requestId: id, revision }).strict();
export const CrmMatterRequestEvidenceSchema = z.object({ requestId: id, revision, observation: CrmMatterRequestObservationSchema }).strict();
const source = z.object({ channel: z.enum(["call", "meeting", "message", "communication"]), occurredAt: instant,
  words: text(1000), activity: CrmMatterActivitySchema.optional() }).strict();
const promise = z.object({ reply: note, evidence: note, dueAt: instant, timeZone: zone }).strict();
const promiseInput = promise.extend({ kind: CrmMatterCommitmentKindSchema });
const observation = z.object({ at: instant, evidence: note }).strict();
const pause = z.object({ basis: z.enum(["dispute", "uncertain"]), reason: note }).strict();
export const CrmMatterMarketingPauseSchema = pause.extend({ at: instant, by: member, released: observation.extend({ by: member }).optional() });
const settlement = observation.extend({ outcome: z.enum(["fulfilled", "withdrawn", "unfulfilled"]), by: member,
  activity: CrmMatterActivitySchema.optional(), fulfillment: CrmMatterFulfillmentSchema.optional() });
const commitment = promise.extend({ kind: CrmMatterCommitmentKindSchema.optional(), revision: revision.optional(), madeBy: member, originalDueAt: instant, originalTimeZone: zone, recordedAt: instant,
  settlement: settlement.optional() });
const request = z.object({ request: text(240), expected: note, requestedBy: instant.optional(), timeZone: zone,
  checkAt: instant, reference: reference.optional(), crmTask: CrmMatterTaskSchema.optional() }).strict();
export const CrmMatterSchema = request.omit({ crmTask: true }).extend({ id, scope: CrmMatterScopeSchema, ownerId: member, revision,
  crmTasks: z.array(CrmMatterTaskSchema).optional(),
  source: source.extend({ id, recordedBy: member }), createdAt: instant, updatedAt: instant,
  state: z.enum(["open", "resolved"]), blocker: note.optional(), waitingFor: waiting.optional(), commitment: commitment.optional(),
  waitingDispositions: z.array(CrmMatterWaitingDispositionSchema).min(1).max(5).optional(),
  otherReferences: z.array(reference).optional(),
  lastReply: CrmMatterReplySchema.optional(),
  replyConfirmations: z.array(CrmMatterReplyConfirmationSchema).min(1).optional(),
  requests: z.array(CrmMatterRequestFollowupSchema).optional(),
  continuations: z.array(CrmMatterContinuationSchema).optional(),
  businessLinks: z.array(CrmMatterBusinessLinkSchema).max(100).optional(),
  handoff: z.object({ state: z.enum(["awaiting", "accepted", "needs_attention"]), fromId: member,
    by: member, at: instant, operationId: id, reason: note, followupOwnerId: member.optional(),
    accepted: z.object({ by: member, at: instant, nextAt: instant, basis: note }).strict().optional() }).strict().optional(),
  marketingPause: CrmMatterMarketingPauseSchema.optional(),
  resolution: observation.extend({ by: member, ...closure }).optional() });
export type CrmMatter = z.infer<typeof CrmMatterSchema>;
export function crmMatterCommitmentPending(value: CrmMatter["commitment"]) {
  return Boolean(value && (!value.settlement || value.settlement.outcome === "fulfilled" && !value.settlement.fulfillment));
}
export function crmMatterReferences(row: CrmMatter) {
  return [...(row.reference ? [row.reference] : []), ...(row.otherReferences ?? [])];
}
export const CreateCrmMattersSchema = z.object({ operationId: id, expectedParentRevision: revision, source,
  items: z.array(request.extend({ commitment: promiseInput.optional(), marketingPause: pause.optional() })).min(1).max(10) }).strict();
const change = z.object({ operationId: id, expectedRevision: revision, expectedParentRevision: revision }).strict();
export const ChangeCrmMatterSchema = z.discriminatedUnion("action", [
  change.extend({ action: z.literal("business_link"), source: CrmMatterBusinessSourceSchema,
    expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/), reason: note, replaces: id.optional() }),
  change.extend({ action: z.literal("business_unlink"), linkId: id, reason: note }),
  change.extend({ action: z.literal("reply"), reply: CrmMatterReplyInputSchema }),
  change.extend({ action: z.literal("reply_confirmation"), replyId: id, replyRevision: revision.optional(), replyRecipient: note.optional(),
    at: instant, evidence: note, activity: CrmMatterActivitySchema }),
  change.extend({ action: z.literal("request_link"), request: requestLink }),
  change.extend({ action: z.literal("request_release"), requestId: id, disposition: z.enum(["withdrawn", "independent"]),
    at: instant, reason: note, activity: CrmMatterActivitySchema }),
  change.extend({ action: z.literal("request_result"), requestId: id, expectedSourceRevision: z.string().min(1).max(200), reason: note }),
  change.extend({ action: z.literal("request_resume"), requestId: id, reason: note }),
  change.extend({ action: z.literal("request_transfer"), requestId: id, targetMatterId: id, expectedTargetRevision: revision,
    accepted: z.literal(true), basis: note, reason: note }),
  change.extend({ action: z.literal("waiting_release"), waiting: CrmMatterWaitingInputSchema }),
  change.extend({ action: z.literal("promise"), commitment: promiseInput }),
  change.extend({ action: z.literal("reschedule"), dueAt: instant, timeZone: zone, reason: note, agreement: note }),
  change.extend({ action: z.literal("settle"), outcome: settlement.shape.outcome, at: instant, evidence: note,
    activity: CrmMatterActivitySchema.optional(), fulfillment: CrmMatterFulfillmentInputSchema.optional() }),
  change.extend({ action: z.literal("progress"), reason: note, checkAt: instant, blocker: note.optional(), waitingFor: waiting.min(0).optional(),
    clearBlocker: z.boolean().optional(), reference: reference.optional(), crmTask: CrmMatterTaskSchema.optional() }),
  change.extend({ action: z.literal("correct"), request: request.shape.request, expected: note,
    requestedBy: instant.nullable().optional(), reason: note }),
  change.extend({ action: z.literal("pause_marketing"), marketingPause: pause }),
  change.extend({ action: z.literal("release_marketing"), evidence: note }),
  change.extend({ action: z.literal("resolve"), at: instant, evidence: note, ...closure }),
  change.extend({ action: z.literal("reopen"), checkAt: instant, reason: note })
]).superRefine((value, context) => {
  if (value.action === "reply_confirmation" && (value.replyRevision !== undefined) !== (value.replyRecipient !== undefined))
    context.addIssue({ code: z.ZodIssueCode.custom, message: "选择原答复须同时核对答复创建修订和原对象" });
  if (value.action === "settle" && ((value.outcome === "fulfilled") !== Boolean(value.fulfillment)
    || value.outcome === "withdrawn" && !value.activity || value.outcome === "fulfilled" && value.activity))
    context.addIssue({ code: z.ZodIssueCode.custom, message: "已履行须选择实际答复或原交付依据，客户撤回须核原沟通，未履行独立记录" });
});
export type ChangeCrmMatter = z.infer<typeof ChangeCrmMatterSchema>;
const action = z.enum(["created", "promise", "reschedule", "settle", "progress", "correct", "resolve", "reopen", "pause_marketing", "release_marketing", "reply", "reply_confirmation", "request_link", "request_release", "request_result", "request_resume", "request_transfer", "waiting_release", "business_link", "business_unlink"]);
export const CrmMatterVersionSchema = z.object({ matter: CrmMatterSchema, actorId: member, at: instant,
  previousDeadline: promise.pick({ dueAt: true, timeZone: true }).optional(),
  action: z.union([action, z.enum(["transferred", "converted", "merged", "handoff_attention"])]), reason: note.optional(), agreement: note.optional() }).strict();
export type CrmMatterVersion = z.infer<typeof CrmMatterVersionSchema>;
export const CrmMatterReceiptSchema = z.object({ operationId: id, scope: CrmMatterScopeSchema, action, at: instant,
  replyConfirmation: CrmMatterReplyConfirmationSchema.optional(),
  continuation: CrmMatterContinuationSchema.optional(),
  waitingDisposition: CrmMatterWaitingDispositionSchema.optional(),
  requestFollowup: z.object({ expectedRevision: revision, requestId: id, source: CrmMatterRequestSourceSchema,
    disposition: CrmMatterRequestDispositionSchema.nullable() }).strict().optional(),
  outstanding: z.object({ waitingFor: waiting.min(0), blocker: z.boolean(), pendingRequestIds: z.array(id) }).strict().optional(),
  closure: z.object({ expectedRevision: revision, taskReviews: z.array(CrmMatterTaskReviewSchema).min(1) }).strict().optional(),
  settlement: z.object({ expectedRevision: revision, outcome: settlement.shape.outcome,
    fulfillment: CrmMatterFulfillmentSchema.optional() }).strict().optional(),
  results: z.array(z.object({ id, revision }).strict()).min(1).max(10) }).strict().superRefine((value, context) => {
    const link = value.continuation;
    if (value.replyConfirmation && (value.action !== "reply_confirmation" || value.results.length !== 1
      || value.replyConfirmation.operationId !== value.operationId || value.replyConfirmation.recordedAt !== value.at
      || value.replyConfirmation.expectedRevision + 1 !== value.results[0].revision))
      context.addIssue({ code: z.ZodIssueCode.custom, message: "客户确认收据须对应本次原答复、事项修订和原操作" });
    if (value.waitingDisposition && (value.action !== "waiting_release" || value.results.length !== 1
      || value.results[0].revision !== value.waitingDisposition.expectedRevision + 1 || !value.outstanding)
      || value.action === "waiting_release" && !value.waitingDisposition)
      context.addIssue({ code: z.ZodIssueCode.custom, message: "等待解除收据须保留选中的原修订、分项依据及其他未清责任" });
    if (value.requestFollowup && (!["request_release", "request_result", "request_resume"].includes(value.action)
      || value.results.length !== 1 || value.results[0].revision !== value.requestFollowup.expectedRevision + 1 || !value.outstanding
      || (value.action === "request_resume") !== (value.requestFollowup.disposition === null)
      || value.action === "request_release" && !["withdrawn", "independent"].includes(value.requestFollowup.disposition?.kind ?? "")
      || value.action === "request_result" && (!["result_verified", "transferred"].includes(value.requestFollowup.disposition?.kind ?? "")
        || !value.requestFollowup.disposition?.result || !value.requestFollowup.disposition.resultSource)))
      context.addIssue({ code: z.ZodIssueCode.custom, message: "请求处置收据须对应本次原项、修订和其他未清责任" });
    if (value.closure && (value.action !== "resolve" || value.results.length !== 1
      || value.results[0].revision !== value.closure.expectedRevision + 1
      || new Set(value.closure.taskReviews.map(row => crmMatterTaskKey(row.task))).size !== value.closure.taskReviews.length))
      context.addIssue({ code: z.ZodIssueCode.custom, message: "结案收据须对应原事项及各条待办修订，不能重复核销同一条" });
    if (value.settlement && (value.action !== "settle" || value.results.length !== 1
      || value.results[0].revision !== value.settlement.expectedRevision + 1
      || (value.settlement.outcome === "fulfilled") !== Boolean(value.settlement.fulfillment)))
      context.addIssue({ code: z.ZodIssueCode.custom, message: "承诺结果收据须对应原修订与核实依据" });
    if ((value.action === "request_transfer") !== Boolean(link) || link && (link.operationId !== value.operationId || link.at !== value.at
      || link.scope.objectType !== value.scope.objectType || link.scope.objectId !== value.scope.objectId
      || link.source.matterId === link.target.matterId || link.source.revision !== link.source.expectedRevision + 1
      || link.target.revision !== link.target.expectedRevision + 1 || value.results.length !== 2
      || value.results[0].id !== link.source.matterId || value.results[0].revision !== link.source.revision
      || value.results[1].id !== link.target.matterId || value.results[1].revision !== link.target.revision))
      context.addIssue({ code: z.ZodIssueCode.custom, message: "另案承接收据须对应同次接收和两项原修订" });
  });
export type CrmMatterReceipt = z.infer<typeof CrmMatterReceiptSchema>;
// 原收据保持提交时的主关联。一次登记可有部分已结事项留在线索，另一些随转化来到客户。
export const CrmMatterDestinationSchema = z.object({ customerId: id, matterIds: z.array(id).min(1).max(10) }).strict();
export type CrmMatterDestination = z.infer<typeof CrmMatterDestinationSchema>;
export const CrmMatterLookupSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recorded"), receipt: CrmMatterReceiptSchema, destination: CrmMatterDestinationSchema.optional() }).strict(),
  z.object({ status: z.literal("unavailable") }).strict()
]);
export const CrmMatterQuerySchema = z.object({ state: z.enum(["open", "resolved"]), limit: z.number().int().min(1).max(50),
  after: z.object({ nextAt: instant.nullable(), id }).strict().optional() }).strict();
export type CrmMatterQuery = z.infer<typeof CrmMatterQuerySchema>;
export const CrmMatterSummarySchema = z.object({ asOf: instant, openCount: z.number().int().nonnegative(),
  marketingPauseCount: z.number().int().nonnegative().optional(),
  promiseCount: z.number().int().nonnegative(), overduePromises: z.number().int().nonnegative(),
  checksDue: z.number().int().nonnegative(), nextAt: instant.nullable(),
  nextPromise: z.object({ id, revision, ownerId: member, reply: note, kind: CrmMatterCommitmentKindSchema.optional(), dueAt: instant, timeZone: zone }).strict().optional() }).strict();
export type CrmMatterSummary = z.infer<typeof CrmMatterSummarySchema>;
export const CrmMatterPageSchema = z.object({ rows: z.array(CrmMatterSchema).max(50), summary: CrmMatterSummarySchema,
  next: CrmMatterQuerySchema.shape.after, parentRevision: revision, archived: z.boolean() }).strict();
// 同一承诺只有一个当前期限。翻页只接收定位字段，主体、负责人和核对时间均由服务端取得。
const promiseCursor = z.object({ dueAt: instant, id }).strict();
export const CrmPromiseInboxQuerySchema = z.object({ filter: z.enum(["pending", "overdue"]),
  limit: z.number().int().min(1).max(50), after: promiseCursor.optional() }).strict();
export type CrmPromiseInboxQuery = z.infer<typeof CrmPromiseInboxQuerySchema>;
export const CrmPromiseInboxRowSchema = promiseCursor.extend({ customerId: id, customerName: CrmCustomerNameSchema,
  revision, reply: note, kind: CrmMatterCommitmentKindSchema.optional(), timeZone: zone });
export type CrmPromiseInboxRow = z.infer<typeof CrmPromiseInboxRowSchema>;
export const CrmPromiseInboxPageSchema = z.object({ asOf: instant, rows: z.array(CrmPromiseInboxRowSchema).max(50),
  next: promiseCursor.optional() }).strict();
export const CrmLeadPromiseInboxRowSchema = CrmPromiseInboxRowSchema.omit({ customerId: true, customerName: true })
  .extend({ leadId: id, leadName: CrmCustomerNameSchema });
export type CrmLeadPromiseInboxRow = z.infer<typeof CrmLeadPromiseInboxRowSchema>;
export const CrmLeadPromiseInboxPageSchema = CrmPromiseInboxPageSchema.extend({ rows: z.array(CrmLeadPromiseInboxRowSchema).max(50) });
export const CrmMatterHistoryQuerySchema = z.object({ before: revision.optional(), limit: z.number().int().min(1).max(50) }).strict();
export const CrmMatterHistorySchema = z.object({ entries: z.array(CrmMatterVersionSchema).max(50), next: revision.optional() }).strict();
