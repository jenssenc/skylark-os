'use strict';
/** 独占 Rental 新装库的合成账。原订单、批准消费和用量都随库恢复，不调用模型、启动执行器或重发未决操作。 */
const assert = require('node:assert/strict');
const { requestFingerprint } = require('@rental-os/platform-contracts/request-fingerprint');
const { aiPersistenceScopeColumns } = require('@rental-os/ai-native-server/task-steps');
const { ApprovalConsumptionPersistenceRepository } = require('@rental-os/ai-native-server/runtime/public-approval-persistence');
const { createPublicBudgetLedger } = require('@rental-os/ai-native-server/runtime/budget/public-budget-ledger');
// dev:prepare 只生成公共包。经既有加载器核对本次兼容源码，不能借用历史 dist。
const { loadRental } = require('./ai-native/rental-workspace-source.cjs');
const { PrismaAiApprovalConsumptionRepository } = loadRental('@rental-os/rental-legacy-ai-server/runtime/prisma-approval-consumption.repository');

const scopeId = 'restore-scope', sceneCode = 'restore-quote';
const action = { scopeId, taskId: 'restore-task', proposalId: 'restore-proposal', proposalRevision: 1, actionId: 'restore-create' };
const calls = ['settled', 'pending_reconciliation'];
function association({ tenantId, workspaceId }, status) {
  const requestId = 'call-' + status;
  return { scope: { kind: 'workspace', tenantId, workspaceId }, requestId, runId: 'run-' + status,
    stepId: 'step-' + status, actionId: 'model-' + status, idempotencyKey: requestId,
    config: { configId: 'restore-config', configRevision: 1 }, priceVersion: 'restore-price' };
}
const consumption = original => ({ ...action, actionFingerprint: original.requestHash,
  approvalId: 'restore-approval', businessIdempotencyKey: original.key });

async function seed(tx, original) {
  const { tenantId, workspaceId, orderId, requestHash, quoteId } = original;
  const { createdBy: actorId } = await tx.rentalOrder.findFirstOrThrow({ where: { tenantId, workspaceId, id: orderId } });
  const now = new Date(), expiresAt = new Date(now.getTime() + 3600000);
  const actor = { actorKind: 'USER', actorId, audience: 'STAFF' };
  const scope = aiPersistenceScopeColumns({ kind: 'workspace', tenantId, workspaceId });
  await tx.aiScope.create({ data: { id: scopeId, ...scope } });
  for (const status of calls) {
    const settled = status === 'settled', taskId = settled ? action.taskId : 'pending-task';
    const { requestId, runId, stepId, actionId, idempotencyKey, config, priceVersion } = association(original, status);
    const taskStatus = settled ? 'SUCCEEDED' : 'WAITING_EXTERNAL';
    const bill = { scopeId, scopeKind: scope.kind, tenantId };
    const fingerprint = requestFingerprint({ requestId, stepId, actionId });
    await tx.aiTask.create({ data: { id: taskId, scopeId, scopeKind: scope.kind, sceneCode, sceneVersion: '1',
      contractVersion: 'ain-c03-draft-1', audience: actor.audience, ownerKind: actor.actorKind, ownerId: actorId,
      traceId: 'trace-' + taskId, status: taskStatus, resultRef: settled ? orderId : null } });
    await tx.aiRun.create({ data: { scopeId, taskId, id: runId, sequence: 1, actorKind: actor.actorKind,
      actorId, authorizedAt: now, status: taskStatus, fencingToken: 1 } });
    await tx.aiStep.create({ data: { scopeId, taskId, runId, id: stepId, actionId, sequence: 1, requestFingerprint: fingerprint,
      toolCode: 'restore-model', toolVersion: '1', status: settled ? 'SUCCEEDED' : 'UNKNOWN', effect: settled ? 'COMMITTED' : 'POSSIBLE',
      resultRef: settled ? requestId : null, errorCode: settled ? null : 'AI_RESULT_UNKNOWN' } });
    // 任务活动时间与模型用量分开保留。未决预留即使已过期也没有实际用量或结清事件。
    await tx.aiTaskExecutionBudget.create({ data: { scopeId, taskId, policyVersion: '1', policyFingerprint: fingerprint,
      maxSteps: 8n, maxCalls: 4n, maxActiveMs: 10000n, maxOutputBytes: 4096n,
      consumedActiveMs: settled ? 850n : 0n, reservedActiveMs: settled ? 0n : 1000n } });
    await tx.aiTaskExecutionCharge.create({ data: { scopeId, taskId, runId, stepId, actionId, chargeId: 'time-' + taskId,
      leaseOwnerId: 'restore-worker', fencingToken: 1, requestFingerprint: fingerprint, resource: 'ACTIVE_MS', amount: 1000n,
      status: settled ? 'RECORDED' : 'UNKNOWN', actualAmount: settled ? 850n : null } });
    const reservationId = 'usage-' + status;
    await tx.aiBudgetReservation.create({ data: { ...bill, id: reservationId, workspaceId, sceneCode, actorId, requestId,
      runId, stepId, actionId, callId: requestId, idempotencyKey, requestHash: fingerprint, configRevision: config.configRevision,
      configurationHash: requestFingerprint(config), priceVersion, unitKind: 'tokens', reservedTokens: 128n, status,
      expiresAt: new Date(now.getTime() - 1), dispatchState: settled ? 'completed' : 'unknown',
      actualTokens: settled ? 37n : null, settledAt: settled ? now : null, unknownReason: settled ? null : 'result_unknown' } });
    await tx.aiBudgetLedgerEntry.createMany({ data: [
      { ...bill, reservationId, eventKey: 'dispatch', kind: 'dispatch' },
      { ...bill, reservationId, eventKey: 'outcome', kind: settled ? 'settle' : 'unknown', inputTokens: settled ? 37n : null,
        evidenceHash: settled ? fingerprint : null, reason: settled ? null : 'result_unknown' }
    ] });
  }
  const { taskId, proposalId, proposalRevision: revision } = action;
  await tx.aiStep.create({ data: { scopeId, taskId, runId: association(original, 'settled').runId, id: 'restore-order-step',
    sequence: 2, actionId: action.actionId, requestFingerprint: requestHash, toolCode: 'rental.order.commit', toolVersion: '1',
    status: 'SUCCEEDED', effect: 'COMMITTED', resultRef: orderId } });
  const input = { quoteId, workspaceId }, payload = { taskId, proposalId, revision, input };
  const payloadHash = requestFingerprint(payload);
  assert.equal(requestFingerprint(input), requestHash);
  await tx.aiProposal.create({ data: { scopeId, taskId, id: proposalId } });
  await tx.aiProposalVersion.create({ data: { scopeId, taskId, proposalId, revision, payload, payloadHash, expiresAt } });
  await tx.aiProposal.update({ where: { id: proposalId }, data: { currentRevision: revision, status: 'CONFIRMED' } });
  await tx.aiProposalAction.create({ data: { ...action, sequence: 1, requestFingerprint: requestHash } });
  await tx.aiApproval.create({ data: { scopeId, taskId, proposalId, proposalRevision: revision, id: consumption(original).approvalId,
    ...actor, payloadHash, decision: 'APPROVED', issuedAt: now, expiresAt } });
  await tx.aiApprovedOrderSnapshot.create({ data: { ...action, ...actor, actionFingerprint: requestHash, kind: 'INPUT',
    recordId: quoteId, revision, contentHash: requestHash, payload: input } });
  await tx.aiApprovalConsumption.create({ data: { ...consumption(original), status: 'COMMITTED', resultRef: orderId } });
}

