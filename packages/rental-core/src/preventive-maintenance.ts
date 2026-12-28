/**
 * Rental 预防性养护（REX-PM-01～PM-06）纯领域合同与 Zod 校验规则。
 * 负责计划版本、触发条件、周期基线、可信读数调整、周期待办、分项验收与外协/配件引用定义；
 * 不访问数据库、不复制原工单/管控状态机，也不直接授予权限或开通 PRO 权益。
 */
import { z } from "zod";
import { assetProfileId, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, RENTAL_WORK_ORDER_TYPES } from "./contracts";

export const PM_PLAN_READ_CODES = [
  "rental-core:maintenance:plan:view",
  "rental-core:maintenance:plan:manage",
  "rental-core:maintenance:view",
  "rental-core:maintenance:manage",
  "rental-core:maintenance:review",
] as const;

export const PM_PLAN_MANAGE_CODE = "rental-core:maintenance:plan:manage" as const;
export const PM_WORK_MANAGE_CODE = "rental-core:maintenance:manage" as const;
export const PM_WORK_REVIEW_CODE = "rental-core:maintenance:review" as const;
export const PM_EMERGENCY_CONTROL_CODE = "rental-core:asset:control:emergency" as const;

export const PM_SCOPE_TYPES = ["category", "item_group", "asset", "operating_lot"] as const;
export type PmScopeType = (typeof PM_SCOPE_TYPES)[number];

export const PM_TARGET_TYPES = ["asset", "operating_lot"] as const;
export type PmTargetType = (typeof PM_TARGET_TYPES)[number];

export const PM_PLAN_STATUSES = ["draft", "active", "paused", "retired"] as const;
export type PmPlanStatus = (typeof PM_PLAN_STATUSES)[number];

export const PM_TRIGGER_METRICS = [
  "calendar_months",
  "calendar_days",
  "mileage",
  "operating_hours",
  "rental_count",
  "shutter_count",
] as const;
export type PmTriggerMetric = (typeof PM_TRIGGER_METRICS)[number];

export const PM_METRIC_UNITS: Readonly<Record<PmTriggerMetric, string>> = Object.freeze({
  calendar_months: "month",
  calendar_days: "day",
  mileage: "km",
  operating_hours: "hour",
  rental_count: "count",
  shutter_count: "count",
});

export const PM_OBSERVATION_STATUSES = [
  "normal",
  "upcoming",
  "due",
  "overdue",
  "insufficient_evidence",
] as const;
export type PmObservationStatus = (typeof PM_OBSERVATION_STATUSES)[number];

export const PM_HANDLING_STATUSES = [
  "pending_schedule",
  "work_order_linked",
  "in_progress",
  "pending_acceptance",
  "completed",
  "deferred",
  "cancelled",
] as const;
export type PmHandlingStatus = (typeof PM_HANDLING_STATUSES)[number];

export const PM_ACCEPTANCE_RESULTS = ["passed", "failed", "not_executed"] as const;
export type PmAcceptanceResult = (typeof PM_ACCEPTANCE_RESULTS)[number];

export const PM_READING_ADJUSTMENT_TYPES = ["meter_replacement", "meter_reset", "correction"] as const;
export type PmReadingAdjustmentType = (typeof PM_READING_ADJUSTMENT_TYPES)[number];

export const PM_PLAN_ACTIONS = [
  "save_draft",
  "adopt_legacy",
  "publish",
  "pause",
  "resume",
  "retire",
] as const;
export type PmPlanAction = (typeof PM_PLAN_ACTIONS)[number];

export const PM_OBLIGATION_ACTIONS = [
  "scan",
  "verify_baseline",
  "schedule",
  "auto_schedule",
  "defer",
  "accept",
  "cancel",
  "record_execution",
  "adjust_reading",
  "resolve_review",
  "save_contractor",
] as const;
export type PmObligationAction = (typeof PM_OBLIGATION_ACTIONS)[number];

const text191 = z.string().trim().min(1).max(191);
const text500 = z.string().trim().min(1).max(500);
const optionalText500 = z.string().trim().max(500).optional();
const code64 = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u, "编码须为字母或数字开头的 1~64 位合法标识");
const instant = z.string().datetime({ offset: true });
const operationIdSchema = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN), "原操作标识须为 1~128 位字母、数字、下划线或短横线");
const positiveFinite = z.number().finite().positive().max(100_000_000);
const nonNegativeFinite = z.number().finite().nonnegative().max(100_000_000);

