/** 工单协作的原业务依据。只接受成员明示的工单号和本人操作号，在同一 Native
 * 沿原 get/receipt 复权；只交付有限现状与历史状态，不派发任务或授予模型/写权。 */
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { TicketIdSchema, TicketSchema } from '@rental-os/example-tickets-core';
import { TICKETS_AI_READ_INPUTS, TICKETS_AI_READ_RESPONSES, TicketsReadCollaborationSourceSchema,
  TICKETS_READ_COLLABORATION } from '@rental-os/example-tickets-core/ai-http';
import type { AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { aiTaskAccessFromContext, type TaskGoalEvidenceContext, type TaskGoalEvidenceSource } from '@rental-os/ai-native-server/task-observation';
import { aiCollaborationSourceManifest, pendingAiCollaborationInput, type AiCollaborationSourceParticipant,
  type AiCollaborationSourcePorts, type AiCollaborationSourceManifest } from '@rental-os/ai-native-server/collaboration-persistence';
import { installedAiCollaboration,
  type AiCollaborationBinding, type AiInstalledCollaborationPlan } from '@rental-os/ai-native-server/collaboration-plan';
import type { TicketsTransactionHost } from './tickets-start.mjs';
import { ticketsAiPrincipal, TicketsAiSceneError, type TicketsBoundAuthority } from './tickets-authority.mjs';
import { TICKETS_READ_TOOLS, ticketsReadCollaborationContract } from './tickets-collaboration.mjs';

type Tx = Prisma.TransactionClient;
const keys = TICKETS_AI_READ_INPUTS.readTicket.merge(TICKETS_AI_READ_INPUTS.readReceipt);
const recorded = TICKETS_AI_READ_RESPONSES.readReceipt.options[0];
/** 只存原 Task 的服务端输入；不作为浏览器或模型可提供的授权凭据。 */
export const TicketsCollaborationBasisSchema = z.object({
  version: z.literal('example-tickets-read-pair-1'),
  principal: z.object({ tenantId: TicketIdSchema, subjectId: TicketIdSchema, audience: z.literal('operator') }).strict(),
  command: keys, current: TICKETS_AI_READ_RESPONSES.readTicket, original: recorded,
}).strict().superRefine((value, context) => {
  if (value.current.id !== value.command.ticketId || value.original.ticket.id !== value.command.ticketId
    || value.original.operationId !== value.command.operationId)
    context.addIssue({ code: z.ZodIssueCode.custom, message: '工单与本人原操作必须指向同一对象' });
});
export type TicketsCollaborationBasis = z.infer<typeof TicketsCollaborationBasisSchema>;
const unavailable = () => new TicketsAiSceneError('original_evidence_unavailable');
const changed = () => new TicketsAiSceneError('basis_changed', 'TICKETS_AI_BASIS_CHANGED');
const denied = () => new TicketsAiSceneError('permission_denied', 'AI_ACCESS_DENIED');

/** originalContext 只用来比对原 Task 的当次主体，权限仍由 principalOn 和 Core 核定。
 * 原收据与现状分别投影：历史修订无需等于当前修订，不把历史结果当作当前状态。 */
export function createTicketsCollaborationBasisReader(input: { tickets: TicketsTransactionHost;
  authority: Pick<TicketsBoundAuthority, 'principalOn'>; signal?: AbortSignal; clock?: () => Date }) {
  const clock = input.clock ?? (() => new Date());
  const active = () => { if (input.signal?.aborted) throw unavailable(); };
  const identity = (context: AiExecutionContext) => aiTaskAccessFromContext(context, 'tickets-collaboration-basis', clock()).bindingKey;
  const readOn = async (tx: Tx, originalContext: AiExecutionContext, value: unknown): Promise<TicketsCollaborationBasis> => {
    if (!tx || '$transaction' in tx) throw unavailable();
    active();
    const command = keys.parse(structuredClone(value)), context = await input.authority.principalOn(tx);
    if (identity(context) !== identity(originalContext)) throw denied();
    const principal = ticketsAiPrincipal(context);
    const basis = await input.tickets.withTransaction(tx, async service => {
      const current = TicketSchema.parse(await service.get(principal, command.ticketId));
      const original = await service.receipt(principal, command.operationId);
      if (current.tenantId !== principal.tenantId || current.id !== command.ticketId) throw denied();
      // 缺收据与错配均不交付正文；没有证据不能猜原操作、宣称成功或重做业务。
      if (original.status !== 'recorded') throw unavailable();
      const receipt = original.receipt;
      if (receipt.operationId !== command.operationId || receipt.ticket.id !== current.id
        || receipt.ticket.tenantId !== principal.tenantId) throw changed();
      return TicketsCollaborationBasisSchema.parse({ version: 'example-tickets-read-pair-1', principal, command,
        current: { id: current.id, state: current.state, revision: current.revision },
        original: { status: 'recorded', operationId: receipt.operationId, historicalSnapshot: true,
          ticket: { id: receipt.ticket.id, state: receipt.ticket.state, revision: receipt.ticket.revision } } });
    }, { principal, permission: 'read', readOnly: true });
    if (identity(await input.authority.principalOn(tx)) !== identity(context)) throw denied();
    active();
    return basis;
  };
  return Object.freeze({ readOn,
  async readSourceOn(tx: Tx, originalContext: AiExecutionContext, value: unknown) {
    const source = TicketsReadCollaborationSourceSchema.parse(structuredClone(value));
    const basis = await readOn(tx, originalContext, { ticketId: source.ticketId, operationId: source.originalOperationId });
    if (basis.current.revision !== source.expectedRevision) throw changed();
    return basis;
  },
  /** 仅复核已冻结的原任务来源，不产生新事实或新执行权。原 Task 读口允许停新
   * 后核原对象；现状字段以原修订复核，历史收据则保留自身修订。 */
  async verifyOriginalOn(tx: Tx, originalContext: AiExecutionContext, value: TicketsCollaborationBasis,
    kind: keyof typeof TICKETS_AI_READ_INPUTS) {
    if (!tx || '$transaction' in tx) throw unavailable();
    active();
    const expected = TicketsCollaborationBasisSchema.parse(structuredClone(value)), context = await input.authority.principalOn(tx);
    if (identity(context) !== identity(originalContext)) throw denied();
    const principal = ticketsAiPrincipal(context);
    if (hash(principal) !== hash(expected.principal)) throw denied();
    await input.tickets.withTransaction(tx, async service => {
      // 原服务每次变更都递增修订；同一原修订证明已冻结的有限现状仍有效，
      // 因而无需在原成果核对时借用普通详情的新业务准入。
      await service.assertOriginalTaskRead(principal, expected.command.ticketId, kind === 'readTicket' ? expected.current.revision : undefined);
      const observed = await service.receipt(principal, expected.command.operationId);
      if (observed.status !== 'recorded') throw unavailable();
      const receipt = observed.receipt;
      if (receipt.operationId !== expected.command.operationId || receipt.ticket.id !== expected.command.ticketId
        || receipt.ticket.tenantId !== principal.tenantId) throw changed();
      const projected = recorded.parse({ status: 'recorded', operationId: receipt.operationId, historicalSnapshot: true,
        ticket: { id: receipt.ticket.id, state: receipt.ticket.state, revision: receipt.ticket.revision } });
      if (hash(projected) !== hash(expected.original)) throw changed();
    });
    if (identity(await input.authority.principalOn(tx)) !== identity(context)) throw denied();
    active();
  },
  /** 冻结的原输入只能在当前仍获权、现状与原收据均未变时用于本次派发/成果交付。 */
  async assertOn(tx: Tx, originalContext: AiExecutionContext, value: TicketsCollaborationBasis) {
    const expected = TicketsCollaborationBasisSchema.parse(structuredClone(value));
    const current = await readOn(tx, originalContext, expected.command);
    if (hash(current) !== hash(expected)) throw changed();
  } });
}

type SourceSubject = Parameters<AiCollaborationSourceParticipant['readInputOn']>[1];
type SourceInput = Parameters<AiCollaborationSourceParticipant['readInputOn']>[2];
type BasisReader = ReturnType<typeof createTicketsCollaborationBasisReader>;
type Manifest = AiCollaborationSourceManifest;
type PrepareInput = { scopeId: string; goalHash: string; basis: TicketsCollaborationBasis; plan: AiInstalledCollaborationPlan;
  nodeId: string; parents?: Manifest['parents'] };

/** 原输入和清单由原 Task/派发存储定位。此回调只提供待验材料，不提供权限；
 * Core 每次重新读取业务，两端身份、计划、原成果及计量仍由公共 sources 核定。 */
export interface TicketsCollaborationOriginalSources {
  readOn(tx: Tx, subject: SourceSubject, input?: SourceInput): Promise<{ basis: unknown; manifest: unknown }>;
}

/** 只核原目标声明的岗位成果。公共结果仓储先核原 Artifact 及全部来源，本参加者
 * 再按当次原任务读权核 Core 依据；历史收据既不代替现状，也不证明整次原账结清。 */
export function createTicketsReadCollaborationGoalEvidenceSources(input: { binding: AiCollaborationBinding;
  readBasis(context: TaskGoalEvidenceContext, kind: keyof typeof TICKETS_AI_READ_INPUTS): Promise<TicketsCollaborationBasis>
}): readonly TaskGoalEvidenceSource[] {
  const contract = ticketsReadCollaborationContract(input.binding), selected = installedAiCollaboration(input.binding);
  return (['readTicket', 'readReceipt'] as const).map(kind => {
    const tool = TICKETS_READ_TOOLS[kind], roleId = kind === 'readTicket' ? TICKETS_READ_COLLABORATION.ticketNode : TICKETS_READ_COLLABORATION.receiptNode;
    const role = selected.nodes.find(node => node.id === roleId);
    if (!role || role.capabilities.length !== 1 || role.capabilities[0].id !== tool.id
      || role.capabilities[0].version !== tool.version || role.capabilities[0].effectLevel !== 'read'
      || hash(role.capabilities[0].tool) !== hash(tool.tool)) throw unavailable();
    const selector = { capability: { coreId: contract.descriptor.reference.coreId, id: tool.id, version: tool.version },
      kind: 'scheme_output' as const, evidencePolicy: 'original-measured-read' };
    return { selector, evidenceKind: 'source_revalidated_result' as const, tool: tool.tool, async read(context: TaskGoalEvidenceContext) {
      const { taskId, originalResult: original, criterion, node, step, signal } = context;
      if (signal?.aborted) throw unavailable();
      if (!original || !node || !step || original.taskId !== taskId || context.plans.task.taskId !== taskId
        || context.plans.task.sceneCode !== contract.descriptor.sceneCode || context.plans.task.sceneVersion !== contract.descriptor.sceneVersion
        || criterion.kind !== selector.kind || criterion.evidencePolicy !== selector.evidencePolicy
        || criterion.verificationSource !== undefined || hash(criterion.capability) !== hash(selector.capability)
        || hash(node.tool) !== hash(tool.tool) || step.toolCode !== tool.tool.code || step.toolVersion !== tool.tool.version
        || step.registration.state !== 'observed' || step.registration.status !== 'succeeded' || step.registration.effect !== 'none'
        || step.registration.resultId !== original.resultId || step.registration.stepId !== original.stepId
        || node.binding.runId !== original.runId) throw unavailable();
      const basis = TicketsCollaborationBasisSchema.parse(await input.readBasis(context, kind));
      const projection = kind === 'readTicket' ? basis.current : basis.original;
      if (signal?.aborted) throw unavailable();
      if (hash(projection) !== original.contentHash) throw changed();
      return { criterionId: criterion.id, state: 'verified' as const, evidence: { kind: 'source_revalidated_result' as const,
        nodeId: node.id, runId: original.runId, stepId: original.stepId, resultId: original.resultId, contentHash: original.contentHash,
        observationHash: hash({ template: input.binding.reference, role: role.reference, capability: selector.capability,
          original, projection }) } };
    } };
  });
}

/** 同版双角色来源参加者。公开层继续负责计划依赖、Task/Step/Artifact 与原账；
 * Core 只证明同一工单、本人原号、当前读权及字段投影，不预插根、不执行能力。 */
export function createTicketsReadCollaborationSources(input: { binding: AiCollaborationBinding;
  basis: BasisReader; authority: Pick<TicketsBoundAuthority, 'principalOn'>; originals: TicketsCollaborationOriginalSources }): {
    readonly contract: ReturnType<typeof ticketsReadCollaborationContract>; readonly ports: AiCollaborationSourcePorts;
    prepareInput(args: PrepareInput): { input: { inputRevision: number; inputHash: string }; manifest: Manifest | null };
  } {
  const selected = installedAiCollaboration(input.binding), contract = ticketsReadCollaborationContract(input.binding);
  const kinds = ['readTicket', 'readReceipt'] as const;
  type Kind = typeof kinds[number];
  const slot = { readTicket: TICKETS_READ_COLLABORATION.ticketNode, readReceipt: TICKETS_READ_COLLABORATION.receiptNode };
  const role = (kind: Kind) => {
    const result = selected.nodes.find(node => node.id === slot[kind]);
    if (!result || result.role.capabilities.length !== 1 || result.capabilities.length !== 1) throw unavailable();
    const tool = TICKETS_READ_TOOLS[kind], capability = result.capabilities[0];
    if (capability.id !== tool.id || capability.version !== tool.version || capability.effectLevel !== 'read'
      || capability.tool.code !== tool.tool.code || capability.tool.version !== tool.tool.version
      || result.role.capabilities[0].capability.id !== tool.id || result.role.capabilities[0].capability.version !== tool.version) throw unavailable();
    return result;
  };
  role('readTicket');
  const receiptRole = role('readReceipt');
  if (selected.nodes.length !== 2 || selected.template.audience !== 'operator'
    || selected.template.coordinator !== slot.readTicket || selected.template.purpose !== 'ticket-verification') throw unavailable();
  const kindOf = (subject: Pick<SourceSubject, 'role'>): Kind => {
    const kind = kinds.find(kind => hash(subject.role) === hash(role(kind).reference));
    if (!kind) throw denied();
    return kind;
  };
  const output = (kind: Kind, basis: TicketsCollaborationBasis) => kind === 'readTicket' ? basis.current : basis.original;
  const source = (kind: Kind, value: TicketsCollaborationBasis): Manifest['sources'][number] => {
    const basis = TicketsCollaborationBasisSchema.parse(structuredClone(value)), fields = output(kind, basis);
    return { capabilityDigest: role(kind).role.capabilities[0].digest, object: { coreId: contract.descriptor.reference.coreId,
      tenantId: basis.principal.tenantId, objectType: 'ticket', objectId: basis.command.ticketId,
      revision: String(kind === 'readTicket' ? basis.current.revision : basis.original.ticket.revision) },
      fields: Object.keys(fields).sort(), projectionHash: hash(fields) };
  };
  const subjectOn = async (tx: Tx, subject: SourceSubject, basis: TicketsCollaborationBasis) => {
    const context = await input.authority.principalOn(tx), principal = ticketsAiPrincipal(context);
    if (subject.tenantId !== principal.tenantId || subject.ownerId !== principal.subjectId || subject.audience !== principal.audience
      || subject.purpose !== selected.template.purpose || hash(subject.template) !== hash(input.binding.reference)
      || hash(basis.principal) !== hash(principal)) throw denied();
    return context;
  };
  async function originalOn(tx: Tx, subject: SourceSubject, expected?: SourceInput) {
    const saved = await input.originals.readOn(tx, structuredClone(subject), expected && structuredClone(expected));
    const basis = TicketsCollaborationBasisSchema.parse(structuredClone(saved.basis)), manifest = aiCollaborationSourceManifest.parse(structuredClone(saved.manifest));
    const kind = kindOf(subject), context = await subjectOn(tx, subject, basis);
    if (manifest.nodeId !== subject.nodeId || manifest.collaborationId !== subject.collaborationId
      || manifest.scopeId !== subject.scopeId || manifest.tenantId !== subject.tenantId || manifest.ownerId !== subject.ownerId
      || manifest.audience !== subject.audience || hash(manifest.template) !== hash(subject.template) || hash(manifest.role) !== hash(subject.role)
      || hash(manifest.sources) !== hash([source(kind, basis)]) || manifest.missing.length
      || manifest.parents.length !== (kind === 'readTicket' ? 1 : 0)
      || expected && (manifest.inputRevision !== expected.inputRevision || hash(manifest) !== expected.inputHash)) throw denied();
    // 当前工单变化只撤回依赖现状的成果。原收据保持历史含义，原读权独立于停新。
    await input.basis.verifyOriginalOn(tx, context, basis, kind);
    return { kind, basis, manifest };
  }
  const participants: AiCollaborationSourceParticipant[] = kinds.map(kind => ({
    role: role(kind).reference,
    async readInputOn(tx, subject, expected) {
      if (kindOf(subject) !== kind) throw denied();
      return (await originalOn(tx, subject, expected)).manifest;
    },
    async observeOn(tx, subject, observation) {
      const original = await originalOn(tx, subject);
      if (kindOf(subject) !== kind || hash(observation) !== hash(source(kind, original.basis))) throw denied();
      return { object: structuredClone(observation.object), fields: structuredClone(output(kind, original.basis)) };
    },
    async assertTransferOn(tx, side, request) {
      const { from, to, parent } = request;
      if (from.collaborationId !== to.collaborationId || from.scopeId !== to.scopeId || from.tenantId !== to.tenantId
        || from.ownerId !== to.ownerId || from.audience !== to.audience || from.purpose !== to.purpose
        || hash(from.template) !== hash(to.template) || kindOf(from) !== 'readReceipt' || kindOf(to) !== 'readTicket'
        || side === 'send' && kind !== 'readReceipt' || side === 'receive' && kind !== 'readTicket'
        || parent.mapping !== undefined || parent.nodeId !== from.nodeId || parent.taskId !== from.taskId
        || hash(parent.output) !== hash({ coreId: receiptRole.reference.coreId, id: receiptRole.role.output.id,
          version: receiptRole.role.output.version, digest: receiptRole.role.output.digest })) throw denied();
      const sender = await originalOn(tx, from), receiver = await originalOn(tx, to);
      if (hash(sender.basis) !== hash(receiver.basis)) throw changed();
    },
    async projectOn(tx, subject, result) {
      if (kindOf(subject) !== kind || subject.taskId !== result.taskId) throw denied();
      const saved = await originalOn(tx, subject);
      // 只投影原计量成果；重读用于复权和对照，不用新读取冒充原角色执行。
      const projected = role(kind).role.output.schema.parse(structuredClone(result.payload));
      if (hash(projected) !== hash(output(kind, saved.basis))) throw changed();
      const after = await originalOn(tx, subject);
      if (hash(after) !== hash(saved)) throw changed();
      return projected;
    },
  }));
  return Object.freeze({ contract, ports: Object.freeze({ participants }) satisfies AiCollaborationSourcePorts,
    /** initialPlan.inputs 和后继改稿共用。负责人等原依赖成果，不预造父成果。 */
    prepareInput(args: PrepareInput) {
      const basis = TicketsCollaborationBasisSchema.parse(structuredClone(args.basis)), plan = args.plan;
      const node = plan.nodes.find(node => node.nodeId === args.nodeId);
      if (!node || hash(plan.template) !== hash(input.binding.reference)) throw denied();
      const kind = kindOf({ role: node.reference }), parents = structuredClone(args.parents ?? []);
      if (kind === 'readTicket' && !parents.length) return { input: pendingAiCollaborationInput(plan, node), manifest: null };
      if (parents.length !== (kind === 'readTicket' ? 1 : 0)) throw denied();
      const manifest = aiCollaborationSourceManifest.parse({ version: 'ai-collaboration-sources-v1',
        tenantId: basis.principal.tenantId, scopeId: args.scopeId, ownerId: basis.principal.subjectId, audience: 'operator',
        collaborationId: plan.collaborationId, goalHash: args.goalHash, template: input.binding.reference, role: node.reference,
        nodeId: node.nodeId, planRevision: plan.revision, planHash: hash(plan), inputRevision: plan.revision,
        sources: [source(kind, basis)], parents, missing: [] });
      return { input: { inputRevision: manifest.inputRevision, inputHash: hash(manifest) }, manifest };
    },
  });
}
