/** Read declared goal criteria through exact server-registered Core sources.
 * The platform owns plan/Step/artifact binding and current read authority;
 * sources own business facts, original accounting observations and their ACL.
 * The optional delivery view never dispatches, transitions or settles a ledger. */
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { callAiTaskRunnerDependency } from '@rental-os/platform-server/ai-runtime';
import type { AiGoalSpecDraft, AiPlanNodeDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { AI_GOAL_VERIFICATION_VERSION, aiGoalCriterionNodeIndex, aiTaskGoalVerificationState, createAiGoalCriterionVerificationValidator,
  isAiTaskGoalVerification, isAiTaskGoalVerificationRead, type AiGoalCriterionEvidenceDraft,
  type AiGoalCriterionVerificationDraft, type AiTaskGoalVerificationDraft, type AiTaskGoalVerificationReadDraft }
  from '@rental-os/platform-contracts/ai-goal-verification';
import { aiTaskOriginalGoalPlan, aiTaskOriginalGoalSpec, isAiTaskPlanObservation,
  type AiTaskPlanObservationDraft, type AiTaskPlanStepObservationDraft } from '@rental-os/platform-contracts/ai-task-plan';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { AiTaskRepositoryError } from '../task-errors';
import { aiTaskHasUnresolvedEffects } from './task-unresolved-effects';
import { evaluateThreeAxisDeliveryVerification, type LedgerSettlementEvidence, type ThreeAxisDeliveryVerificationReport,
  type DeclaredDeliveryCriterion, type ObservedDeliveryEvidence } from './goal-delivery-coordinator';
import type { readOriginalTaskResourceUsageOn } from '../collaboration-resource-budget';
import type { TaskPersistenceRepository } from './task-persistence.repository';
import { AiTaskResultRepository, type AiTaskResultProjection, type AiTaskResultSourceAuthority } from './runner/ai-task-result.repository';

type Criterion = AiGoalSpecDraft['completionCriteria'][number];
type Tasks = Pick<TaskPersistenceRepository, 'resolveAccess'>;
type Access = Awaited<ReturnType<Tasks['resolveAccess']>>;
export type TaskGoalVerificationDatabase = ConstructorParameters<typeof AiTaskResultRepository>[0];
type OriginalResult = Pick<AiTaskResultProjection, 'taskId' | 'runId' | 'stepId' | 'resultId' | 'contentHash'>;
export interface TaskGoalEvidenceContext {
  taskId: string; access: Access; plans: AiTaskPlanObservationDraft; criterion: Criterion;
  node: AiPlanNodeDraft | null; step: AiTaskPlanStepObservationDraft | null;
  /** Only the shared original repository supplies this verified artifact binding. */
  originalResult: OriginalResult | null;
  signal?: AbortSignal;
}
type Selector = Pick<Criterion, 'capability' | 'kind' | 'evidencePolicy' | 'verificationSource'>;
/** A trusted host registration, never an HTTP/model-supplied function or URL.
 * Historical versions require explicit registrations with their original rules. */
export interface TaskGoalEvidenceSource {
  selector: Selector;
  evidenceKind: AiGoalCriterionEvidenceDraft['kind'];
  /** Mandatory exact tool for registered-Step evidence; absent for input receipts. */
  tool?: AiPlanNodeDraft['tool'];
  read(context: TaskGoalEvidenceContext): Promise<AiGoalCriterionVerificationDraft>;
}

/** Only the selected host can read these facts. Each projection covers the
 * full original Task set, not just the currently visible participants. */
type Covered = { taskIds: readonly string[] };
type Usage = NonNullable<Awaited<ReturnType<typeof readOriginalTaskResourceUsageOn>>>[number];
export interface TaskDeliveryEvidence {
  scopeId: string; taskId: string; revision: number; cursor: string;
  collaborationPlanRevision: number | null;
  gateway: (Covered & { status: Exclude<LedgerSettlementEvidence['gatewayFinancialStatus'], 'unavailable'>;
    invocationCount: number; evidenceRef: string }) | null;
  resources: (Covered & { usage: readonly Pick<Usage, 'resource' | 'consumed' | 'reserved' | 'pending'>[] }) | null;
  operations: (Covered & { state: 'clear' | 'pending'; unknownKeys: readonly string[] }) | null;
}
export interface TaskDeliveryEvidenceSource {
  /** Reauthorize the original members and ledger reads on this Native. Return
   * null for unavailable facts; throw on revoked access or changed identity. */
  readOn(tx: Prisma.TransactionClient, context: Readonly<{ scopeId: string; task: AiTaskPlanObservationDraft['task'];
    resourceOriginRunId: string | null; access: Access; signal: AbortSignal }>): Promise<TaskDeliveryEvidence | null>;
}
export type TaskDeliveryObservation = ThreeAxisDeliveryVerificationReport & Readonly<{
  deliveryVersion: 'agent-task-delivery-1'; verification: AiTaskGoalVerificationDraft;
  coverage: 'complete' | 'incomplete' | 'unavailable';
  operations: 'clear' | 'pending' | 'unavailable';
  /** These are Task locators, never substitutes for Core operation keys. */
  pendingStepIds: readonly string[];
}>;

const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const selectorSchema = z.object({
  capability: z.object({ coreId: z.string().min(1).max(64).regex(/^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,63}$/u),
    id, version: z.string().min(1).max(64) }).strict(),
  kind: z.enum(['scheme_output', 'business_commit', 'external_terminal']), evidencePolicy: id,
  verificationSource: z.literal('original_input_operation').optional(),
}).strict();
const toolSchema = z.object({ code: id, version: id }).strict();
const count = z.number().int().nonnegative().safe();
const usageSchema = z.array(z.object({ resource: z.enum(['steps', 'calls', 'active_ms', 'output_bytes']),
  consumed: count, reserved: count, pending: count })).length(4);
