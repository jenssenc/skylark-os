/** 已派原 Task 的只读 Runner。业务读取、Step、资源账及结果均走原公共执行链。 */
import type { Prisma, AiStep } from '@prisma/client';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { createPersistentAiTaskRunner, withAiTaskHeldPreparationDefinition, withAiTaskHeldPreparationWindow,
  type AiTaskRunnerOutcome } from '@rental-os/platform-server/ai-runtime';
import { createPublicAiTaskMeasuredRunnerPorts, type TaskRegisteredExecutor } from '@rental-os/ai-native-server/task-measured-effects';
import { createPublicAiCollaborationBudgets } from '@rental-os/ai-native-server/collaboration-policy';
import { createPublicAiTaskSteps, createPublicAiTaskRunnerStepPorts, TaskStepEvidenceAuthority,
  type AiTaskRunnerRepositoryCommandFactory } from '@rental-os/ai-native-server/task-steps';
import { createPublicAiTaskTransitions, createPublicAiTaskRunnerOutcomePort } from '@rental-os/ai-native-server/task-transitions';
import type { AiTaskExecutionScopeSource } from '@rental-os/ai-native-server/task-resource-ledger';
import type { AiTaskTransactionBoundary } from '@rental-os/ai-native-server/task-transactions';
import { createPublicAiTaskResultReader } from '@rental-os/ai-native-server/task-persistence';
import { TicketsAiSceneError, TicketsAiUnknownError, TICKETS_AI_TRANSACTION, type TicketsAiAuthority } from './tickets-authority.mjs';
import { TICKETS_READ_TOOLS, readTicketsCapability } from './tickets-collaboration.mjs';
import { createTicketsCollaborationPlans, type TicketsCollaborationWork, type TicketsCollaborationScope } from './tickets-collaboration-plan.mjs';

type Tx = Prisma.TransactionClient;
const denied = () => new TicketsAiSceneError('permission_denied', 'AI_ACCESS_DENIED');
const unavailable = () => new TicketsAiSceneError('original_evidence_unavailable');
const admits = (code: string, version: string) => Object.values(TICKETS_READ_TOOLS).some(tool => tool.tool.code === code && tool.tool.version === version);

