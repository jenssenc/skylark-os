/** 原派发唤醒的显式后台端口。一次领取只办原 Task；原账未闭合绝不交接。 */
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { SecretBox } from '@rental-os/platform-server';
import type { AiTaskRunnerOutcome } from '@rental-os/platform-server/ai-runtime';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { createAiBodyStorageDatabase } from '@rental-os/ai-native-server/runtime/public-rental-adapter-ports';
import { aiCollaborationWorkerWakeup } from '@rental-os/ai-native-server/collaboration-persistence';
import { prepareInstalledAiCollaborationPlan } from '@rental-os/ai-native-server/collaboration-plan';
import { createInstalledAiCollaborationWorker } from '@rental-os/ai-native-server/public-tenant-task-authority';
import { createAiTaskTransactionBoundary } from '@rental-os/ai-native-server/task-transactions';
import { TicketsAiAuthority, TicketsAiSceneError, TicketsAiUnknownError, TICKETS_AI_TRANSACTION } from './tickets-authority.mjs';
import { createTicketsReadCollaborationScope, TICKETS_COLLABORATION_PERMISSION,
  type TicketsReadCollaborationInstallation } from './tickets-collaboration-scope.mjs';
import { createTicketsCollaborationRunner } from './tickets-collaboration-runner.mjs';
import { ticketsReadCollaborationContract } from './tickets-collaboration.mjs';
import type { TicketsCollaborationScope, TicketsCollaborationWork } from './tickets-collaboration-plan.mjs';

type Tx = Prisma.TransactionClient;
type WorkerInput = Parameters<typeof createInstalledAiCollaborationWorker>[0];
type Wake = Parameters<ReturnType<typeof createInstalledAiCollaborationWorker>['run']>[0];
type SceneArgs = ConstructorParameters<typeof TicketsAiAuthority>;
export type TicketsCollaborationBackendInput = Pick<WorkerInput, 'identity' | 'readCollaborationMemberOn' | 'assertDataAvailable'> & {
  database: PrismaClient; secrets: Pick<SecretBox, 'encrypt' | 'decrypt'>;
  tickets: SceneArgs[1]; subscriptions: SceneArgs[2]; installation: TicketsReadCollaborationInstallation; clock?: () => Date;
};
export type TicketsCollaborationBackendOutcome =
  | Readonly<{ status: 'already_claimed'; taskId: string; fence: string; nextWakeup: null; retryable: false }>
  | Readonly<{ status: 'completed'; taskId: string; outcome: AiTaskRunnerOutcome; nextWakeup: Wake | null; retryable: false }>;
const denied = () => new TicketsAiSceneError('authority_unavailable');
const unknown = () => new TicketsAiUnknownError('handoff');

type Settlement = Awaited<ReturnType<TicketsCollaborationWork['readSettlementOn']>>;
/** Core binds the original role result, not a second interpretation of either
 * platform ledger. The original worker supplies this Task's finite settlement. */
async function resultOn(tx: Tx, wake: Wake, settled: Settlement) {
  if (settled.scopeId !== wake.scopeId || settled.collaborationId !== wake.collaborationId
    || settled.nodeId !== wake.nodeId || settled.taskId !== wake.taskId || settled.modelCalls !== 0) throw denied();
  const where = { scopeId: wake.scopeId, taskId: wake.taskId, runId: settled.runId };
  const steps = await tx.aiStep.findMany({ where, take: 2 }), step = steps[0];
  if (steps.length !== 1 || !step || step.status !== 'SUCCEEDED' || !step.resultRef) throw denied();
  const artifacts = await tx.aiTaskResultArtifact.findMany({ where, take: 2 }), artifact = artifacts[0];
  if (artifacts.length !== 1 || !artifact || artifact.id !== step.resultRef || artifact.stepId !== step.id
    || artifact.actionId !== step.actionId || artifact.stepFingerprint !== step.requestFingerprint
    || artifact.outcome !== 'SUCCEEDED' || artifact.errorCode !== null || !artifact.completeMeasurement
    || artifact.contentHash !== hash(artifact.payload)) throw denied();
  return hash({ settlement: settled.fingerprint, runId: settled.runId, stepId: step.id, stepRevision: step.revision,
    resultId: artifact.id, contentHash: artifact.contentHash });
}