const gatewaySchema = z.object({ status: z.enum(['settled', 'not_applicable_zero_calls', 'pending_unknown', 'unsettled']),
  invocationCount: count, evidenceRef: id });
const operationsSchema = z.object({ state: z.enum(['clear', 'pending']), unknownKeys: z.array(id).max(1000) });
type DeliveryFacts = Pick<TaskDeliveryObservation, 'coverage' | 'operations'> & {
  ledger: LedgerSettlementEvidence; keys: readonly string[]; binding?: string;
};
const missingFacts = (coverage: 'unavailable' | 'incomplete'): DeliveryFacts => ({ coverage, operations: 'unavailable',
  ledger: { gatewayFinancialStatus: 'unavailable', taskResourceStatus: 'missing' }, keys: [] });

function resourceFacts(value: unknown): Pick<LedgerSettlementEvidence, 'taskResourceStatus' | 'taskResourceSummary'> {
  const rows = usageSchema.safeParse(value).data;
  if (!rows || new Set(rows.map(row => row.resource)).size !== 4) return { taskResourceStatus: 'missing' };
  const totals = Object.fromEntries(rows.map(row => [row.resource, row.consumed]));
  return { taskResourceStatus: rows.some(row => row.pending) ? 'pending_unknown'
    : rows.some(row => row.reserved) ? 'reserved' : 'recorded',
    taskResourceSummary: { steps: totals.steps, calls: totals.calls, totalMs: totals.active_ms, outputBytes: totals.output_bytes } };
}
function projectFacts(raw: TaskDeliveryEvidence, members: Set<string>): DeliveryFacts {
  const covered = (part: Covered) => Array.isArray(part.taskIds) && part.taskIds.length === members.size
    && new Set(part.taskIds).size === members.size && part.taskIds.every(value => members.has(value));
  const { gateway, resources, operations } = raw;
  if ([gateway, resources, operations].some(part => part != null && !covered(part))) return missingFacts('incomplete');
  const bill = gatewaySchema.safeParse(gateway).data, effects = operationsSchema.safeParse(operations).data;
  const usage = resourceFacts(resources?.usage);
  const valid = bill && (bill.status === 'not_applicable_zero_calls' ? bill.invocationCount === 0
    : bill.status !== 'settled' || bill.invocationCount > 0);
  return {
    coverage: valid && effects && usage.taskResourceStatus !== 'missing' ? 'complete' : 'incomplete',
    operations: effects?.state === 'pending' || effects?.unknownKeys.length ? 'pending' : effects ? 'clear' : 'unavailable',
    keys: effects?.unknownKeys ?? [],
    ledger: { ...usage, gatewayFinancialStatus: valid ? bill.status : 'unavailable',
      ...(valid && { gatewayLedgerRef: bill.evidenceRef }) },
  };
}

