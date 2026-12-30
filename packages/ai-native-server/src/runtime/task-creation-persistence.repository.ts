/** Original assignment → one root Task/Run, under current source authority.
 * Stores metadata only; handoff/revision uses the original Task, never creation
 * as a way to change its principal, retry unknown effects or execute business. */
import { isStrictAiTaskTransactionBoundary, type AiTaskTransactionBoundary } from '../task-transactions';
import { randomUUID } from "node:crypto";
import { isPrismaKnownRequestError, prismaRuntime } from '@rental-os/platform-server/prisma-runtime';
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { AI_TASK_DRAFT_VERSION, AI_TASK_STATUSES_DRAFT } from "@rental-os/platform-contracts/ai-task";
import type { AiExecutionContext } from "@rental-os/platform-contracts/ai-gateway";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { isAiGoalAssignment, type AiGoalAssignmentDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { aiTaskAccessFromContext, AiTaskRepositoryError } from "./task-persistence.repository";

const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const commandSchema = z.object({ creationKey: id.max(128), sceneCode: id.max(128), inputRef: id }).strict();
const grantSchema = z.object({
  context: z.unknown(), creationAllowed: z.literal(true), sceneCode: id.max(128), sceneVersion: id.max(64),
  inputRef: id, inputRevision: z.number().int().positive().max(4294967295), inputHash: z.string().regex(/^[a-f0-9]{64}$/u),
  assignment: z.custom<AiGoalAssignmentDraft>(isAiGoalAssignment).optional()
}).strict();

/** Deterministic storage identity only. The required source authority must
 * resolve the assignment and current represented scope before this is used.
 * Keeping the old key untouched for unextended hosts preserves old receipts. */
export function aiTaskAssignmentCreationKey(assignment: AiGoalAssignmentDraft,
  owner: Pick<ReturnType<typeof aiTaskAccessFromContext>, 'scope' | 'audience' | 'actorKind' | 'actorId'>): string {
  if (!isAiGoalAssignment(assignment) || assignment.principal.kind !== owner.actorKind.toLowerCase()
    || assignment.principal.id !== owner.actorId || assignment.principal.audience !== owner.audience.toLowerCase())
    throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
  return `goal-assignment:${requestFingerprint({ assignment, scope: owner.scope, audience: owner.audience,
    ownerKind: owner.actorKind, ownerId: owner.actorId })}`;
}
function storageKey(grant: { assignment?: AiGoalAssignmentDraft },
  access: Parameters<typeof aiTaskAssignmentCreationKey>[1], creationKey: string) {
  if (!grant.assignment) return creationKey;
  if (grant.assignment.originalKey !== creationKey) throw new AiTaskRepositoryError('AI_REVISION_CONFLICT');
  return aiTaskAssignmentCreationKey(grant.assignment, access);
}

/** Exact v1 creation evidence. Sharing its original encoding lets publication
 * prove an unextended Task without interpreting caller-chosen key prefixes. */
export function aiTaskCreationFingerprint(input: { scope: Parameters<typeof aiTaskAssignmentCreationKey>[1]['scope'];
  audience: Parameters<typeof aiTaskAssignmentCreationKey>[1]['audience'];
  ownerKind: Parameters<typeof aiTaskAssignmentCreationKey>[1]['actorKind']; ownerId: string; authorizationBinding: string;
  sceneCode: string; sceneVersion: string; inputRef: string; inputRevision: number; inputHash: string; assignment?: AiGoalAssignmentDraft }) {
  return requestFingerprint({ version: 'ai-task-creation-1', ...input });
}

export const aiTaskCreationEvidenceSelect = {
  scope: { select: { id: true, kind: true, scopeKey: true, tenantId: true, workspaceId: true } }, scopeId: true, scopeKind: true,
  audience: true, ownerKind: true, ownerId: true, policyId: true, policyRevision: true, policyExpiresAt: true,
  sceneCode: true, sceneVersion: true, inputRef: true, inputRevision: true, inputHash: true,
  creationKey: true, creationFingerprint: true
} satisfies Prisma.AiTaskSelect;
type CreationEvidence = Prisma.AiTaskGetPayload<{ select: typeof aiTaskCreationEvidenceSelect }>;

/** Reconstruct the ORIGINAL v1 owner tuple, never today's role or automation
 * policy. Undefined identifies pre-evidence rows, without proving an identity
 * or granting read/dispatch permission. Callers must compare the saved digest. */
export function aiTaskOriginalCreationFingerprint(task: CreationEvidence, assignment?: AiGoalAssignmentDraft): string | undefined {
  if (!task.scope || task.scope.id !== task.scopeId || task.scopeKind !== task.scope.kind)
    throw new AiTaskRepositoryError('AI_STORAGE_UNAVAILABLE');
  if (task.creationKey === null && task.creationFingerprint === null && task.inputRevision === null && task.inputHash === null) return undefined;
  if (!id.max(128).safeParse(task.creationKey).success || typeof task.creationFingerprint !== 'string'
    || !/^[a-f0-9]{64}$/u.test(task.creationFingerprint) || !id.safeParse(task.inputRef).success
    || !z.number().int().positive().max(4294967295).safeParse(task.inputRevision).success
    || typeof task.inputHash !== 'string' || !/^[a-f0-9]{64}$/u.test(task.inputHash))
    throw new AiTaskRepositoryError('AI_STORAGE_UNAVAILABLE');
  const scope = { kind: task.scope.kind, scopeKey: task.scope.scopeKey, tenantId: task.scope.tenantId, workspaceId: task.scope.workspaceId };
  const policy = task.ownerKind === 'AUTOMATION' ? (() => {
    if (!task.policyId || task.policyRevision === null || !(task.policyExpiresAt instanceof Date)
      || !Number.isFinite(task.policyExpiresAt.getTime())) throw new AiTaskRepositoryError('AI_STORAGE_UNAVAILABLE');
    return [task.policyId, task.policyRevision, task.policyExpiresAt.toISOString()];
  })() : null;
  return aiTaskCreationFingerprint({ scope, audience: task.audience, ownerKind: task.ownerKind, ownerId: task.ownerId,
    authorizationBinding: JSON.stringify([scope, task.audience.toLowerCase(), task.ownerKind, task.ownerId, policy]),
    sceneCode: task.sceneCode, sceneVersion: task.sceneVersion, inputRef: task.inputRef!, inputRevision: task.inputRevision!,
    inputHash: task.inputHash, ...(assignment ? { assignment } : {}) });
}

/** Must authorize the real principal, scene and immutable input reference. No allow-all implementation is supplied. */
export interface AiTaskCreationAuthority {
  /** Original request hosts may fence creation under the same row lock as
   * explicit unstarted closure. This is not a caller-supplied authorization.
   * Command and context are detached snapshots, never mutable creation state. */
  assertCreationOpen?(tx: Prisma.TransactionClient, command: { creationKey: string; sceneCode: string; inputRef: string },
    grant: { context: AiExecutionContext; scopeId: string; sceneVersion: string; inputRevision: number; inputHash: string;
      assignment?: AiGoalAssignmentDraft }): Promise<void>;
  /** Persist the server-owned action policy with the first Task/Run. This
   * participant shares the original transaction and never executes the Task. */
  registerActions?(tx: Prisma.TransactionClient, created: { taskId: string; runId: string; scopeId: string; inputRef: string },
    assignment?: AiGoalAssignmentDraft): Promise<void>;
  /** If supplied, use this transaction for original source/current authority reads. */
  resolve(sceneCode: string, inputRef: string, transaction?: Prisma.TransactionClient): Promise<{
    context: AiExecutionContext; creationAllowed: true; sceneCode: string; sceneVersion: string;
    inputRef: string; inputRevision: number; inputHash: string;
    assignment?: AiGoalAssignmentDraft;
  }>;
}
/** Current read authorization and an ORIGINAL immutable input proof. This
 * carries no creation permission and never re-prices or re-plans old work. */
export interface AiTaskCreationReceiptAuthority {
  resolve(sceneCode: string, inputRef: string): Promise<{
    context: AiExecutionContext; sceneCode: string; sceneVersion: string;
    inputRef: string; inputRevision: number; inputHash: string;
    assignment?: AiGoalAssignmentDraft;
  }>;
}
const receiptGrantSchema = grantSchema.omit({ creationAllowed: true });
const selectedTask = {
  id: true, status: true, revision: true, contractVersion: true, archivedAt: true, creationKey: true, creationFingerprint: true,
  runs: { where: { sequence: 1 }, select: { id: true }, take: 1 }
} satisfies Prisma.AiTaskSelect;
type TaskRow = Prisma.AiTaskGetPayload<{ select: typeof selectedTask }>;
const receiptTask = { ...selectedTask, ...aiTaskCreationEvidenceSelect } satisfies Prisma.AiTaskSelect;

/** Creates metadata only. No tool, provider call, input body or business transaction is executed. */
export class TaskCreationPersistenceRepository {
  constructor(
    private readonly db: Pick<PrismaClient, "$transaction" | "aiScope" | "aiTask">,
    private readonly authority: AiTaskCreationAuthority | undefined,
    private readonly clock: () => Date,
    private readonly newId: () => string,
    private readonly transactions: Pick<AiTaskTransactionBoundary<Prisma.TransactionClient>, 'withAiTaskTransaction'>,
    private readonly receiptAuthority?: AiTaskCreationReceiptAuthority,
    private readonly verifyInTransaction = false
  ) {
    if (receiptAuthority ? typeof receiptAuthority.resolve !== 'function'
      : !authority || typeof authority.resolve !== "function") throw new AiTaskRepositoryError("AI_ACCESS_DENIED");
  }

  /** Only the original receipt method escapes. No dummy creation grant and no
   * mutable repository/creation method is exposed to a recovery consumer. */
  static originalReceiptReader(db: ConstructorParameters<typeof TaskCreationPersistenceRepository>[0],
    authority: AiTaskCreationReceiptAuthority, transactions: ConstructorParameters<typeof TaskCreationPersistenceRepository>[4],
    clock: () => Date = () => new Date()) {
    const repository = new TaskCreationPersistenceRepository(db, undefined, clock, randomUUID, transactions, authority);
    return Object.freeze({ readCreation: repository.readCreation.bind(repository) });
  }

  private async readOriginalReceipt(input: z.infer<typeof commandSchema>) {
    const access = async () => {
      let value: unknown;
      try { value = structuredClone(await (this.receiptAuthority ?? this.authority!).resolve(input.sceneCode, input.inputRef)); }
      catch { throw new AiTaskRepositoryError('AI_ACCESS_DENIED'); }
      const parsed = (this.receiptAuthority ? receiptGrantSchema : grantSchema).safeParse(value);
      if (!parsed.success || parsed.data.sceneCode !== input.sceneCode || parsed.data.inputRef !== input.inputRef)
        throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
      const access = aiTaskAccessFromContext(parsed.data.context as AiExecutionContext, input.creationKey, this.clock());
      return { grant: parsed.data, access, storageKey: storageKey(parsed.data, access, input.creationKey) };
    };
    const initial = await access();
    const where: Prisma.AiTaskWhereInput = { scope: { is: initial.access.scope }, scopeKind: initial.access.scope.kind,
      audience: initial.access.audience, ownerKind: initial.access.actorKind, ownerId: initial.access.actorId,
      creationKey: initial.storageKey };
    let row: Prisma.AiTaskGetPayload<{ select: typeof receiptTask }> | null = null, observed = false;
    try {
      row = structuredClone(await this.db.aiTask.findFirst({ where, select: receiptTask }));
      observed = true;
    } catch { /* Read uncertainty is not proof that the original write failed. */ }
    const current = await access();
    const proof = (grant: z.infer<typeof receiptGrantSchema>) => ({ sceneCode: grant.sceneCode, sceneVersion: grant.sceneVersion,
      inputRef: grant.inputRef, inputRevision: grant.inputRevision, inputHash: grant.inputHash,
      ...(grant.assignment ? { assignment: grant.assignment } : {}) });
    if (current.access.bindingKey !== initial.access.bindingKey
      || requestFingerprint(proof(current.grant)) !== requestFingerprint(proof(initial.grant))) throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
    if (!observed || !row) return { state: observed ? 'not_observed' as const : 'unknown' as const,
      creationKey: input.creationKey, retryable: false as const, nextAction: 'reconcile' as const, task: null };
    const originalFingerprint = aiTaskOriginalCreationFingerprint(row, initial.grant.assignment);
    if (!row.scope || row.scope.id !== row.scopeId || row.scope.kind !== initial.access.scope.kind || row.scope.scopeKey !== initial.access.scope.scopeKey
      || row.scope.tenantId !== initial.access.scope.tenantId || row.scope.workspaceId !== initial.access.scope.workspaceId
      || row.scopeKind !== initial.access.scope.kind || row.ownerKind !== initial.access.actorKind || row.ownerId !== initial.access.actorId
      || row.audience !== initial.access.audience || row.creationKey !== initial.storageKey
      || row.sceneCode !== initial.grant.sceneCode || row.sceneVersion !== initial.grant.sceneVersion
      || row.inputRef !== initial.grant.inputRef || row.inputRevision !== initial.grant.inputRevision
      || row.inputHash !== initial.grant.inputHash || !originalFingerprint || originalFingerprint !== row.creationFingerprint)
      throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
    if (!id.max(36).safeParse(row.id).success || !Number.isInteger(row.revision) || row.revision < 1 || row.revision > 4294967295
      || typeof row.status !== 'string' || !z.enum(AI_TASK_STATUSES_DRAFT).safeParse(row.status.toLowerCase()).success
      || row.runs.length !== 1 || !id.max(36).safeParse(row.runs[0].id).success) throw new AiTaskRepositoryError('AI_STORAGE_UNAVAILABLE');
    // Frozen creation evidence identifies the receipt. Before/after authority
    // checks govern its current read; neither empty nor failed reads grant retry.
    return { state: 'observed' as const, creationKey: input.creationKey, retryable: false as const,
      nextAction: 'read_original_task' as const, task: this.result(row, initial.storageKey, originalFingerprint, true) };
  }

  private async grant(input: z.infer<typeof commandSchema>, candidateId: string, transaction?: Prisma.TransactionClient) {
    const { sceneCode, inputRef } = input;
    let value: unknown;
    try { value = structuredClone(await this.authority!.resolve(sceneCode, inputRef, transaction)); }
    catch { throw new AiTaskRepositoryError("AI_ACCESS_DENIED"); }
    const parsed = grantSchema.safeParse(value);
    if (!parsed.success || parsed.data.sceneCode !== sceneCode || parsed.data.inputRef !== inputRef) throw new AiTaskRepositoryError("AI_ACCESS_DENIED");
    const grant = parsed.data;
    const access = aiTaskAccessFromContext(grant.context as AiExecutionContext, candidateId, this.clock());
    return { grant, access, storageKey: storageKey(grant, access, input.creationKey), fingerprint: aiTaskCreationFingerprint({
      scope: access.scope, audience: access.audience, ownerKind: access.actorKind, ownerId: access.actorId,
      // Durable creation fingerprints retain their original owner tuple. Current
      // access.bindingKey separately rechecks rights; never reinterpret old keys.
      authorizationBinding: access.ownershipBindingKey, sceneCode: grant.sceneCode, sceneVersion: grant.sceneVersion,
      inputRef: grant.inputRef, inputRevision: grant.inputRevision, inputHash: grant.inputHash,
      ...(grant.assignment ? { assignment: grant.assignment } : {})
    }) };
  }

  private result(row: TaskRow, creationKey: string, fingerprint: string, replayed: boolean) {
    if (row.creationKey !== creationKey || row.creationFingerprint !== fingerprint) throw new AiTaskRepositoryError("AI_REVISION_CONFLICT");
    if (row.contractVersion !== AI_TASK_DRAFT_VERSION) throw new AiTaskRepositoryError("AI_INVALID_INPUT");
    if (row.archivedAt) throw new AiTaskRepositoryError("AI_RESOURCE_UNAVAILABLE");
    if (row.runs.length !== 1) throw new AiTaskRepositoryError("AI_STORAGE_UNAVAILABLE");
    return { taskId: row.id, runId: row.runs[0].id, status: row.status.toLowerCase(), revision: row.revision, replayed };
  }

  /** Observations only: not_observed means an authorized query found no row;
   * unknown means that query did not complete. Neither proves non-acceptance
   * or permits resend. Authority failure/mismatched evidence throws instead
   * of masquerading as an empty receipt. No query here starts creation. */
  async readCreation(value: unknown) {
    const parsed = commandSchema.safeParse(value);
    if (!parsed.success) throw new AiTaskRepositoryError("AI_INVALID_INPUT");
    return this.readOriginalReceipt(structuredClone(parsed.data));
  }

  async create(value: unknown, native?: Prisma.TransactionClient) {
    if (native && (!this.verifyInTransaction || !isStrictAiTaskTransactionBoundary(this.transactions) || '$transaction' in native))
      throw new AiTaskRepositoryError('AI_ACCESS_DENIED');
    if (this.receiptAuthority) throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
    const parsed = commandSchema.safeParse(value);
    if (!parsed.success) throw new AiTaskRepositoryError("AI_INVALID_INPUT");
    const input = parsed.data, candidateId = this.newId();
    if (!z.string().uuid().safeParse(candidateId).success) throw new AiTaskRepositoryError("AI_STORAGE_UNAVAILABLE");
    const initial = await this.grant(input, candidateId, native);
    const where: Prisma.AiTaskWhereInput = {
      scope: { is: initial.access.scope }, scopeKind: initial.access.scope.kind,
      audience: initial.access.audience, ownerKind: initial.access.actorKind, ownerId: initial.access.actorId, creationKey: initial.storageKey
    };
    const verifyCurrent = async (transaction?: Prisma.TransactionClient) => {
      const current = await this.grant(input, candidateId, transaction);
      if (current.access.bindingKey !== initial.access.bindingKey) throw new AiTaskRepositoryError("AI_ACCESS_DENIED");
      if (current.fingerprint !== initial.fingerprint) throw new AiTaskRepositoryError("AI_REVISION_CONFLICT");
    };
    try {
      const createOn = (tx: Prisma.TransactionClient) => this.transactions.withAiTaskTransaction(tx,
        { kind: 'creation', inputRef: input.inputRef, sceneCode: input.sceneCode }, async () => {
        const scope = await tx.aiScope.upsert({
          where: { scopeKey: initial.access.scope.scopeKey }, create: initial.access.scope, update: {},
          select: { id: true, kind: true, scopeKey: true, tenantId: true, workspaceId: true }
        });
        // Enforce exact case-sensitive scope key equality before granting authority.
        const exact = initial.access.scope;
        if (scope.kind !== exact.kind || scope.scopeKey !== exact.scopeKey || scope.tenantId !== exact.tenantId || scope.workspaceId !== exact.workspaceId) throw new AiTaskRepositoryError("AI_ACCESS_DENIED");
        await this.authority!.assertCreationOpen?.(tx, structuredClone(input), { context: structuredClone(initial.grant.context) as AiExecutionContext,
          scopeId: scope.id, sceneVersion: initial.grant.sceneVersion, inputRevision: initial.grant.inputRevision, inputHash: initial.grant.inputHash,
          ...(initial.grant.assignment ? { assignment: structuredClone(initial.grant.assignment) } : {}) });
        const existing = await tx.aiTask.findFirst({ where: { ...where, scopeId: scope.id }, select: selectedTask });
        if (existing) {
          const result = this.result(existing, initial.storageKey, initial.fingerprint, true);
          await verifyCurrent(this.verifyInTransaction ? tx : undefined);
          return result;
        }
        const actor = initial.access.actor;
        const policy = actor.kind === "automation" ? {
          policyId: actor.policyId, policyRevision: actor.policyRevision, policyExpiresAt: new Date(actor.expiresAt)
        } : { policyId: null, policyRevision: null, policyExpiresAt: null };
        await tx.aiTask.create({ data: {
          id: candidateId, scopeId: scope.id, scopeKind: scope.kind, audience: initial.access.audience,
          ownerKind: initial.access.actorKind, ownerId: initial.access.actorId, ...policy,
          contractVersion: AI_TASK_DRAFT_VERSION, sceneCode: initial.grant.sceneCode, sceneVersion: initial.grant.sceneVersion,
          traceId: initial.access.requestId, inputRef: initial.grant.inputRef, inputRevision: initial.grant.inputRevision, inputHash: initial.grant.inputHash,
          creationKey: initial.storageKey, creationFingerprint: initial.fingerprint, status: "QUEUED", revision: 1, eventCursor: 0n
        }, select: { id: true } });
        const runId = this.newId();
        if (!z.string().uuid().safeParse(runId).success) throw new AiTaskRepositoryError("AI_STORAGE_UNAVAILABLE");
        await tx.aiRun.create({ data: {
          id: runId, scopeId: scope.id, taskId: candidateId, actorKind: initial.access.actorKind, actorId: initial.access.actorId,
          authorizedAt: initial.access.authorizedAt, sequence: 1, revision: 1, status: "QUEUED", fencingToken: new prismaRuntime.Decimal(0),
          leaseOwnerId: null, leaseExpiresAt: null
        }, select: { id: true } });
        await this.authority!.registerActions?.(tx, { taskId: candidateId, runId, scopeId: scope.id, inputRef: input.inputRef },
          structuredClone(initial.grant.assignment));
        await verifyCurrent(this.verifyInTransaction ? tx : undefined);
        return { taskId: candidateId, runId, status: "queued", revision: 1, replayed: false };

      });
      return native ? await createOn(native) : await this.db.$transaction(createOn,
        { isolationLevel: prismaRuntime.TransactionIsolationLevel.Serializable, maxWait: 2500, timeout: 5000 });
    } catch (error) {
      // A failed statement on a held Native must abort the entire wakeup, including its event marker.
      if (native) throw error;
      if (error instanceof AiTaskRepositoryError) throw error;
      if (isPrismaKnownRequestError(error) && ['P2002', 'P2034'].includes(error.code)) {
        // A concurrent winner may have committed. Reauthorize and only read it; never retry a write.
        await verifyCurrent();
        let winner: TaskRow | null;
        try { winner = await this.db.aiTask.findFirst({ where, select: selectedTask }); }
        catch { throw new AiTaskRepositoryError("AI_STORAGE_UNAVAILABLE"); }
        if (!winner) throw new AiTaskRepositoryError("AI_REVISION_CONFLICT");
        const result = this.result(winner, initial.storageKey, initial.fingerprint, true);
        await verifyCurrent();
        return result;
      }
      // Commit uncertainty is not permission to create another task under a new key.
      throw new AiTaskRepositoryError("AI_STORAGE_UNAVAILABLE");
    }
  }
}
