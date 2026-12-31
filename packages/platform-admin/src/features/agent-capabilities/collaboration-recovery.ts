/** 仅保存当前成员的原配置操作定位与摘要；未知结果只能读原号，不能还原成重发请求。 */
import { z } from "zod";
import { CoreAiCollaborationReferenceSchema } from "@rental-os/core-contracts/ai";
import { ChangeCoreAiCollaborationConfigurationSchema, coreAiCollaborationConfigurationKey,
  type ChangeCoreAiCollaborationConfiguration, type CoreAiCollaborationConfiguration } from "@rental-os/core-contracts/ai/collaboration-configuration";
import { formSnapshotFingerprint } from "../../app/serverFormSnapshot";

const configure = ChangeCoreAiCollaborationConfigurationSchema.options[0];
const RecoverySchema = z.object({ reference: CoreAiCollaborationReferenceSchema,
  operationId: configure.shape.operationId, expectedRevision: configure.shape.expectedRevision,
  action: z.enum(["configure", "disable"]), payloadDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type CollaborationRecovery = z.infer<typeof RecoverySchema>;
export const collaborationRecoveryKey = (tenantId: string, subjectId: string) =>
  JSON.stringify(["agent-collaboration-configuration-operation", tenantId, subjectId]);
export function readCollaborationRecovery(key: string): { original?: CollaborationRecovery; corrupt: boolean } {
  try {
    const raw = sessionStorage.getItem(key);
    return { original: raw ? RecoverySchema.parse(JSON.parse(raw)) : undefined, corrupt: false };
  } catch { return { corrupt: true }; }
}
async function digest(value: ChangeCoreAiCollaborationConfiguration) {
  const bytes = new TextEncoder().encode(formSnapshotFingerprint(ChangeCoreAiCollaborationConfigurationSchema.parse(value)));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
}
export async function collaborationRecoveryFor(input: ChangeCoreAiCollaborationConfiguration): Promise<CollaborationRecovery> {
  return RecoverySchema.parse({ reference: input.reference, operationId: input.operationId, expectedRevision: input.expectedRevision,
    action: input.action, payloadDigest: await digest(input) });
}
export async function verifyCollaborationReceipt(original: CollaborationRecovery, result: CoreAiCollaborationConfiguration) {
  if (coreAiCollaborationConfigurationKey(result.reference) !== coreAiCollaborationConfigurationKey(original.reference)
    || result.operationId !== original.operationId || result.revision !== original.expectedRevision + 1
    || original.action === "disable" && result.enabled) throw new Error("原协作配置收据不匹配");
  const command: ChangeCoreAiCollaborationConfiguration = original.action === "disable"
    ? { action: "disable", reference: result.reference, operationId: result.operationId, expectedRevision: result.revision - 1 }
    : { action: "configure", reference: result.reference, operationId: result.operationId, expectedRevision: result.revision - 1,
      enabled: result.enabled, expiresAt: result.expiresAt, assignees: result.assignees, limits: result.limits };
  if (await digest(command) !== original.payloadDigest) throw new Error("原协作配置内容与提交不匹配");
}
