/** 双岗位只读计划来源。原 Task/Run/Plan 仓储拥有持久化与 CAS；本参加者不造租约或计量。 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { AiTaskPreparationDefinition, AiTaskRunnerLease, AiTaskRunnerPlan } from '@rental-os/platform-server/ai-runtime';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import type { createInstalledAiCollaborationWorker } from '@rental-os/ai-native-server/public-tenant-task-authority';
import { readAiCollaborationPolicySnapshot } from '@rental-os/ai-native-server/collaboration-policy';
import { aiTaskRunPlanSchema, type TaskRunPlanAuthority } from '@rental-os/ai-native-server/task-runner-resources';
import type { AiStepRegistrationAuthority, AiStepRegistrationCommand } from '@rental-os/ai-native-server/task-steps';
import type { AiTaskTransactionBoundary } from '@rental-os/ai-native-server/task-transactions';
import { TicketsAiSceneError, TICKETS_AI_TRANSACTION, type TicketsAiAuthority } from './tickets-authority.mjs';
import { TICKETS_READ_TOOLS } from './tickets-collaboration.mjs';
import type { createTicketsReadCollaborationScope } from './tickets-collaboration-scope.mjs';

type Tx = Prisma.TransactionClient;
type Worker = ReturnType<typeof createInstalledAiCollaborationWorker>;
export type TicketsCollaborationWork = Parameters<Parameters<Worker['run']>[1]>[0];
export type TicketsCollaborationScope = ReturnType<typeof createTicketsReadCollaborationScope>;
const denied = () => new TicketsAiSceneError('permission_denied', 'AI_ACCESS_DENIED');
const unavailable = () => new TicketsAiSceneError('original_evidence_unavailable');

export function createTicketsCollaborationPlans(input: { scene: TicketsAiAuthority; work: TicketsCollaborationWork;
  scope: TicketsCollaborationScope; transactions: AiTaskTransactionBoundary<Tx> }) {
  const { scene, work, scope, transactions } = input, db = scene.database;
  const own = async <T,>(native: Tx | undefined, consume: (tx: Tx) => Promise<T>): Promise<T> => native
    ? transactions.withHeldAiTaskTransaction(native, { kind: 'task', taskId: work.claim.taskId }, () => consume(native))
    : transactions.withAiTaskTransactionAuthority(work.transaction, () => db.$transaction(tx =>
      transactions.withAiTaskTransaction(tx, { kind: 'task', taskId: work.claim.taskId }, () => consume(tx)), TICKETS_AI_TRANSACTION));

  async function originalOn(tx: Tx, readOnly = false) {
    const context = await work.actionOn(tx, readOnly ? 'read_step_terminal' : 'transition_task');
    const original = await scope.taskOn(tx, context, work.claim.taskId);
    if (readOnly) await scope.originalReadOn(tx, context, original); else await scope.currentOn(tx, context, original);
    const history = await scope.historyOn(tx, context, work.claim.collaborationId);
    const node = history.plan.nodes.find(node => node.nodeId === work.claim.nodeId);
    const dispatch = history.dispatches.find(dispatch => dispatch.nodeId === work.claim.nodeId);
    if (!node || !dispatch || dispatch.taskId !== work.claim.taskId || dispatch.dispatchKey !== work.claim.dispatchKey
      || dispatch.fence !== BigInt(work.claim.fence) || dispatch.holderId !== work.claim.holderId
      || dispatch.leaseExpiresAt.getTime() !== work.claim.leaseExpiresAt.getTime()) throw denied();
    const kind: 'readTicket' | 'readReceipt' | null = node.role === 'ticket' ? 'readTicket' : node.role === 'receipt' ? 'readReceipt' : null;
    if (!kind || !work.sources) throw denied();
    await work.sources.readHandoffOn(tx);
    const parents = await scope.parentsOn(tx, history, history.plan, node.nodeId);
    const prepared = scope.sources.prepareInput({ scopeId: history.who.scopeId, goalHash: history.row.contentHash,
      basis: history.payload.basis, plan: history.plan, nodeId: node.nodeId, parents });
    if (!prepared.manifest || prepared.input.inputRevision !== dispatch.inputRevision || prepared.input.inputHash !== dispatch.inputHash) throw denied();
    return { context, original, history, node, dispatch, kind, manifest: prepared.manifest };
  }
  const stepFor = (source: Awaited<ReturnType<typeof originalOn>>) => ({
    registrationRef: 'tickets-read:' + source.node.nodeId + ':' + source.dispatch.inputHash,
    operation: 'readonly' as const, toolCode: TICKETS_READ_TOOLS[source.kind].tool.code, toolVersion: TICKETS_READ_TOOLS[source.kind].tool.version });
  const payloadFor = (source: Awaited<ReturnType<typeof originalOn>>) => ({ version: 'example-tickets-collaboration-action-1',
    source: { inputRef: source.original.task.inputRef!, inputRevision: source.original.task.inputRevision, inputHash: source.original.task.inputHash },
    sourceManifest: source.manifest, role: source.node.role });

  async function preparedOn(tx: Tx, taskId: string, runId: string, readOnly = false) {
    if (taskId !== work.claim.taskId) throw denied();
    const source = await originalOn(tx, readOnly), task = source.original.task;
    const run = await tx.aiRun.findFirst({ where: { scopeId: task.scopeId, taskId, id: runId,
      actorKind: 'USER', actorId: task.ownerId, sequence: 1, inputReceiptId: null, resourceOriginRunId: null } });
    if (!run || !task.inputRef || !task.inputHash || !task.inputRevision || task.cancelRequestedAt) throw denied();
    const policy = readAiCollaborationPolicySnapshot(source.history.root);
    if (policy.contractVersion !== 'ai-collaboration-policy-v2') throw unavailable();
    const role = policy.roles[source.node.role];
    if (!role?.enabled) throw denied();
    const r = role.resources, limits = { maxSteps: r.steps, maxCalls: r.calls, maxConcurrent: 1 as const,
      maxTotalMs: r.active_ms, maxStepMs: r.active_ms, maxOutputBytes: r.output_bytes };
    const tool = TICKETS_READ_TOOLS[source.kind], step = stepFor(source);
    const capability = { coreId: scope.contract.descriptor.reference.coreId, id: tool.id, version: tool.version };
    const definition: AiTaskPreparationDefinition = { taskId, runId, steps: [step], limits,
      bindingHash: hash({ version: 'example-tickets-read-plan-1', source: payloadFor(source), policy: source.history.root.policyHash,
        owner: source.original.who.binding }),
      goalPlan: {
        goal: { contractVersion: 'agent-goal-spec-1', rootTaskId: taskId,
          objective: { source: 'original_task_input', kind: 'structured_request' },
          source: { inputRef: task.inputRef, inputRevision: task.inputRevision, inputHash: task.inputHash },
          frozenScope: { tenantId: source.original.who.principal.tenantId, workspaceId: null, coreIds: [capability.coreId],
            objects: [{ coreId: capability.coreId, resourceType: 'ticket', resourceId: source.history.payload.basis.command.ticketId }] },
          budgetCeiling: { resourceOriginRunId: runId, limits, financial: 'original_gateway_single_ledger' },
          deadline: source.original.row.expiresAt.toISOString(),
          autonomyBoundary: { automaticEffectCeiling: 'read', commitApproval: 'original_proposal_required' }, criteriaState: 'defined',
          completionCriteria: [{ id: 'original-read', title: '按原业务读取核对结构化状态', kind: 'scheme_output', capability,
            evidencePolicy: 'original-measured-read' }] },
        graph: { contractVersion: 'agent-plan-graph-1', rootTaskId: taskId, runId, planRevision: 1, parentPlanRevision: null, parentRunId: null,
          reason: { code: 'initial', text: '已装双岗位的原只读派发' },
          nodes: [{ id: 'original-read', kind: 'fact_read', title: '原工单能力读取', dependsOn: [], capability, checkpoints: [],
            effectLevel: 'read', tool: tool.tool, operation: 'readonly', approval: 'none', binding: { runId, registrationRef: step.registrationRef }, disposition: 'planned' }],
          executionNodeIds: ['original-read'] }
      } };
    return { source, definition, policyVersion: 'tickets-read:' + source.original.row.policyRevision,
      expiresAt: source.original.row.expiresAt.toISOString() };
  }
  const definition = (taskId: string, runId: string, native?: Tx) => own(native, async tx => (await preparedOn(tx, taskId, runId)).definition);
  const proof = (plan: AiTaskPreparationDefinition | AiTaskRunnerPlan, lease: AiTaskRunnerLease, native?: Tx) => own(native, async tx => {
    const prepared = await preparedOn(tx, lease.taskId, lease.runId), { bindingHash, ...base } = prepared.definition;
    const actual = 'bindingHash' in plan ? plan : { taskId: plan.taskId, runId: plan.runId, steps: plan.steps, limits: plan.limits, goalPlan: plan.goalPlan };
    if (hash(actual) !== hash('bindingHash' in plan ? prepared.definition : base)) throw denied();
    return { authorityHash: bindingHash, policyVersion: prepared.policyVersion, expiresAt: prepared.expiresAt };
  });
  const authority = { authorize: proof, authorizePreparation: proof } satisfies TaskRunPlanAuthority;

  async function registered(command: AiStepRegistrationCommand, readOnly: boolean, native?: Tx) {
    return own(native, async tx => {
      const prepared = await preparedOn(tx, command.taskId, command.lease.runId, readOnly), source = prepared.source, step = stepFor(source);
      const key = { scopeId: source.original.who.scopeId, taskId: command.taskId, runId: command.lease.runId };
      const saved = await tx.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: key } });
      const action = await tx.aiTaskActionInput.findUnique({ where: { scopeId_taskId_runId_registrationRef: { ...key, registrationRef: step.registrationRef } } });
      if (!saved || !action || hash(saved.payload) !== saved.planHash || saved.authorityHash !== prepared.definition.bindingHash
        || saved.policyVersion !== prepared.policyVersion || command.registrationRef !== step.registrationRef
        || hash(aiTaskRunPlanSchema.parse(saved.payload).steps) !== hash([step]) || hash(action.payload) !== hash(payloadFor(source))
        || action.fingerprint !== hash(action.payload) || action.toolCode !== step.toolCode || action.toolVersion !== step.toolVersion
        || action.policyRevision !== source.original.row.policyRevision || action.expiresAt.getTime() !== source.original.row.expiresAt.getTime()) throw unavailable();
      const after = await originalOn(tx, readOnly);
      if (hash(payloadFor(after)) !== hash(payloadFor(source))) throw denied();
      return { context: after.context, taskId: command.taskId, registrationRef: step.registrationRef, toolCode: step.toolCode,
        toolVersion: step.toolVersion, inputRef: action.id, requestFingerprint: action.fingerprint,
        authorizationKey: hash({ planHash: saved.planHash, source: action.fingerprint }), expiresAt: prepared.expiresAt };
    });
  }
  const registration: Required<AiStepRegistrationAuthority> = {
    async resolve(command, tx) { return { ...await registered(command, false, tx), registrationAllowed: true }; },
    async resolveOriginal(command, tx) { const { expiresAt: _expires, ...value } = await registered(command, true, tx); return { ...value, registrationAllowed: false }; }
  };
  async function publishInput(tx: Tx, scopeId: string, taskId: string, runId: string) {
    const source = await originalOn(tx), step = stepFor(source), payload = payloadFor(source);
    if (taskId !== work.claim.taskId || scopeId !== source.original.who.scopeId) throw denied();
    await tx.aiTaskActionInput.create({ data: { id: randomUUID(), scopeId, taskId, runId, registrationRef: step.registrationRef,
      toolCode: step.toolCode, toolVersion: step.toolVersion, payload, fingerprint: hash(payload),
      policyRevision: source.original.row.policyRevision, expiresAt: source.original.row.expiresAt } });
  }
  return { own, originalOn, definition, authority, registration, publishInput, stepFor, payloadFor };
}
