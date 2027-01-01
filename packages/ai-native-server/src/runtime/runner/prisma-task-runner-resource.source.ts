import type { Prisma, PrismaClient } from '@prisma/client';
import type { AiTaskStatusDraft } from '@rental-os/platform-contracts/ai-task';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { AiTaskExecutionBudgetError, type AiTaskExecutionResource, type AiTaskExecutionBudgetPort, type AiTaskExecutionChargeRequest } from '../task-execution-budget.ports';
import { taskStepChargesValid, isTaskModelCountCharge, reconcileTaskModelCountCharge, taskModelCountChargeId } from './task-model-count-charge';
import type { AiTaskExecutionScopeSource } from './task-execution-budget.repository';
import type { AiTaskRunnerLease, AiTaskRunnerStepRef, AiTaskRunnerResourceTicket } from '@rental-os/platform-server/ai-runtime';
import type { AiTaskRunnerResourceEvidenceSource } from './persistent-task-runner-resource-gate';
import { consumeOriginalTaskRunPlanObservation, type TaskRunPlanRepository } from './task-run-plan.repository';
import { PrismaTaskResourceRecoverySource } from './prisma-task-resource-recovery.source';
import { savedPlanResourcePolicy } from './persisted-plan-resource-policy.source';

export interface AiTaskToolResourceCatalog {
  /** Closed server registry; absence is unavailable, not a non-model default. */
  resolve(toolCode: string, toolVersion: string): Promise<{ modelCall: boolean } | null>;
}
export interface AiTaskModelInvocationPreparation {
  /** Registers the server-owned invocation after step start; never sends it. */
  prepare(step: AiTaskRunnerStepRef, lease: AiTaskRunnerLease, signal?: AbortSignal): Promise<{ invocationId: string }>;
  /** Undefined means no extra counting call was needed; generation's own
   * persisted CALLS charge and financial admission are still mandatory. */
  beforeDispatch?(request: AiTaskExecutionChargeRequest, budget: AiTaskExecutionBudgetPort, signal?: AbortSignal): Promise<string | undefined>;
}
const fail = () => new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
const uuid = (hash: string) => `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;

/** Plans and result refs come from scoped persistence. No model-selected charge
 * amount, fabricated invocation or callback-created evidence is accepted here.
 */
export class PrismaTaskRunnerResourceSource implements AiTaskRunnerResourceEvidenceSource {
  private readonly recovery: PrismaTaskResourceRecoverySource;
  private readonly workPlan?: ReturnType<typeof consumeOriginalTaskRunPlanObservation>;
  constructor(private readonly db: Pick<PrismaClient, 'aiTask' | 'aiRun' | 'aiStep' | 'aiTaskExecutionCharge' | 'aiTaskExecutionBudget' | 'aiGatewayInvocation'>,
    private readonly scopes: AiTaskExecutionScopeSource, private readonly plans: Pick<TaskRunPlanRepository, 'resolve' | 'resourceOrigin'>,
    private readonly catalog: AiTaskToolResourceCatalog, private readonly clock: () => Date = () => new Date(),
    private readonly invocations?: AiTaskModelInvocationPreparation, originalSettlement = false,
    /** Only the strict factory supplies its original plan participant. A legacy
     * plans object with a same-named method does not opt into Native reads. */
    private readonly readObservation?: TaskRunPlanRepository['withRunObservation'], planObservation?: object) {
    if (typeof plans?.resolve !== 'function' || typeof plans.resourceOrigin !== 'function' || typeof catalog?.resolve !== 'function'
      || readObservation && (!originalSettlement || typeof readObservation !== 'function')
      || planObservation && !readObservation) throw fail();
    if (planObservation) this.workPlan = consumeOriginalTaskRunPlanObservation(planObservation, plans);
    this.originalAccess = originalSettlement ? 'settle' : 'write';
    this.recovery = new PrismaTaskResourceRecoverySource(db, scopes, clock, this.originalAccess);
  }
  private readonly originalAccess: 'settle' | 'write';
  private observe<T>(lease: AiTaskRunnerLease, read: (native?: Prisma.TransactionClient) => Promise<T>) {
    if (!this.readObservation) return read();
    return this.readObservation(lease, native => {
      if (!native || '$transaction' in native) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      return read(native);
    });
  }

  /** The ledger's identity and ceilings stay rooted in the original plan. A
   * successor only tightens admission; consumed, reserved and unknown usage
   * still occupy that same ledger. This read never changes policy or charges. */
  private async admission(lease: AiTaskRunnerLease, native?: Prisma.TransactionClient) {
    const db = native ?? this.db, access = structuredClone(await this.scopes.resolve(lease.taskId, lease, 'write', native));
    const task = await db.aiTask.findFirst({ where: { AND: [access.taskWhere, { scopeId: access.scopeId }] } });
    if (!task || task.id !== lease.taskId || task.scopeId !== access.scopeId || task.cancelRequestedAt !== null) throw fail();
    const metadata = { taskId: task.id, revision: task.revision,
      status: task.status.toLowerCase() as AiTaskStatusDraft, cancelRequestedAt: null };
    if (this.workPlan && !native) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    // The original participant reads this plan and its immutable origin together,
    // with full current authorization and Run fences on both sides. No result
    // survives this read; catalogue callbacks remain outside its Native.
    const grouped = this.workPlan && native ? await this.workPlan(lease, native, metadata) : undefined;
    if (grouped && grouped.scopeId !== access.scopeId) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    const plan = structuredClone(grouped?.plan ?? await this.plans.resolve(metadata, lease, false, false, native));
    const origin = structuredClone(grouped?.origin ?? await this.plans.resourceOrigin(plan, lease, false, native));
    if (plan.taskId !== lease.taskId || plan.runId !== lease.runId || origin.taskId !== lease.taskId
      || Object.entries(origin.limits).some(([name, ceiling]) => plan.limits[name as keyof typeof plan.limits] > ceiling)) throw fail();
    const policy = savedPlanResourcePolicy(lease.taskId, origin);
    const budget = await db.aiTaskExecutionBudget.findUnique({ where: { scopeId_taskId: { scopeId: access.scopeId, taskId: lease.taskId } } });
    if (!budget || budget.scopeId !== access.scopeId || budget.taskId !== lease.taskId
      || budget.policyVersion !== policy.version || budget.policyFingerprint !== policy.fingerprint) throw fail();
    const bounds = {
      steps: [budget.maxSteps, budget.consumedSteps, budget.reservedSteps, policy.limits.steps, plan.limits.maxSteps],
      active_ms: [budget.maxActiveMs, budget.consumedActiveMs, budget.reservedActiveMs, policy.limits.active_ms, plan.limits.maxTotalMs],
      output_bytes: [budget.maxOutputBytes, budget.consumedOutputBytes, budget.reservedOutputBytes, policy.limits.output_bytes, plan.limits.maxOutputBytes],
      calls: [budget.maxCalls, budget.consumedCalls, budget.reservedCalls, policy.limits.calls, plan.limits.maxCalls]
    } as const;
    const remaining = {} as Record<AiTaskExecutionResource, bigint>;
    for (const name of Object.keys(bounds) as AiTaskExecutionResource[]) {
      const [maximum, consumed, reserved, original, current] = bounds[name];
      if (typeof maximum !== 'bigint' || typeof consumed !== 'bigint' || typeof reserved !== 'bigint'
        || maximum !== original || maximum <= 0n || consumed < 0n || reserved < 0n || consumed + reserved > maximum
        || !Number.isSafeInteger(current) || current <= 0 || BigInt(current) > maximum) throw fail();
      remaining[name] = BigInt(current) - consumed - reserved;
    }
    const current = await this.scopes.resolve(lease.taskId, lease, 'write', native);
    if (current.bindingKey !== access.bindingKey || current.scopeId !== access.scopeId) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    return { access, plan, remaining };
  }

  private requireRemaining(remaining: Record<AiTaskExecutionResource, bigint>, amounts: Partial<Record<AiTaskExecutionResource, bigint>>) {
    if ((Object.keys(remaining) as AiTaskExecutionResource[]).some(name => remaining[name] < (amounts[name] ?? 0n)))
      throw new AiTaskExecutionBudgetError('AI_RUN_LIMIT');
  }

  private async stepAdmission(step: AiTaskRunnerStepRef, lease: AiTaskRunnerLease, status: 'PENDING' | 'RUNNING', native?: Prisma.TransactionClient) {
    const observed = await this.admission(lease, native);
    const planned = observed.plan.steps.find(row => row.registrationRef === step.plan.registrationRef);
    if (!planned || requestFingerprint(planned) !== requestFingerprint(step.plan)) throw fail();
    const stored = await (native ?? this.db).aiStep.findFirst({ where: { scopeId: observed.access.scopeId, taskId: lease.taskId, runId: lease.runId,
      id: step.registered.stepId, toolCode: planned.toolCode, toolVersion: planned.toolVersion, revision: step.registered.stepRevision, status } });
    if (!stored) throw fail();
    return { ...observed, stored, planned };
  }
  async recoverTicket(step: AiTaskRunnerStepRef, lease: AiTaskRunnerLease, budget?: AiTaskExecutionBudgetPort) {
    const ticket = await this.recovery.recoverTicket(step, lease);
    if (budget) {
      const access = await this.scopes.resolve(lease.taskId, lease, this.originalAccess);
      const stored = await this.db.aiStep.findFirst({ where: { scopeId: access.scopeId, taskId: lease.taskId,
        runId: lease.runId, id: step.registered.stepId }, select: { id: true, actionId: true, requestFingerprint: true } });
      const rows = await this.db.aiTaskExecutionCharge.findMany({ where: { scopeId: access.scopeId, taskId: lease.taskId,
        runId: lease.runId, stepId: step.registered.stepId }, take: 6 });
      if (!stored || !taskStepChargesValid(rows) || rows.length !== ticket.chargeIds.length
        || rows.some(row => row.scopeId !== access.scopeId || row.taskId !== lease.taskId || row.runId !== lease.runId
          || row.stepId !== stored.id || row.actionId !== stored.actionId
          || row.stepFingerprint !== stored.requestFingerprint || !ticket.chargeIds.includes(row.chargeId))) throw fail();
      for (const count of rows.filter(isTaskModelCountCharge)) {
        // Count may have finished before generation ever started. Read its own
        // original receipt without requiring a completed generation artifact.
        // Unavailable/unknown evidence keeps the charge held, never re-counts.
        try { await reconcileTaskModelCountCharge(budget, lease, count); }
        catch (error) {
          if (!(error instanceof Error && 'code' in error
            && ['AI_RESOURCE_UNAVAILABLE', 'AI_RESULT_UNKNOWN', 'UNAVAILABLE', 'PENDING_RECONCILIATION'].includes(String(error.code)))) throw error;
        }
      }
    }
    return ticket;
  }

  async charges(step: AiTaskRunnerStepRef, lease: AiTaskRunnerLease) {
    step = structuredClone(step); lease = structuredClone(lease);
    const before = await this.observe(lease, native => this.stepAdmission(step, lease, 'PENDING', native));
    // The server catalogue stays after authorization and outside the read
    // Native. Model preparation and Gateway callbacks never enter this window.
    const descriptor = structuredClone(await this.catalog.resolve(before.planned.toolCode, before.planned.toolVersion));
    if (!descriptor || typeof descriptor.modelCall !== 'boolean') throw fail();
    if (descriptor.modelCall && typeof this.invocations?.prepare !== 'function') throw fail();
    const { access, plan, stored, remaining } = await this.observe(lease, native => this.stepAdmission(step, lease, 'PENDING', native));
    if (before.access.bindingKey !== access.bindingKey || before.access.scopeId !== access.scopeId)
      throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    const outputAllowance = remaining.output_bytes;
    // Read-only admission, not a reservation. The original atomic writer must
    // also enforce the current ceiling if occupancy changes after this read;
    // its uncertain/partial writes are never reclassified here.
    this.requireRemaining(remaining, { steps: 1n, active_ms: BigInt(plan.limits.maxStepMs), output_bytes: 1n, ...(descriptor.modelCall ? { calls: 1n } : {}) });
    const resources: AiTaskExecutionResource[] = ['steps', 'active_ms', 'output_bytes'];
    return { modelCall: descriptor.modelCall, ...(descriptor.modelCall ? { deferredModelCall: true as const } : {}), requests: resources.map(resource => ({ taskId: lease.taskId, lease: structuredClone(lease), resource,
      chargeId: uuid(requestFingerprint({ scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, stepId: stored.id, actionId: stored.actionId, fingerprint: stored.requestFingerprint, resource })),
      amount: resource === 'active_ms' ? BigInt(plan.limits.maxStepMs) : resource === 'output_bytes' ? outputAllowance : 1n,
      target: { kind: 'step' as const, stepId: stored.id, actionId: stored.actionId, stepFingerprint: stored.requestFingerprint } })) };
  }

  async modelCharge(step: AiTaskRunnerStepRef, lease: AiTaskRunnerLease, signal?: AbortSignal) {
    step = structuredClone(step); lease = structuredClone(lease);
    if (!this.invocations) throw fail();
    const before = await this.observe(lease, native => this.stepAdmission(step, lease, 'RUNNING', native));
    this.requireRemaining(before.remaining, { calls: 1n });
    if ((await this.catalog.resolve(step.plan.toolCode, step.plan.toolVersion))?.modelCall !== true) throw fail();
    if (signal?.aborted) throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
    const prepared = structuredClone(await this.invocations.prepare(step, lease, signal));
    if (signal?.aborted) throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
    const { access, stored, invocation } = await this.observe(lease, async native => {
      const current = await this.stepAdmission(step, lease, 'RUNNING', native);
      this.requireRemaining(current.remaining, { calls: 1n });
      const invocation = await (native ?? this.db).aiGatewayInvocation.findFirst({ where: { id: prepared.invocationId, scopeId: current.access.scopeId, taskId: lease.taskId,
        runId: lease.runId, stepId: current.stored.id, actionId: current.stored.actionId, stepFingerprint: current.stored.requestFingerprint,
        leaseOwnerId: lease.holderId, fencingToken: lease.fencingToken, expiresAt: { gt: this.clock() } } });
      if (!invocation || before.access.bindingKey !== current.access.bindingKey || before.access.scopeId !== current.access.scopeId) throw fail();
      return { ...current, invocation };
    });
    return { taskId: lease.taskId, lease: structuredClone(lease), resource: 'calls' as const, amount: 1n,
      chargeId: uuid(requestFingerprint({ scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, stepId: stored.id,
        actionId: stored.actionId, fingerprint: stored.requestFingerprint, resource: 'calls' })),
      target: { kind: 'step' as const, stepId: stored.id, actionId: stored.actionId, stepFingerprint: stored.requestFingerprint, gatewayInvocationId: invocation.id } };
  }

  async prepareModelDispatch(request: AiTaskExecutionChargeRequest, budget: AiTaskExecutionBudgetPort, signal?: AbortSignal) {
    const beforeDispatch = this.invocations?.beforeDispatch?.bind(this.invocations);
    if (!beforeDispatch) return [];
    request = structuredClone(request);
    if (request.resource !== 'calls' || request.amount !== 1n || request.target.kind !== 'step' || !request.target.gatewayInvocationId)
      throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
    const target = request.target, lease = { ...request.lease, expiresAt: '' };
    // Optional input counting is another real call. Intercept only its
    // original CALLS request; all mutation and replay stay with the same ledger.
    // A no-count adapter can still return without needing an extra allowance.
    const bounded: AiTaskExecutionBudgetPort = {
      initialize: budget.initialize.bind(budget), load: budget.load.bind(budget),
      record: budget.record.bind(budget), reconcile: budget.reconcile.bind(budget), markUnknown: budget.markUnknown.bind(budget),
      reserve: async value => {
        value = structuredClone(value);
        if (signal?.aborted) throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
        if (value.resource !== 'calls' || value.amount !== 1n || value.taskId !== request.taskId
          || requestFingerprint(value.lease) !== requestFingerprint(request.lease)
          || requestFingerprint(value.target) !== requestFingerprint(target)) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        await this.observe(lease, async native => {
          const { access, plan, remaining } = await this.admission(lease, native), db = native ?? this.db;
          const expected = taskModelCountChargeId({ scopeId: access.scopeId, taskId: request.taskId, runId: lease.runId,
            stepId: target.stepId, actionId: target.actionId, stepFingerprint: target.stepFingerprint, gatewayInvocationId: target.gatewayInvocationId! });
          if (value.chargeId !== expected) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
          const stored = await db.aiStep.findFirst({ where: { scopeId: access.scopeId, taskId: request.taskId, runId: lease.runId,
            id: target.stepId, actionId: target.actionId, requestFingerprint: target.stepFingerprint, status: 'RUNNING' } });
          if (!stored || !plan.steps.some(step => step.toolCode === stored.toolCode && step.toolVersion === stored.toolVersion)) throw fail();
          const original = await db.aiTaskExecutionCharge.findUnique({ where: { scopeId_taskId_chargeId: {
            scopeId: access.scopeId, taskId: request.taskId, chargeId: value.chargeId } } });
          // Replays keep the old request and occupancy. The original writer
          // validates its full fingerprint; replay never grants a count POST.
          if (!original) this.requireRemaining(remaining, { calls: 1n });
        });
        return budget.reserve(value);
      }
    };
    const charge = await beforeDispatch(request, bounded, signal);
    return charge === undefined ? [] : [charge];
  }

  async settlements(ticket: AiTaskRunnerResourceTicket, step: AiTaskRunnerStepRef, lease: AiTaskRunnerLease) {
    ticket = structuredClone(ticket); step = structuredClone(step); lease = structuredClone(lease);
    return this.observe(lease, async native => {
      const db = native ?? this.db, access = await this.scopes.resolve(lease.taskId, lease, this.originalAccess, native);
      const stored = await db.aiStep.findFirst({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId, id: step.registered.stepId,
        toolCode: step.plan.toolCode, toolVersion: step.plan.toolVersion, status: { in: ['SUCCEEDED', 'FAILED'] } } });
      if (!stored?.resultRef) throw fail();
      const rows = await db.aiTaskExecutionCharge.findMany({ where: { scopeId: access.scopeId, taskId: lease.taskId, runId: lease.runId,
        stepId: stored.id, actionId: stored.actionId, stepFingerprint: stored.requestFingerprint }, take: 6 });
      if (rows.length !== ticket.chargeIds.length || !taskStepChargesValid(rows)
        || rows.some(row => !ticket.chargeIds.includes(row.chargeId))) throw fail();
      const current = await this.scopes.resolve(lease.taskId, lease, this.originalAccess, native);
      if (current.bindingKey !== access.bindingKey || current.scopeId !== access.scopeId) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      return rows.map(row => ({ taskId: lease.taskId, lease: structuredClone(lease), chargeId: row.chargeId, evidenceRef: isTaskModelCountCharge(row) ? `count:${row.gatewayInvocationId}` : `${stored.resultRef}:${row.resource.toLowerCase()}` }));
    });
  }
}
