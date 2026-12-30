/** A durable wakeup owns one original automation Task/Run. The enqueue
 * transaction records its bounded input only. A worker must re-open the
 * source and the mandate; no session, model call or Core write is queued. */
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { AI_CONTRACT_DRAFT_VERSION, type AiExecutionContext, type AiOperatorAccess } from '@rental-os/platform-contracts/ai-gateway';
import { AI_TASK_DRAFT_VERSION } from '@rental-os/platform-contracts/ai-task';
import { isValidQuotaSliceDraft, validateAiWakeupTriggerEnvelopeDraft, type AiDelegationMandateDraft as Mandate,
  type AiDelegationQuotaSliceDraft as Quota, type AiWakeupTriggerEnvelopeDraft as Envelope } from '@rental-os/platform-contracts/ai-delegation-mandate';
import type { AiGoalDelegationDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { isAiStepExecutionContext } from '../execution-context-validation';
import { AiTaskRepositoryError } from '../task-errors';
import { isStrictAiTaskTransactionBoundary, type AiTaskTransactionBoundary } from '../task-transactions';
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
