/** 保险案件沿原异常修订。对客只提供本合同的进度与本人补件，保险原件、经办凭证及账号留在企业侧。 */
import { z } from "zod";
import { BillingMoney } from "../billing/contracts";
import { Id, PlatformId } from "../enterprise-contracts";
import { CargoLine } from "../transport-plans/contracts";
import { TransportEvidence as Evidence, TransportRevision as Revision } from "../transport-resources/contracts";

const At = z.string().datetime();
const title = z.string().trim().min(1).max(160);
const line = CargoLine.extend({ title });
const policy = z.object({ id: Id, revision: Revision, policyNumber: title, insurer: title, segmentId: Id, segmentTitle: title }).strict();
const source = policy.extend({ cargo: z.array(line).min(1).max(100),
  deductible: Evidence, exclusions: Evidence, local: z.object({ insured: title, insuredValue: BillingMoney, validFrom: At, validUntil: At,
    insuranceType: title, claimInstructions: Evidence }).strict().nullable() });

export const InsuranceCasePreparation = z.object({ incidentId: Id, incidentRevision: Revision, enterpriseId: Id, orderId: Id,
  options: z.array(source), externalConnection: z.literal("not_connected") }).strict();
export type InsuranceCasePreparation = z.infer<typeof InsuranceCasePreparation>;
const command = z.object({ operationId: Id, expectedRevision: Revision, evidence: Evidence }).strict();
export const ReportInsuranceCase = command.extend({ policyId: Id, policyRevision: Revision, segmentId: Id,
  cargo: z.array(CargoLine).min(1).max(100), caseNumber: title, location: title, reportedAt: At, loss: Evidence });
export const SupplementInsuranceCase = command.extend({ caseId: Id, material: Evidence });
const response = z.object({ respondedAt: At, summary: Evidence }).strict();
export const InsuranceReply = z.discriminatedUnion("kind", [
  response.extend({ kind: z.literal("accepted") }),
  response.extend({ kind: z.literal("materials_requested"), dueAt: At.nullable() }),
  response.extend({ kind: z.literal("assessed"), amount: BillingMoney, inspection: Evidence }),
  response.extend({ kind: z.literal("approved"), amount: BillingMoney, agreement: Evidence, liability: Evidence }),
  response.extend({ kind: z.literal("declined") })
]);
export const RecordInsuranceReply = command.extend({ caseId: Id, documentReference: title, reply: InsuranceReply });
export type InsuranceReply = z.infer<typeof InsuranceReply>;
export const insuranceReplyLabels = { accepted: "已受理", materials_requested: "要求补件", assessed: "已定损", approved: "已核准", declined: "拒赔" } as const;

const progress = z.enum(["reported", "accepted", "materials_requested", "assessed", "approved", "declined"]);
export const InsuranceCaseQuery = z.object({
  orderId: Id, search: title.optional().describe("报案号、保单号、保险人、承保段或本合同险种"),
  progress: progress.optional(), deadline: z.enum(["overdue", "upcoming", "unstated"]).optional().describe("保险人最新回复要求补件时的原件期限"),
  offset: z.coerce.number().int().min(0).max(1000000).default(0), limit: z.coerce.number().int().min(1).max(100).default(20)
}).strict();
export type InsuranceCaseQuery = z.infer<typeof InsuranceCaseQuery>;
const insuranceCaseRow = z.object({
  id: Id, incidentId: Id, incidentRevision: Revision, caseNumber: title, policy, reportedAt: At, location: title, loss: Evidence,
  cargo: z.array(line).min(1).max(100), local: source.shape.local.unwrap().omit({ claimInstructions: true }).nullable(),
  progress, dueAt: At.nullable(), amount: BillingMoney.nullable(), supplementCount: z.number().int().nonnegative()
}).strict();
export type InsuranceCaseRow = z.infer<typeof insuranceCaseRow>;
export const InsuranceCasePage = z.object({
  enterpriseId: Id, orderId: Id, evaluatedAt: At, rows: z.array(insuranceCaseRow).max(100), total: z.number().int().nonnegative()
}).strict();

const stamp = { operationId: Id, revision: Revision, userId: PlatformId, at: At, evidence: Evidence };
const report = z.object({ ...stamp, caseNumber: title, reportedAt: At, location: title, loss: Evidence }).strict();
const supplement = z.object({ ...stamp, source: z.enum(["customer", "enterprise"]), material: Evidence }).strict();
const reply = z.object({ ...stamp, documentReference: title, reply: InsuranceReply }).strict();
export const InsuranceCaseSchema = z.object({ id: Id, policy, cargo: z.array(line).min(1).max(100), report,
  supplements: z.array(supplement), replies: z.array(reply) }).strict();
export type InsuranceCase = z.infer<typeof InsuranceCaseSchema>;
export const InsuranceProgressSchema = z.object({ id: Id, caseNumber: title, insurer: title, policyNumber: title,
  segmentTitle: title, reportedAt: At, location: title, cargo: z.array(line).min(1).max(100),
  materials: z.array(supplement.pick({ revision: true, at: true, material: true, evidence: true })),
  replies: z.array(response.extend({ kind: z.enum(["accepted", "materials_requested", "assessed", "approved", "declined"]),
    revision: Revision, amount: BillingMoney.optional(), dueAt: At.nullable().optional() })),
  canSupplement: z.boolean() }).strict();

export function insuranceCasePending(item: InsuranceCase) {
  const kind = item.replies.at(-1)?.reply.kind;
  return kind !== "approved" && kind !== "declined";
}

export function insuranceReplyOptions(item: InsuranceCase): InsuranceReply["kind"][] {
  if (!insuranceCasePending(item)) return [];
  const accepted = item.replies.some(step => step.reply.kind === "accepted");
  const next: InsuranceReply["kind"][] = [accepted ? "assessed" : "accepted", "materials_requested", "declined"];
  if (item.replies.at(-1)?.reply.kind === "assessed") next.push("approved");
  return next;
}