export function createTicketsCollaborationBackend(input: TicketsCollaborationBackendInput): Readonly<{
  run(wakeup: Wake, signal: AbortSignal): Promise<TicketsCollaborationBackendOutcome>;
  consume(wakeup: Wake, signal: AbortSignal): Promise<void>;
}> {
  const db = createAiBodyStorageDatabase(input.database, input.secrets), clock = input.clock ?? (() => new Date());
  const maximumJobs = Object.keys(ticketsReadCollaborationContract(input.installation.binding).descriptor.roles).length;
  const run = async (value: Wake, signal: AbortSignal): Promise<TicketsCollaborationBackendOutcome> => {
    const wake = aiCollaborationWorkerWakeup.parse(value), transactions = createAiTaskTransactionBoundary<Tx>();
    const scene = new TicketsAiAuthority(db, input.tickets, input.subscriptions, signal, clock);
    const scopes: TicketsCollaborationScope[] = [];
    let currentScope: TicketsCollaborationScope | undefined;
    const worker = createInstalledAiCollaborationWorker({ db, identity: input.identity, transactions,
      entryPermission: () => TICKETS_COLLABORATION_PERMISSION, binding: input.installation.binding,
      readCollaborationMemberOn: input.readCollaborationMemberOn, assertDataAvailable: input.assertDataAvailable,
      bindSources(authority) {
        const scope = createTicketsReadCollaborationScope({ scene, installation: input.installation,
          authority, readCollaborationMemberOn: input.readCollaborationMemberOn, signal });
        scopes.push(scope); currentScope = scope;
        return { assertReference: scope.assertReference, assertTaskAction: scope.assertTaskAction,
          assertNodeInput: scope.assertNodeInput, sources: scope.sources.ports };
      } });
    const scopeNow = () => { if (!currentScope || signal.aborted) throw denied(); return currentScope; };
    try {
      const completed = await worker.run(wake, async work => {
        const scope = scopeNow();
        const outcome = await createTicketsCollaborationRunner({ scene, work, scope, transactions }).run(signal);
        let closure: string | null = null;
        if (outcome.status === 'succeeded' && outcome.cleanupFailed === 0 && outcome.completedSteps === 1)
          closure = await transactions.withAiTaskTransactionAuthority(work.transaction, () => db.$transaction(tx =>
            transactions.withAiTaskTransaction(tx, { kind: 'task', taskId: work.claim.taskId }, async () => {
              const context = await work.actionOn(tx, 'read_step_terminal');
              const original = await scope.taskOn(tx, context, work.claim.taskId);
              await scope.currentOn(tx, context, original);
              return resultOn(tx, wake, await work.readSettlementOn(tx));
            }), TICKETS_AI_TRANSACTION));
        return { claim: work.claim, outcome, closure };
      }, signal);
      if ('status' in completed) return { ...completed, nextWakeup: null, retryable: false };
      let nextWakeup: Wake | null = null;
      if (completed.closure && wake.nodeId !== 'coordinator:1') nextWakeup = await worker.controlRoot(wake, completed.claim, async control => {
        const scope = scopeNow();
        const own = <T,>(consume: (tx: Tx) => Promise<T>) => transactions.withAiTaskTransactionAuthority(control.transaction, () =>
          db.$transaction(tx => transactions.withAiTaskTransaction(tx, { kind: 'task_control', taskId: wake.collaborationId },
            () => consume(tx)), TICKETS_AI_TRANSACTION));
        const originalOn = async (tx: Tx) => {
          const context = await control.actionOn(tx, 'transition_task');
          const original = await scope.taskOn(tx, context, wake.collaborationId);
          await scope.currentOn(tx, context, original);
          const history = await scope.historyOn(tx, context, wake.collaborationId);
          if (await resultOn(tx, wake, await control.readSettlementOn(tx)) !== completed.closure)
            throw unknown();
          return { context, original, history };
        };
        const prepared = await own(async tx => {
          const { original, history } = await originalOn(tx);
          if (history.root.revision !== completed.claim.revision || history.root.planRevision !== wake.planRevision
            || history.dispatches.some(row => row.nodeId === 'coordinator:1')) throw denied();
          const proposal = { contractVersion: history.plan.contractVersion, expectedRevision: history.plan.revision,
            nodes: history.plan.nodes.map(node => ({ role: node.role, generation: node.generation })) };
          const plan = prepareInstalledAiCollaborationPlan({ binding: input.installation.binding,
            rootBinding: { root: history.root, task: history.task }, currentPlan: history.plan,
            dispatchedNodes: new Set(history.dispatches.map(row => row.nodeId)), proposal });
          const inputs = new Map<string, { inputHash: string; inputRevision: number }>();
          for (const node of plan.nodes) {
            const dispatched = history.dispatches.find(row => row.nodeId === node.nodeId);
            if (dispatched) {
              // 保留已派发上游的旧 manifest；新计划不改写已测量过的输入。
              inputs.set(node.nodeId, { inputHash: dispatched.inputHash, inputRevision: dispatched.inputRevision });
              continue;
            }
            const parents = await scope.parentsOn(tx, history, plan, node.nodeId);
            const source = scope.sources.prepareInput({ scopeId: history.who.scopeId,
              goalHash: original.row.contentHash, basis: original.payload.basis, plan, nodeId: node.nodeId, parents });
            if (!source.manifest) throw unknown();
            scope.prepared.set(source.input.inputHash, { basis: original.payload.basis, manifest: source.manifest }); inputs.set(node.nodeId, source.input);
          }
          return { proposal, inputs, expectedRevision: history.root.revision };
        });
        const accepted = await control.collaboration.replacePlan({ collaborationId: wake.collaborationId,
          expectedRevision: prepared.expectedRevision }, prepared.proposal, prepared.inputs);
        if (accepted.replayed || accepted.revision !== prepared.expectedRevision + 1) throw unknown();
        return own(async tx => {
          const { original, history } = await originalOn(tx);
          if (history.root.revision !== accepted.revision || history.root.planRevision !== accepted.plan.revision
            || history.task.status !== 'QUEUED') throw denied();
          const runs = await tx.aiRun.findMany({ where: { scopeId: wake.scopeId, taskId: history.task.id }, take: 2 });
          if (runs.length !== 1 || runs[0].status !== 'QUEUED' || runs[0].sequence !== 1
            || runs[0].fencingToken.toFixed(0) !== '0' || runs[0].leaseOwnerId !== null || runs[0].leaseExpiresAt !== null
            || runs[0].inputReceiptId || runs[0].resourceOriginRunId) throw denied();
          const holderId = 'tickets-collaboration:' + randomUUID();
          const leaseExpiresAt = new Date(Math.min(clock().getTime() + 30_000, original.row.expiresAt.getTime(), history.root.expiresAt.getTime()));
          if (leaseExpiresAt.getTime() - clock().getTime() < 1000) throw denied();
          const registered = await control.collaboration.registerDispatchOn(tx, { collaborationId: history.root.id,
            expectedRevision: history.root.revision, planRevision: history.root.planRevision,
            nodeId: 'coordinator:1', taskId: history.task.id, holderId, leaseExpiresAt });
          if (registered.replayed || registered.taskId !== history.task.id || registered.fence !== '1') throw unknown();
          const after = await scope.historyOn(tx, await control.actionOn(tx, 'transition_task'), history.root.id);
          const dispatch = after.dispatches.find(row => row.nodeId === 'coordinator:1');
          if (!dispatch || dispatch.taskId !== history.task.id || dispatch.dispatchKey !== registered.dispatchKey
            || dispatch.fence !== 1n || dispatch.holderId !== holderId || dispatch.leaseExpiresAt.getTime() !== leaseExpiresAt.getTime()
            || after.root.revision !== accepted.revision + 1 || after.root.planRevision !== accepted.plan.revision) throw unknown();
          return aiCollaborationWorkerWakeup.parse({ scopeId: wake.scopeId, tenantId: wake.tenantId,
            collaborationId: history.root.id, nodeId: dispatch.nodeId, taskId: dispatch.taskId, dispatchKey: dispatch.dispatchKey,
            expectedRevision: after.root.revision, planRevision: after.root.planRevision, expectedFence: dispatch.fence.toString(),
            holderId, leaseExpiresAt });
        });
      }, signal);
      return { status: 'completed', taskId: wake.taskId, outcome: completed.outcome, nextWakeup, retryable: false };
    } finally { for (const scope of scopes) scope.clear(); }
  };
  return Object.freeze({ run, async consume(value: Wake, signal: AbortSignal): Promise<void> {
    // 岗位顺序与有限后继属于 Core；宿主不复制节点数或选择下一岗位。
    let wakeup: Wake | null = value;
    for (let jobs = 0; wakeup && jobs < maximumJobs; jobs++) wakeup = (await run(wakeup, signal)).nextWakeup;
    if (wakeup) throw unknown();
  } });
}
