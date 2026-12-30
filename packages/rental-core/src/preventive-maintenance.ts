/** 养护计划仅冻结周期、原项目和基线依据。到期观察独立于工单进度、管控及实际库存。 */
import { z } from "zod";
import { assetProfileId as id, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_WORK_ORDER_TYPES } from "./contracts";

export const PREVENTIVE_VIEW = "rental-core:preventive:view";
export const PREVENTIVE_EDIT = "rental-core:preventive:edit";
export const PREVENTIVE_PUBLISH = "rental-core:preventive:publish";
export const PREVENTIVE_ARRANGE = "rental-core:preventive:arrange";
export const PREVENTIVE_PHASES = ["normal", "upcoming", "due", "overdue", "insufficient"] as const;
export const PREVENTIVE_GAPS = ["baseline_missing", "baseline_changed", "reading_missing", "reading_ambiguous",
  "reading_stale", "reading_changed", "reading_backwards", "unit_mismatch", "partial_quantity", "history_missing",
  "scope_limited", "retired", "target_changed"] as const;
export type PreventivePhase = typeof PREVENTIVE_PHASES[number];
export type PreventiveGap = typeof PREVENTIVE_GAPS[number];

const text = (max: number) => z.string().trim().min(1).max(max);
const positive = z.number().int().positive().max(2_147_483_647);
const revision = z.number().int().min(0).max(2_147_483_647);
const token = z.string().regex(/^[a-f0-9]{64}$/u);
export const preventiveOperation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
const source = z.object({ type: z.enum(["registration", "inspection"]), id, revision: positive }).strict();
export const preventiveLot = z.object({ kind: z.literal("lot"), lotId: z.string().uuid(), revision: positive,
  quantity: positive, unit: text(191) }).strict();
export type PreventiveLot = z.infer<typeof preventiveLot>;
export const preventiveTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("category"), categoryCode: id }).strict(),
  z.object({ kind: z.literal("model"), itemGroupId: id }).strict(),
  z.object({ kind: z.literal("asset"), assetId: id }).strict(),
  preventiveLot
]);

// 读数以本品类正式检查字段的单位和明确的小数位比较；日期提前量始终是营业日历天。
export const preventiveCondition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("days"), every: positive.max(36500), advance: revision.max(36500) }).strict(),
  z.object({ kind: z.literal("months"), every: positive.max(1200), advance: revision.max(36500) }).strict(),
  z.object({ kind: z.literal("rentals"), every: positive, advance: revision }).strict(),
  z.object({ kind: z.literal("meter"), fieldCode: id, unit: text(64), precision: revision.max(6),
    every: z.number().finite().positive(), advance: z.number().finite().nonnegative(), maxAgeDays: revision.max(36500) }).strict()
]);
export type PreventiveCondition = z.infer<typeof preventiveCondition>;
export const preventiveSchedule = z.discriminatedUnion("source", [
  z.object({ source: z.literal("custom"), conditions: z.array(preventiveCondition).min(1).max(16) }).strict(),
  z.object({ source: z.literal("fleetMaintenance"), version: positive, maxAgeDays: revision.max(36500), precision: revision.max(6) }).strict(),
  z.object({ source: z.literal("fleetCleaning"), version: positive }).strict()
]);
export const preventiveProject = z.object({ id, name: text(120), workType: z.enum(RENTAL_WORK_ORDER_TYPES),
  templateId: id, templateVersion: text(191), fieldCodes: z.array(id).min(1).max(100),
  schedule: preventiveSchedule, mandatory: z.boolean(), automaticWorkOrder: z.boolean().optional(),
  treatment: text(1000), acceptance: text(1000),
  qualifications: z.array(text(120)).max(32), estimatedMinutes: positive,
  supplies: z.array(z.object({ itemGroupId: id, unit: text(191), quantity: positive }).strict()).max(100),
  evidence: z.array(text(120)).max(32) }).strict();
export const preventivePlan = z.object({ name: text(120), locationId: id, target: preventiveTarget,
  assigneeId: id.nullable(), projects: z.array(preventiveProject).min(1).max(32),
  baselines: z.array(z.object({ targetId: id, projectId: id, source }).strict()).max(32000) }).strict()
  .superRefine((plan, ctx) => {
    const projects = new Set(plan.projects.map(project => project.id));
    if (plan.target.kind === "lot" && plan.projects.some(project => project.automaticWorkOrder))
      ctx.addIssue({ code: "custom", message: "批次养护须先核定本次办理的原份额" });
    if (projects.size !== plan.projects.length || plan.projects.some(project =>
      new Set(project.fieldCodes).size !== project.fieldCodes.length || new Set(project.supplies.map(row => row.itemGroupId)).size !== project.supplies.length
      || new Set(project.evidence).size !== project.evidence.length || new Set(project.qualifications).size !== project.qualifications.length))
      ctx.addIssue({ code: "custom", message: "养护项目、检查项、证据、资质和材料型号不可重复" });
    if (plan.baselines.some(row => !projects.has(row.projectId)) || new Set(plan.baselines.map(row =>
      JSON.stringify([row.targetId, row.projectId]))).size !== plan.baselines.length)
      ctx.addIssue({ code: "custom", message: "同一养护对象与项目只能核定一份初始基线" });
  });