async function verify(db, original) {
  const binding = consumption(original);
  const snapshot = await db.aiApprovedOrderSnapshot.findFirstOrThrow({ where: { ...action, kind: 'INPUT' } });
  assert.equal(snapshot.recordId, original.quoteId);
  assert.equal(snapshot.contentHash, original.requestHash);
  assert.equal(requestFingerprint(snapshot.payload), original.requestHash);
  const before = await db.aiApprovalConsumption.findMany();
  assert.equal(before.length, 1);
  assert.equal(before[0].status, 'COMMITTED');
  // 同键重入只能命中已消费的原记录。未决模型调用只走原账读取。
  for (const Repository of [ApprovalConsumptionPersistenceRepository, PrismaAiApprovalConsumptionRepository]) {
    const approvals = new Repository(db);
    assert.deepEqual(await approvals.reserve(binding), { ...binding, status: 'committed', resultRef: original.orderId });
    await assert.rejects(approvals.reserve({ ...binding, businessIdempotencyKey: 'different' }), { code: 'CONFLICT' });
  }
  assert.deepEqual(await db.aiApprovalConsumption.findMany(), before);
  const ledger = createPublicBudgetLedger({ db });
  for (const status of calls) {
    const settled = status === 'settled', id = 'usage-' + status, originalCall = association(original, status);
    const entry = await ledger.get(id, originalCall);
    assert.equal(entry.status, status);
    assert.equal(entry.callId, originalCall.requestId);
    assert.deepEqual(entry.reserved, { unit: 'tokens', value: 128 });
    assert.deepEqual(entry.actual, settled ? { unit: 'tokens', value: 37 } : null);
    assert.equal(entry.unknownReason, settled ? null : 'result_unknown');
    assert.equal(await ledger.get(id, { ...originalCall, runId: 'other' }), null);
    const events = await db.aiBudgetLedgerEntry.findMany({ where: { reservationId: id }, orderBy: { eventKey: 'asc' } });
    assert.deepEqual(events.map(e => [e.kind, e.inputTokens]), [['dispatch', null], [settled ? 'settle' : 'unknown', settled ? 37n : null]]);
    const charge = await db.aiTaskExecutionCharge.findFirstOrThrow({ where: { scopeId, runId: originalCall.runId, resource: 'ACTIVE_MS' } });
    assert.equal(charge.status, settled ? 'RECORDED' : 'UNKNOWN');
    assert.equal(charge.amount, 1000n);
    assert.equal(charge.actualAmount, settled ? 850n : null);
    const budget = await db.aiTaskExecutionBudget.findFirstOrThrow({ where: { scopeId, taskId: charge.taskId } });
    assert.equal(budget.consumedActiveMs, settled ? 850n : 0n);
    assert.equal(budget.reservedActiveMs, settled ? 0n : 1000n);
  }
  assert.equal(await db.aiRun.count(), 2);
  assert.equal(await db.aiBudgetReservation.count(), 2);
}
module.exports = { seed, verify };
