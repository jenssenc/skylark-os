/** Original durable effect measurement for a public Runner host. Registered
 * executors own real tool calls; models use the same Gateway and its original
 * dispatch records. Nothing here registers HTTP or starts a provider. */
import type { Prisma } from '@prisma/client';
import { isStrictAiTaskTransactionBoundary } from './task-transactions';
import { createCapabilityExecutionCoordinator, type CapabilityExecutionPorts, type RuntimeCapabilityRef } from './runtime/capability-execution-channel';
import { createApprovedCommitDispatcher, type ApprovedCommitStep } from './runtime/goal-delivery-coordinator';
import { createPrismaOriginalCommitOperationSource, type CoreOriginalCommitReceiptPort,
  type PrismaOriginalCommitOperationPorts } from './runtime/prisma-commit-operation-authority';
import { createPublicAiTaskRunnerResources } from './task-runner-resources';
import { AiTaskExecutionBudgetError } from './task-resource-ledger';
import { TaskPersistenceRepository, type AiTaskRepositoryAuthority } from './runtime/task-persistence.repository';
import { TaskRunEvidenceRepository, type TaskCommitStepBinding } from './runtime/runner/task-run-evidence.repository';
import { TaskMeasuredEffects, type TaskInputAnswer, type TaskRegisteredExecutor,
  originalTaskMeasuredEffectObservation, type EffectReadDiagnostic, type AiTaskExecutionAuthorization,
  type TaskCommitExecution } from './runtime/runner/task-measured-effects';
import type { GatewayDispatchEvidenceSource } from './runtime/budget/gateway-dispatch-evidence.ports';
import type { TaskInputReader } from './runtime/task-input/task-input-context.ports';
import { createPrismaGuiFenceStore } from './runtime/gui-takeover-fence';

export type { TaskRegisteredExecutor, AiTaskExecutionAuthorization };
export type { TaskCommitBasis } from './runtime/runner/task-measured-effects';
export { readCurrentAiTaskFirstEffectIn, type CurrentTaskFirstEffectReference } from './runtime/runner/task-run-evidence.repository';
export type { TaskCommitStepBinding };
export type { GatewayDispatchEvidenceSource, BudgetEvidenceBinding } from './runtime/budget/gateway-dispatch-evidence.ports';
export type { AiTaskRunnerObservedResult } from './runtime/runner/task-observed-result';

type Resources = Omit<Parameters<typeof createPublicAiTaskRunnerResources>[0], 'tasks' | 'bindEffectEvidence'>;
type DispatcherPorts = Parameters<typeof createApprovedCommitDispatcher>[0];

/** An exact installed commit capability's original input and receipt readers.
 * No second writer: the registered commitWithResult tool consumes this basis. */
export interface TaskApprovedCommitPort {
  capability: RuntimeCapabilityRef;
  readInputIn(transaction: Prisma.TransactionClient, step: TaskCommitStepBinding): Promise<
    Pick<ApprovedCommitStep<unknown>, 'input' | 'idempotencyKey' | 'satisfiedCheckpoints' | 'evidenceSnapshots'>
    & { expectedRevision: string; approvalProof: NonNullable<ApprovedCommitStep<unknown>['approvalProof']> }>;
  coreReceipts: CoreOriginalCommitReceiptPort<Prisma.InputJsonValue>;
}
export type TaskApprovedCommitConfiguration = Required<Pick<DispatcherPorts, 'fence' | 'fenceInTransaction'>> & {
  ports: readonly TaskApprovedCommitPort[];
  resolveExecutionContext: PrismaOriginalCommitOperationPorts<unknown>['resolveExecutionContext'];
};

/** Compose resource and effect participants with the same database, clock and
 * transaction. Start/capture requires current work authority; reading and
 * recording an original result keep their separate permissions. */
