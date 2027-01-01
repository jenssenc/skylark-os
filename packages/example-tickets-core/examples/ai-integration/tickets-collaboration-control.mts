/** 原工单双岗的显式控制参加者。查询不补派；控制只改原公共 GUI 围栏。
 * 续接保留原 Task/Run/计划/派发，实际领取只由现有 Worker 的 newWorkOnly 裁定。 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { TicketsCollaborationControlCommand, TicketsCollaborationControlState, TicketsCollaborationControlResult,
  TicketsReadCollaborationControlContract } from '@rental-os/example-tickets-core/ai-http';
export type { TicketsCollaborationControlAction, TicketsCollaborationControlCommand, TicketsCollaborationControlState,
  TicketsCollaborationControlResult, TicketsReadCollaborationControlContract } from '@rental-os/example-tickets-core/ai-http';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { aiCollaborationWorkerWakeup, observeAiCollaborationSessionOn,
  type createInstalledAiCollaborationPersistence } from '@rental-os/ai-native-server/collaboration-persistence';
import { readAiCollaborationPolicySnapshot, collaborationQueueDeadline } from '@rental-os/ai-native-server/collaboration-policy';
import { createPrismaGuiFenceStore } from '@rental-os/ai-native-server/runtime/gui-takeover-fence';
import { TicketsAiSceneError, TicketsAiUnknownError, TICKETS_AI_TRANSACTION,
  type TicketsAiAuthority, type TicketsBoundAuthority } from './tickets-authority.mjs';
import type { createTicketsReadCollaborationScope } from './tickets-collaboration-scope.mjs';

type Tx = Prisma.TransactionClient;
type Scope = ReturnType<typeof createTicketsReadCollaborationScope>;
type History = Awaited<ReturnType<Scope['historyOn']>>;
type Wakeup = ReturnType<typeof aiCollaborationWorkerWakeup.parse>;
const changed = () => new TicketsAiSceneError('basis_changed', 'AI_REVISION_CONFLICT');
const denied = () => new TicketsAiSceneError('permission_denied', 'AI_ACCESS_DENIED');
const unavailable = () => new TicketsAiSceneError('original_evidence_unavailable');
type Reason = TicketsCollaborationControlState['recovery']['reason'];

export function createTicketsReadCollaborationControl(input: { scene: TicketsAiAuthority; bound: TicketsBoundAuthority;
  scope: Scope; collaboration: Pick<ReturnType<typeof createInstalledAiCollaborationPersistence>, 'control'>;
  contract: TicketsReadCollaborationControlContract; onWakeup?: (wakeup: Wakeup) => void }) {
  const { scene, bound, scope, collaboration, contract } = input, db = scene.database;
  const transaction = <T,>(consume: (tx: Tx) => Promise<T>) => db.$transaction(consume, TICKETS_AI_TRANSACTION);
  const blocked = (reason: Reason): TicketsCollaborationControlState['recovery'] => ({ state: 'blocked', reason });

  async function snapshotOn(tx: Tx, taskId: string) {
    const context = await bound.readActionOn(tx, taskId, 'read_metadata');
    const history = await scope.historyOn(tx, context, taskId);
    await scope.originalReadOn(tx, context, history);
    const gui = await createPrismaGuiFenceStore({ db: tx, clock: scene.clock }).get(history.who.principal.tenantId, taskId);
    if (gui && gui.activeOwnerSubjectId !== history.who.actorId) throw denied();
    const node = history.plan.nodes.find(item => item.role === 'receipt' && item.generation === 1 && !item.dependsOn.length);
    const dispatch = history.dispatches.find(item => item.nodeId === node?.nodeId);
    const policy = readAiCollaborationPolicySnapshot(history.root);
    const session = await observeAiCollaborationSessionOn(tx, history.root, bound, scene.clock);
    const expiresAt = new Date(Math.min(history.row.expiresAt.getTime(), history.root.expiresAt.getTime(),
      session.state === 'current' ? session.expiresAt.getTime() : -Infinity));
    const now = scene.clock(), queueDeadline = dispatch && collaborationQueueDeadline(dispatch.createdAt, policy.maxQueueMs);
    let recovery = blocked('evidence_unavailable');
    if (!dispatch) recovery = blocked('not_registered');
    else if (session.state !== 'current') recovery = blocked('authority_unavailable');
    else if (history.root.cancelRequestedAt || gui?.controlState === 'cancelled' || expiresAt <= now || !queueDeadline || now >= queueDeadline)
      recovery = blocked('window_closed');
    else if (history.root.planRevision !== 1 || history.plan.nodes.length !== 2 || history.dispatches.length !== 1
      || dispatch.planRevision !== history.root.planRevision || dispatch.taskId === taskId || dispatch.dispatchKey !== node?.dispatchKey)
      recovery = blocked('evidence_unavailable');
    else if (dispatch.leaseExpiresAt > now) recovery = blocked('lease_active');
    else if (gui?.inFlightUnknownKeys.length || gui && Object.keys(gui.observedBusinessObjects).length) recovery = blocked('unsettled');
    else {
      const ids = [taskId, dispatch.taskId], runs = [];
      let reason: Reason | null = null;
      for (const id of ids) {
        const actor = await bound.readActionOn(tx, id, 'read_metadata'), original = await scope.taskOn(tx, actor, id);
        await scope.originalReadOn(tx, actor, original);
        const saved = await tx.aiRun.findMany({ where: { scopeId: history.who.scopeId, taskId: id }, take: 2 });
        if (original.task.status !== 'QUEUED' || original.task.revision !== 1 || original.task.cancelRequestedAt
          || saved.length !== 1 || saved[0].status !== 'QUEUED' || saved[0].sequence !== 1 || saved[0].revision !== 1
          || saved[0].actorKind !== 'USER' || saved[0].actorId !== history.who.actorId || saved[0].fencingToken.toFixed(0) !== '0'
          || saved[0].leaseOwnerId !== null || saved[0].leaseExpiresAt !== null || saved[0].startedAt !== null || saved[0].endedAt !== null
          || saved[0].inputReceiptId || saved[0].resourceOriginRunId) { reason = 'already_started'; break; }
        runs.push(saved[0].id);
        const key = { scopeId: history.who.scopeId, taskId: id };
        // Strict absence is only the first-start precondition. The public resume
        // service rechecks the original unsettled ledger under its own root lock.
        for (const read of [() => tx.aiStep.findFirst({ where: key }), () => tx.aiTaskExecutionCharge.findFirst({ where: key }),
          () => tx.aiTaskExecutionBudget.findFirst({ where: key }), () => tx.aiTaskRunPlan.findFirst({ where: key }),
          () => tx.aiTaskRunPreparation.findFirst({ where: key }), () => tx.aiTaskRunOverhead.findFirst({ where: key }),
          () => tx.aiGatewayInvocation.findFirst({ where: key }), () => tx.aiTaskResultArtifact.findFirst({ where: key }),
          () => tx.aiApprovalConsumption.findFirst({ where: key }), () => tx.aiTaskExecutionPhaseStart.findFirst({ where: key })]) {
          if (await read()) { reason = 'unsettled'; break; }
        }
        if (reason) break;
      }
      if (!reason && await tx.aiBudgetReservation.findFirst({ where: { scopeId: history.who.scopeId, OR: [
        { runId: { in: runs } }, { accountingReceipts: { some: { scopeId: history.who.scopeId, taskId: { in: ids } } } }
      ] }, select: { id: true } })) reason = 'unsettled';
      if (reason) recovery = blocked(reason);
      else {
        try { await scope.currentOn(tx, context, history); recovery = { state: 'available', reason: 'never_started' }; }
        catch (error) {
          if (error instanceof TicketsAiSceneError) recovery = blocked('authority_unavailable'); else throw error;
        }
      }
    }
    await scope.originalReadOn(tx, await bound.principalOn(tx), history);
    const state: TicketsCollaborationControlState = { taskId, collaborationRevision: history.root.revision, planRevision: history.root.planRevision,
      controlRevision: gui?.controlRevision ?? 0, controlState: gui?.controlState ?? 'active', receiptTaskId: dispatch?.taskId ?? null,
      recovery, retryable: false, executionGranted: false };
    return { state, history, dispatch, node, expiresAt, queueDeadline, policy, gui };
  }
  type Snapshot = Awaited<ReturnType<typeof snapshotOn>>;
  function evidence(saved: Snapshot) {
    return hash([saved.state, saved.history.row.contentHash, saved.history.task.revision, saved.history.task.status, saved.dispatch && {
      nodeId: saved.dispatch.nodeId, taskId: saved.dispatch.taskId, dispatchKey: saved.dispatch.dispatchKey,
      inputHash: saved.dispatch.inputHash, inputRevision: saved.dispatch.inputRevision, fence: String(saved.dispatch.fence),
      holderId: saved.dispatch.holderId, leaseExpiresAt: saved.dispatch.leaseExpiresAt.toISOString() }]);
  }
  async function snapshot(taskId: string) {
    const before = await transaction(tx => snapshotOn(tx, taskId)), after = await transaction(tx => snapshotOn(tx, taskId));
    if (evidence(before) !== evidence(after)) throw changed();
    bound.assertCurrent(); scene.active(); return after;
  }
  function expect(saved: Snapshot, command: Omit<TicketsCollaborationControlCommand, 'action'>) {
    if (saved.history.root.id !== command.taskId || saved.state.collaborationRevision !== command.expectedRevision
      || saved.state.planRevision !== command.planRevision || saved.state.controlRevision !== command.expectedControlRevision) throw changed();
  }
  return Object.freeze({
    async controlState(value: unknown) {
      const command = contract.inputs.controlState.parse(value);
      return contract.responses.controlState.parse((await snapshot(command.taskId)).state);
    },
    async control(value: unknown) {
      const command = contract.inputs.control.parse(value), before = await snapshot(command.taskId);
      expect(before, command);
      const response = (saved: Snapshot, wakeup: TicketsCollaborationControlResult['wakeup']) =>
        contract.responses.control.parse({ ...saved.state, action: command.action, wakeup });
      if (command.action === 'resume' && before.state.recovery.state !== 'available') return response(before, 'not_sent');
      if (command.action === 'resume' && typeof input.onWakeup !== 'function') throw new TicketsAiSceneError('authority_unavailable');
      let revision = command.expectedRevision, controlRevision = command.expectedControlRevision;
      const args = () => ({ collaborationId: command.taskId, expectedRevision: revision, expectedControlRevision: controlRevision });
      // This local candidate can only be established inside this invocation's
      // fresh resume Native, after public control's receipt/CAS replay checks.
      // A returned control record alone cannot prove that this call resumed it.
      let resumed: { operationId: string; source: string } | undefined;
      const originalDispatch = ({ history, dispatch }: Snapshot) => hash({ plan: history.plan, dispatch: dispatch && {
        scopeId: dispatch.scopeId, collaborationId: dispatch.collaborationId, nodeId: dispatch.nodeId, taskId: dispatch.taskId,
        dispatchKey: dispatch.dispatchKey, planRevision: dispatch.planRevision, inputRevision: dispatch.inputRevision,
        inputHash: dispatch.inputHash, grantId: dispatch.grantId, fence: String(dispatch.fence), holderId: dispatch.holderId,
        createdAt: dispatch.createdAt.toISOString(), leaseExpiresAt: dispatch.leaseExpiresAt.toISOString() } });
      const verify = async (tx: Tx, root: Readonly<History['root']>) => {
        const current = await snapshotOn(tx, command.taskId);
        expect(current, { ...command, expectedRevision: revision, expectedControlRevision: controlRevision });
        if (root.id !== current.history.root.id || root.revision !== revision || current.state.recovery.state !== 'available'
          || !current.gui || !['paused', 'taken_over_by_human'].includes(current.gui.controlState)) throw changed();
        const identity = { tenantId: current.history.who.principal.tenantId, subjectId: current.history.who.actorId, workspaceId: null };
        const operationId = hash([identity, { ...args(), action: 'resume' }]);
        if (await createPrismaGuiFenceStore({ db: tx, clock: scene.clock }).findOperationReceipt(identity.tenantId, command.taskId, operationId))
          throw changed();
        resumed = { operationId, source: originalDispatch(current) };
      };
      try {
        // A lost initial wakeup has no GUI control row. Only an expired original
        // dispatch may establish a pause, then explicitly resume through the
        // public control service. This never revokes a live holder to steal work.
        if (command.action === 'resume' && before.state.controlState === 'active') {
          const paused = await collaboration.control({ ...args(), action: 'pause' }, verify);
          if (paused.controlRevision !== controlRevision + 1 || paused.controlState !== 'paused') throw changed();
          revision++; controlRevision++;
        }
        const controlled = await collaboration.control({ ...args(), action: command.action }, verify);
        if (controlled.controlRevision !== controlRevision + 1) throw changed();
        const after = await transaction(async tx => {
          const saved = await snapshotOn(tx, command.taskId);
          if (resumed) {
            const receipt = await createPrismaGuiFenceStore({ db: tx, clock: scene.clock })
              .findOperationReceipt(saved.history.who.principal.tenantId, command.taskId, resumed.operationId);
            if (!receipt?.ok || receipt.record.controlState !== 'active' || receipt.record.controlRevision !== controlRevision + 1
              || saved.gui?.lastControlOperationId !== resumed.operationId || hash(receipt.record) !== hash(saved.gui)
              || originalDispatch(saved) !== resumed.source) throw changed();
          }
          return saved;
        });
        expect(after, { ...command, expectedRevision: revision + 1, expectedControlRevision: controlRevision + 1 });
        if (command.action === 'human_takeover') return response(after, 'not_sent');
        // Public control may return the previous result before verifyBasis.
        // Concurrent callers and replay must only observe, never hand off again.
        if (!resumed) return response(after, 'not_sent');
        if (controlled.controlState !== 'active' || after.state.recovery.state !== 'available' || !after.dispatch || !after.node
          || after.state.receiptTaskId !== before.state.receiptTaskId) throw changed();
        const leaseExpiresAt = new Date(Math.min(scene.clock().getTime() + after.policy.maxLeaseMs, after.expiresAt.getTime(),
          after.queueDeadline!.getTime()));
        if (!(leaseExpiresAt > scene.clock())) throw unavailable();
        const wakeup = aiCollaborationWorkerWakeup.parse({ scopeId: after.history.who.scopeId, tenantId: after.history.who.principal.tenantId,
          collaborationId: command.taskId, expectedRevision: after.state.collaborationRevision, planRevision: after.state.planRevision,
          nodeId: after.node.nodeId, taskId: after.dispatch.taskId, dispatchKey: after.dispatch.dispatchKey,
          expectedFence: String(after.dispatch.fence), holderId: 'tickets-collaboration:' + randomUUID(), leaseExpiresAt });
        // No claim here: the existing Worker alone runs claimDispatch(newWorkOnly).
        // An uncertain commit or callback exits without retry; old CAS/replays
        // cannot reach this handoff, and a racing holder is rejected by that claim.
        bound.assertCurrent(); scene.active(); input.onWakeup!(wakeup);
        return response(after, 'forwarded');
      } catch (error) { throw new TicketsAiUnknownError(undefined, error); }
    },
  });
}
