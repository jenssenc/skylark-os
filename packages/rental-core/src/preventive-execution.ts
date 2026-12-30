/** 按已核周期引用原管控、原工单。执行结果逐项目留证，工单与库存状态仍取原域。 */
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { preventiveOperation, type PreventiveProject } from "./preventive-maintenance";

const revision = z.number().int().min(0).max(2147483647);
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const time = z.string().datetime({ offset: true });
const command = z.object({ operationId: preventiveOperation, confirmed: z.literal(true), reason: z.string().trim().min(1).max(500) }).strict();
const cycle = z.object({ cycleId: hash, expectedRevision: revision }).strict();
const inspection = z.object({ id, revision: revision.min(1) }).strict();
const result = cycle.extend({ decision: z.enum(["passed", "failed", "not_performed"]), occurredAt: time,
  description: z.string().trim().min(1).max(1000), inspection: inspection.nullable(),
  evidence: z.array(z.object({ requirement: z.string().trim().min(1).max(120), attachment: id }).strict()).max(32) });
export const preventiveExecution = z.discriminatedUnion("action", [
  command.extend({ action: z.literal("arrange"), assetId: id, assigneeId: id.nullable(),
    cycles: z.array(cycle.extend({ planId: z.string().uuid(), planRevision: revision.min(1) })).min(1).max(32),
    control: z.object({ typeCode: id, revision, startAt: time.nullable(), plannedEndAt: time.nullable(), emergency: z.boolean() }).strict().nullable() }),
  command.extend({ action: z.literal("review"), workOrderId: id, submissionHash: hash, results: z.array(result).min(1).max(32) })
]);
export type PreventiveExecution = z.infer<typeof preventiveExecution>;
export type PreventiveResult = z.infer<typeof result>;
export interface PreventiveWorkView {
  workOrderId: string; status: string; controlId: string | null; submissionHash: string | null;
  projects: { planId: string; planRevision: number; cycleId: string; project: PreventiveProject;
    revision: number; result: PreventiveResult | null; recordedAt: string; recordedBy: string }[];
}
const receipt = z.object({ action: z.enum(["arrange", "review"]), operationId: preventiveOperation }).strict();
export const preventiveExecutionRecord = z.discriminatedUnion("status", [
  receipt.extend({ status: z.literal("rejected"), message: z.string().min(1) }),
  receipt.extend({ status: z.literal("committed"), workOrderId: id, controlId: id.nullable(),
    cycles: z.array(z.object({ cycleId: hash, revision: revision.min(1) }).strict()).min(1).max(32) })
]);
export type PreventiveExecutionReceipt = { status: "unknown" } | z.infer<typeof preventiveExecutionRecord>;
