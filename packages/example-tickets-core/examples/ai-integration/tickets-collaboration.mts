/** 样例 Core 自有的只读技能、角色及模板。原工单服务仍裁定对象和本人收据，
 * 只交付结构化状态，不调用模型、不继承 MCP 外发同意，也不触碰开始处理的 C05。 */
import { createHash } from 'node:crypto';
import { coreAiCollaborationSkill, coreAiCollaborationRoleReference, coreOpenApiSchema, type CoreManifest } from '@rental-os/core-contracts';
import { CORE_AI_CONTRIBUTION_VERSION, parseCoreAiContribution, type CoreAiContribution } from '@rental-os/core-contracts/ai';
import type { CorePrincipal } from '@rental-os/core-contracts';
import { TICKETS_CORE_ID, TICKETS_CORE_VERSION, type TicketsService } from '@rental-os/example-tickets-core';
import { aiCollaborationTemplateIdentity, installedAiCollaboration, type AiCollaborationBinding } from '@rental-os/ai-native-server/collaboration-plan';
import { TICKETS_READ_COLLABORATION, createTicketsReadCollaborationContract,
  TICKETS_AI_READ_INPUTS as TICKETS_READ_INPUTS, TICKETS_AI_READ_RESPONSES as TICKETS_READ_RESPONSES,
  type TicketsAiReadAction as TicketsReadAction } from '@rental-os/example-tickets-core/ai-http';
export { TICKETS_AI_READ_INPUTS as TICKETS_READ_INPUTS, TICKETS_AI_READ_RESPONSES as TICKETS_READ_RESPONSES,
  type TicketsAiReadAction as TicketsReadAction } from '@rental-os/example-tickets-core/ai-http';
export interface TicketsAiReadRequests { consume(action: TicketsReadAction, value: unknown, signal?: AbortSignal): Promise<unknown>; }
export const TICKETS_READ_TOOLS = Object.freeze({
  readTicket: { id: 'example-tickets.ticket.read', version: '1.0.0', tool: { code: 'example-tickets.ticket.read', version: '1' }, presetId: 'ticket-check' },
  readReceipt: { id: 'example-tickets.receipt.read', version: '1.0.0', tool: { code: 'example-tickets.receipt.read', version: '1' }, presetId: 'receipt-check' },
});
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 仅由选装入口调用。普通 server/manifest 不加载 AI；旧包缺该正式出口时不能补猜贡献。 */
export function createTicketsAiContribution(manifest: CoreManifest): CoreAiContribution {
  if (manifest.id !== TICKETS_CORE_ID || manifest.version !== TICKETS_CORE_VERSION || manifest.entries.ai !== 'dist-ai/index.mjs')
    throw new Error('工单只读贡献须来自同版完整选装 AI 包');
  const actions = Object.keys(TICKETS_READ_TOOLS) as TicketsReadAction[];
  const base = parseCoreAiContribution(manifest, {
    contractVersion: CORE_AI_CONTRIBUTION_VERSION, coreId: manifest.id, implementationVersion: manifest.version,
    agentDirectory: { version: 1, coreId: manifest.id, assistants: [{ id: 'ticket-reviewer', name: '工单核对',
      description: '核对当前可见工单与本人原操作的结构化状态；不向模型发送工单内容', skills: actions.map(action => TICKETS_READ_TOOLS[action].presetId) }] },
    capabilities: actions.map(action => { const tool = TICKETS_READ_TOOLS[action]; return { id: tool.id, version: tool.version,
      tool: tool.tool, effectLevel: 'read', inputSchema: TICKETS_READ_INPUTS[action], outputSchema: TICKETS_READ_RESPONSES[action],
      permissions: ['example-tickets:ticket:read'], scopeKinds: ['tenant'], resourceTypes: ['ticket'], purposes: ['ticket-verification'],
      projectionPolicy: action === 'readTicket' ? 'current-visible-ticket-state' : 'own-original-receipt-state', preconditions: [], approvalPolicy: 'none' }; }),
    presets: actions.map(action => { const tool = TICKETS_READ_TOOLS[action]; return { id: tool.presetId, version: '1.0.0',
      title: action === 'readTicket' ? '当前工单核对' : '本人原操作核对', description: '按原成员与对象权限读取有限状态，不调用模型或执行工单',
      goal: action === 'readTicket' ? '核对明确指定工单的当前状态与修订' : '只按本人明确提供的原操作号核对历史结果；缺原证据保留未决',
      requiredPages: ['tickets'], permissions: ['example-tickets:ticket:read'], resourceTypes: ['ticket'],
      capabilities: [{ id: tool.id, version: tool.version }], modelPolicies: [], resourceLimits: {}, requiredScopePolicies: [],
      optionalScopePolicies: [], requireApprovalFor: [], configurable: ['capabilities', 'resourceLimits'] }; }),
    checkpoints: [], artifactRenderers: [], proposalTargets: [],
  });
  const roles = actions.map(action => { const tool = TICKETS_READ_TOOLS[action], skill = coreAiCollaborationSkill(base,
    { coreId: manifest.id, presetId: tool.presetId, templateVersion: '1.0.0' });
    return { id: tool.presetId, version: '1.0.0', assistantId: 'ticket-reviewer', preset: skill.preset, audiences: ['operator'] as ['operator'],
      purpose: 'ticket-verification', scopeKind: 'tenant' as const, consumers: [], capabilities: skill.capabilities, accepts: [],
      output: { id: tool.presetId + '-result', version: '1.0.0', digest: digest(coreOpenApiSchema(TICKETS_READ_RESPONSES[action])), schema: TICKETS_READ_RESPONSES[action] } }; });
  // 两种明确输入分别核对，不能从工单 ID 猜本人操作号，也不能把未取得的收据算成成功。
  const templates = roles.map(role => ({ id: role.id, version: '1.0.0', title: role.id === 'ticket-check' ? '当前工单核对' : '本人原操作核对',
    audience: 'operator' as const, purpose: 'ticket-verification', coordinator: 'check', nodes: [{ id: 'check',
      role: coreAiCollaborationRoleReference(base, role), required: true, dependsOn: [] }], maxConcurrent: 1, supplementsPerRole: 0 }));
  const ticketRole = roles.find(role => role.id === TICKETS_READ_TOOLS.readTicket.presetId)!;
  const receiptRole = roles.find(role => role.id === TICKETS_READ_TOOLS.readReceipt.presetId)!;
  // 接收成果改变岗位身份，因此追加兼容版本，不能改写两个单节点模板已固定的岗位摘要。
  const coordinator = { ...ticketRole, version: '1.1.0', accepts: [{ coreId: manifest.id,
    id: receiptRole.output.id, version: receiptRole.output.version, digest: receiptRole.output.digest }] };
  const paired = { id: TICKETS_READ_COLLABORATION.id, version: TICKETS_READ_COLLABORATION.version, title: '工单与本人原操作双角色核对',
    audience: 'operator' as const, purpose: 'ticket-verification', coordinator: TICKETS_READ_COLLABORATION.coordinator,
    nodes: [{ id: TICKETS_READ_COLLABORATION.ticketNode, role: coreAiCollaborationRoleReference(base, coordinator),
      required: true, dependsOn: [TICKETS_READ_COLLABORATION.receiptNode] },
    { id: TICKETS_READ_COLLABORATION.receiptNode, role: coreAiCollaborationRoleReference(base, receiptRole), required: true, dependsOn: [] }],
    maxConcurrent: 1, supplementsPerRole: 0 };
  return parseCoreAiContribution(manifest, { ...base, collaboration: { version: 1, roles: [...roles, coordinator], templates: [...templates, paired] } });
}

