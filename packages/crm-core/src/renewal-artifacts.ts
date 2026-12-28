/** 只把本人原读口的版本投影成登记视图。结果、决定和待办不能互相替代，也不从模型接收动作或地址。 */
import { z } from "zod";
import type { AiTaskPlanObservationDraft, AiTaskPlanStepObservationDraft } from "@rental-os/platform-contracts/ai-task-plan";
import type { AiGoalCriterionEvidenceDraft } from "@rental-os/platform-contracts/ai-goal-verification";
import { CRM_RENEWAL_PRESET, CRM_RENEWAL_PROPOSAL_TARGET } from "./ai-research-contracts";
import { CrmRenewalApprovalSnapshotSchema, CrmRenewalDraftHistorySchema, CrmRenewalTaskRecordSchema,
  CRM_RENEWAL_SCENE, CRM_RENEWAL_STEPS, CrmRenewalVerificationSchema, crmRenewalBudgetBlocker,
  type CrmRenewalFollowupDraft, type CrmRenewalTaskRecord } from "./agent-task-contracts";
import { CrmCustomerTaskCurrentSchema, CrmCustomerTaskHistorySchema, type CrmCustomerTaskReceipt } from "./customer-task-contracts";

export function renewalScheduleTime(iso: string, locale: string, timeZone?: string) {
  const value = new Date(iso);
  return value.toLocaleString(locale, { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "shortOffset",
    ...(value.getUTCMilliseconds() && { fractionalSecondDigits: 3 as const }) });
}

const display = z.object({ locale: z.enum(["zh-CN", "en-US"]), timeZone: z.string().min(1).max(100) }).strict();
type Fields = CrmRenewalFollowupDraft["fields"];

function scheduleRows({ locale, timeZone }: z.infer<typeof display>, fields: Fields) {
  const en = locale === "en-US";
  return [
    { key: "title", label: en ? "Follow-up" : "跟进内容", valueText: fields.title, source: "user_input" },
    { key: "due", label: en ? "Due" : "截止时间", valueText: fields.dueAt
      ? renewalScheduleTime(fields.dueAt, locale, timeZone) : null, source: "user_input" },
    { key: "reminder", label: en ? "Reminder" : "提醒时间", valueText: fields.remindAt
      ? renewalScheduleTime(fields.remindAt, locale, timeZone) : en ? "At deadline" : "截止时提醒",
      source: fields.remindAt ? "user_input" : "fact" },
  ] as const;
}

const draft = CrmRenewalDraftHistorySchema.pick({ resultId: true, latestRevision: true }).extend({
  saved: CrmRenewalDraftHistorySchema.shape.drafts.element, display,
}).refine(value => value.saved.revision <= value.latestRevision).transform(value => {
  const { saved, resultId, latestRevision, display } = value;
  const title = display.locale === "en-US" ? "Saved follow-up" : "已保存的跟进安排";
  return { draftId: resultId, revision: saved.revision,
    title: title + " · " + renewalScheduleTime(saved.savedAt, display.locale, display.timeZone),
    status: saved.revision < latestRevision ? "superseded" : "draft",
    fields: scheduleRows(display, saved.fields), lines: [] };
});

const approval = CrmRenewalApprovalSnapshotSchema.pick({ command: true, drafts: true, target: true })
  .required({ target: true }).extend({ display, approval: CrmRenewalApprovalSnapshotSchema.shape.approval.extend({
    state: z.enum(["pending", "approved", "expired"]),
  }) }).refine(({ drafts, command }) => {
    const [saved, previous] = drafts ?? [];
    return !saved || saved.fields.title === command.title && saved.fields.dueAt === command.dueAt
      && saved.fields.remindAt === command.remindAt && (previous ? previous.revision + 1 === saved.revision : saved.revision === 1);
  }).transform(({ approval, command, target, display, drafts }) => {
    const [saved, previous] = drafts ?? [];
    const before = previous && scheduleRows(display, previous.fields);
    const states = { pending: "pending_confirmation", approved: "confirmed", expired: "expired" };
    const range = display.locale === "en-US" ? "One personal follow-up, no order or payment changes" : "仅创建一条本人跟进待办，不涉及订单变更或资金操作";
    return { proposalId: approval.proposalId, proposalRevision: approval.revision, payloadHash: approval.payloadHash,
      status: states[approval.state], targetResourceType: CRM_RENEWAL_PROPOSAL_TARGET,
      targetResourceId: target.customerId, targetVersion: String(target.revision), amount: null,
      scopeSummary: range + (saved ? " · " + (previous ? "v" + previous.revision + " → " : "") + "v" + saved.revision : ""),
      diffs: scheduleRows(display, command).map((row, index) => ({ field: row.label,
        beforeText: before?.[index].valueText ?? null, afterText: row.valueText })) };
  });