export type PreventivePlan = z.infer<typeof preventivePlan>;
export type PreventiveProject = z.infer<typeof preventiveProject>;
export type PreventiveSource = z.infer<typeof source>;
const command = z.object({ planId: z.string().uuid(), operationId: preventiveOperation, expectedRevision: revision,
  reason: text(500), confirmed: z.literal(true) }).strict();
export const preventiveCommand = z.discriminatedUnion("action", [
  command.extend({ action: z.literal("draft"), plan: preventivePlan }),
  command.extend({ action: z.literal("activate"), expectedRevision: positive, previewHash: token,
    confirmAutomaticWorkOrders: z.literal(true).optional() }),
  command.extend({ action: z.literal("disable"), expectedRevision: positive }),
  command.extend({ action: z.literal("scan"), expectedRevision: positive })
]);
export type PreventiveCommand = z.infer<typeof preventiveCommand>;
export interface PreventiveReading {
  source: PreventiveSource; collectedAt: string; receivedAt: string; fieldCode: string; unit: string;
  value: number; quality: "verified" | "corrected";
}
export interface PreventiveTrigger {
  condition: PreventiveCondition; phase: PreventivePhase; gap: PreventiveGap | null;
  dueDate: string | null; threshold: number | null; current: number | null;
  baselineReading: PreventiveReading | null; reading: PreventiveReading | null;
}
export interface PreventiveBaseline {
  source: PreventiveSource | { type: "acceptance"; id: string; revision: number };
  at: string; readings: PreventiveReading[];
}
export interface PreventiveSubject {
  kind: "asset" | "lot"; id: string; itemGroupId: string; label: string; locationId: string; quantity: number; unit: string;
}
export interface PreventivePortion {
  quantity: number; baseline: PreventiveBaseline; phase: PreventivePhase; gaps: PreventiveGap[]; triggers: PreventiveTrigger[];
}
export interface PreventiveLotProgress {
  lotId: string; unit: string; quantity: number; acceptedQuantity: number; remainingQuantity: number;
}
export interface PreventiveDue {
  target: PreventiveSubject; projectId: string; cycleId: string; phase: PreventivePhase; gaps: PreventiveGap[];
  baseline: PreventiveBaseline | null; triggers: PreventiveTrigger[];
  generation: number; pendingRevision: number | null; executionRevision: number;
  workOrderId: string | null; controlId: string | null; workStatus: string | null;
  automaticOperationId?: string;
  lotProgress?: PreventiveLotProgress;
  portions?: PreventivePortion[];
}
export interface PreventiveBasis {
  categoryCode: string; categoryVersionId: string; adoptionRevision: number; timeZone: string;
  projects: { id: string; templateCode: string; templateHash: string; conditions: PreventiveCondition[] }[];
}
export interface PreventivePreview {
  planId: string; revision: number; observedAt: string; previewHash: string; basis: PreventiveBasis;
  targetCount: number; missingBaselineCount: number; rows: PreventiveDue[];
  sources: { targetId: string; registration: PreventiveBaseline | null; latestInspection: PreventiveBaseline | null }[];
}
export interface PreventiveVersion {
  planId: string; revision: number; action: Exclude<PreventiveCommand["action"], "scan">; operationId: string;
  recordedBy: string; recordedAt: string; reason: string; plan: PreventivePlan; basis: PreventiveBasis;
}
export interface PreventiveView {
  latest: PreventiveVersion; active: PreventiveVersion | null; preview: PreventivePreview | null;
}
export const preventiveList = z.object({ locationId: id, after: z.string().uuid().optional() }).strict();
export type PreventiveListInput = z.infer<typeof preventiveList>;
/** 单件档案只投影当前地点的生效周期，不返回整份计划、其他实物或可用于发布的预览凭据。 */
export const preventiveAssetQuery = preventiveList.extend({ assetId: id });
export type PreventiveAssetQuery = z.infer<typeof preventiveAssetQuery>;
export interface PreventiveAssetSchedule {
  assetId: string; locationId: string; observedAt: string; nextAfter: string | null;
  rows: { planId: string; revision: number; planName: string; projectName: string; mandatory: boolean;
    timeZone: string; baselineWorkOrderId: string | null; due: PreventiveDue }[];
}
export interface PreventiveList {
  rows: { planId: string; revision: number; action: PreventiveVersion["action"]; name: string;
    activeRevision: number | null; recordedAt: string; locationId: string }[];
  nextAfter: string | null;
}
export interface PreventiveOptions {
  timeZone: string; categoryCode: string; categoryVersionId: string; adoptionRevision: number;
  templates: { id: string; code: string; version: string; name: string;
    fields: { code: string; label: string; unit?: string; usageMetric?: boolean; type: string }[] }[];
  vehicleDefaults: { version: number; fleet: import("./tenant-bootstrap-contracts").SystemRulesConfig["fleet"] } | null;
}
export const preventivePreviewInput = z.object({ planId: z.string().uuid(), expectedRevision: revision, plan: preventivePlan }).strict();
export type PreventivePreviewInput = z.infer<typeof preventivePreviewInput>;
export type PreventiveReceipt = { status: "unknown" }
  | { status: "committed"; planId: string; action: PreventiveCommand["action"]; operationId: string; revision: number; opened: number }
  | { status: "rejected"; planId: string; action: PreventiveCommand["action"]; operationId: string; expectedRevision: number; message: string };