export const PmTriggerRuleSchema = z.object({
  metric: z.enum(PM_TRIGGER_METRICS),
  unit: z.string().trim().min(1).max(32),
  precision: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(0),
  interval: positiveFinite,
  advanceLead: nonNegativeFinite.default(0),
}).strict().superRefine((trigger, ctx) => {
  if (trigger.unit !== PM_METRIC_UNITS[trigger.metric]) {
    ctx.addIssue({
      code: "custom",
      path: ["unit"],
      message: `指标 ${trigger.metric} 必须使用标准单位 ${PM_METRIC_UNITS[trigger.metric]}`,
    });
  }
  if (["calendar_months", "calendar_days", "rental_count", "shutter_count"].includes(trigger.metric)) {
    if (!Number.isInteger(trigger.interval) || !Number.isInteger(trigger.advanceLead)) {
      ctx.addIssue({
        code: "custom",
        path: ["interval"],
        message: "日期、次数与快门周期及提前量须为整数",
      });
    }
    if (trigger.precision !== 0) {
      ctx.addIssue({ code: "custom", path: ["precision"], message: "整数类指标精度须为 0" });
    }
  }
  if (trigger.advanceLead >= trigger.interval) {
    ctx.addIssue({
      code: "custom",
      path: ["advanceLead"],
      message: "提前量必须小于触发周期",
    });
  }
});
export type PmTriggerRule = z.infer<typeof PmTriggerRuleSchema>;

export const PmExpectedPartSchema = z.object({
  partCode: code64,
  partName: text191,
  unit: z.string().trim().min(1).max(32),
  quantity: positiveFinite,
  budgetUnitPrice: nonNegativeFinite.optional(),
}).strict();
export type PmExpectedPart = z.infer<typeof PmExpectedPartSchema>;

export const PmPlanItemSchema = z.object({
  id: assetProfileId,
  code: code64,
  name: text191,
  workOrderType: z.enum(RENTAL_WORK_ORDER_TYPES),
  /** 安全检验、法定证照等强制项不可通过停用提醒或延期规避。 */
  mandatory: z.boolean(),
  triggers: z.array(PmTriggerRuleSchema).min(1).max(6),
  acceptanceStandard: text500,
  requiredQualification: optionalText500,
  estimatedMinutes: z.number().int().positive().max(100_000).optional(),
  /** 仅表示计划预算金额，不作为已发生成本归集到资产经营。 */
  budgetAmount: nonNegativeFinite.optional(),
  currency: z.string().refine(code => RENTAL_CURRENCY_CODES.some(v => v === code), "不支持的币种").optional(),
  requiredEvidence: z.boolean().default(false),
  expectedParts: z.array(PmExpectedPartSchema).max(30).default([]),
}).strict().superRefine((item, ctx) => {
  const metrics = new Set(item.triggers.map(t => t.metric));
  if (metrics.size !== item.triggers.length) {
    ctx.addIssue({ code: "custom", path: ["triggers"], message: "同一养护项目的触发指标不能重复" });
  }
  if (item.budgetAmount !== undefined && !item.currency) {
    ctx.addIssue({ code: "custom", path: ["currency"], message: "填写预算金额时必须指定币种" });
  }
});
export type PmPlanItem = z.infer<typeof PmPlanItemSchema>;

export const PmDeferralPolicySchema = z.object({
  allowed: z.boolean(),
  maxDeferDays: z.number().int().min(0).max(365),
  maxDeferCount: z.number().int().min(0).max(12),
}).strict().superRefine((policy, ctx) => {
  if (policy.allowed && (policy.maxDeferDays < 1 || policy.maxDeferCount < 1)) {
    ctx.addIssue({ code: "custom", path: ["maxDeferDays"], message: "允许商业延期时最大延期天数与次数均须不少于 1" });
  }
});
export type PmDeferralPolicy = z.infer<typeof PmDeferralPolicySchema>;