const receipt = CrmRenewalTaskRecordSchema.pick({ taskId: true }).extend({
  receipt: CrmCustomerTaskCurrentSchema.shape.receipt, locale: display.shape.locale,
}).transform(({ taskId, receipt, locale }) => {
  const en = locale === "en-US";
  return { taskId, title: en ? "Follow-up creation receipt" : "跟进待办创建收据", actions: [{
    actionId: receipt.operationId, label: (en ? "CRM follow-up" : "CRM 待办") + " · " + receipt.taskId + " · v" + receipt.revision,
    status: "committed", businessIdempotencyKey: receipt.operationId, receiptId: receipt.operationId,
  }] };
});

/** 只允许同一创建操作定位当前待办。客户合并后可以更换主档，创建凭据仍指向原客户。 */
export function renewalCurrentFollowup(value: unknown, expected: CrmCustomerTaskReceipt) {
  const result = CrmCustomerTaskCurrentSchema.parse(value);
  const { receipt, current } = result;
  if (receipt.action !== expected.action || receipt.customerId !== expected.customerId || receipt.operationId !== expected.operationId
    || receipt.taskId !== expected.taskId || receipt.revision !== expected.revision || current.id !== receipt.taskId
    || current.revision < receipt.revision || current.revision === receipt.revision && current.customerId !== receipt.customerId)
    throw Error("CRM task creation mismatch");
  return result;
}

/** 客户合并会改变待办的当前归属。首版只认原收据中的客户、处理人和创建时刻。 */
export function renewalCreationFields(history: unknown, original: z.infer<typeof CrmCustomerTaskCurrentSchema>["receipt"], ownerId: string) {
  const page = CrmCustomerTaskHistorySchema.parse(history);
  const [entry] = page.entries;
  if (page.entries.length !== 1 || page.next !== undefined || entry.action !== "created" || entry.actorId !== ownerId)
    throw Error("CRM task creation unavailable");
  const { task } = entry;
  if (task.id !== original.taskId || task.revision !== original.revision || task.customerId !== original.customerId
    || task.createdBy !== ownerId || task.assigneeId !== ownerId || task.state !== "pending" || task.resolution
    || task.createdAt !== entry.at || task.updatedAt !== task.createdAt) throw Error("CRM task creation mismatch");
  return { createdAt: task.createdAt, title: task.title, dueAt: task.dueAt, remindAt: task.remindAt };
}

type Reference = { task: AiTaskPlanObservationDraft["task"]; runId: string; step: AiTaskPlanStepObservationDraft;
  evidence?: AiGoalCriterionEvidenceDraft };

/** 计划只提供定位。分析与待办分别按登记步骤核对，人工接管的收据不属于模型步骤。 */
export function renewalPlanDestination(task: CrmRenewalTaskRecord, reference: Reference) {
  const { task: plan, runId, step, evidence } = reference;
  const lead = task.participants.find(row => row.role === "coordinator" && row.taskId === task.taskId);
  const { registration } = step;
  if (task.role !== "coordinator" || plan.taskId !== task.taskId || task.planCursor !== plan.cursor
    || plan.status !== task.status || plan.revision !== task.revision || lead?.runId !== runId
    || plan.sceneCode !== CRM_RENEWAL_SCENE.code || plan.sceneVersion !== CRM_RENEWAL_SCENE.version
    || registration.state !== "observed" || registration.sequence !== step.position
    || evidence && (evidence.kind === "original_input_core_receipt" || evidence.runId !== runId
      || evidence.stepId !== registration.stepId || evidence.nodeId !== step.registrationRef)) return;
  const expected = step.position === 1 ? CRM_RENEWAL_STEPS.analysis : CRM_RENEWAL_STEPS.followup;
  if (step.registrationRef !== expected.registrationRef || step.operation !== expected.operation
    || step.toolCode !== expected.toolCode || step.toolVersion !== expected.toolVersion) return;
  if (step.position === 1 && task.hasAnalysis && registration.status === "succeeded" && registration.effect === "none"
    && registration.resultId && (!evidence || evidence.kind === "source_revalidated_result" && evidence.resultId === registration.resultId)) {
    return { kind: "analysis" as const, runId, stepId: registration.stepId, resultId: registration.resultId,
      contentHash: evidence?.contentHash };
  }
  if (step.position !== 2 || task.control.manualSaved || task.approval?.state !== "approved"
    || task.approval.proposalId !== registration.stepId || lead.stepId !== registration.stepId
    || task.business.state !== "recorded") return;
  const { receipt, receiptHash } = task.business;
  if (receipt.revision !== 1 || evidence && (evidence.kind !== "original_core_receipt" || evidence.receiptHash !== receiptHash
    || evidence.resource.coreId !== CRM_RENEWAL_PRESET.coreId || evidence.resource.resourceType !== "customer-task"
    || evidence.resource.resourceId !== receipt.taskId)) return;
  return { kind: "receipt" as const, receipt };
}