export function createPublicAiTaskMeasuredRunnerPorts<Answer = TaskInputAnswer>(input: Resources & {
  actions: AiTaskRepositoryAuthority;
  execution: AiTaskExecutionAuthorization;
  tools: TaskRegisteredExecutor<Answer>;
  /** Bind the original registered tool to its declared effect and receipt. */
  capabilities?: CapabilityExecutionPorts<Prisma.TransactionClient>;
  /** Explicit formal-commit selection. Missing original input, C05, Core
   * receipts or same-Native control/read authority never becomes an executor. */
  commits?: TaskApprovedCommitConfiguration;
  dispatchEvidence?: GatewayDispatchEvidenceSource;
  inputs?: TaskInputReader<Answer>;
  /** Explicit non-model/non-confirmation static tools, using the same bound
   * public tenant actionOn authority for each independent Native read. */
  nativeEffectReads?: { authority: object; tools: readonly { code: string; version: string }[] };
  effectDiagnostic?(event: EffectReadDiagnostic): void;
}) {
  if (!isStrictAiTaskTransactionBoundary(input?.transactions) || typeof input.actions?.resolve !== 'function'
    || typeof input.execution?.authorize !== 'function' || typeof input.tools?.resolve !== 'function'
    || input.invocations && typeof input.dispatchEvidence?.readDispatch !== 'function')
    throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
  const { db, scopes, transactions, planAuthority, controlResourceOrigin, monotonic, dispatchEvidence } = input;
  const wall = input.wall ?? (() => new Date());
  const tasks = new TaskPersistenceRepository(db, input.actions, wall, transactions);
  const evidence = new TaskRunEvidenceRepository(db, scopes, planAuthority, wall, monotonic,
    dispatchEvidence, controlResourceOrigin, transactions, true);
  const { plans, resources } = createPublicAiTaskRunnerResources({ ...input, wall, tasks, bindEffectEvidence(observe) {
    evidence.bindToolActivityObserver(observe);
    return evidence;
  } });
  const channel = input.capabilities && createCapabilityExecutionCoordinator(input.capabilities);
  let commits: TaskCommitExecution | undefined;
  if (input.commits) {
    const configured = input.commits;
    if (!channel || !Array.isArray(configured.ports) || !configured.ports.length || configured.ports.length > 64)
      throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    const resolveExecutionContext = typeof configured.resolveExecutionContext === 'function'
      ? configured.resolveExecutionContext.bind(configured) : undefined;
    const fence = configured.fence, fenceInTransaction = typeof configured.fenceInTransaction === 'function'
      ? configured.fenceInTransaction.bind(configured) : undefined;
    const ready = !!resolveExecutionContext && !!fenceInTransaction && typeof fence?.assertDispatchAllowed === 'function'
      && typeof fence.assertEvidenceFreshForCommit === 'function';
    const selected = new Map<string, { capability: RuntimeCapabilityRef; readInputIn?: TaskApprovedCommitPort['readInputIn'];
      coreReceipts?: CoreOriginalCommitReceiptPort<Prisma.InputJsonValue> }>();
    for (const port of configured.ports) {
      if (!port?.capability) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      const matches = input.capabilities!.registeredCapabilities.filter(item => item.id === port.capability.id
        && item.version === port.capability.version);
      const descriptor = matches[0], receipts = port.coreReceipts;
      if (matches.length !== 1 || descriptor.effectLevel !== 'commit' || !descriptor.reconcileRead)
        throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      const capability = Object.freeze({ id: descriptor.id, version: descriptor.version });
      const key = JSON.stringify([descriptor.tool.code, descriptor.tool.version]);
      if (selected.has(key)) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      // Keep an unavailable selection so this exact tool cannot fall through;
      // unrelated tools and original artifact reads remain usable.
      selected.set(key, { capability });
      if (!ready || typeof port.readInputIn !== 'function' || typeof receipts?.resolveReconcileRead !== 'function'
        || typeof receipts.readOriginalReceipt !== 'function' || typeof receipts.readOriginalReceiptIn !== 'function'
        || typeof receipts.assertNotCommittedInTransaction !== 'function') continue;
      const originalRead = receipts.resolveReconcileRead(capability);
      if (!originalRead || originalRead.id !== descriptor.reconcileRead.id || originalRead.version !== descriptor.reconcileRead.version) continue;
      selected.set(key, { capability, readInputIn: port.readInputIn.bind(port), coreReceipts: {
        resolveReconcileRead: receipts.resolveReconcileRead.bind(receipts),
        readOriginalReceipt: receipts.readOriginalReceipt.bind(receipts),
        readOriginalReceiptIn: receipts.readOriginalReceiptIn.bind(receipts),
        assertNotCommittedInTransaction: receipts.assertNotCommittedInTransaction.bind(receipts) } });
    }
    commits = {
      forTool(code, version) {
        const port = selected.get(JSON.stringify([code, version]));
        if (port && (!port.readInputIn || !port.coreReceipts)) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
        return port?.capability;
      },
      async executeIn(transaction, step, guiFence, signal, execute) {
        const port = [...selected.values()].find(item => item.capability.id === step.capability.id
          && item.capability.version === step.capability.version);
        if (!port?.readInputIn || !port.coreReceipts || !resolveExecutionContext || !fenceInTransaction || signal.aborted)
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        const source = structuredClone(await port.readInputIn(transaction, structuredClone(step)));
        if (!source.approvalProof || typeof source.expectedRevision !== 'string')
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        const dispatcher = createApprovedCommitDispatcher({ channel, fence, fenceInTransaction,
          originalOperations: createPrismaOriginalCommitOperationSource({ db, resolveExecutionContext,
            coreReceipts: port.coreReceipts, currentRun: { lease: step.lease, plans, transactions }, clock: wall }) });
        const report = await dispatcher.dispatchSteps({ tenantId: step.tenantId, taskId: step.taskId, runId: step.runId,
          transaction, lease: step.lease, expectedFencingToken: guiFence, signal,
          steps: [{ ...source, stepId: step.stepId, actionId: step.actionId, capability: step.capability,
            stepRevision: step.stepRevision, planRevision: step.planRevision, planVersion: step.planVersion }],
          async executor(native, _step, basis) {
            if (native !== transaction) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
            const result = await execute(basis);
            if (result.kind !== 'succeeded') throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
            return result.payload;
          } });
        if (report.outcome !== 'all_committed' || report.steps.length !== 1 || report.steps[0].status !== 'committed'
          || report.committedReceipts.length !== 1) {
          if (report.unknownKeysRequiringReconcile.length) throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
          const rejected = report.steps[0];
          throw new AiTaskExecutionBudgetError(rejected?.status === 'rejected' && rejected.code === 'AI_REVISION_CONFLICT'
            ? 'AI_REVISION_CONFLICT' : 'AI_ACCESS_DENIED');
        }
        return { kind: 'succeeded', payload: report.committedReceipts[0].output };
      }
    };
  }
  if (input.nativeEffectReads && input.invocations) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
  const nativeObservation = input.nativeEffectReads ? originalTaskMeasuredEffectObservation({
    db, tasks, evidence, transactions, actions: input.actions, execution: input.execution, ...input.nativeEffectReads }) : undefined;
  const effects = new TaskMeasuredEffects(db, tasks, evidence, input.tools, input.execution, input.inputs, wall, () => false, true,
    nativeObservation, input.effectDiagnostic, channel,
    async (taskId, tenantId, tx) => {
      // Platform-only tasks have no tenant GUI fence. Tenant writes read the
      // original store, in the same Native as their Core receipt when supplied.
      if (!tenantId) return 0;
      const fence = await createPrismaGuiFenceStore({ db: tx ?? db, clock: wall }).get(tenantId, taskId);
      if (fence && fence.controlState !== 'active')
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      return fence?.fencingToken ?? 1;
    }, commits);
  return Object.freeze({ plans, resources, effects, tasks: {
    readMetadata: tasks.readMetadata.bind(tasks), claimRun: tasks.claimRun.bind(tasks), claimRecoveryRun: tasks.claimRecoveryRun.bind(tasks),
    assertRecoveryRun: tasks.assertRecoveryRun.bind(tasks), releaseRun: tasks.releaseRun.bind(tasks)
  } });
}