export const PmAutoSchedulePolicySchema = z.object({
  enabled: z.boolean(),
  createControl: z.boolean().default(false),
  controlTypeCode: z.string().trim().min(1).max(64).optional(),
  assigneeStrategy: z.enum(["unassigned", "fixed"]).default("unassigned"),
  fixedAssigneeId: assetProfileId.optional(),
}).strict().superRefine((policy, ctx) => {
  if (policy.createControl && !policy.controlTypeCode) {
    ctx.addIssue({ code: "custom", path: ["controlTypeCode"], message: "自动建单联动管控时须指定管控类型编码" });
  }
  if (policy.assigneeStrategy === "fixed" && !policy.fixedAssigneeId) {
    ctx.addIssue({ code: "custom", path: ["fixedAssigneeId"], message: "固定处理人策略须指定处理人标识" });
  }
});
export type PmAutoSchedulePolicy = z.infer<typeof PmAutoSchedulePolicySchema>;

export const PmPlanScopeSchema = z.object({
  scopeType: z.enum(PM_SCOPE_TYPES),
  /** scopeType=category 时可为空表示当前空间品类全部适格资产；其余三类必须明确目标标识。 */
  targetIds: z.array(assetProfileId).max(200).default([]),
  locationIds: z.array(assetProfileId).max(100).default([]),
}).strict().superRefine((scope, ctx) => {
  if (scope.scopeType !== "category" && scope.targetIds.length === 0) {
    ctx.addIssue({ code: "custom", path: ["targetIds"], message: "非全品类计划须至少指定一个型号、资产或经营批次" });
  }
  if (new Set(scope.targetIds).size !== scope.targetIds.length) {
    ctx.addIssue({ code: "custom", path: ["targetIds"], message: "适用对象列表不能重复" });
  }
});
export type PmPlanScope = z.infer<typeof PmPlanScopeSchema>;

export const PmPlanFieldsSchema = z.object({
  code: code64,
  name: text191,
  description: optionalText500,
  scope: PmPlanScopeSchema,
  mandatory: z.boolean().default(false),
  deferralPolicy: PmDeferralPolicySchema.default({ allowed: false, maxDeferDays: 0, maxDeferCount: 0 }),
  autoSchedulePolicy: PmAutoSchedulePolicySchema.default({ enabled: false, createControl: false, assigneeStrategy: "unassigned" }),
  items: z.array(PmPlanItemSchema).min(1).max(20),
}).strict().superRefine((fields, ctx) => {
  const ids = new Set(fields.items.map(i => i.id));
  const codes = new Set(fields.items.map(i => i.code));
  if (ids.size !== fields.items.length || codes.size !== fields.items.length) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "计划内的养护项目标识与编码不能重复" });
  }
  if (fields.mandatory && fields.deferralPolicy.allowed) {
    ctx.addIssue({ code: "custom", path: ["deferralPolicy"], message: "强制安全计划不能开启商业延期策略" });
  }
});
export type PmPlanFields = z.infer<typeof PmPlanFieldsSchema>;

export const PmPublishedSnapshotSchema = z.object({
  version: z.number().int().positive(),
  publishedAt: instant,
  publishedBy: assetProfileId,
  fields: PmPlanFieldsSchema,
}).strict();
export type PmPublishedSnapshot = z.infer<typeof PmPublishedSnapshotSchema>;

export const PmPlanRecordSchema = z.object({
  id: assetProfileId,
  tenantId: assetProfileId,
  workspaceId: assetProfileId,
  status: z.enum(PM_PLAN_STATUSES),
  version: z.number().int().min(0),
  revision: z.number().int().min(1),
  legacySource: z.enum(["fleetMaintenance", "fleetCleaning"]).nullable(),
  legacyAdoptedFromVersion: z.number().int().positive().nullable(),
  draft: PmPlanFieldsSchema,
  published: PmPublishedSnapshotSchema.nullable(),
  createdBy: assetProfileId,
  createdAt: instant,
  updatedBy: assetProfileId,
  updatedAt: instant,
}).strict();
export type PmPlanRecord = z.infer<typeof PmPlanRecordSchema>;

export interface PmPlanEvent {
  planId: string;
  revision: number;
  action: PmPlanAction;
  operationId: string;
  reason: string;
  actorUserId: string;
  createdAt: string;
  before: PmPlanRecord | null;
  after: PmPlanRecord;
}