/** 核验和跳转共用同一份原运行定位。显示计划内的完成条件之前也要核对原收据。 */
export function matchesRenewalVerification(report: z.infer<typeof CrmRenewalVerificationSchema>, task: CrmRenewalTaskRecord) {
  const observed = report.plans.task;
  if (task.role !== "coordinator" || task.taskId !== observed.taskId || task.planCursor !== observed.cursor
    || task.revision !== observed.revision || task.status !== observed.status || report.state !== "observed") return false;
  const [analysis, followup] = report.criteria;
  if (report.criteria.length !== 2 || analysis.criterionId !== "analysis" || followup.criterionId !== "followup") return false;
  const [run] = report.plans.runs;
  const lead = task.participants.find(row => row.role === "coordinator" && row.taskId === task.taskId);
  if (!lead || report.plans.runs.length !== 1 || run.runId !== lead.runId || run.plan.state !== "observed" || run.plan.steps.length !== 2) return false;
  const { steps } = run.plan;
  const registered = steps.flatMap(step => step.registration.state === "observed" ? [step.registration.stepId] : []);
  if (registered.at(-1) !== lead.stepId) return false;
  return report.criteria.every(({ evidence }, index) => !evidence || renewalPlanDestination(task,
    { task: observed, runId: run.runId, step: steps[index], evidence })?.kind === (index ? "receipt" : "analysis"));
}

const verification = z.object({ report: CrmRenewalVerificationSchema, context: CrmRenewalTaskRecordSchema,
  locale: display.shape.locale }).strict().refine(({ report, context }) => matchesRenewalVerification(report, context))
  .transform(({ report, context: task, locale }) => {
  const en = locale === "en-US";
  const criteria = report.criteria.map(({ criterionId, state, evidence }) => ({ criterionId,
    title: criterionId === "analysis" ? en ? "Renewal analysis" : "续租跟进分析" : en ? "Approved CRM follow-up" : "获批的 CRM 跟进待办",
    status: state === "verified" ? "satisfied" : state,
    sourceText: evidence?.kind === "source_revalidated_result" ? evidence.resultId : evidence?.resource.resourceId,
  }));
  const complete = report.satisfied && task.business.state === "recorded";
  const budget = crmRenewalBudgetBlocker(task, false);
  const occupied = budget === "pending" || budget === "reserved";
  return { title: en ? "Follow-up verification" : "跟进交付核验",
    taskExecutionStatus: task.status,
    businessVerificationStatus: complete ? "verified" : report.criteria.some(row => row.state === "verified") ? "partial"
      : report.criteria.some(row => row.state === "failed") ? "failed" : "unverified",
    ledgerSettlementStatus: budget === "unverified" ? "unavailable"
      : occupied || task.settlement === "pending" ? "pending_settlement" : task.settlement === "settled" ? "settled" : "unknown",
    criteria, nextStepAdvice: task.control.manualSaved
      ? en ? "Check the manual follow-up in CRM separately." : "人工接管的待办请按 CRM 原收据单独核对。"
      : en ? "The follow-up covers one task. Confirm renewal with the customer separately." : "本次交付仅涉及一条跟进待办，续租意向需另行向客户确认。" };
});

export const CRM_RENEWAL_ARTIFACTS = Object.freeze({
  draft: { kind: "crm.renewal.draft", view: "structured-draft", schema: draft },
  approval: { kind: "crm.renewal.approval", view: "approval-diff", schema: approval },
  receipt: { kind: "crm.renewal.receipt", view: "execution-receipt", schema: receipt },
  verification: { kind: "crm.renewal.verification", view: "verification-summary", schema: verification },
});