/** 只有原目录已绑定的准确双角色模板可生成浏览器合同。场景沿公共 Runtime 的
 * 原算法，不在 Core 或客户端另算摘要。此描述不代替当前分配、同单或创建核验。 */
export function ticketsReadCollaborationContract(binding: AiCollaborationBinding) {
  const selected = installedAiCollaboration(binding), identity = aiCollaborationTemplateIdentity(binding);
  return createTicketsReadCollaborationContract({ reference: selected.reference, sceneCode: identity.id, sceneVersion: String(identity.version),
    roles: { ticket: selected.nodes.find(node => node.id === TICKETS_READ_COLLABORATION.ticketNode)?.reference,
      receipt: selected.nodes.find(node => node.id === TICKETS_READ_COLLABORATION.receiptNode)?.reference } });
}

/** 真实只读执行器供宿主原快通道消费。tenant、主体与服务只来自原 Native，输入不能授予它们。 */
export async function readTicketsCapability(service: Pick<TicketsService, 'get' | 'receipt'>, principal: CorePrincipal,
  action: TicketsReadAction, value: unknown) {
  if (action === 'readTicket') {
    const { ticketId } = TICKETS_READ_INPUTS.readTicket.parse(value), ticket = await service.get(principal, ticketId);
    return TICKETS_READ_RESPONSES.readTicket.parse({ id: ticket.id, state: ticket.state, revision: ticket.revision });
  }
  if (action !== 'readReceipt') throw new Error('未登记工单读取能力');
  const { operationId } = TICKETS_READ_INPUTS.readReceipt.parse(value), observed = await service.receipt(principal, operationId);
  return TICKETS_READ_RESPONSES.readReceipt.parse(observed.status === 'recorded'
    ? { status: 'recorded', operationId: observed.receipt.operationId, historicalSnapshot: true, ticket: {
      id: observed.receipt.ticket.id, state: observed.receipt.ticket.state, revision: observed.receipt.ticket.revision } } : { status: 'unavailable' });
}