const selectorKey = (selector: Selector) => JSON.stringify([selector.capability.coreId, selector.capability.id,
  selector.capability.version, selector.kind, selector.evidencePolicy, selector.verificationSource ?? null]);
const planHash = ({ observedAt: _at, ...plans }: AiTaskPlanObservationDraft) => hash(plans);
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
const changed = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const item = (criterionId: string, state: AiGoalCriterionVerificationDraft['state']): AiGoalCriterionVerificationDraft =>
  ({ criterionId, state, evidence: null });
const fail = (error: unknown, delivery = false): void => {
  const value = error as { getStatus?: () => number; status?: number; statusCode?: number; code?: string } | null;
  const status = typeof value?.getStatus === 'function' ? value.getStatus() : value?.status ?? value?.statusCode;
  if (status === 401 || status === 403 || value?.code === 'AI_ACCESS_DENIED' || value?.code === 'AI_SCOPE_CHANGED'
    || delivery && (value?.code === 'FORBIDDEN' || value?.code === 'denied')) {
    // A source bound to a changed principal invalidates the report as a
    // whole; other condition proofs may have been read under the old scope.
    throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
  }
  if (value?.code === 'AI_REVISION_CONFLICT' || delivery && value?.code === 'revision_conflict') throw changed();
};

/** The host must reauthorize the original members and ledgers before the
 * platform checks the covered Tasks for outstanding effects. */