export const PmBaselineMetricValueSchema = z.object({
  metric: z.enum(PM_TRIGGER_METRICS),
  unit: z.string().trim().min(1).max(32),
  value: nonNegativeFinite,
  source: z.enum(["verified_initial", "work_order_acceptance", "reading_adjustment"]),
  sourceRef: z.string().trim().min(1).max(191),
  capturedAt: instant,
}).strict();
export type PmBaselineMetricValue = z.infer<typeof PmBaselineMetricValueSchema>;

export const PmBaselineRecordSchema = z.object({
  id: assetProfileId,
  tenantId: assetProfileId,
  workspaceId: assetProfileId,
  planId: assetProfileId,
  itemId: assetProfileId,
  targetType: z.enum(PM_TARGET_TYPES),
  targetId: assetProfileId,
  targetUnit: z.string().trim().min(1).max(32),
  /** 数量型批次当前已推进到本周期的数量；单件资产恒为 1。 */
  acceptedQuantity: positiveFinite,
  cycleSeq: z.number().int().min(0),
  anchorAt: instant,
  metrics: z.array(PmBaselineMetricValueSchema).max(6),
  sourceType: z.enum(["initial_verification", "acceptance"]),
  sourceId: assetProfileId,
  pendingReview: z.boolean().default(false),
  pendingReviewReason: optionalText500,
  revision: z.number().int().min(1),
  updatedBy: assetProfileId,
  updatedAt: instant,
}).strict();
export type PmBaselineRecord = z.infer<typeof PmBaselineRecordSchema>;

export const PmReadingAdjustmentRecordSchema = z.object({
  id: assetProfileId,
  tenantId: assetProfileId,
  workspaceId: assetProfileId,
  targetType: z.enum(PM_TARGET_TYPES),
  targetId: assetProfileId,
  metric: z.enum(["mileage", "operating_hours", "shutter_count"]),
  unit: z.string().trim().min(1).max(32),
  adjustmentType: z.enum(PM_READING_ADJUSTMENT_TYPES),
  effectiveAt: instant,
  oldMeterFinalValue: nonNegativeFinite,
  newMeterStartValue: nonNegativeFinite,
  reason: text500,
  evidenceFileIds: z.array(assetProfileId).max(10).default([]),
  status: z.enum(["active", "pending_review", "resolved"]),
  affectedBaselineIds: z.array(assetProfileId).default([]),
  resolutionNote: optionalText500,
  resolvedBy: assetProfileId.optional(),
  resolvedAt: instant.optional(),
  revision: z.number().int().min(1),
  createdBy: assetProfileId,
  createdAt: instant,
}).strict();
export type PmReadingAdjustmentRecord = z.infer<typeof PmReadingAdjustmentRecordSchema>;

export const PmTriggerEvaluationSchema = z.object({
  metric: z.enum(PM_TRIGGER_METRICS),
  unit: z.string(),
  interval: positiveFinite,
  advanceLead: nonNegativeFinite,
  status: z.enum(PM_OBSERVATION_STATUSES),
  baselineValue: z.number().nullable(),
  currentValue: z.number().nullable(),
  deltaValue: z.number().nullable(),
  thresholdAt: instant.nullable(),
  advanceAt: instant.nullable(),
  remaining: z.number().nullable(),
  evidenceQuality: z.enum(["trusted", "missing", "stale", "reversed_unexplained"]),
  note: z.string(),
}).strict();
export type PmTriggerEvaluation = z.infer<typeof PmTriggerEvaluationSchema>;

export const PmUsedPartRecordSchema = z.object({
  partCode: code64,
  partName: text191,
  unit: z.string().trim().min(1).max(32),
  quantity: positiveFinite,
  sourceType: z.enum(["inventory_issue", "purchase_receipt", "contractor_supplied"]),
  sourceRef: text191,
  unitCost: nonNegativeFinite.optional(),
  currency: z.string().refine(code => RENTAL_CURRENCY_CODES.some(v => v === code), "不支持的币种").optional(),
}).strict();
export type PmUsedPartRecord = z.infer<typeof PmUsedPartRecordSchema>;

