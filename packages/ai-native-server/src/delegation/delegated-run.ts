/** A durable wakeup owns one original automation Task/Run. The enqueue
 * transaction records its bounded input only. A worker must re-open the
 * source and the mandate; no session, model call or Core write is queued. */
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { AI_CONTRACT_DRAFT_VERSION, type AiExecutionContext, type AiOperatorAccess } from '@rental-os/platform-contracts/ai-gateway';
import { AI_TASK_DRAFT_VERSION } from '@rental-os/platform-contracts/ai-task';
import { AI_PROPOSAL_DRAFT_VERSION } from '@rental-os/platform-contracts';
import { isValidQuotaSliceDraft, validateAiWakeupTriggerEnvelopeDraft, type AiDelegationMandateDraft as Mandate,
  type AiDelegationQuotaSliceDraft as Quota, type AiWakeupTriggerEnvelopeDraft as Envelope } from '@rental-os/platform-contracts/ai-delegation-mandate';
import type { AiGoalDelegationDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { AiTaskRunnerError, createPersistentAiTaskRunner, withAiTaskHeldPreparationDefinition, type AiTaskRunnerPlan, type AiTaskRunnerLease,
  type AiTaskPreparationDefinition, type AiTaskRunnerOutcome, type AiTaskRunnerStepPort } from '@rental-os/platform-server/ai-runtime';
import { aiTaskRunPlanSchema, type TaskRunPlanAuthority } from '../task-runner-resources';
import { createPublicAiTaskMeasuredRunnerPorts } from '../task-measured-effects';
import { aiStepActionId, createPublicAiTaskSteps, createPublicAiTaskRunnerStepPorts, type AiTaskRunnerRepositoryCommandFactory } from '../task-steps';
import { createPublicAiTaskTransitions, createPublicAiTaskRunnerOutcomePort } from '../task-transitions';
import { aiTaskAccessFromContext, holdDelegatedDecisionOn, type AiTaskRepositoryAuthority,
  type AiTaskRepositoryOperation } from '../runtime/task-persistence.repository';
import { createAiProposalBinding, ProposalPersistenceRepository, type ProposalCatalogue,
  type AiProposalCreateInput } from '../approval-persistence';
import { lockTaskTransition, recordTaskTransition, releaseIdleTaskRun, taskTransitionSelect,
  type TaskTransitionCommand } from '../runtime/task-transition-commit';
import { aiTaskHasUnsettledExecution } from '../runtime/task-unresolved-effects';
import { createPrismaGuiFenceStore } from '../runtime/gui-takeover-fence';
import { isAiStepExecutionContext } from '../execution-context-validation';
import { AiTaskRepositoryError } from '../task-errors';
import { isStrictAiTaskTransactionBoundary, type AiTaskTransactionBoundary, type AiTaskTransactionAuthority,
  type AiTaskTransactionReference } from '../task-transactions';
import { aiTaskCreationEvidenceSelect, aiTaskOriginalCreationFingerprint, TaskCreationPersistenceRepository }
  from '../runtime/task-creation-persistence.repository';
import { createAiEventWakeupBridge, matchesDispatch, type EventWakeupBridgeStore,
  type EventWakeupRunDispatcher, type WakeupDedupeRecord } from './event-wakeup-bridge';
import type { DelegationMandateService, DelegationManagementActor } from './delegation-mandate.service';

type Tx = Prisma.TransactionClient;
type Automation = Extract<AiExecutionContext, { audience: 'automation' }>;
type Period = { start: string; end: string };
type Receipt = Pick<WakeupDedupeRecord, 'tenantId' | 'mandateId' | 'eventKey' | 'wakeupId' | 'dispatchKey'>;
export interface DelegatedRunPorts {
  db: PrismaClient;
  transactions: AiTaskTransactionBoundary<Tx>;
  store: EventWakeupBridgeStore<Tx>;
  mandates: DelegationMandateService<Tx>;
  scene: { code: string; version: string };
  clock(): Date;
  /** Reopen the original event, enterprise opt-in, represented scope, member,
   * object version and field projection on this Native. No cached HTTP state. */
  authorizeIn(tx: Tx, request: Readonly<{ mandate: Mandate; eventKey: string; occurredAt: string }>): Promise<null | {
    independent: true; envelope: Envelope; sourceHash: string; access: AiOperatorAccess;
    workspaceId: string | null; expiresAt: string;
  }>;
  /** Current original-run visibility, separately from mandate management. */
  canReadRunIn(tx: Tx, request: Readonly<{ actor: DelegationManagementActor; record: Receipt;
    taskId: string; runId: string }>): Promise<boolean>;
}

const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const inputCode = 'delegation.wakeup';
const sourceId = (id: string) => 'delegation-source:' + id;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const inside = (at: number, period: Period) => at >= Date.parse(period.start) && at < Date.parse(period.end);
const locator = (m: Mandate, record: Receipt): AiGoalDelegationDraft => ({ mandateId: m.mandateId,
  mandateRevision: m.revision, policyRevision: m.policy!.revision, policyHash: m.policy!.sourceHash,
  wakeupId: record.wakeupId, dispatchKey: record.dispatchKey });

function originalInput(m: Mandate, record: Receipt, envelope: Envelope, sourceHash: string, limit: Quota, period: Period) {
  return { version: 'delegated-run-1', delegation: locator(m, record), mandateHash: hash(m),
    eventKey: record.eventKey, occurredAt: envelope.occurredAt, eventHash: hash(envelope), sourceHash, limit, period };
}

async function liveOn(ports: DelegatedRunPorts, tx: Tx, mandate: Mandate, record: Receipt, occurredAt: string) {
  if (mandate.autonomyBoundary === 'read' || !mandate.policy || !mandate.target?.revision
    || mandate.revision > 2147483647 || mandate.tenantId !== record.tenantId || mandate.mandateId !== record.mandateId)
    throw denied();
  const granted = structuredClone(await ports.authorizeIn(tx, structuredClone({ mandate, eventKey: record.eventKey, occurredAt })));
  const { target, scope } = mandate;
  if (granted?.independent !== true || !digest.safeParse(granted.sourceHash).success || !when.safeParse(granted.expiresAt).success
    || !validateAiWakeupTriggerEnvelopeDraft(granted.envelope) || granted.envelope.eventKey !== record.eventKey
    || granted.envelope.tenantId !== mandate.tenantId || occurredAt !== granted.envelope.occurredAt
    || !mandate.triggerAllowlist.some(rule => same(rule, granted.envelope.trigger))
    || (scope.kind === 'tenant' ? !!target.container : target.container?.type !== scope.containerType
      || target.container.id !== scope.containerId || scope.coreId !== target.coreId)
    || granted.workspaceId === undefined) throw denied();
  const gate = await ports.mandates.authorizeOriginalDispatchIn(tx, mandate);
  const at = ports.clock();
  if (!gate || !inside(at.getTime(), gate.budgetPeriod) || !(at.getTime() < Date.parse(granted.expiresAt))
    || !(Date.parse(occurredAt) >= Math.max(Date.parse(mandate.validFrom), Date.parse(mandate.updatedAt))
      && Date.parse(occurredAt) <= at.getTime())) throw denied();
  const context: Automation = { contractVersion: AI_CONTRACT_DRAFT_VERSION, audience: 'automation',
    authorizedAt: at.toISOString(), requestId: record.wakeupId, actor: { kind: 'automation', subjectId: mandate.principal.userId,
      policyId: mandate.mandateId, policyRevision: mandate.revision, expiresAt: new Date(mandate.expiresAt).toISOString() },
    scope: granted.workspaceId === null ? { kind: 'tenant', tenantId: mandate.tenantId }
      : { kind: 'workspace', tenantId: mandate.tenantId, workspaceId: granted.workspaceId }, access: granted.access };
  if (!isAiStepExecutionContext(context)) throw denied();
  return { context, gate, sourceHash: granted.sourceHash, envelope: granted.envelope, expiresAt: granted.expiresAt };
}

async function enqueue(ports: DelegatedRunPorts, tx: Tx, value: Parameters<EventWakeupRunDispatcher<Tx>['dispatchWakeupRunIn']>[1]) {
  const { mandate, wakeupLimit, budgetPeriod, dispatchKey, wakeupId, envelope, eventKeys } = structuredClone(value);
  const { transactions, db, clock, scene } = ports;
  const { tenantId, eventKey, occurredAt } = envelope;
  const record = { tenantId, mandateId: mandate.mandateId, eventKey, occurredAt, dispatchKey, wakeupId, status: 'dispatched' as const };
  if ('$transaction' in tx || eventKeys.length !== 1 || eventKeys[0] !== eventKey || !budgetPeriod
    || !isValidQuotaSliceDraft(wakeupLimit) || !matchesDispatch(record, mandate.tenantId, mandate.mandateId, eventKey)) throw denied();
  const current = async () => {
    const live = await liveOn(ports, tx, mandate, record, occurredAt);
    if (!same(envelope, live.envelope) || !same(live.gate.wakeupLimit, wakeupLimit)
      || !same(live.gate.budgetPeriod, budgetPeriod)) throw denied();
    return live;
  };
  const initial = await current();
  const payload = originalInput(mandate, record, envelope, initial.sourceHash, wakeupLimit, budgetPeriod);
  const inputHash = hash(payload);
  const reference = { kind: 'creation' as const, inputRef: wakeupId, sceneCode: scene.code };
  const revalidate = async () => {
    const live = await current();
    if (live.sourceHash !== initial.sourceHash || !same(live.context.access, initial.context.access)
      || !same(live.context.scope, initial.context.scope)) throw denied();
  };
  const creator = new TaskCreationPersistenceRepository(db, {
    async resolve(code, ref, native) {
      if (native !== tx || ref !== wakeupId || code !== scene.code) throw denied();
      // Same held grant from entry through the final revalidation on this
      // Native. Do not repeat the entire policy/ledger scan per Task column.
      return { context: initial.context, creationAllowed: true, sceneCode: code, sceneVersion: scene.version,
        inputRef: wakeupId, inputRevision: mandate.revision, inputHash };
    },
    async registerActions(native, { taskId, runId, scopeId, inputRef }) {
      if (native !== tx || inputRef !== wakeupId) throw denied();
      // Keep the initial per-event ceiling with its source, not a new ledger.
      // This reserved input never appears in the Runner's executable slice.
      await tx.aiTaskActionInput.create({ data: { scopeId, taskId, runId, id: randomUUID(),
        registrationRef: sourceId(inputRef), toolCode: inputCode, toolVersion: '1', policyRevision: mandate.revision,
        expiresAt: new Date(mandate.expiresAt), fingerprint: inputHash, payload: JSON.parse(JSON.stringify(payload)) } });
    }
  }, clock, randomUUID, transactions, undefined, true);
  const created = await transactions.withAiTaskTransactionAuthority({ binding: inputHash,
    async begin(native, ref) {
      if (native !== tx || !same(ref, reference)) throw denied();
      return { async verifyReference(next) { if (!same(next, reference)) throw denied(); },
        revalidate };
    }
  }, () => creator.create({ sceneCode: scene.code, inputRef: wakeupId, creationKey: dispatchKey }, tx));
  if (created.replayed || created.status !== 'queued') throw new AiTaskRepositoryError('AI_REVISION_CONFLICT');
  return { status: 'dispatched' as const, taskId: created.taskId, runId: created.runId };
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const when = z.string().datetime({ offset: true });
const original = z.object({ version: z.literal('delegated-run-1'),
  delegation: z.object({ mandateId: z.string(), mandateRevision: z.number().int().positive(), policyRevision: z.number().int().nonnegative(),
    policyHash: digest, wakeupId: z.string(), dispatchKey: z.string() }).strict(), mandateHash: digest,
  eventKey: z.string(), occurredAt: when, eventHash: digest, sourceHash: digest,
  limit: z.custom<Quota>(isValidQuotaSliceDraft), period: z.object({ start: when, end: when }).strict() }).strict();

async function originalOn(tx: Tx, scene: DelegatedRunPorts['scene'], mandate: Mandate, record: WakeupDedupeRecord) {
  const { tenantId, mandateId } = mandate;
  if (!matchesDispatch(record, tenantId, mandateId, record.eventKey) || record.batchId !== undefined
    || record.status !== 'dispatched' && record.status !== 'unknown') throw denied();
  const rows = await tx.aiTask.findMany({ where: { ownerKind: 'AUTOMATION', audience: 'AUTOMATION', archivedAt: null,
    ownerId: mandate.principal.userId, policyId: mandateId, scope: { is: { tenantId } }, creationKey: record.dispatchKey }, take: 2,
    select: { ...aiTaskCreationEvidenceSelect, id: true, revision: true, contractVersion: true, status: true,
      archivedAt: true, cancelRequestedAt: true, traceId: true } });
  if (!rows.length) return null;
  const task = rows[0], scopeId = task.scopeId, taskId = task.id;
  if (rows.length !== 1 || task.contractVersion !== AI_TASK_DRAFT_VERSION || task.archivedAt !== null
    || task.sceneCode !== scene.code || task.sceneVersion !== scene.version || task.scope?.tenantId !== tenantId
    || task.ownerKind !== 'AUTOMATION' || task.audience !== 'AUTOMATION' || task.ownerId !== mandate.principal.userId
    || task.creationKey !== record.dispatchKey || task.inputRef !== record.wakeupId || task.traceId !== record.wakeupId
    || task.policyId !== mandateId || !task.policyRevision || task.policyRevision > mandate.revision
    || task.policyExpiresAt?.getTime() !== Date.parse(mandate.expiresAt) || task.inputRevision !== task.policyRevision
    || !task.inputHash || aiTaskOriginalCreationFingerprint(task) !== task.creationFingerprint) throw denied();
  const run = await tx.aiRun.findFirst({ where: { scopeId, taskId, sequence: 1 }, select: { id: true, scopeId: true,
    taskId: true, sequence: true, actorKind: true, actorId: true, status: true, revision: true, leaseOwnerId: true,
    leaseExpiresAt: true, fencingToken: true, inputReceiptId: true, resourceOriginRunId: true } });
  if (!run || run.taskId !== taskId || run.scopeId !== scopeId || run.sequence !== 1 || run.inputReceiptId || run.resourceOriginRunId
    || run.actorKind !== 'AUTOMATION' || run.actorId !== task.ownerId) throw denied();
  const registrationRef = sourceId(record.wakeupId);
  const row = await tx.aiTaskActionInput.findUnique({ where: { scopeId_taskId_runId_registrationRef: {
    scopeId, taskId, runId: run.id, registrationRef } } });
  const parsed = original.safeParse(row?.payload);
  if (!row || row.scopeId !== scopeId || row.taskId !== taskId || row.runId !== run.id || row.registrationRef !== registrationRef
    || row.toolCode !== inputCode || row.toolVersion !== '1' || row.expiresAt.getTime() !== task.policyExpiresAt.getTime()
    || row.policyRevision !== task.policyRevision || row.fingerprint !== task.inputHash || !parsed.success
    || hash(parsed.data) !== task.inputHash || parsed.data.eventKey !== record.eventKey || parsed.data.occurredAt !== record.occurredAt
    || parsed.data.delegation.mandateId !== mandateId || parsed.data.delegation.mandateRevision !== task.policyRevision
    || parsed.data.delegation.wakeupId !== record.wakeupId || parsed.data.delegation.dispatchKey !== record.dispatchKey) throw denied();
  return { task, run, source: parsed.data };
}

type Measured = Parameters<typeof createPublicAiTaskMeasuredRunnerPorts>[0];
type Key = Pick<Receipt, 'tenantId' | 'mandateId' | 'eventKey'>;
type Bound = NonNullable<Awaited<ReturnType<typeof originalOn>>>;
/** Only original references and ceilings. Not a principal or a dispatch grant. */
export type DelegatedRunSource = Readonly<Bound['source'] & {
  taskId: string; scopeId: string; runId: string; inputHash: string; tenantId: string;
  workspaceId: string | null; mandate: Mandate;
}>;
type Evidence = NonNullable<Awaited<ReturnType<NonNullable<TaskRunPlanAuthority['authorizeGoalPlan']>>>>;
export interface DelegatedWorkerPorts {
  leaseMs: number;
  /** The installed Core supplies immutable review snapshots, never a decision.
   * Use the registered Step ID for proposalId. Reopen the same review on resume. */
  approvals?: {
    catalogue: ProposalCatalogue;
    reviewIn(tx: Tx, source: DelegatedRunSource, step: Readonly<{ stepId: string; actionId: string; inputRef: string;
      registrationRef: string; requestFingerprint: string; toolCode: string; toolVersion: string }>): Promise<AiProposalCreateInput['payload']>;
    /** Current, independent member relationship and right to approve this action. */
    approverIn(tx: Tx, source: DelegatedRunSource, original: Readonly<{ approvalId: string; proposalId: string;
      actionId: string; actorId: string; payloadHash: string }>): Promise<AiExecutionContext | null>;
  };
  /** Select the registered, bounded template. No model or tool execution. */
  defineIn(tx: Tx, source: DelegatedRunSource): Promise<Omit<AiTaskRunnerPlan, 'taskRevision'>>;
  /** Reopen the installed catalogue and check the original checkpoints. */
  authorizePlanIn(tx: Tx, source: DelegatedRunSource, plan: Readonly<AiTaskPreparationDefinition>): Promise<Evidence>;
  /** Registered server adapters only. Gateway registration and Core inputs
   * must join the original Task transaction; never enqueue a second call. */
  bind(source: DelegatedRunSource, authority: {
    actions: AiTaskRepositoryAuthority; actionOn(tx: Tx, taskId: string, operation: AiTaskRepositoryOperation): Promise<Automation>;
    planAuthority: Measured['planAuthority'];
  }): Pick<Measured, 'tools' | 'invocations' | 'toolCatalog' | 'dispatchEvidence' | 'capabilities' | 'commits'> &
    Pick<Parameters<typeof createPublicAiTaskSteps>[0], 'registration' | 'transition' | 'admitsTool'> & {
      publishInputsIn(tx: Tx, plan: Readonly<AiTaskRunnerPlan>): Promise<void>;
      commands: AiTaskRunnerRepositoryCommandFactory;
    };
}

async function observeOn(ports: DelegatedRunPorts, tx: Tx, key: Key, expected?: Mandate, settlingRejection = false) {
  if (!tx || '$transaction' in tx) throw denied();
  const { tenantId, mandateId, eventKey } = key;
  const record = await ports.store.findWakeupByEventKeyIn(tx, tenantId, mandateId, eventKey);
  if (!record || record.status !== 'dispatched' || !record.occurredAt || !matchesDispatch(record, tenantId, mandateId, eventKey)) throw denied();
  if (!expected) {
    const gate = await ports.mandates.authorizeMandateDispatchIn(tx, { tenantId, mandateId });
    if (!gate.allowed) throw denied();
    expected = gate.mandate;
  }
  const live = await liveOn(ports, tx, expected, record, record.occurredAt);
  const bound = await originalOn(tx, ports.scene, expected, record);
  if (!bound || !same(bound.source, originalInput(expected, record, live.envelope, live.sourceHash, bound.source.limit, bound.source.period))
    || !same(bound.source.period, live.gate.budgetPeriod)
    || await ports.store.verifyTriggerIn(tx, structuredClone(expected), structuredClone(live.envelope)) !== 'current') throw denied();
  const { task, run } = bound;
  const control = await createPrismaGuiFenceStore({ db: tx, clock: ports.clock }).get(tenantId, task.id);
  const now = ports.clock();
  const access = aiTaskAccessFromContext(live.context, task.id, now);
  const until = Math.min(Date.parse(live.expiresAt), Date.parse(expected.expiresAt), Date.parse(bound.source.period.end));
  if (control && (control.controlState !== 'active' || control.inFlightUnknownKeys.length > 0)
    || !task.inputHash || task.cancelRequestedAt && !settlingRejection || !inside(now.getTime(), bound.source.period) || !(until > now.getTime())
    || !same({ ...access.scope, id: task.scopeId }, task.scope)) throw denied();
  const source: DelegatedRunSource = { ...bound.source, taskId: task.id, runId: run.id, scopeId: task.scopeId,
    tenantId, inputHash: task.inputHash, workspaceId: task.scope.workspaceId, mandate: expected };
  const binding = hash({ inputHash: source.inputHash, scopeId: source.scopeId, taskId: task.id, runId: run.id,
    access: access.bindingKey, control: control?.fencingToken ?? 1 });
  return { source, binding, until, context: live.context, access, task, run };
}

type Observation = Awaited<ReturnType<typeof observeOn>>;
type Template = Omit<AiTaskRunnerPlan, 'taskRevision'>;
function validateTemplate(plan: Template, source: DelegatedRunSource) {
  const { taskId, runId, tenantId, workspaceId, mandate, delegation, inputHash, limit } = source;
  const { goal, graph } = plan.goalPlan ?? {}, target = mandate.target!;
  const levels = ['read', 'simulate', 'draft', 'commit'];
  const allowed = (cap: { coreId: string; id: string; version: string }) => cap.coreId === target.coreId
    && mandate.allowedCapabilities.some(c => c.id === cap.id && c.version === cap.version);
  if (!goal || !graph || !plan.steps.length || plan.taskId !== taskId || plan.runId !== runId || graph.planRevision !== 1
    || goal.criteriaState !== 'defined' || goal.assignment || !goal.deadline || !same(goal.delegation ?? null, delegation)
    || Date.parse(goal.deadline) > Date.parse(mandate.expiresAt) || goal.budgetCeiling.resourceOriginRunId !== runId
    || goal.source.inputRef !== delegation.wakeupId || goal.source.inputHash !== inputHash || goal.source.inputRevision !== mandate.revision
    || goal.frozenScope.tenantId !== tenantId || goal.frozenScope.workspaceId !== workspaceId
    || !same(goal.frozenScope.coreIds, [target.coreId]) || !same(goal.frozenScope.objects, [
      { coreId: target.coreId, resourceType: target.objectType, resourceId: target.objectId }])
    || levels.indexOf(goal.autonomyBoundary.automaticEffectCeiling) > levels.indexOf(mandate.autonomyBoundary)
    || goal.completionCriteria.some(c => !allowed(c.capability)) || !goal.completionCriteria.length
    || graph.nodes.some(node => !allowed(node.capability) || levels.indexOf(node.effectLevel) > levels.indexOf(mandate.autonomyBoundary)
      || node.binding.registrationRef === sourceId(delegation.wakeupId))
    || plan.limits.maxCalls > limit.maxCalls) throw denied();
}

async function selectOn(tx: Tx, worker: DelegatedWorkerPorts, start: Observation) {
  const { task, run, source } = start, { scopeId, taskId, runId } = source;
  if (!['QUEUED', 'RUNNING', 'WAITING_EXTERNAL', 'WAITING_CONFIRMATION'].includes(task.status) || !['QUEUED', 'RUNNING'].includes(run.status)
    || await tx.aiRun.findFirst({ where: { scopeId, taskId, sequence: { gt: 1 } }, select: { id: true } })) throw denied();
  const where = { scopeId, taskId, runId };
  const saved = await tx.aiTaskRunPlan.findUnique({ where: { scopeId_taskId_runId: where } });
  const restart = run.fencingToken.toFixed(0) !== '0';
  if (saved && (!restart || saved.scopeId !== scopeId || saved.taskId !== taskId || saved.runId !== runId
    || saved.planHash !== hash(saved.payload)) || !restart && task.status !== 'QUEUED') throw denied();
  // No template re-selection after publication. A lost effect or charge is
  // observation-only even after a lease expires; PENDING alone proves nothing.
  const recovery = task.status === 'WAITING_EXTERNAL' || restart && Boolean(
    await tx.aiStep.findFirst({ where: { ...where, OR: [{ status: { in: ['RUNNING', 'UNKNOWN'] } },
      { effect: 'POSSIBLE' }] }, select: { id: true } })
    || await tx.aiTaskExecutionCharge.findFirst({ where: { ...where, status: { in: ['RESERVED', 'UNKNOWN'] } }, select: { chargeId: true } })
    || await tx.aiApprovalConsumption.findFirst({ where: { scopeId, taskId, status: { in: ['RESERVED', 'UNKNOWN'] } }, select: { actionId: true } }));
  if (!saved && (recovery || await tx.aiStep.findFirst({ where: { scopeId, taskId }, select: { id: true } })))
    throw new AiTaskRunnerError('AI_RESULT_UNKNOWN');
  const selected = aiTaskRunPlanSchema.parse(saved ? saved.payload : {
    ...structuredClone(await worker.defineIn(tx, structuredClone(source))), taskRevision: task.revision });
  const { taskRevision: _, ...template } = selected;
  validateTemplate(template, source);
  const definition: AiTaskPreparationDefinition = { taskId, runId, steps: template.steps, limits: template.limits,
    bindingHash: hash({ inputHash: source.inputHash, template }) };
  if (saved && !recovery && (saved.policyVersion !== 'delegated-run-1'
    || saved.authorityHash !== hash({ binding: start.binding, definition }))) throw denied();
  if (restart && !saved) {
    const prior = await tx.aiTaskRunPreparation.findFirst({ where, orderBy: { fencingToken: 'desc' } });
    if (prior && (prior.definitionHash !== hash(definition) || !same(prior.definition, definition)
      || !prior.completedAt || prior.prepared || prior.planHash)) throw new AiTaskRunnerError('AI_RESULT_UNKNOWN');
  }
  return { template, definition, recovery, published: !!saved };
}

type Selection = Awaited<ReturnType<typeof selectOn>>;
const serial = { isolationLevel: 'Serializable', maxWait: 2500, timeout: 5000 } as const;

/** Each invocation owns just the generation it is about to claim. A stale
 * callback cannot borrow a successor's lease by resolving the Task again. */
function jobAuthority(ports: DelegatedRunPorts, worker: DelegatedWorkerPorts, start: Observation, key: Key,
  selected: Selection, holderId: string, signal?: AbortSignal) {
  const { db, clock, transactions } = ports, { source } = start;
  const { taskId, runId, scopeId, mandate } = source;
  const { template, definition, recovery } = selected;
  const prior = start.run.fencingToken.toFixed(0), generation = String(BigInt(prior) + 1n);
  const deadline = Date.parse(template.goalPlan!.goal.deadline!);
  const held = new WeakMap<Tx, Observation>();
  let closed = false;
  const check = (state: Observation) => {
    const { run } = state, now = clock().getTime();
    if (closed || state.binding !== start.binding || !(now < Math.min(state.until, start.until))
      || !recovery && !(now < deadline)) throw denied();
    const token = run.fencingToken.toFixed(0);
    if (token === prior && run.revision === start.run.revision && state.task.revision === start.task.revision
      && (!run.leaseOwnerId && !run.leaseExpiresAt || run.leaseOwnerId && run.leaseExpiresAt && run.leaseExpiresAt.getTime() <= now)) return 'prior';
    if (token !== generation) throw denied();
    if (!run.leaseOwnerId && !run.leaseExpiresAt) return 'released';
    if (run.leaseOwnerId !== holderId || !run.leaseExpiresAt || !(run.leaseExpiresAt.getTime() > now)) throw denied();
    return 'held';
  };
  const verify = async (tx: Tx, state: Observation, ref: AiTaskTransactionReference) => {
    const phase = check(state);
    if (ref.kind === 'task' || ref.kind === 'task_control') {
      if (ref.taskId !== taskId || ref.kind === 'task' && (phase === 'released' || recovery || signal?.aborted)
        || ref.kind === 'task_control' && ref.operation === 'claim_recovery_run' && (!recovery || phase !== 'prior')
        || ref.kind === 'task_control' && ref.operation === 'release_run' && phase !== 'held') throw denied();
      return;
    }
    if (phase !== 'held' || ref.kind === 'creation' || recovery || signal?.aborted) throw denied();
    if (ref.kind === 'step') {
      if (!await tx.aiStep.findFirst({ where: { id: ref.stepId, taskId, scopeId, runId }, select: { id: true } })) throw denied();
    } else {
      if (!ref.tenantSubject || ref.tenantSubject.tenantId !== source.tenantId || ref.tenantSubject.actorId !== mandate.principal.userId
        || !await tx.aiGatewayInvocation.findFirst({ where: { taskId, scopeId, runId, callId: ref.callId,
          actorId: mandate.principal.userId, leaseOwnerId: holderId, fencingToken: generation }, select: { id: true } })) throw denied();
    }
  };
  const transaction: AiTaskTransactionAuthority<Tx> = {
    binding: hash({ binding: start.binding, holderId, generation }),
    async begin(tx, ref) {
      if (closed) throw denied();
      const state = await observeOn(ports, tx, key, mandate);
      await verify(tx, state, ref);
      held.set(tx, state);
      return { verifyReference: next => verify(tx, state, next),
        async revalidate() { check(await observeOn(ports, tx, key, mandate)); }, close() { held.delete(tx); } };
    }
  };
  const observe = async <T>(tx: Tx | undefined, work: (native: Tx, state: Observation) => Promise<T>) => {
    if (closed) throw denied();
    const on = (native: Tx) => transactions.withAiTaskTransaction(native, { kind: 'task_control', taskId }, async () => {
      const state = held.get(native);
      if (!state) throw denied();
      check(state);
      return work(native, state);
    });
    return tx ? on(tx) : db.$transaction(on, serial);
  };
  const action = (id: string, operation: AiTaskRepositoryOperation, tx?: Tx) => observe(tx, async (_, state) => {
    const phase = check(state);
    if (id !== taskId || !['read_metadata', 'claim_run', 'claim_recovery_run', 'release_run', 'read_step_terminal', 'transition_task'].includes(operation)
      || operation === 'claim_run' && (recovery || phase === 'released' || signal?.aborted)
      || operation === 'claim_recovery_run' && (!recovery || phase === 'released')
      || operation === 'release_run' && phase === 'prior'
      || operation === 'transition_task' && (phase !== 'held' || recovery || signal?.aborted)) throw denied();
    return structuredClone(state.context);
  });
  const actionOn = (tx: Tx, id: string, op: AiTaskRepositoryOperation) => action(id, op, tx);
  const actions = { resolve: (id: string, op: AiTaskRepositoryOperation) => action(id, op),
    readMetadataInTransaction: (id: string, tx: Tx) => action(id, 'read_metadata', tx) };
  const requireLease = (lease: Pick<AiTaskRunnerLease, 'taskId' | 'runId' | 'holderId' | 'fencingToken'>) => {
    if (!lease || lease.taskId !== taskId || lease.runId !== runId || lease.holderId !== holderId
      || lease.fencingToken !== generation) throw denied();
  };
  const scopes: Measured['scopes'] = {
    resolve(id, lease, operation, tx) {
      requireLease(lease);
      return observe(tx, async (_, state) => {
        const phase = check(state);
        if (id !== taskId || phase === 'prior' || phase === 'released' && operation !== 'settle_released_run'
          || operation === 'write' && (recovery || signal?.aborted) || operation === 'recovery_time' && !recovery) throw denied();
        return { taskWhere: structuredClone(state.access.where), scopeId, bindingKey: start.binding };
      });
    }
  };
  const evidence = (lease: AiTaskRunnerLease, tx?: Tx) => observe(tx, async (native, state) => {
    requireLease(lease);
    if (recovery || signal?.aborted || check(state) !== 'held') throw denied();
    const facts = structuredClone(await worker.authorizePlanIn(native, structuredClone(source),
      structuredClone({ ...definition, goalPlan: template.goalPlan })));
    if (!facts?.catalogue || signal?.aborted || check(state) !== 'held') throw denied();
    return { facts, proof: { authorityHash: hash({ binding: start.binding, definition }), policyVersion: 'delegated-run-1',
      expiresAt: new Date(Math.min(deadline, state.until, start.until)).toISOString() } };
  });
  const match = ({ taskRevision: _, ...plan }: Readonly<AiTaskRunnerPlan>) => {
    if (!same(plan, template)) throw denied();
  };
  const planAuthority: Measured['planAuthority'] = {
    async authorizePreparation(plan, lease, tx) {
      if (!same(plan, definition)) throw denied();
      return (await evidence(lease, tx)).proof;
    },
    async authorizeGoalPlan(plan, lease, tx) { match(plan); return (await evidence(lease, tx)).facts; },
    async authorize(plan, lease, tx) { match(plan); return (await evidence(lease, tx)).proof; }
  };
  const execution: Measured['execution'] = { authorize: (id, tx) => action(id, 'transition_task', tx) };
  return { transaction, actions, actionOn, execution, scopes, planAuthority, close() { closed = true; } };
}

type ApprovalPorts = NonNullable<DelegatedWorkerPorts['approvals']>;

/** Bind a single current C05 review to its original unstarted Step. A wait
 * records no consumption. Only the original commit channel consumes approval. */
async function reviewOn(tx: Tx, ports: DelegatedRunPorts, approvals: ApprovalPorts, state: Observation, selected: Selection,
  stepId: string, publish: boolean) {
  const { scopeId, taskId, runId, mandate } = state.source;
  const key = { scopeId, taskId, runId }, target = mandate.target!;
  const { goal, graph } = selected.template.goalPlan!;
  const step = await tx.aiStep.findFirst({ where: { ...key, id: stepId } });
  const index = (step?.sequence ?? 0) - 1;
  const node = graph.nodes.find(n => n.id === graph.executionNodeIds[index]);
  if (!step?.inputRef || step.revision !== 1 || step.status !== 'PENDING' || step.effect !== 'NONE'
    || step.resultRef !== null || step.errorCode !== null || !node || node.kind !== 'core_commit'
    || node.approval !== 'original_proposal_required' || node.tool.code !== step.toolCode || node.tool.version !== step.toolVersion
    || step.actionId !== aiStepActionId(state.access.scope, taskId, node.binding.registrationRef)
    || await tx.aiTaskExecutionCharge.findFirst({ where: { ...key, stepId } })
    || await tx.aiTaskExecutionPhaseStart.findFirst({ where: { ...key, stepId } })
    || await tx.aiGatewayInvocation.findFirst({ where: { ...key, stepId } })
    || await tx.aiTaskResultArtifact.findFirst({ where: { ...key, stepId } })
    || await tx.aiApprovalConsumption.findFirst({ where: { scopeId, taskId, actionId: step.actionId } })) throw denied();
  const { actionId, requestFingerprint, inputRef, toolCode, toolVersion } = step;
  const binding = createAiProposalBinding(approvals.catalogue);
  const payload = structuredClone(await approvals.reviewIn(tx, structuredClone(state.source), { stepId, actionId,
    registrationRef: node.binding.registrationRef, inputRef, requestFingerprint, toolCode, toolVersion }));
  const payloadHash = binding.fingerprintAiProposalDraft(payload), [action] = payload.actions;
  const expires = Date.parse(payload.expiresAt);
  if (payload.proposalId !== stepId || payload.taskId !== taskId || !same(payload.scope, state.context.scope)
    || !['operator', 'staff'].includes(payload.audience) || payload.atomicity !== 'single_action'
    || action.actionId !== actionId || action.toolCode !== toolCode || action.toolVersion !== toolVersion
    || action.target.resourceType !== target.objectType || action.target.resourceId !== target.objectId
    || action.target.version !== target.revision || !(expires <= Date.parse(goal.deadline!))) throw denied();
  const proposal = { scopeId, taskId, proposalId: stepId };
  const original = await tx.aiProposal.findFirst({ where: { scopeId, taskId, id: stepId } });
  if (!original) {
    if (!publish || !(ports.clock().getTime() < expires)) throw denied();
    await new ProposalPersistenceRepository(ports.db, binding, ports.transactions).createPending({ scopeId, taskId,
      payload, actions: [{ actionId, requestFingerprint }] }, tx);
    return { status: 'waiting', expires } as const;
  }
  const version = await tx.aiProposalVersion.findFirst({ where: { ...proposal, revision: payload.revision } });
  const [link, extra] = await tx.aiProposalAction.findMany({ where: { scopeId, taskId, actionId }, take: 2 });
  const [decision, other] = await tx.aiApproval.findMany({ where: proposal, take: 2 });
  if (!version || version.payloadHash !== payloadHash || version.expiresAt.getTime() !== expires || !same(version.payload, payload)
    || !link || extra || link.proposalId !== stepId || link.proposalRevision !== payload.revision || link.sequence !== 1
    || link.requestFingerprint !== requestFingerprint || other) throw denied();
  if (!decision) {
    if (publish || original.status !== 'PENDING_CONFIRMATION' || original.currentRevision !== null
      || !(ports.clock().getTime() < expires)) throw denied();
    return { status: 'waiting', expires } as const;
  }
  const { actorId, issuedAt } = decision;
  if (original.currentRevision !== payload.revision || decision.proposalRevision !== payload.revision
    || decision.actorKind !== 'USER' || decision.audience !== payload.audience.toUpperCase() || decision.payloadHash !== payloadHash
    || decision.expiresAt.getTime() !== expires || !(issuedAt <= ports.clock() && issuedAt.getTime() < expires)) throw denied();
  if (original.status === 'CANCELLED' && decision.decision === 'REJECTED' && !publish)
    return { status: 'rejected', expires } as const;
  const member = await approvals.approverIn(tx, structuredClone(state.source), { approvalId: decision.id,
    proposalId: stepId, actionId, actorId, payloadHash });
  if (original.status !== 'CONFIRMED' || decision.decision !== 'APPROVED' || !member || !isAiStepExecutionContext(member)
    || !binding.checkAiApprovalBindingDraft({ payload, payloadHash, status: 'confirmed' }, {
      contractVersion: AI_PROPOSAL_DRAFT_VERSION, approvalId: decision.id, proposalId: stepId, proposalRevision: payload.revision,
      payloadHash, audience: payload.audience, scope: payload.scope, actor: { kind: 'user', userId: actorId }, decision: 'approved',
      issuedAt: issuedAt.toISOString(), expiresAt: decision.expiresAt.toISOString()
    }, member, actionId, ports.clock().toISOString()).valid) throw denied();
  return { status: 'approved', expires } as const;
}

async function transitionReviewOn(tx: Tx, state: Observation, stepId: string, command: TaskTransitionCommand,
  recheck: () => Promise<Observation['access']>) {
  const { scopeId, runId } = state.source;
  const task = await tx.aiTask.findFirst({ where: { ...state.access.where, scopeId }, select: taskTransitionSelect });
  const from = command.to === 'waiting_confirmation' ? 'RUNNING' : command.to === 'cancelled' ? 'CANCEL_REQUESTED' : 'WAITING_CONFIRMATION';
  if (!task || task.status !== from || !!task.cancelRequestedAt !== (from === 'CANCEL_REQUESTED')) throw denied();
  const rows = await lockTaskTransition(tx, state.access, task, command, () => {});
  const pending = rows.at(-1);
  if (pending?.id !== stepId || pending.status !== 'PENDING' || pending.revision !== 1 || pending.effect !== 'NONE'
    || rows.some((row, i) => row.runId !== runId || row.sequence !== i + 1 || i + 1 < rows.length && row.status !== 'SUCCEEDED')) throw denied();
  return recordTaskTransition(tx, state.access, task, rows, command, command.to === 'cancelled', recheck);
}

function pendingReview(ports: DelegatedRunPorts, approvals: ApprovalPorts, start: Observation,
  selected: Selection, authority: ReturnType<typeof jobAuthority>): NonNullable<AiTaskRunnerStepPort['pausePending']> {
  const { taskId, runId } = start.source;
  return async ({ plan, registered }, lease) => {
    const { graph } = selected.template.goalPlan!;
    const node = graph.nodes.find(n => n.binding.registrationRef === plan.registrationRef);
    if (!node || node.id !== graph.executionNodeIds[registered.sequence - 1]) throw denied();
    if (node.approval !== 'original_proposal_required') return null;
    const { stepId, taskRevision } = registered;
    if (lease.taskId !== taskId || lease.runId !== runId || registered.runId !== runId || registered.stepRevision !== 1) throw denied();
    let prepared = false;
    try {
      return await ports.db.$transaction(tx => ports.transactions.withAiTaskTransaction(tx, { kind: 'task', taskId }, async () => {
        const access = async () => aiTaskAccessFromContext(await authority.actionOn(tx, taskId, 'transition_task'), taskId, ports.clock());
        const choice = await reviewOn(tx, ports, approvals, start, selected, stepId, true);
        if (choice.status === 'approved') return null;
        if (choice.status !== 'waiting') throw denied();
        const result = await transitionReviewOn(tx, start, stepId, { to: 'waiting_confirmation', reason: 'confirmation_required',
          taskId, expectedRevision: taskRevision, lease }, access);
        if (!result.runRevision || !(ports.clock().getTime() < choice.expires)) throw denied();
        prepared = true;
        return { lease: { ...lease, revision: result.runRevision }, taskRevision: result.event.taskRevision };
      }), serial);
    } catch (error) {
      if (prepared) throw new AiTaskRunnerError('AI_RESULT_UNKNOWN', 'approval wait requires original decision read');
      throw error;
    }
  };
}

/** Only settle the original wait here. A successful decision does not grant
 * work: the Runner must compete again and the commit channel repeats C05. */
async function decisionOn(tx: Tx, ports: DelegatedRunPorts, approvals: ApprovalPorts, key: Key,
  start: Observation, selected: Selection, signal?: AbortSignal) {
  const { scopeId, taskId, runId, tenantId, workspaceId, mandate } = start.source;
  const { task, run } = start;
  if (!selected.published || selected.recovery || run.status !== 'RUNNING' || run.leaseOwnerId || run.leaseExpiresAt
    || await aiTaskHasUnsettledExecution(tx, scopeId, taskId, { tenantId, workspaceId,
      ...(workspaceId === null ? { kind: 'TENANT' as const } : {}) })) throw denied();
  const [pending, extra] = await tx.aiStep.findMany({ where: { scopeId, taskId, runId, status: 'PENDING' }, take: 2 });
  if (!pending || extra) throw denied();
  const decision = await reviewOn(tx, ports, approvals, start, selected, pending.id, false);
  const completedSteps = pending.sequence - 1;
  if (decision.status === 'waiting') return { status: 'paused', completedSteps, cleanupFailed: 0 } as const;
  const stop = decision.status === 'rejected';
  const deadline = Math.min(start.until, stop ? Infinity : decision.expires);
  const current = async () => {
    const next = await observeOn(ports, tx, key, mandate, stop);
    if (next.binding !== start.binding || signal?.aborted || !(ports.clock().getTime() < deadline)) throw denied();
    return next.access;
  };
  const access = await current();
  const lease = await holdDelegatedDecisionOn(tx, access, run, new Date(Math.min(deadline, access.now.getTime() + 5000)));
  const expectedRevision = task.revision;
  if (stop) await transitionReviewOn(tx, start, pending.id, {
    taskId, expectedRevision, to: 'cancel_requested', reason: 'cancel_requested' }, current);
  const result = await transitionReviewOn(tx, start, pending.id, stop
    ? { taskId, expectedRevision: expectedRevision + 1, lease, to: 'cancelled', reason: 'cancel_settled' }
    : { taskId, expectedRevision, lease, to: 'running', reason: 'resume' }, current);
  if (!result.runRevision) throw denied();
  await releaseIdleTaskRun(tx, scopeId, lease, result.runRevision, ports.clock());
  await current();
  if (!stop) return null;
  const status = result.event.data.to;
  if (status !== 'cancelled' && status !== 'partially_succeeded') throw denied();
  return { status, completedSteps, cleanupFailed: 0 } as const;
}

/** Consume one reliable event key. The host supplies neither a lease nor an
 * execution decision. No timer, private queue or in-process retry is installed. */
export function createDelegatedRunWorker(input: DelegatedRunPorts, worker: DelegatedWorkerPorts) {
  const { db, transactions } = input;
  const leaseMs = worker.leaseMs;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 120000 || !isStrictAiTaskTransactionBoundary(transactions)
    || typeof worker.authorizePlanIn !== 'function' || typeof worker.bind !== 'function' || typeof worker.defineIn !== 'function') throw denied();
  const ports = { ...input, scene: structuredClone(input.scene), clock: input.clock.bind(input),
    authorizeIn: input.authorizeIn.bind(input), canReadRunIn: input.canReadRunIn.bind(input) };
  const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
  const coordinate = z.object({ tenantId: id, mandateId: id, eventKey: id }).strict();
  return async function runOriginal(value: Readonly<Key>, signal?: AbortSignal): Promise<AiTaskRunnerOutcome> {
    const key = coordinate.parse(value);
    if (signal?.aborted) throw denied();
    const job = await db.$transaction(async tx => {
      let start = await observeOn(ports, tx, key);
      if (start.run.leaseExpiresAt && start.run.leaseExpiresAt > ports.clock()) throw new AiTaskRepositoryError('AI_REVISION_CONFLICT');
      if (start.task.status === 'WAITING_INPUT') return { outcome: { status: 'paused', completedSteps: 0, cleanupFailed: 0 } as const };
      if (start.task.status === 'WAITING_CONFIRMATION') {
        if (!worker.approvals) throw denied();
        const outcome = await decisionOn(tx, ports, worker.approvals, key, start, await selectOn(tx, worker, start), signal);
        if (outcome) return { outcome };
        start = await observeOn(ports, tx, key);
        if (start.task.status !== 'RUNNING') throw denied();
      }
      return { start, selected: await selectOn(tx, worker, start) };
    }, serial);
    if (job.outcome) return job.outcome;
    const { start, selected } = job;
    const { taskId, runId, scopeId } = start.source;
    const command = { taskId, runId, holderId: randomUUID(), expectedTaskRevision: start.task.revision,
      expectedRunRevision: start.run.revision, expectedFencingToken: start.run.fencingToken.toFixed(0),
      leaseMs: Math.min(leaseMs, start.until - ports.clock().getTime()) };
    if (signal?.aborted || command.leaseMs < 1) throw denied();
    const auth = jobAuthority(ports, worker, start, key, selected, command.holderId, signal);
    const { actions, actionOn, scopes, execution, transaction, planAuthority } = auth;
    try {
      return await transactions.withAiTaskTransactionAuthority(transaction, async () => {
        const adapters = worker.bind(structuredClone(start.source), { actions, actionOn, planAuthority });
        const { tools, invocations, toolCatalog, dispatchEvidence, capabilities, commits } = adapters;
        const nodes = selected.template.goalPlan!.graph.nodes;
        const approval = nodes.some(node => node.approval === 'original_proposal_required');
        if (approval && (!worker.approvals?.catalogue || typeof worker.approvals.reviewIn !== 'function'
          || typeof worker.approvals.approverIn !== 'function')
          || nodes.some(node => node.approval === 'original_proposal_required' && node.kind !== 'core_commit'
            || node.kind === 'approval_gate' && (node.operation !== 'readonly' || !approval)))
          throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
        if (nodes.some(node => node.effectLevel === 'commit') && (!capabilities?.delegation || !commits?.delegatedReceipts)
          || nodes.some(node => node.effectLevel === 'draft') && !capabilities?.drafts?.length
          || capabilities?.delegation && capabilities.delegation.mandates !== ports.mandates
          || commits?.delegatedReceipts && commits.delegatedReceipts.mandates !== ports.mandates) throw denied();
        const measured = createPublicAiTaskMeasuredRunnerPorts({ db, scopes, transactions, actions, execution, planAuthority,
          tools, invocations, toolCatalog, dispatchEvidence, capabilities, commits, wall: ports.clock });
        const steps = createPublicAiTaskSteps({ db, transactions, registration: adapters.registration,
          replay: { resolve: (ref, tx) => tx ? actionOn(tx, ref.taskId, 'read_step_terminal')
            : actions.resolve(ref.taskId, 'read_step_terminal') }, delivery: actions,
          transition: adapters.transition, admitsTool: adapters.admitsTool.bind(adapters), clock: ports.clock });
        const transitions = createPublicAiTaskTransitions({ db, transactions, authority: { actions, actionOn, transaction }, clock: ports.clock });
        const executionPorts = createPublicAiTaskRunnerStepPorts(steps, { tasks: measured.tasks, commands: adapters.commands });
        if (approval && worker.approvals) executionPorts.steps.pausePending = pendingReview(ports, worker.approvals, start, selected, auth);
        const runner = createPersistentAiTaskRunner({
          ...executionPorts,
          plan: measured.plans, effects: measured.effects, resources: measured.resources,
          taskOutcome: createPublicAiTaskRunnerOutcomePort(transitions, measured.tasks, { observeMetadata: true })
        });
        if (selected.published) return runner.run({ ...command, recovery: selected.recovery }, signal);
        const prepare = withAiTaskHeldPreparationDefinition(async held => {
          const plan = { ...selected.template, taskRevision: held.taskRevision };
          await measured.plans.savePlan(plan, held.lease, async (tx, scope) => {
            if (scope !== scopeId || held.signal?.aborted || signal?.aborted) throw denied();
            await adapters.publishInputsIn(tx, structuredClone(plan));
            if (held.signal?.aborted || signal?.aborted) throw denied();
          });
        }, selected.definition);
        return runner.runPrepared(command, prepare, signal);
      });
    } finally { auth.close(); }
  };
}

/** Enqueue through the original bridge. The dispatcher itself is private: a
 * caller cannot skip trigger verification or choose Task and Run identifiers. */
export function createDelegatedRunHost(input: DelegatedRunPorts) {
  if (!isStrictAiTaskTransactionBoundary(input?.transactions) || typeof input.db?.$transaction !== 'function'
    || typeof input.authorizeIn !== 'function' || typeof input.canReadRunIn !== 'function'
    || typeof input.mandates?.authorizeOriginalDispatchIn !== 'function') throw denied();
  const ports = { ...input, scene: structuredClone(input.scene), clock: input.clock.bind(input),
    authorizeIn: input.authorizeIn.bind(input), canReadRunIn: input.canReadRunIn.bind(input) };
  const { store, mandates, scene } = ports;
  const dispatcher: EventWakeupRunDispatcher<Tx> = {
    dispatchWakeupRunIn: (tx, value) => enqueue(ports, tx, value),
    async readOriginalRunIn(tx, { actor, record }) {
      const access = await mandates.authorizeMandateReceiptReadIn(tx, { actor, mandateId: record.mandateId });
      if (!access.allowed || access.mandate.principal.userId !== actor.subjectId
        || access.mandate.principal.audience !== actor.audience) throw denied();
      const bound = await originalOn(tx, scene, access.mandate, record);
      if (!bound) return null;
      const proof = { ...record, taskId: bound.task.id, runId: bound.run.id };
      if (await ports.canReadRunIn(tx, structuredClone({ actor, record, taskId: proof.taskId, runId: proof.runId })) !== true) throw denied();
      return proof;
    }
  };
  return createAiEventWakeupBridge({ store, mandates, dispatcher, clock: () => ports.clock().toISOString() });
}