export function createTicketsCollaborationRunner(input: { scene: TicketsAiAuthority; work: TicketsCollaborationWork;
  scope: TicketsCollaborationScope; transactions: AiTaskTransactionBoundary<Tx> }): Readonly<{ run(signal: AbortSignal): Promise<AiTaskRunnerOutcome> }> {
  const { scene, work, transactions } = input, db = scene.database, plans = createTicketsCollaborationPlans(input);
  const once = <T,>(consume: () => Promise<T>) => transactions.withAiTaskTransactionAuthority(work.transaction, consume);
  const scopes: AiTaskExecutionScopeSource = { resolve(taskId, lease, purpose, native) {
    if (taskId !== work.claim.taskId) throw denied();
    // Worker 的原资源端口已在缺 Native 时建立同一次领取的事务；
    // 这里不再为资源观察额外发起一次 claim_run 核验。
    return work.resourceScopes.resolve(taskId, lease, purpose, native);
  } };
  const executor: TaskRegisteredExecutor = { async resolve(code, version) {
    if (!admits(code, version)) return null;
    return { operation: 'readonly', async execute(command, signal) {
      if (signal.aborted || command.taskId !== work.claim.taskId) throw denied();
      return plans.own(undefined, async tx => {
        const source = await plans.originalOn(tx), step = plans.stepFor(source), payload = plans.payloadFor(source);
        const action = await tx.aiTaskActionInput.findFirst({ where: { id: command.inputRef, taskId: command.taskId,
          runId: command.runId, scopeId: source.original.who.scopeId, registrationRef: step.registrationRef } });
        if (!action || code !== step.toolCode || version !== step.toolVersion || action.fingerprint !== command.fingerprint
          || hash(action.payload) !== hash(payload) || action.fingerprint !== hash(payload)) throw denied();
        const basis = source.history.payload.basis, principal = source.original.who.principal;
        const value = source.kind === 'readTicket' ? { ticketId: basis.command.ticketId } : { operationId: basis.command.operationId };
        const output = await scene.tickets.withTransaction(tx, service => readTicketsCapability(service, principal, source.kind, value),
          { principal, permission: 'read', readOnly: true });
        if (signal.aborted || hash(output) !== hash(source.kind === 'readTicket' ? basis.current : basis.original)) throw unavailable();
        const after = await plans.originalOn(tx);
        if (hash(plans.payloadFor(after)) !== hash(payload)) throw denied();
        return { kind: 'succeeded', payload: output };
      });
    } };
  } };
  const effectAuthority = work.measuredEffects();
  const budgets = createPublicAiCollaborationBudgets({ db, transactions });
  const measured = createPublicAiTaskMeasuredRunnerPorts({ db, scopes, transactions, planAuthority: plans.authority,
    actions: effectAuthority.actions, execution: effectAuthority.execution, tools: executor,
    nativeEffectReads: { authority: effectAuthority.authority, tools: Object.values(TICKETS_READ_TOOLS).map(tool => tool.tool) },
    toolCatalog: { async resolve(code, version) { return admits(code, version) ? { modelCall: false } : null; } },
    collaborationBudget: budgets.resourceBudget, wall: scene.clock });
  const runnerTasks = { ...measured.tasks, readMetadata: (taskId: string) => once(() => db.$transaction(
    tx => measured.tasks.readMetadata(taskId, tx), TICKETS_AI_TRANSACTION)) };
  class ReadEvidence extends TaskStepEvidenceAuthority<string> {
    protected accepts(step: AiStep, operation: string) { return operation === 'readonly' && admits(step.toolCode, step.toolVersion); }
    // 计划复权须读本次步骤转换的同一 Native，不能另开事务等待自己持有的原锁。
    protected planTransaction(tx?: Tx) { return tx; }
    protected current(taskId: string, _reason: Parameters<ReadEvidence['resolve']>[0]['reason'], tx?: Tx) {
      if (taskId !== work.claim.taskId) throw denied();
      return plans.own(tx, native => work.actionOn(native, 'transition_task'));
    }
  }
  const transition = new ReadEvidence(db, work.actions, { ...plans.authority, resolveOriginal: plans.registration.resolveOriginal }, scene.clock);
  const steps = createPublicAiTaskSteps({ db, transactions, registration: plans.registration, transition,
    replay: { resolve: (command, tx) => {
      if (command.taskId !== work.claim.taskId) throw denied();
      return tx ? work.actionOn(tx, 'read_step_terminal') : work.actions.resolve(command.taskId, 'read_step_terminal');
    } }, delivery: work.actions, admitsTool: admits, clock: scene.clock });
  const leaseInput = ({ runId, holderId, revision, fencingToken }: Parameters<typeof measured.plans.savePlan>[1]) => ({ runId, holderId, revision, fencingToken });
  const commands: AiTaskRunnerRepositoryCommandFactory = {
    async register(plan, lease) {
      if (!admits(plan.toolCode, plan.toolVersion) || plan.operation !== 'readonly') throw denied();
      return { taskId: lease.taskId, registrationRef: plan.registrationRef,
        expectedTaskRevision: (await runnerTasks.readMetadata(lease.taskId)).revision, lease: leaseInput(lease) };
    },
    transition(kind, step, lease, resultRef) {
      if (kind !== 'start' && kind !== 'succeed' && kind !== 'fail' || !admits(step.plan.toolCode, step.plan.toolVersion) || kind !== 'start' && !resultRef) throw unavailable();
      return { taskId: lease.taskId, stepId: step.registered.stepId, expectedTaskRevision: step.registered.taskRevision,
        expectedStepRevision: step.registered.stepRevision, evidenceId: kind === 'start' ? 'start-' + step.registered.stepId : resultRef!,
        reason: kind === 'start' ? 'start' : 'result_observed', lease: leaseInput(lease) };
    }
  };
  const authority = { transaction: work.transaction, actions: work.actions, actionOn: (tx: Tx, taskId: string,
    operation: Parameters<typeof work.actionOn>[1]) => { if (taskId !== work.claim.taskId) throw denied(); return work.actionOn(tx, operation); } };
  const taskOutcome = createPublicAiTaskRunnerOutcomePort(createPublicAiTaskTransitions({ db, transactions, authority, clock: scene.clock }),
    runnerTasks, { observeMetadata: true });
  const runner = createPersistentAiTaskRunner({ ...createPublicAiTaskRunnerStepPorts(steps, { tasks: runnerTasks, commands }),
    plan: measured.plans, effects: measured.effects, resources: measured.resources, taskOutcome });
  return Object.freeze({ async run(signal: AbortSignal): Promise<AiTaskRunnerOutcome> {
    const before = await plans.own(undefined, async tx => {
      const source = await plans.originalOn(tx), task = source.original.task;
      const run = await tx.aiRun.findFirst({ where: { taskId: task.id, scopeId: task.scopeId, sequence: 1, actorKind: 'USER', actorId: task.ownerId } });
      if (signal.aborted || !run || task.status !== 'QUEUED' || task.cancelRequestedAt || run.status !== 'QUEUED'
        || run.fencingToken.toFixed(0) !== '0' || run.leaseOwnerId || run.leaseExpiresAt || run.inputReceiptId || run.resourceOriginRunId) throw new TicketsAiUnknownError();
      return { task, run, definition: await plans.definition(task.id, run.id, tx) };
    });
    const leaseMs = Math.min(30000, work.claim.leaseExpiresAt.getTime() - scene.clock().getTime());
    if (leaseMs < 1000) throw unavailable();
    const prepare = withAiTaskHeldPreparationWindow(withAiTaskHeldPreparationDefinition(async ({ lease, taskRevision }) => {
      const { bindingHash: _hash, ...definition } = before.definition;
      await measured.plans.savePlan({ ...definition, taskRevision }, lease,
        (tx, scopeId) => plans.publishInput(tx, scopeId, before.task.id, before.run.id));
      const metadata = await runnerTasks.readMetadata(before.task.id);
      if (metadata.status !== 'running' || metadata.cancelRequestedAt) throw denied();
      await plans.own(undefined, tx => work.resolveExecutionPlanOn(tx, measured.plans, { ...metadata, status: 'running' }, lease));
    }, plans.preparationDefinition(before.definition)), Math.min(15000, leaseMs));
    return once(async () => {
      const outcome = await runner.runPrepared({ taskId: before.task.id, runId: before.run.id, expectedTaskRevision: before.task.revision,
      expectedRunRevision: before.run.revision, expectedFencingToken: before.run.fencingToken.toFixed(0),
      holderId: work.claim.holderId, leaseMs }, prepare, signal);
      if (outcome.status === 'succeeded') {
        if (!work.sources || outcome.cleanupFailed !== 0 || outcome.completedSteps !== 1) throw new TicketsAiUnknownError('settlement');
        // 原结果 reader 在 Step/Run 落定后核原输入、当前来源和完整父成果；
        // 不在 Step 仍 RUNNING 时假造一份 SUCCEEDED projection 喂给来源口。
        const tasks = createPublicAiTaskResultReader({ db, actions: work.actions, transactions,
          resultSources: work.sources.resultSources, clock: scene.clock });
        const page = await tasks.readRunResults({ taskId: before.task.id, runId: before.run.id, limit: 1 });
        const result = page.items[0]?.result;
        if (page.hasMore || page.items.length !== 1 || page.taskStatus !== 'succeeded' || page.runStatus !== 'succeeded'
          || !result || result.status !== 'succeeded' || !result.completeMeasurement || result.errorCode !== null)
          throw new TicketsAiUnknownError('settlement');
      }
      return outcome;
    });
  } });
}
