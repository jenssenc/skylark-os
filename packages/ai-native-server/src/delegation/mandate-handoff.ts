/** 原待办的升级和接手。沿原事项锁、通知回执与 GUI 围栏办理；
 * 不创建待办、另存执行账、重试外发或把接手解释为批准。 */
import type { Prisma } from '@prisma/client';
import { CoreMandateHandoffCommandSchema, CoreMandateHandoffLocatorSchema, CoreMandateHandoffViewSchema,
  type CoreMandateHandoffCommand, type CoreMandateHandoffLocator, type CoreMandateHandoffReceipt,
  type CoreMandateHandoffOffer, type CoreMandateHandoffView } from '@rental-os/core-contracts/ai';
import type { AiDelegationMandateDraft as Mandate } from '@rental-os/platform-contracts/ai-delegation-mandate';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { AI_TASK_DRAFT_VERSION } from '@rental-os/platform-contracts/ai-task';
import { isDelegatedOperatorRead, type PlatformPrincipalLease, type PlatformPrincipalAuthority } from '@rental-os/platform-server/principal';
import { aiTaskCreationEvidenceSelect, aiTaskOriginalCreationFingerprint } from '../runtime/task-creation-persistence.repository';
import { createGuiTakeoverFenceCoordinator, createPrismaGuiFenceStore, type GuiFenceAuthorityPort } from '../runtime/gui-takeover-fence';
import { isStrictAiTaskTransactionBoundary, withRequiredHeldAiTaskTransaction, type AiTaskTransactionBoundary,
  type AiTaskTransactionReference } from '../task-transactions';
import { AiTaskRepositoryError } from '../task-errors';
import { delegationEscalationDeadlines } from './mandate-policy';
import { readDelegationWakeupOn } from './prisma-delegation-mandate.store';

type Tx = Prisma.TransactionClient;
type Locator = CoreMandateHandoffLocator;
type Command = CoreMandateHandoffCommand;
type Actor = PlatformPrincipalLease['principal'];
type Level = Readonly<{ key: string; level: number; roleId: string; deadline: string }>;
type Notice = Readonly<{ key: string; status: 'failed' | 'unknown' | 'delivered' | 'read'; eligible: boolean }>;
type Work = Readonly<Locator & {
  tenantId: string; mandateId: string; mandateRevision: number; eventKey: string; runId: string;
  /** Same immutable time on all revisions of this obligation. Never use last activity. */
  firstDueAt: string; ownerLabel: string | null;
  /** Frozen on the original item, not the time of the last reminder, a
   * notification TTL, or the mandate's expiry. Missing proof stays unknown. */
  finalResponse?: { policyHash: string; deadline: string } | null;
  /** The original work item records the last escalation and any acceptance. */
  level: number; restricted: boolean;
  accepted?: { subjectId: string; controlOperation: string };
}>;

type Purpose = 'observe' | 'advance' | 'accept' | 'receipt';
export interface MandateHandoffSource {
  /** Select one currently visible original item. An open gap or a successful
   * read-only round is not an assignment. No item means no claim or alert. */
  currentIn(tx: Tx, member: PlatformPrincipalLease, mandateId: string): Promise<Locator | null>;
  /** Resolve within the host's original authority and Task transaction. Lock
   * principal, original object and mandate before Task and pending item. Recheck
   * policy, purpose, original assignment and field rights through commit. */
  lockIn(tx: Tx, locator: Locator, purpose: Purpose, member?: PlatformPrincipalLease): Promise<{
    work: Work;
    revalidate(): Promise<void>;
  }>;
  /** Read the original durable notice and current eligibility, never a local
   * delivery guess. null proves no reservation. An uncertain send is unknown. */
  noticeIn(tx: Tx, work: Work, level: Level): Promise<Notice | null>;
  /** Record the level and unique notification on this same item, returning
   * its resulting revision. Local delivery or durable intent, no network I/O. */
  escalateIn(tx: Tx, work: Work, level: Level): Promise<{ itemRevision: number }>;
  /** Under the item lock, retain the assignee and record one restricted alert
   * for authorized managers. Supply only the current authority to pause this
   * Task. The alert and the original GUI fence must commit or roll back together. */
  restrictIn(tx: Tx, work: Work, key: string): Promise<{ key: string; authority: GuiFenceAuthorityPort }>;
  /** Verify this user's original recipient, role, object and handoff rights.
   * This is separate from a role being eligible to receive notifications. */
  authorizeAcceptanceIn(tx: Tx, work: Work, member: PlatformPrincipalLease, level: Level): Promise<boolean>;
  originalUnknownKeysIn(tx: Tx, work: Work): Promise<readonly string[]>;
  /** Compare and change responsibility on that same item, never the Task owner.
   * A lost CAS or conflicting receipt must roll back the fence too. */
  acceptIn(tx: Tx, work: Work, member: PlatformPrincipalLease, level: Level, controlOperation: string): Promise<boolean>;
}

