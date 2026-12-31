/** 仅构建侧读取已经原部署锁逐字节核定的 AI 包。浏览器不加载服务端模块，
 * 不在这里计算另一种摘要；旧包无正式贡献时保留普通页及原任务入口。 */
import { coreAiCollaborationRoleReference, coreAiCollaborationSkill, coreAiCollaborationTemplateReference,
  type CoreManifest } from "@rental-os/core-contracts";
import { parseCoreAiContribution } from "@rental-os/core-contracts/ai";
import { isDeepStrictEqual } from "node:util";
import { TicketsCollaborationEntriesSchema, type TicketsCollaborationEntry } from "./src/tickets-collaboration-metadata";

export function ticketsCollaborationEntries(manifest: CoreManifest, selected: Record<string, unknown> | undefined) {
  if (manifest.entries.ai !== "dist-ai/index.mjs" || typeof selected?.createTicketsAiContribution !== "function"
    || !selected.TICKETS_READ_TOOLS || typeof selected.TICKETS_READ_TOOLS !== "object") return [];
  const ai = parseCoreAiContribution(manifest, selected.createTicketsAiContribution(manifest));
  const tools = selected.TICKETS_READ_TOOLS as Record<string, { id: string; version: string; presetId: string;
    tool: { code: string; version: string } } | undefined>;
  const entries: TicketsCollaborationEntry[] = [];
  for (const template of ai.collaboration?.templates ?? []) {
    // 本客户端只消费这两类单节点核对，不把一个工具显示为多人协作运行。
    if (template.nodes.length !== 1 || template.audience !== "operator") continue;
    const [node] = template.nodes;
    if (!node.required || node.dependsOn.length || template.coordinator !== node.id) continue;
    const role = ai.collaboration!.roles.find(value => isDeepStrictEqual(coreAiCollaborationRoleReference(ai, value), node.role));
    if (!role || role.scopeKind !== "tenant" || role.capabilities.length !== 1 || role.preset.coreId !== manifest.id) continue;
    const preset = ai.presets.find(value => value.id === role.preset.presetId && value.version === role.preset.templateVersion);
    if (!preset || preset.modelPolicies.length) continue;
    const original = coreAiCollaborationSkill(ai, { coreId: role.preset.coreId, presetId: role.preset.presetId,
      templateVersion: role.preset.templateVersion }), [capability] = role.capabilities;
    if (!isDeepStrictEqual(original.preset, role.preset) || original.capabilities.length !== 1
      || !isDeepStrictEqual(original.capabilities[0], capability) || capability.effectLevel !== "read") continue;
    const action = (["readTicket", "readReceipt"] as const).find(action => {
      const tool = tools[action];
      return tool && role.preset.presetId === tool.presetId && capability.capability.id === tool.id
        && capability.capability.version === tool.version && capability.tool.code === tool.tool?.code && capability.tool.version === tool.tool?.version;
    });
    if (action) entries.push({ reference: coreAiCollaborationTemplateReference(ai, template), nodeId: node.id,
      role: node.role, preset: role.preset, capability: capability.capability, action });
  }
  return TicketsCollaborationEntriesSchema.parse(entries);
}