export const PmExecutionRecordSchema = z.object({
  contractorId: assetProfileId.optional(),
  contractorName: text191.optional(),
  workNotes: optionalText500,
  parts: z.array(PmUsedPartRecordSchema).max(50).default([]),
  evidenceFileIds: z.array(assetProfileId).max(20).default([]),
  /** 仅作成本来源引用，指向原 WorkOrder / WorkOrderCost，避免在工单与成本两处重复记账。 */
  workOrderCostLinked: z.boolean().default(false),
  updatedBy: assetProfileId,
  updatedAt: instant,
}).strict();
export type PmExecutionRecord = z.infer<typeof PmExecutionRecordSchema>;

export const PmAcceptanceRecordSchema = z.object({
  result: z.enum(PM_ACCEPTANCE_RESULTS),
  acceptedAt: instant,
  acceptedBy: assetProfileId,
  acceptedQuantity: positiveFinite,
  verifiedReadings: z.array(z.object({
    metric: z.enum(["mileage", "operating_hours", "shutter_count"]),
    unit: z.string().trim().min(1).max(32),
    value: nonNegativeFinite,
  }).strict()).max(6).default([]),
  notes: text500,
  evidenceFileIds: z.array(assetProfileId).max(20).default([]),
  baselineAdvanced: z.boolean(),
  followUpAction: z.enum(["none", "repair_required", "reinspection_required"]),
}).strict();
export type PmAcceptanceRecord = z.infer<typeof PmAcceptanceRecordSchema>;

export const PmObligationRecordSchema = z.object({
  id: assetProfileId,
  tenantId: assetProfileId,
  workspaceId: assetProfileId,
  cycleKey: z.string().min(1).max(191),
  planId: assetProfileId,
  planCode: code64,
  planName: text191,
  planVersion: z.number().int().positive(),
  itemId: assetProfileId,
  itemCode: code64,
  itemName: text191,
  workOrderType: z.enum(RENTAL_WORK_ORDER_TYPES),
  targetType: z.enum(PM_TARGET_TYPES),
  targetId: assetProfileId,
  targetLabel: text191,
  itemGroupId: assetProfileId,
  locationId: assetProfileId,
  targetQuantity: positiveFinite,
  targetUnit: z.string().trim().min(1).max(32),
  cycleSeq: z.number().int().positive(),
  mandatory: z.boolean(),
  observationStatus: z.enum(PM_OBSERVATION_STATUSES),
  handlingStatus: z.enum(PM_HANDLING_STATUSES),
  dueAt: instant.nullable(),
  plannedStartAt: instant.nullable(),
  plannedEndAt: instant.nullable(),
  evaluations: z.array(PmTriggerEvaluationSchema),
  missingEvidenceReasons: z.array(z.string()),
  workOrderId: assetProfileId.nullable(),
  workOrderNo: z.string().nullable(),
  assetControlId: assetProfileId.nullable(),
  emergencyStop: z.boolean().default(false),
  conflictsPending: z.boolean().default(false),
  conflictOrderIds: z.array(assetProfileId).default([]),
  deferCount: z.number().int().min(0).default(0),
  deferredUntil: instant.nullable().default(null),
  deferredReason: optionalText500,
  execution: PmExecutionRecordSchema.nullable().default(null),
  acceptance: PmAcceptanceRecordSchema.nullable().default(null),
  revision: z.number().int().min(1),
  createdBy: assetProfileId,
  createdAt: instant,
  updatedBy: assetProfileId,
  updatedAt: instant,
}).strict();
export type PmObligationRecord = z.infer<typeof PmObligationRecordSchema>;

export interface PmObligationEvent {
  obligationId: string;
  revision: number;
  action: string;
  operationId: string;
  reason: string;
  actorUserId: string;
  createdAt: string;
  before: PmObligationRecord | null;
  after: PmObligationRecord;
}

export const PmContractorRecordSchema = z.object({
  id: assetProfileId,
  tenantId: assetProfileId,
  workspaceId: assetProfileId,
  code: code64,
  name: text191,
  contactName: text191,
  contactPhone: text191,
  serviceScope: text500,
  qualifications: optionalText500,
  status: z.enum(["active", "disabled"]),
  revision: z.number().int().min(1),
  createdBy: assetProfileId,
  createdAt: instant,
  updatedBy: assetProfileId,
  updatedAt: instant,
}).strict();
export type PmContractorRecord = z.infer<typeof PmContractorRecordSchema>;