async function originalFacts(tx: Prisma.TransactionClient, readOn: TaskDeliveryEvidenceSource['readOn'],
  access: Access, plans: AiTaskPlanObservationDraft, signal: AbortSignal): Promise<DeliveryFacts> {
  const { task } = plans, { taskId, revision, cursor } = task;
  const row = await tx.aiTask.findFirst({ where: access.where, select: {
    id: true, scopeId: true, revision: true, eventCursor: true, status: true,
    collaborationDispatches: { select: { collaborationId: true }, take: 2 },
    rootCollaborations: { select: { id: true, ownerId: true, planRevision: true, revision: true,
      dispatches: { select: { taskId: true, nodeId: true, dispatchKey: true, inputHash: true, inputRevision: true },
        orderBy: { nodeId: 'asc' }, take: 8 } }, take: 2 },
  } });
  if (!row || row.id !== taskId) throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
  if (row.revision !== revision || String(row.eventCursor) !== cursor || row.status.toLowerCase() !== task.status) throw changed();
  const { scopeId } = row, [group] = row.rootCollaborations;
  if (row.rootCollaborations.length > 1 || row.collaborationDispatches.some(d => d.collaborationId !== group?.id))
    return missingFacts('incomplete');
  const members = new Set([taskId]);
  if (group) {
    if (access.scope.kind !== 'TENANT' || group.ownerId !== access.actorId) throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
    const nodes = await tx.aiCollaborationPlanNode.findMany({ where: { scopeId, collaborationId: group.id,
      planRevision: group.planRevision }, select: { nodeId: true, dispatchKey: true, inputHash: true, inputRevision: true }, take: 8 });
    if (!nodes.length || nodes.length > 7 || nodes.length !== group.dispatches.length
      || !nodes.every(n => group.dispatches.some(d => d.nodeId === n.nodeId && d.dispatchKey === n.dispatchKey
        && d.inputRevision === n.inputRevision && d.inputHash === n.inputHash
        && (d.taskId === taskId) === (n.nodeId === 'coordinator:1'))))
      return missingFacts('incomplete');
    for (const d of group.dispatches) members.add(d.taskId);
    if (members.size !== nodes.length) return missingFacts('incomplete');
  }
  if (signal.aborted) throw unavailable();
  const resourceOriginRunId = aiTaskOriginalGoalSpec(plans)?.budgetCeiling.resourceOriginRunId ?? null;
  const raw = structuredClone(await readOn(tx, { scopeId, task: structuredClone(task), resourceOriginRunId,
    access: structuredClone(access), signal }));
  if (raw == null) return missingFacts('unavailable');
  if (raw.scopeId !== scopeId || raw.taskId !== taskId) throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
  if (raw.revision !== revision || raw.cursor !== cursor || raw.collaborationPlanRevision !== (group?.planRevision ?? null)) throw changed();
  const facts = projectFacts(raw, members);
  const binding = hash({ scopeId, group: group ?? null, raw });
  if (facts.coverage === 'complete' && facts.operations === 'clear') {
    const { kind, tenantId, workspaceId } = access.scope;
    for (const id of members) {
      if (signal.aborted) throw unavailable();
      if (await aiTaskHasUnresolvedEffects(tx, scopeId, id, { tenantId, workspaceId,
        ...(kind === 'TENANT' && { kind }) })) {
        return { ...facts, operations: 'pending', binding };
      }
    }
  }
  return { ...facts, binding };
}

/** A Core receipt proves only its declared action. In particular no receipt
 * currently represents an external terminal result (e.g. actual renewal). */
function projectDelivery(verification: AiTaskGoalVerificationDraft, facts: DeliveryFacts): TaskDeliveryObservation {
  const { plans } = verification;
  const criteria: DeclaredDeliveryCriterion[] = [], evidences: ObservedDeliveryEvidence[] = [];
  const pendingChecks: string[] = [], pendingStepIds: string[] = [];
  const declared = aiTaskOriginalGoalSpec(plans)?.completionCriteria ?? [];
  for (const [index, criterion] of declared.entries()) {
    const { id: criterionId, title, kind } = criterion;
    const requiredKind = kind !== 'scheme_output' ? kind
      : criterion.verificationSource === 'original_input_operation' ? 'saved_draft' : 'analysis_artifact';
    const item = verification.criteria[index];
    if (item?.state !== 'verified' || !item.evidence) {
      criteria.push({ criterionId, title, requiredKind,
        unverified: !item || item.state === 'verified' ? 'unavailable' : item.state });
      continue;
    }
    criteria.push({ criterionId, title, requiredKind });
    const proof = item.evidence;
    if (proof.kind === 'source_revalidated_result') {
      evidences.push({ criterionId, evidenceKind: 'analysis_artifact', verificationState: 'verified',
        evidenceRef: proof.resultId, summary: '已核实原分析成果及来源' });
    } else {
      const draft = proof.kind === 'original_input_core_receipt';
      evidences.push({ criterionId, evidenceKind: draft ? 'saved_draft' : 'business_commit', verificationState: 'verified',
        evidenceRef: proof.receiptHash, summary: draft ? '原草稿已保存' : '仅核实本次登记动作的原业务收据，未核实外部终态' });
    }
  }
  for (const run of plans.runs) {
    if (run.plan.state !== 'observed') continue;
    for (const { registration } of run.plan.steps) {
      if (registration.state === 'observed' && (registration.status === 'unknown'
        || registration.status === 'running' || registration.effect === 'possible')) pendingStepIds.push(registration.stepId);
    }
  }
  const operations = pendingStepIds.length ? 'pending' : facts.operations;
  if (plans.task.status !== 'succeeded') pendingChecks.push('原任务尚未全部成功，请按原任务状态核对');
  if (facts.coverage !== 'complete') pendingChecks.push(facts.coverage === 'incomplete'
    ? '成员或原账证据不完整，无法核实全部用量' : '未取得原账和未决操作的获权来源');
  if (operations !== 'clear') pendingChecks.push(operations === 'pending' ? '原任务仍有操作待核对' : '未能核实原操作是否均已结束');
  const result = evaluateThreeAxisDeliveryVerification({ criteria, evidences, ledger: facts.ledger,
    unresolvedUnknownOperationKeys: facts.keys, pendingChecks });
  return Object.freeze({ deliveryVersion: 'agent-task-delivery-1', verification, ...result,
    coverage: facts.coverage, operations, pendingStepIds: Object.freeze(pendingStepIds) });
}

