/** 已核工单包到浏览器的有限装配信息；引用来自原声明，不授予读取或执行权。 */
import { z } from "zod";
import { CorePageDescriptorSchema } from "@rental-os/core-contracts";
import { CoreAiCapabilityReferenceSchema, CoreAiCollaborationReferenceSchema, CoreAiConversationPresetSchema } from "@rental-os/core-contracts/ai";
import { TicketsReadCollaborationDescriptorSchema } from "@rental-os/example-tickets-core/ai-http";

export const TicketsCollaborationEntrySchema = z.object({
  reference: CoreAiCollaborationReferenceSchema,
  nodeId: CorePageDescriptorSchema.shape.id,
  role: CoreAiCollaborationReferenceSchema,
  preset: CoreAiConversationPresetSchema,
  capability: CoreAiCapabilityReferenceSchema,
  action: z.enum(["readTicket", "readReceipt"]),
}).strict();
export type TicketsCollaborationEntry = z.infer<typeof TicketsCollaborationEntrySchema>;
/** 包内只提供原引用；场景由同源真实绑定的就绪读口提供。 */
export const TicketsReadCollaborationSelectionSchema = TicketsReadCollaborationDescriptorSchema.pick({ reference: true, roles: true });
export type TicketsReadCollaborationSelection = z.infer<typeof TicketsReadCollaborationSelectionSchema>;
export const TicketsCollaborationEntriesSchema = z.array(TicketsCollaborationEntrySchema).max(64).superRefine((entries, context) => {
  const keys = entries.map(entry => JSON.stringify(entry.reference));
  if (new Set(keys).size !== keys.length) context.addIssue({ code: "custom", message: "工单协作引用重复" });
});