// --- Commands & Requests ---

const baseCommand = z.object({
  operationId: operationIdSchema,
  expectedRevision: z.number().int().min(0).max(2_000_000_000),
  reason: text500,
}).strict();

export const SavePmPlanDraftRequestSchema = baseCommand.extend({
  fields: PmPlanFieldsSchema,
}).strict();
export type SavePmPlanDraftRequest = z.infer<typeof SavePmPlanDraftRequestSchema>;

export const AdoptLegacyPmPlanRequestSchema = baseCommand.extend({
  legacySource: z.enum(["fleetMaintenance", "fleetCleaning"]),
  code: code64,
  name: text191,
  locationIds: z.array(assetProfileId).max(100).default([]),
}).strict();
export type AdoptLegacyPmPlanRequest = z.infer<typeof AdoptLegacyPmPlanRequestSchema>;

export const PmPlanStateCommandSchema = baseCommand;
export type PmPlanStateCommand = z.infer<typeof PmPlanStateCommandSchema>;

export const VerifyPmBaselineRequestSchema = baseCommand.extend({
  planId: assetProfileId,
  itemId: assetProfileId,
  targetType: z.enum(PM_TARGET_TYPES),
  targetId: assetProfileId,
  anchorAt: instant,
  acceptedQuantity: positiveFinite.default(1),
  metrics: z.array(z.object({
    metric: z.enum(["mileage", "operating_hours", "rental_count", "shutter_count"]),
    unit: z.string().trim().min(1).max(32),
    value: nonNegativeFinite,
  }).strict()).max(6).default([]),
}).strict();
export type VerifyPmBaselineRequest = z.infer<typeof VerifyPmBaselineRequestSchema>;

export const ScanPmObligationsRequestSchema = z.object({
  operationId: operationIdSchema,
  planId: assetProfileId.optional(),
  autoSchedule: z.boolean().default(false),
  reason: text500,
}).strict();
export type ScanPmObligationsRequest = z.infer<typeof ScanPmObligationsRequestSchema>;

export const SchedulePmObligationRequestSchema = baseCommand.extend({
  /** 若提供已有草稿/待处理工单 ID，可将同一标的多个周期项合并到同一执行工单，同时保留各自周期身份与基线。 */
  mergeIntoWorkOrderId: assetProfileId.optional(),
  plannedStartAt: instant,
  plannedEndAt: instant.optional(),
  assigneeId: assetProfileId.optional(),
  contractorId: assetProfileId.optional(),
  createAssetControl: z.boolean().default(false),
  controlTypeCode: z.string().trim().min(1).max(64).optional(),
  emergencyStop: z.boolean().default(false),
  confirmedEmergency: z.boolean().optional(),
}).strict().superRefine((input, ctx) => {
  if (input.plannedEndAt && Date.parse(input.plannedEndAt) <= Date.parse(input.plannedStartAt)) {
    ctx.addIssue({ code: "custom", path: ["plannedEndAt"], message: "计划结束时间须晚于开始时间" });
  }
  if (input.createAssetControl && !input.controlTypeCode) {
    ctx.addIssue({ code: "custom", path: ["controlTypeCode"], message: "联动人工管控须指定管控类型编码" });
  }
  if (input.emergencyStop && input.confirmedEmergency !== true) {
    ctx.addIssue({ code: "custom", path: ["confirmedEmergency"], message: "紧急停租须明确确认" });
  }
});
export type SchedulePmObligationRequest = z.infer<typeof SchedulePmObligationRequestSchema>;

export const DeferPmObligationRequestSchema = baseCommand.extend({
  deferredUntil: instant,
}).strict();
export type DeferPmObligationRequest = z.infer<typeof DeferPmObligationRequestSchema>;

export const RecordPmExecutionRequestSchema = baseCommand.extend({
  contractorId: assetProfileId.optional(),
  workNotes: optionalText500,
  parts: z.array(PmUsedPartRecordSchema).max(50).default([]),
  evidenceFileIds: z.array(assetProfileId).max(20).default([]),
  workOrderCostLinked: z.boolean().default(false),
}).strict();
export type RecordPmExecutionRequest = z.infer<typeof RecordPmExecutionRequestSchema>;