/** The readPlans port must use the selected original database and current ACL.
 * It may project the original human goal, but cannot fabricate a saved plan.
 * The standard public factory supplies TaskPlanObservationReader directly. */
export class TaskGoalVerificationReader {
  private readonly sources = new Map<string, TaskGoalEvidenceSource>();
  private readonly results: AiTaskResultRepository;
  private readonly readOn?: TaskDeliveryEvidenceSource['readOn'];
  constructor(private readonly db: TaskGoalVerificationDatabase, private readonly tasks: Tasks,
    private readonly readPlans: (query: AiTaskGoalVerificationReadDraft) => Promise<AiTaskPlanObservationDraft>,
    sources: readonly TaskGoalEvidenceSource[], private readonly clock: () => Date = () => new Date(),
    resultSources?: AiTaskResultSourceAuthority, delivery?: TaskDeliveryEvidenceSource) {
    if (typeof readPlans !== 'function' || !Array.isArray(sources)) throw unavailable();
    if (delivery && typeof delivery.readOn !== 'function') throw unavailable();
    this.readOn = delivery?.readOn.bind(delivery);
    this.results = new AiTaskResultRepository(db, tasks, clock, resultSources);
    for (const source of sources) {
      const parsed = selectorSchema.safeParse(source?.selector), tool = source?.tool === undefined ? undefined : toolSchema.safeParse(source.tool);
      if (!parsed.success || (tool && !tool.success) || typeof source?.read !== 'function') throw unavailable();
      const selector = parsed.data, input = selector.verificationSource === 'original_input_operation';
      const valid = source.evidenceKind === 'original_input_core_receipt' ? input && selector.kind === 'scheme_output' && !tool
        : source.evidenceKind === 'source_revalidated_result' ? !input && selector.kind === 'scheme_output' && tool?.success
          : source.evidenceKind === 'original_core_receipt' && !input && selector.kind === 'business_commit' && tool?.success;
      // external_terminal deliberately has no verified proof in the current
      // contract. A similarly named Core receipt cannot stand in for it.
      if (!valid || this.sources.has(selectorKey(selector))) throw unavailable();
      this.sources.set(selectorKey(selector), { selector, evidenceKind: source.evidenceKind,
        ...(tool?.success ? { tool: tool.data } : {}), read: source.read.bind(source) });
    }
  }

  async read(query: AiTaskGoalVerificationReadDraft, signal?: AbortSignal): Promise<AiTaskGoalVerificationDraft> {
    return (await this.run(query, false, signal)).report;
  }

  async readDelivery(query: AiTaskGoalVerificationReadDraft, signal?: AbortSignal): Promise<TaskDeliveryObservation> {
    const { report, facts } = await this.run(query, true, signal);
    return projectDelivery(report, facts);
  }

