/** 事项只记录关联与修订。行业事实须按当前双方权限复核，候选和历史引用都不授予原单读取权。 */
import { z } from "zod";
import { CoreObjectReferenceSchema } from "@rental-os/core-contracts";
import { CrmIdSchema as id, CrmMemberIdSchema as member, CrmRevisionSchema as revision,
  CrmTaskReminderTimeSchema as instant } from "./contract-values";

const note = z.string().trim().min(1).max(500).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+$/);
export const CrmMatterBusinessSourceSchema = CoreObjectReferenceSchema.extend({ revision: z.string().min(1).max(200) }).strict();
export type CrmMatterBusinessSource = z.infer<typeof CrmMatterBusinessSourceSchema>;
export const CrmMatterBusinessProofSchema = z.object({
  source: CrmMatterBusinessSourceSchema,
  customer: CrmMatterBusinessSourceSchema.extend({ coreId: z.literal("crm"), objectType: z.enum(["customer", "lead"]) }),
  project: CrmMatterBusinessSourceSchema,
  transport: z.array(z.object({ kind: z.enum(["batch", "segment"]), reference: CrmMatterBusinessSourceSchema }).strict()).max(50),
  rentalOrder: CrmMatterBusinessSourceSchema.optional(), equipment: z.array(CrmMatterBusinessSourceSchema).max(50), basis: note
}).strict();
export type CrmMatterBusinessProof = z.infer<typeof CrmMatterBusinessProofSchema>;
export const CrmMatterBusinessObservationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unavailable") }).strict(),
  z.object({ status: z.literal("observed"), observedAt: instant, proof: CrmMatterBusinessProofSchema }).strict()
]);
export type CrmMatterBusinessObservation = z.infer<typeof CrmMatterBusinessObservationSchema>;
export const CrmMatterBusinessCandidatesSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unavailable") }).strict(),
  z.object({ status: z.literal("observed"), observedAt: instant, options: z.array(z.object({ title: note,
    proof: CrmMatterBusinessProofSchema }).strict()).max(50), complete: z.boolean() }).strict()
]);
export type CrmMatterBusinessCandidates = z.infer<typeof CrmMatterBusinessCandidatesSchema>;
// 浏览器与事项历史只保存最小定位。来源原件独立存储，失权后不能从历史 JSON 绕过行业读口。
export const CrmMatterBusinessLinkSchema = z.object({ id, recordedBy: member, recordedAt: instant, reason: note,
  released: z.object({ by: member, at: instant, reason: note, replacementId: id.optional() }).strict().optional() }).strict();
export type CrmMatterBusinessLink = z.infer<typeof CrmMatterBusinessLinkSchema>;
export const CrmMatterBusinessRecordSchema = z.object({ matterId: id, linkId: id, matterRevision: revision,
  proof: CrmMatterBusinessProofSchema }).strict();
export type CrmMatterBusinessRecord = z.infer<typeof CrmMatterBusinessRecordSchema>;
export const CrmMatterBusinessQuerySchema = z.object({ revision }).strict();
const location = { matterId: id, revision, parentRevision: revision };
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const CrmMatterBusinessChoiceSchema = z.object({ source: CrmMatterBusinessSourceSchema, expectedFingerprint: fingerprint }).strict();
export type CrmMatterBusinessChoice = z.infer<typeof CrmMatterBusinessChoiceSchema>;
export const CrmMatterBusinessOptionsSchema = z.object({ ...location, candidates: z.discriminatedUnion("status", [
  CrmMatterBusinessCandidatesSchema.options[0],
  CrmMatterBusinessCandidatesSchema.options[1].extend({ options: z.array(z.object({ title: note,
    proof: CrmMatterBusinessProofSchema, fingerprint }).strict()).max(50) })
]) }).strict();
export const CrmMatterBusinessEvidenceSchema = z.object({ ...location, links: z.array(z.discriminatedUnion("status", [
  z.object({ id, status: z.enum(["unavailable", "changed", "released"]) }).strict(),
  z.object({ id, status: z.literal("verified"), observedAt: instant, proof: CrmMatterBusinessProofSchema,
    fingerprint }).strict()
])).max(100) }).strict();