export const AcceptPmObligationRequestSchema = baseCommand.extend({
  result: z.enum(PM_ACCEPTANCE_RESULTS),
  acceptedAt: instant.optional(),
  acceptedQuantity: positiveFinite.default(1),
  verifiedReadings: z.array(z.object({
    metric: z.enum(["mileage", "operating_hours", "shutter_count"]),
    unit: z.string().trim().min(1).max(32),
    value: nonNegativeFinite,
  }).strict()).max(6).default([]),
  notes: text500,
  evidenceFileIds: z.array(assetProfileId).max(20).default([]),
}).strict();
export type AcceptPmObligationRequest = z.infer<typeof AcceptPmObligationRequestSchema>;

export const RecordPmReadingAdjustmentRequestSchema = baseCommand.extend({
  targetType: z.enum(PM_TARGET_TYPES),
  targetId: assetProfileId,
  metric: z.enum(["mileage", "operating_hours", "shutter_count"]),
  unit: z.string().trim().min(1).max(32),
  adjustmentType: z.enum(PM_READING_ADJUSTMENT_TYPES),
  effectiveAt: instant,
  oldMeterFinalValue: nonNegativeFinite,
  newMeterStartValue: nonNegativeFinite,
  evidenceFileIds: z.array(assetProfileId).max(10).default([]),
}).strict().superRefine((input, ctx) => {
  if (input.unit !== PM_METRIC_UNITS[input.metric]) {
    ctx.addIssue({ code: "custom", path: ["unit"], message: `读数单位须为 ${PM_METRIC_UNITS[input.metric]}` });
  }
});
export type RecordPmReadingAdjustmentRequest = z.infer<typeof RecordPmReadingAdjustmentRequestSchema>;

export const ResolvePmReadingReviewRequestSchema = baseCommand.extend({
  resolutionNote: text500,
}).strict();
export type ResolvePmReadingReviewRequest = z.infer<typeof ResolvePmReadingReviewRequestSchema>;

export const SavePmContractorRequestSchema = baseCommand.extend({
  code: code64,
  name: text191,
  contactName: text191,
  contactPhone: text191,
  serviceScope: text500,
  qualifications: optionalText500,
  status: z.enum(["active", "disabled"]).default("active"),
}).strict();
export type SavePmContractorRequest = z.infer<typeof SavePmContractorRequestSchema>;

export type PmOperationReceipt =
  | { status: "unknown" }
  | {
      status: "rejected";
      operationId: string;
      action: string;
      targetId: string;
      expectedRevision: number;
      message: string;
    }
  | {
      status: "committed";
      operationId: string;
      action: string;
      objectId: string;
      revision: number;
      workOrderId?: string | null;
      assetControlId?: string | null;
      summary?: Record<string, unknown>;
    };

export interface PmLegacyAdoptionPreview {
  legacySource: "fleetMaintenance" | "fleetCleaning";
  available: boolean;
  systemRulesVersion: number | null;
  alreadyAdoptedPlanId: string | null;
  summary: string;
  draftFields: PmPlanFields | null;
}

export interface PmPlanActivationPreview {
  planId: string;
  eligibleTargetsCount: number;
  missingBaselineCount: number;
  missingBaselineTargets: Array<{ targetType: PmTargetType; targetId: string; label: string; itemIds: string[] }>;
}

export interface PmWorkspaceOverview {
  timeZone: string;
  categoryCode: string;
  plans: PmPlanRecord[];
  obligations: PmObligationRecord[];
  baselines: PmBaselineRecord[];
  readingAdjustments: PmReadingAdjustmentRecord[];
  contractors: PmContractorRecord[];
  legacyPreviews: PmLegacyAdoptionPreview[];
  locations: Array<{ id: string; name: string }>;
  assets: Array<{ id: string; assetNo: string; itemGroupId: string; itemGroupName: string; locationId: string; status: string }>;
  itemGroups: Array<{ id: string; code: string; name: string; inventoryMode: string; unit: string }>;
}