  private async run(query: AiTaskGoalVerificationReadDraft, delivery: boolean, signal?: AbortSignal) {
    if (!isAiTaskGoalVerificationRead(query)) throw new AiTaskRepositoryError('AI_INVALID_INPUT');
    const taskId = query.taskId;
    try {
      return await callAiTaskRunnerDependency(active => this.observe(taskId, active, delivery), 5000, 'task_goal_verification', signal);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'AI_RUN_LIMIT' || code === 'AI_RESULT_UNKNOWN') throw unavailable();
      throw error;
    }
  }

  private async observe(taskId: string, signal: AbortSignal, delivery: boolean) {
    const check = () => { if (signal.aborted) throw unavailable(); };
    check();
    const access = structuredClone(await this.tasks.resolveAccess(taskId, 'read_step_terminal'));
    const assertAccess = async () => {
      check();
      if ((await this.tasks.resolveAccess(taskId, 'read_step_terminal')).bindingKey !== access.bindingKey)
        throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
      check();
    };
    const readPlans = async () => {
      check();
      const value = await this.readPlans({ taskId }); check();
      if (!isAiTaskPlanObservation(value, taskId)) throw new AiTaskRepositoryError('AI_STORAGE_UNAVAILABLE');
      return structuredClone(value);
    };
    const plans = await readPlans(), state = aiTaskGoalVerificationState(plans);
    await assertAccess();
    const readFacts = async (): Promise<DeliveryFacts> => {
      if (!delivery || !this.readOn || plans.status !== 'observed') return missingFacts('unavailable');
      try {
        const current = await this.tasks.resolveAccess(taskId, 'read_step_terminal');
        if (current.bindingKey !== access.bindingKey) throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
        check();
        return await this.db.$transaction(tx => originalFacts(tx, this.readOn!, current, plans, signal),
          { isolationLevel: 'RepeatableRead', maxWait: 2500, timeout: 5000 });
      } catch (error) {
        check(); fail(error, true);
        return missingFacts('unavailable');
      } finally { await assertAccess(); }
    };
    let facts = await readFacts();
    const criteria: AiGoalCriterionVerificationDraft[] = [], revalidate: Array<{ index: number; read: () => Promise<AiGoalCriterionVerificationDraft> }> = [];
    const goal = aiTaskOriginalGoalSpec(plans), goalPlan = aiTaskOriginalGoalPlan(plans);
    if (state === 'observed' && goal && goalPlan) {
      const latestNode = aiGoalCriterionNodeIndex(plans, goalPlan.graph);
      const steps = new Map(plans.runs.flatMap(run => run.plan.state === 'observed'
        ? run.plan.steps.map(step => [`${run.runId}\0${step.registrationRef}`, step] as const) : []));
      const validate = createAiGoalCriterionVerificationValidator(plans), last = plans.runs.at(-1)?.plan;
      for (const criterion of goal.completionCriteria) {
        check();
        const source = this.sources.get(selectorKey(criterion));
        if (!source) { criteria.push(item(criterion.id, 'unavailable')); continue; }
        const input = source.evidenceKind === 'original_input_core_receipt';
        const node = input ? null : latestNode(criterion.capability) ?? null;
        const step = node ? steps.get(`${node.binding.runId}\0${node.binding.registrationRef}`) ?? null : null;
        if (!input) {
          if (last?.state !== 'observed' || !last.goalPlan || !node) { criteria.push(item(criterion.id, 'pending')); continue; }
          if (!step || node.tool.code !== source.tool?.code || node.tool.version !== source.tool?.version
            || step.toolCode !== node.tool.code || step.toolVersion !== node.tool.version
            || (source.evidenceKind === 'original_core_receipt' && (node.kind !== 'core_commit'
              || node.effectLevel !== 'commit' || node.approval !== 'original_proposal_required'))) {
            criteria.push(item(criterion.id, 'unavailable')); continue;
          }
          const registration = step.registration;
          if (registration.state !== 'observed') { criteria.push(item(criterion.id, 'pending')); continue; }
          if (source.evidenceKind === 'source_revalidated_result') {
            if (registration.status === 'unknown') { criteria.push(item(criterion.id, 'unknown')); continue; }
            if (registration.status === 'failed' || registration.status === 'cancelled') { criteria.push(item(criterion.id, 'failed')); continue; }
            if (registration.status !== 'succeeded') { criteria.push(item(criterion.id, 'pending')); continue; }
          }
        }
        const observe = async (): Promise<AiGoalCriterionVerificationDraft> => {
          await assertAccess();
          let originalResult: OriginalResult | null = null;
          if (source.evidenceKind === 'source_revalidated_result') {
            const registration = step!.registration;
            if (registration.state !== 'observed' || registration.effect !== 'none' || !registration.resultId) throw unavailable();
            const original = await this.results.read({ taskId, resultId: registration.resultId }); check();
            if (original.taskId !== taskId || original.runId !== node!.binding.runId || original.stepId !== registration.stepId
              || original.resultId !== registration.resultId || original.status !== 'succeeded' || !original.completeMeasurement) throw unavailable();
            originalResult = { taskId, runId: original.runId, stepId: original.stepId, resultId: original.resultId, contentHash: original.contentHash };
          }
          // A source receives detached data, not the report's retained plan or
          // the live authority object. Awaited reads are checked again on return.
          const observed = structuredClone(await source.read({ ...structuredClone({ taskId, access, plans, criterion, node, step, originalResult }), signal }));
          await assertAccess();
          if (!validate(observed, criterion.id) || (observed.evidence && observed.evidence.kind !== source.evidenceKind)) throw unavailable();
          if (observed.evidence?.kind === 'source_revalidated_result' && observed.evidence.contentHash !== originalResult?.contentHash) throw unavailable();
          return observed;
        };
        try {
          const observed = await observe(), index = criteria.length;
          criteria.push(observed);
          if (observed.state === 'verified') revalidate.push({ index, read: observe });
        } catch (error) { check(); fail(error, delivery); criteria.push(item(criterion.id, 'unavailable')); }
      }
    }
    for (const { index, read } of revalidate) {
      check();
      try {
        const current = await read();
        if (current.state !== 'verified') criteria[index] = current;
        else if (hash(current) !== hash(criteria[index])) throw changed();
      }
      catch (error) {
        check(); fail(error, delivery);
        // A failed confirmation read withdraws this proof, not unrelated ones.
        // Authority/revision changes still invalidate the whole observation.
        criteria[index] = item(criteria[index].criterionId, 'unavailable');
      }
    }
    // Core revalidation can outlast a ledger grant, or a member can change
    // while a receipt is being read. Confirm coverage after those callbacks.
    if (delivery && facts.coverage !== 'unavailable') {
      const current = await readFacts();
      if (current.coverage === 'unavailable') facts = current;
      else if (hash(current) !== hash(facts)) throw changed();
    }
    await assertAccess();
    const after = await readPlans();
    if (planHash(after) !== planHash(plans)) throw changed();
    await assertAccess();
    const report: AiTaskGoalVerificationDraft = { verificationVersion: AI_GOAL_VERIFICATION_VERSION, plans: after, state, criteria,
      satisfied: state === 'observed' && criteria.length > 0 && criteria.every(value => value.state === 'verified'), observedAt: this.clock().toISOString(),
      coverage: 'declared_criteria_only', consistency: 'revalidated_reads_not_atomic_snapshot', financialAccounting: 'read_original_usage_separately',
      execution: 'read_only_no_start_no_dispatch_no_task_transition', automaticRetry: false };
    if (!isAiTaskGoalVerification(report, taskId)) throw new AiTaskRepositoryError('AI_STORAGE_UNAVAILABLE');
    return { report, facts };
  }
}