const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
const conflict = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const locate = ({ taskId, taskRevision, itemId, itemRevision }: Locator) => ({ taskId, taskRevision, itemId, itemRevision });
const operation = (member: PlatformPrincipalLease, command: Command) => hash(['mandate.accept', member.principal, command]);
const restrictionKey = ({ tenantId, mandateId, taskId, itemId }: Work) =>
  hash(['mandate.restricted', tenantId, mandateId, taskId, itemId]);

export function createMandateHandoffs<Request>(source: MandateHandoffSource, options: {
  coreId: string; clock(): Date; transactions: AiTaskTransactionBoundary<Tx>;
  principals: Pick<PlatformPrincipalAuthority<Tx>, 'lock'>;
  withMember<T>(request: Request, actor: Actor, work: () => Promise<T>): Promise<T>;
  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  mandateIn(tx: Tx, tenantId: string, mandateId: string): Promise<Mandate | null>;
}) {
  const { coreId, transactions, clock } = options;
  const memberIn = async (tx: Tx, actor: Actor) => {
    if (actor.audience !== 'operator') throw denied();
    const member = await options.principals.lock(tx, actor, actor.tenantId);
    if (!same(member.principal, actor) || isDelegatedOperatorRead(tx, member)) throw denied();
    return member;
  };
  async function open(tx: Tx, locator: Locator, purpose: Purpose, member?: PlatformPrincipalLease, owner?: Mandate) {
    if (!tx || '$transaction' in tx || (purpose === 'advance') !== !member || member && isDelegatedOperatorRead(tx, member)) throw denied();
    const lease = await source.lockIn(tx, structuredClone(locator), purpose, member);
    const work = structuredClone(lease.work);
    if (!same(locate(work), locator)) throw conflict();
    if (member && work.tenantId !== member.principal.tenantId) throw denied();
    const { taskId, itemId, tenantId, mandateId, firstDueAt } = work;
    const mandate = await options.mandateIn(tx, tenantId, mandateId);
    if (!mandate || !mandate.policy || mandate.tenantId !== tenantId || mandate.mandateId !== mandateId
      || mandate.presetRef.coreId !== coreId || !mandate.target || mandate.target.coreId !== coreId
      || owner && !same(owner, mandate)) throw denied();
    const deadlines = delegationEscalationDeadlines(mandate, firstDueAt);
    if (!CoreMandateHandoffViewSchema.shape.firstDueAt.safeParse(firstDueAt).success
      || !deadlines?.length || deadlines.length > 1000 || !Number.isSafeInteger(work.level) || work.level < 0
      || work.level > deadlines.length || !Number.isSafeInteger(work.mandateRevision) || work.mandateRevision < 1
      || work.mandateRevision > mandate.revision || typeof work.restricted !== 'boolean') throw unavailable();
    const wakeup = await readDelegationWakeupOn(tx, mandate, work.eventKey);
    if (!wakeup || wakeup.status !== 'dispatched' || !wakeup.occurredAt || Date.parse(wakeup.occurredAt) > Date.parse(firstDueAt)) throw denied();
    const task = await tx.aiTask.findFirst({ where: { id: taskId, ownerKind: 'AUTOMATION', audience: 'AUTOMATION',
      ownerId: mandate.principal.userId, policyId: mandateId, scope: { is: { tenantId } }, archivedAt: null },
      select: { ...aiTaskCreationEvidenceSelect, id: true, contractVersion: true, revision: true, status: true,
        cancelRequestedAt: true, runs: { where: { id: work.runId }, select: { id: true, actorId: true, actorKind: true } } } });
    const run = task?.runs[0];
    if (!task || task.id !== taskId || task.contractVersion !== AI_TASK_DRAFT_VERSION || task.scope?.tenantId !== tenantId
      || task.ownerKind !== 'AUTOMATION' || task.audience !== 'AUTOMATION' || task.ownerId !== mandate.principal.userId
      || task.policyId !== mandateId || !task.inputHash || !task.creationFingerprint
      || !run || run.id !== work.runId || run.actorKind !== 'AUTOMATION' || run.actorId !== task.ownerId
      || task.policyRevision !== work.mandateRevision || task.inputRevision !== task.policyRevision
      || task.policyExpiresAt?.getTime() !== Date.parse(mandate.expiresAt) || task.creationKey !== wakeup.dispatchKey
      || task.inputRef !== wakeup.wakeupId || aiTaskOriginalCreationFingerprint(task) !== task.creationFingerprint) throw denied();
    const waiting = task.revision === work.taskRevision && !task.cancelRequestedAt && mandate.revision === work.mandateRevision
      && mandate.status === 'active' && ['WAITING_CONFIRMATION', 'WAITING_INPUT', 'WAITING_EXTERNAL'].includes(task.status);
    const revalidate = async () => {
      await lease.revalidate();
      if (member) {
        const user = await member.revalidate();
        if (member.principal.audience !== 'operator' || member.principal.tenantId !== tenantId
          || user.id !== member.principal.subjectId || user.tenantId !== tenantId) throw denied();
      }
      const now = clock().getTime();
      if (!(now >= Date.parse(firstDueAt))) throw unavailable();
      if (purpose === 'accept' || purpose === 'advance' && !work.accepted && !work.restricted) {
        if (!waiting || now >= Date.parse(mandate.expiresAt) || work.accepted) throw conflict();
      }
    };
    await revalidate();
    const levels = deadlines.map(({ roleId, deadline }, index) => ({ roleId, deadline, level: index + 1,
      key: hash(['mandate.handoff', tenantId, mandateId, taskId, itemId, index + 1]) }));
    const store = createPrismaGuiFenceStore({ db: tx, clock });
    const control = await store.get(tenantId, taskId);
    const notice = async (level: Level, current = work) => {
      const result = await source.noticeIn(tx, structuredClone(current), { ...level });
      if (result !== null && (result.key !== level.key || typeof result.eligible !== 'boolean'
        || !['unknown', 'failed', 'delivered', 'read'].includes(result.status))) throw unavailable();
      return result && structuredClone(result);
    };
    // The last configured offset opens the last offer. Only an independent
    // bound on the same obligation can close it. Never add a local grace time.
    const final = work.finalResponse;
    const finalDeadline = final && final.policyHash === mandate.policy.sourceHash
      && CoreMandateHandoffViewSchema.shape.firstDueAt.safeParse(final.deadline).success
      && Date.parse(final.deadline) > Date.parse(levels[levels.length - 1].deadline) ? final.deadline : null;
    const responseDeadline = (level: number) => levels[level]?.deadline ?? finalDeadline;
    return { work, member, levels, responseDeadline, waiting, revalidate, notice, control, store, workspaceId: task.scope.workspaceId,
      ownerId: task.ownerId, expiresAt: mandate.expiresAt };
  }

  // An original-item job and a member request use the same held participants.
  // Only the locked item authorizes this one Task control reference. A receipt
  // does not require an active mandate, a valid offer or new execution rights.
  type Locked = Awaited<ReturnType<typeof open>>;
  async function control<T>(locator: Locator, purpose: 'advance' | 'accept' | 'receipt', actor: Actor | undefined,
    consume: (native: Tx, locked: Locked) => Promise<T>) {
    if (!isStrictAiTaskTransactionBoundary(transactions) || (purpose === 'advance') !== !actor) throw denied();
    const reference = { kind: 'task_control' as const, taskId: locator.taskId };
    const verifyReference = async (next: AiTaskTransactionReference) => {
      if (next.kind !== 'task_control' || next.operation !== undefined || next.taskId !== locator.taskId) throw denied();
    };
    return options.transaction(async tx => {
      let locked: Locked | undefined;
      return transactions.withAiTaskTransactionAuthority({
        binding: hash(['mandate.handoff', coreId, actor ?? null, purpose, locator]),
        async begin(native, ref) {
          if (tx !== native || locked) throw denied();
          await verifyReference(ref);
          locked = await open(tx, locator, purpose, actor && await memberIn(tx, actor));
          return { verifyReference, revalidate: locked.revalidate };
        },
      }, () => transactions.withAiTaskTransaction(tx, reference, async () => {
        if (!locked) throw denied();
        return consume(tx, locked);
      }));
    });
  }

  async function projectIn(tx: Tx, owner: Mandate, member: PlatformPrincipalLease): Promise<CoreMandateHandoffView | undefined> {
    if (member.principal.subjectId !== owner.principal.userId || member.principal.audience !== owner.principal.audience
      || member.principal.tenantId !== owner.tenantId || isDelegatedOperatorRead(tx, member)) throw denied();
    const point = await source.currentIn(tx, member, owner.mandateId);
    if (!point) return;
    const { work, levels, responseDeadline, waiting, revalidate, notice, control } =
      await open(tx, CoreMandateHandoffLocatorSchema.parse(point), 'observe', member, owner);
    const { firstDueAt, level, ownerLabel, accepted, restricted } = work;
    const last = level ? await notice(levels[level - 1]) : null;
    if (restricted && (accepted || control?.controlState !== 'paused' || control.lastControlOperationId !== restrictionKey(work))) throw conflict();
    if (accepted && (control?.controlState !== 'taken_over_by_human' || control.activeOwnerSubjectId !== accepted.subjectId
      || control.lastControlOperationId !== accepted.controlOperation)) throw conflict();
    await revalidate();
    const nextDeadline = accepted || restricted ? null : responseDeadline(level);
    const openOffer = waiting && nextDeadline && clock().getTime() < Math.min(Date.parse(nextDeadline), Date.parse(owner.expiresAt))
      && (!control || control.controlState === 'active');
    return CoreMandateHandoffViewSchema.parse({ firstDueAt, level, ownerLabel, nextDeadline,
      status: accepted ? 'accepted' : restricted ? 'restricted' : !openOffer ? 'unknown' : !level ? 'waiting'
        : last?.eligible && (last.status === 'delivered' || last.status === 'read') ? 'offered' : 'unknown',
      notification: last?.status ?? (level ? 'unknown' : 'none'), acceptedAt: accepted ? control!.lastControlAt : null });
  }
  /** The scheduler calls this on the original Task transaction. If an earlier
   * send remains unresolved, only its original receipt can move that level. */
  function advanceIn(tx: Tx, point: Locator, locked?: Locked) {
    const locator = CoreMandateHandoffLocatorSchema.parse(point);
    return withRequiredHeldAiTaskTransaction(transactions, tx, { kind: 'task_control', taskId: locator.taskId }, async () => {
      const { work, levels, responseDeadline, revalidate, notice, control, store, ownerId, workspaceId } = locked ?? await open(tx, locator, 'advance');
      if (work.restricted || work.accepted || control && control.controlState !== 'active') return 'stopped' as const;
      let current = work;
      const final = responseDeadline(levels.length);
      let previous = work.level ? await notice(levels[work.level - 1]) : null;
      if (work.level && !previous) throw unavailable();
      for (let i = work.level; ; i++) {
        await revalidate();
        if (previous?.status === 'unknown') return 'unknown' as const;
        const level = levels[i];
        const failed = previous && (previous.status === 'failed' || !previous.eligible);
        const deadline = responseDeadline(i);
        if (!failed && !deadline) return 'unknown' as const;
        if (!failed && deadline && clock().getTime() < Date.parse(deadline)) return previous ? 'offered' as const : 'waiting' as const;
        // A restart after the final response window must not issue stale offers.
        if (!level || final && clock().getTime() >= Date.parse(final)) {
          const key = restrictionKey(work);
          const alert = await source.restrictIn(tx, structuredClone(current), key);
          if (alert?.key !== key || typeof alert.authority?.authorizeTaskControl !== 'function') throw unavailable();
          const fence = createGuiTakeoverFenceCoordinator({ store, clock, authority: alert.authority,
            readOriginalInFlightKeys: () => source.originalUnknownKeysIn(tx, structuredClone(current)) });
          const result = await fence.applyControlAction({ taskId: work.taskId, action: 'pause', operationId: key,
            identity: { tenantId: work.tenantId, subjectId: control?.activeOwnerSubjectId ?? ownerId, workspaceId },
            expectedControlRevision: control?.controlRevision ?? null, reason: '升级岗位已用尽，待获权管理者处理' });
          if (!result.ok) throw result.code === 'AI_ACCESS_DENIED' ? denied() : conflict();
          if (result.idempotentReplay || result.record.controlState !== 'paused' || result.record.lastControlOperationId !== key) throw conflict();
          await revalidate();
          return 'restricted' as const;
        }
        // Never infer failure or use a replacement key if the level exists.
        const prior = await notice(level, current);
        if (prior) throw conflict();
        await revalidate();
        const { itemRevision } = await source.escalateIn(tx, structuredClone(current), { ...level });
        if (!Number.isSafeInteger(itemRevision) || itemRevision <= current.itemRevision) throw conflict();
        current = { ...current, level: level.level, itemRevision };
        previous = await notice(level, current);
        if (!previous) throw unavailable();
      }
    });
  }

  function receiptIn(tx: Tx, actor: Actor, value: Command, locked?: Locked): Promise<CoreMandateHandoffReceipt> {
    const command = CoreMandateHandoffCommandSchema.parse(value);
    const { taskId, operationId } = command;
    return withRequiredHeldAiTaskTransaction(transactions, tx, { kind: 'task_control', taskId }, async () => {
      const member = locked?.member ?? await memberIn(tx, actor);
      const { work, revalidate, store } = locked ?? await open(tx, locate(command), 'receipt', member);
      const key = operation(member, command);
      const result = await store.findOperationReceipt(work.tenantId, taskId, key);
      await revalidate();
      if (!result?.ok || result.record.controlState !== 'taken_over_by_human' || result.record.lastControlOperationId !== key
        || result.record.activeOwnerSubjectId !== member.principal.subjectId || work.accepted?.subjectId !== member.principal.subjectId
        || work.accepted?.controlOperation !== key) return { status: 'unknown', operationId, retryable: false };
      return { status: 'accepted', operationId, acceptedAt: result.record.lastControlAt };
    });
  }
  async function candidateIn(tx: Tx, actor: Actor, locator: Locator, locked?: Locked) {
    const member = locked?.member ?? await memberIn(tx, actor);
    const { work, levels, responseDeadline, revalidate, notice, control, store, workspaceId, expiresAt } =
      locked ?? await open(tx, locator, 'accept', member);
    const { tenantId } = work, { subjectId } = member.principal;
    const level = levels[work.level - 1];
    if (!level || work.restricted || control && control.controlState !== 'active') throw conflict();
    const deadline = responseDeadline(work.level);
    if (!deadline) throw unavailable();
    const validUntil = new Date(Math.min(Date.parse(expiresAt), Date.parse(deadline))).toISOString();
    const authorize = async () => {
      await revalidate();
      const user = await member.revalidate();
      if (!user.roleIds.includes(level.roleId)) return false;
      const roles = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Role" WHERE "tenantId" = ${tenantId}
        AND "id" = ${level.roleId} AND "isActive" = TRUE FOR SHARE`;
      if (roles.length !== 1 || roles[0].id !== level.roleId) return false;
      const current = await notice(level);
      if (!current?.eligible || current.status !== 'delivered' && current.status !== 'read'
        || await source.authorizeAcceptanceIn(tx, structuredClone(work), member, { ...level }) !== true) return false;
      await revalidate();
      return clock().getTime() < Date.parse(validUntil);
    };
    return { work, level, member, subjectId, tenantId, validUntil, authorize, revalidate, store, control, workspaceId };
  }

  function offerIn(tx: Tx, actor: Actor, point: Locator, locked?: Locked): Promise<CoreMandateHandoffOffer> {
    const locator = CoreMandateHandoffLocatorSchema.parse(point);
    return withRequiredHeldAiTaskTransaction(transactions, tx, { kind: 'task_control', taskId: locator.taskId }, async () => {
      const { level, authorize, validUntil } = await candidateIn(tx, actor, locator, locked);
      if (!await authorize()) throw denied();
      const checkedAt = clock().toISOString();
      if (checkedAt >= validUntil) throw conflict();
      return { ...locator, level: level.level, checkedAt, validUntil };
    });
  }

  function acceptIn(tx: Tx, actor: Actor, value: Command, locked?: Locked): Promise<CoreMandateHandoffReceipt> {
    const command = CoreMandateHandoffCommandSchema.parse(value);
    const { taskId, operationId } = command;
    return withRequiredHeldAiTaskTransaction(transactions, tx, { kind: 'task_control', taskId }, async () => {
      const { work, level, member, subjectId, tenantId, validUntil, authorize, revalidate, store, control, workspaceId } =
        await candidateIn(tx, actor, locate(command), locked);
      if (level.level !== command.level) throw conflict();
      const key = operation(member, command);
      const fence = createGuiTakeoverFenceCoordinator({ store, clock, authority: { authorizeTaskControl: authorize },
        readOriginalInFlightKeys: () => source.originalUnknownKeysIn(tx, structuredClone(work)) });
      const result = await fence.applyControlAction({ identity: { tenantId, subjectId, workspaceId }, taskId,
        operationId: key, expectedControlRevision: control?.controlRevision ?? null,
        action: 'human_takeover', reason: '确认接手原委托待办' });
      if (!result.ok) throw result.code === 'AI_ACCESS_DENIED' ? denied() : conflict();
      if (result.idempotentReplay || result.record.controlState !== 'taken_over_by_human'
        || result.record.activeOwnerSubjectId !== subjectId || result.record.lastControlOperationId !== key
        || !await authorize() || await source.acceptIn(tx, structuredClone(work), member, { ...level }, key) !== true) throw conflict();
      await revalidate();
      if (!(clock().getTime() < Date.parse(validUntil))) throw conflict();
      return { status: 'accepted', operationId, acceptedAt: result.record.lastControlAt };
    });
  }
  function memberRequest<T>(request: Request, actor: Actor, point: Locator, purpose: 'accept' | 'receipt',
    consume: (tx: Tx, member: Actor, locked: Locked) => Promise<T>) {
    const member = structuredClone(actor);
    return options.withMember(request, member, () => control(locate(point), purpose, member,
      (tx, locked) => consume(tx, member, locked)));
  }
  return { projectIn, service: {
    // Keep the in-transaction API closed: callers cannot supply a prechecked lease.
    advanceIn: (tx: Tx, point: Locator) => advanceIn(tx, point),
    offerIn: (tx: Tx, actor: Actor, point: Locator) => offerIn(tx, actor, point),
    acceptIn: (tx: Tx, actor: Actor, value: Command) => acceptIn(tx, actor, value),
    receiptIn: (tx: Tx, actor: Actor, value: Command) => receiptIn(tx, actor, value),
    advance(point: Locator) {
      const locator = CoreMandateHandoffLocatorSchema.parse(point);
      return control(locator, 'advance', undefined, (tx, locked) => advanceIn(tx, locator, locked));
    },
    offer(request: Request, actor: Actor, point: Locator) {
      const locator = CoreMandateHandoffLocatorSchema.parse(point);
      return memberRequest(request, actor, locator, 'accept', (tx, member, locked) => offerIn(tx, member, locator, locked));
    },
    accept(request: Request, actor: Actor, value: Command) {
      const command = CoreMandateHandoffCommandSchema.parse(value);
      return memberRequest(request, actor, command, 'accept', (tx, member, locked) => acceptIn(tx, member, command, locked));
    },
    receipt(request: Request, actor: Actor, value: Command) {
      const command = CoreMandateHandoffCommandSchema.parse(value);
      return memberRequest(request, actor, command, 'receipt', (tx, member, locked) => receiptIn(tx, member, command, locked));
    },
  } };
}
