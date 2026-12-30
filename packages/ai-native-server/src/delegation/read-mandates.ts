/** 只读委托管理。原成员控制与后台复权分开。关闭新派发时仍按原权限读取委托和收据。 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { AI_DELEGATION_MANDATE_VERSION, type AiDelegationMandateDraft } from '@rental-os/platform-contracts/ai-delegation-mandate';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import type { CorePrincipal as Principal } from '@rental-os/core-contracts';
import { CoreReadMandateDraftSchema, type CoreCreateReadMandateSchema, type CoreCreateReadMandateReceiptSchema,
  type CoreReadMandateCreationLookupSchema, type CoreReadMandateItemSchema, type CoreReadMandateQuerySchema,
  type CoreReadMandateOutcomeSchema, type CoreReadMandateTransitionSchema, type CoreReadWakeupQuerySchema,
  type CoreReadWakeupReceiptSchema, type CoreReadWakeupPageSchema, type CoreReadMandatePageSchema } from '@rental-os/core-contracts/ai';
import type { PlatformPrincipalAuthority, PlatformPrincipalLease } from '@rental-os/platform-server/principal';
import { createDelegationMandateService, type DelegationManagementActor } from './delegation-mandate.service';
import { createMandateHandoffs, type MandateHandoffSource } from './mandate-handoff';
import { selectReadMandatePolicy, watchCallLimit, type ReadMandatePolicy, type WatchConfiguration } from './mandate-policy';
import { createPrismaDelegationMandateStore, readDelegationWakeupRecord } from './prisma-delegation-mandate.store';
import type { AiTaskTransactionBoundary } from '../task-transactions';
import { createReadWatchLedger, startReadWatch, watchOccupancy, watchRecordSelect, watchWakeups,
  type ReadWatchDefinition, type ReadWatchFact, type ReadWatchHost, type ReadWatchLifecycle } from './read-watch';

type Tx = Prisma.TransactionClient;
type Principals = Pick<PlatformPrincipalAuthority<Tx>, 'lock'>;
type MandateItem = z.infer<typeof CoreReadMandateItemSchema>;
type WatchUsage = Awaited<ReturnType<ReturnType<typeof createReadWatchLedger>['readWatchUsage']>>;
export interface ReadMandateOptions<Request, Fact extends ReadWatchFact> {
  db: PrismaClient;
  transactions: AiTaskTransactionBoundary<Tx>;
  clock(): Date;
  definition: ReadWatchDefinition;
  watch?: ReadWatchHost<Fact>;
  /** Original item and notification participants, never inferred from a watch. */
  handoff?: MandateHandoffSource;
  principals: Principals;
  managedPreset(id: string): boolean;
  policy(tx: Tx, tenantId: string, delegated?: PlatformPrincipalLease): Promise<ReadMandatePolicy>;
  conflict(): Error;
  assertDataAvailable(tx: Tx): Promise<void>;
  entitlementOn(tx: Tx, tenantId: string): Promise<unknown>;
  authorize(tx: Tx, principals: Principals, principal: Principal, purpose: 'run' | 'read'): Promise<{ revalidate(): Promise<unknown> }>;
  withMember<T>(request: Request, principal: Principal, work: () => Promise<T>): Promise<T>;
}
interface MandatesService<Request> {
  watch?: ReadWatchLifecycle;
  handoff?: ReturnType<typeof createMandateHandoffs<Request>>['service'];
  listMandates(request: Request, principal: Principal, query: z.infer<typeof CoreReadMandateQuerySchema>):
    Promise<z.infer<typeof CoreReadMandatePageSchema> & { watchPolicy?: Pick<ReadMandatePolicy, 'revision' | 'limits'> }>;
  createMandate(request: Request, principal: Principal, command: z.infer<typeof CoreCreateReadMandateSchema>):
    Promise<z.infer<typeof CoreCreateReadMandateReceiptSchema>>;
  mandateCreation(request: Request, principal: Principal, operationId: string): Promise<z.infer<typeof CoreReadMandateCreationLookupSchema>>;
  transitionMandate(request: Request, principal: Principal, mandateId: string, command: z.infer<typeof CoreReadMandateTransitionSchema>):
    Promise<z.infer<typeof CoreReadMandateOutcomeSchema>>;
  listWakeups(request: Request, principal: Principal, mandateId: string, query: z.infer<typeof CoreReadWakeupQuerySchema>):
    Promise<z.infer<typeof CoreReadWakeupPageSchema>>;
  wakeupReceipt(request: Request, principal: Principal, mandateId: string, eventKey: string): Promise<z.infer<typeof CoreReadWakeupReceiptSchema>>;
  mandateOperation(request: Request, principal: Principal, mandateId: string, operationId: string): Promise<z.infer<typeof CoreReadMandateOutcomeSchema>>;
}

const cursorSchema = z.object({
  id: z.string().min(1).max(191),
  revision: z.number().int().positive(),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
type ProjectedWakeup = {
  wakeupId: string;
  eventKey: string;
  occurredAt: string;
  disposition: 'dispatched' | 'coalesced' | 'reconcile_required' | 'blocked_self_trigger';
  dispatchKey?: string;
  summary: string;
};
const transactionOptions = { isolationLevel: 'Serializable', maxWait: 2500, timeout: 5000 } as const;
function projectWakeupRow(row: Prisma.SystemParameterSetGetPayload<{ select: typeof watchRecordSelect }>, tenantId: string,
  mandateId: string, recovered?: ReadonlySet<string>): ProjectedWakeup | null {
  const record = readDelegationWakeupRecord(row, tenantId, mandateId);
  if (!record) return null;
  const { wakeupId, eventKey, dispatchKey, status } = record;
  const confirmed = status === 'unknown' && recovered?.has(wakeupId);
  const disposition = status !== 'unknown' ? status : !confirmed ? 'reconcile_required' : record.batchId ? 'coalesced' : 'dispatched';
  const summary = confirmed ? '已按原派发键核实本轮只读检查' : status === 'dispatched'
    ? '已派发一轮委托检查'
    : status === 'coalesced'
      ? '已合并入同窗口批次'
      : status === 'blocked_self_trigger'
        ? '已拦截自触发循环'
        : '派发结果未确认，须按原派发键核对';
  const occurredAt = record.occurredAt ? new Date(record.occurredAt).toISOString() : row.createdAt.toISOString();
  return { wakeupId, eventKey, occurredAt, disposition, dispatchKey,
    summary: record.occurredAt ? summary : summary + '（时间为记录入账时间）' };
}

type WatchAccess = { available: false; reason: string }
  | { available: true; config: WatchConfiguration; rolePolicyDigest: string };

// 企业可以在本期中途收紧上限。恢复与详情都须扣除整期原用量，暂停不会刷新额度。
function hasWatchCalls(usage: WatchUsage, ceiling: number) {
  return usage.available && usage.periodCallsUsed < ceiling;
}


export function createReadMandates<Request, Fact extends ReadWatchFact>(input: ReadMandateOptions<Request, Fact>): MandatesService<Request> {
  const { db, clock, principals, watch, definition, managedPreset, conflict, policy: readWatchPolicyOn } = input;
  const { coreId, objectType, preset, capability } = definition;
  const ledger = createReadWatchLedger(definition, watch);
  const { readWatchUsage, readRecoveredWakeups, readWatchCoverage, watchReceipt, watchable, roleDigest } = ledger;
  const reader = watch?.mapping(principals);
  const enabled = watch?.enabled === true;
  const handoff = input.handoff && createMandateHandoffs<Request>(input.handoff, { coreId, transactions: input.transactions, clock, principals,
    withMember: (request, actor, work) => input.withMember(request, actor, work),
    transaction: work => db.$transaction(work, transactionOptions),
    async mandateIn(tx, tenantId, id) {
      await input.assertDataAvailable(tx);
      const original = await storeFor(tenantId, tx).lockMandateIn(tx, tenantId, id);
      return original && managedPreset(original.presetRef.presetId) ? original : null;
    } });
  const auditPrefix = coreId + '-mandate:';
  const creationId = (principal: Principal, operationId: string) =>
    coreId + '-mnd-' + hash([principal.tenantId, principal.subjectId, operationId]).slice(0, 28);

  function decodeCursor(raw?: string | null) {
    if (!raw) return undefined;
    try {
      return cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    } catch {
      throw conflict();
    }
  }

  function encodeCursor(next: z.infer<typeof cursorSchema> | null): string | null {
    return next ? Buffer.from(JSON.stringify(next), 'utf8').toString('base64url') : null;
  }

  /** 只在原委托读权内定位。合并事件常有相同入账时间，使用不可变的记录编号作次序。 */
  async function readWakeupPageOn(tx: Tx, mandate: AiDelegationMandateDraft, beforeEventKey?: string) {
    const where = watchWakeups(mandate);
    if (beforeEventKey) {
      const anchors = await tx.systemParameterSet.findMany({ where: { ...where, content: { path: ['eventKey'], equals: beforeEventKey } },
        select: watchRecordSelect, take: 2 });
      const [anchor] = anchors;
      if (anchors.length !== 1 || readDelegationWakeupRecord(anchor, mandate.tenantId, mandate.mandateId)?.eventKey !== beforeEventKey)
        throw conflict();
      where.OR = [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }];
    }
    const rows = await tx.systemParameterSet.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 11, select: watchRecordSelect });
    return { rows: rows.slice(0, 10), hasMore: rows.length > 10 };
  }

  async function readableObservation(tx: Tx, principal: Principal, mandate: AiDelegationMandateDraft) {
    if (!reader || principal.audience !== 'operator' || !mandate.target || !watchable(mandate)) return;
    return reader.readOn(tx, { ...principal, audience: principal.audience }, mandate.target.objectId).catch(() => undefined);
  }

  /** 失去业务对象读取权后仍可停止委托，但隐藏对象和派生摘要。 */
  async function projectMandateItem(tx: Tx, principal: Principal, mandate: AiDelegationMandateDraft, now: Date,
    current: WatchAccess,
    coverageSource: AiDelegationMandateDraft, policy: ReadMandatePolicy | null, member: PlatformPrincipalLease): Promise<MandateItem> {
    if (principal.audience !== 'operator') throw conflict();
    // 公共委托允许时区偏移。仅对外投影统一成 毫秒 UTC 格式，原定义和操作摘要仍用原值核验。
    // The server's immutable policy and escalation roles are not member-facing evidence.
    const { policy: storedPolicy, ...visible } = mandate;
    const original = CoreReadMandateDraftSchema.parse({ ...visible,
      validFrom: new Date(mandate.validFrom).toISOString(), expiresAt: new Date(mandate.expiresAt).toISOString(),
      createdAt: new Date(mandate.createdAt).toISOString(), updatedAt: new Date(mandate.updatedAt).toISOString(),
      revokedAt: mandate.revokedAt && new Date(mandate.revokedAt).toISOString() });
    const supported = watchable(mandate);
    const observation = await readableObservation(tx, principal, mandate);
    if (!observation) delete original.target;
    const targetLabel = observation?.label;
    const { rows, hasMore } = await readWakeupPageOn(tx, mandate);
    const usage = await readWatchUsage(tx, mandate, now, rows);
    const confirmed = usage.available ? usage.recovered : await readRecoveredWakeups(tx, mandate, rows);
    const recentWakeups = rows.map(row => projectWakeupRow(row, principal.tenantId, mandate.mandateId, confirmed))
      .filter((entry): entry is ProjectedWakeup => entry !== null);
    const slots = await watchOccupancy(tx, mandate);
    const coverage = await readWatchCoverage(tx, coverageSource, now, observation).catch(() => null);
    // 合并事件和首事件可以同毫秒入账。最近十条可能全是合并记录，单独按派发筛选最近一轮。
    const dispatched = await tx.systemParameterSet.findFirst({ where: { ...watchWakeups(mandate),
      content: { path: ['status'], equals: 'dispatched' } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: watchRecordSelect });
    const recovered = usage.latestRecovered;
    const head = recovered && (!dispatched || recovered.createdAt > dispatched.createdAt
      || recovered.createdAt.getTime() === dispatched.createdAt.getTime() && recovered.id > dispatched.id) ? recovered : dispatched;
    const latest = head && readDelegationWakeupRecord(head, mandate.tenantId, mandate.mandateId);
    const lastRound = head && latest ? (await watchReceipt(tx, mandate, latest.eventKey, observation, head))?.round ?? null : null;
    const pending = usage.pendingUnknown || coverage === null || rows.length !== recentWakeups.length
      || recentWakeups.some(item => item.disposition === 'reconcile_required') || !!head && !lastRound;
    const effectivePeriodCalls = policy && current.available ? watchCallLimit(policy, mandate, current.config) : 0;
    const trigger = mandate.triggerAllowlist[0];
    const paused = mandate.status === 'paused';
    let waitState: MandateItem['waitState'] = 'stopped';
    let canResume = false;
    let nextWakeupSummary: string;
    if (mandate.status === 'revoked') nextWakeupSummary = '委托已撤销，不再派发，无法恢复';
    else if (mandate.status === 'expired') nextWakeupSummary = '委托已到期，不再派发，无法恢复';
    else if (mandate.autonomyBoundary !== 'read') nextWakeupSummary = '请在原任务中核对派发和办理结果';
    else if (!supported) nextWakeupSummary = '旧委托缺少已授权的巡检范围，请重新选择对象创建委托';
    else if (!policy) nextWakeupSummary = '企业巡检限制暂时无法核对';
    else if (trigger.kind === 'schedule' && !policy.limits.schedule) nextWakeupSummary = '企业已停用定时巡检';
    else if (trigger.kind === 'domain_event' && !policy.limits.domainEvent) nextWakeupSummary = '企业已停用业务事件巡检';
    else if (!current.available) nextWakeupSummary = current.reason;
    else if (!effectivePeriodCalls) nextWakeupSummary = policy.limits.periodCalls[mandate.budget.periodWindow] === 0
      ? '企业已将所选预算周期的次数上限设为零' : '当前政策与原委托不符，请核对巡检时区、升级设置和生效条件';
    else if (current.config.templateVersion !== mandate.presetRef.templateVersion || current.config.templateDigest !== mandate.presetRef.templateDigest)
      nextWakeupSummary = '巡检技能版本已变化，请核对当前技能与原委托';
    else if (current.rolePolicyDigest !== mandate.principal.rolePolicyDigest) nextWakeupSummary = '成员授权或数据范围已变化，请核对原委托';
    else if (!observation?.eligible) nextWakeupSummary = '请核对原委托对象、业务依据与读取权限';
    else if (pending) nextWakeupSummary = '';
    else if (!paused && slots.activeRunningCount) {
      waitState = 'running_round';
      nextWakeupSummary = '本轮检查正在运行';
    } else if (!usage.available || slots.waitingHumanOrExternalCount) {
      waitState = 'unknown_reconcile_required';
      nextWakeupSummary = '请核对原任务及用量记录';
    } else if (!hasWatchCalls(usage, effectivePeriodCalls)) {
      if (Date.parse(usage.period.end) >= Date.parse(mandate.expiresAt)) {
        nextWakeupSummary = '本期次数已用完，委托将在下期开始前或开始时到期';
      } else {
        waitState = 'waiting_budget';
        nextWakeupSummary = paused ? '本期次数已用完，下期开始后可重新核对恢复条件'
          : coverage?.firstDeadline && coverage.firstDeadline <= usage.period.end
            ? '本期次数已用完，最早一笔待派发记录将在下期开始前或开始时过期'
            : '本期次数已用完，下期按仍有效的触发条件核对';
      }
    } else if (paused) {
      canResume = true;
      nextWakeupSummary = '委托已暂停，手动恢复后只核对重新生效后的触发';
    } else if (now.getTime() < Date.parse(mandate.validFrom)) nextWakeupSummary = '委托尚未生效';
    else if (trigger.kind === 'domain_event') {
      waitState = 'waiting_event';
      nextWakeupSummary = coverage?.awaiting ? '已收到获权业务事件，等待本轮核对' : '等待已登记的业务事件';
    } else if (coverage && !coverage.awaiting && !coverage.nextAt) nextWakeupSummary = '有效期内没有后续计划时刻';
    else {
      waitState = 'waiting_schedule';
      nextWakeupSummary = coverage?.awaiting ? '已到计划时刻，等待本轮核对'
        : storedPolicy?.schedule ? '按原计划在 ' + storedPolicy.timeZone + ' ' + storedPolicy.schedule.localTime + ' 核对'
        : trigger.scheduleId === 'daily-09-00' ? '每天 09:00（北京时间）核对' : '周一至周五 09:00（北京时间）核对';
    }
    // 停新和历史待核可以同时存在。保留停止原因，也让原键继续出现在提醒中。
    if (pending) {
      waitState = 'unknown_reconcile_required';
      nextWakeupSummary = nextWakeupSummary ? nextWakeupSummary + '。原触发或派发结果仍待核对' : '请核对原触发和派发结果';
    }
    if (paused && !canResume) nextWakeupSummary = '已暂停，暂不能恢复。' + nextWakeupSummary;
    const continuity: MandateItem['continuity'] = storedPolicy && { timeZone: storedPolicy.timeZone,
      ...(storedPolicy.schedule && { localTime: storedPolicy.schedule.localTime }),
      catchUpHours: storedPolicy.schedule?.catchUp === 'skip' ? undefined
        : storedPolicy.schedule?.catchUpHours ?? storedPolicy.eventCatchUpHours };
    if (continuity && storedPolicy?.escalation) {
      // A delegated Task is not a read-only watch. Its original item checks
      // independent read access; it cannot unhide a target or grant execution.
      continuity.handoff = handoff && (mandate.autonomyBoundary !== 'read' || observation?.eligible)
        ? await handoff.projectIn(tx, coverageSource, member).catch(() => null) : null;
    }
    return { mandate: original, targetLabel, waitState, nextWakeupSummary, canResume, ...(coverage && { coverage }),
      ...(continuity && { continuity }),
      activeRunningCount: slots.activeRunningCount, waitingCount: slots.waitingHumanOrExternalCount,
      lastRound, recentWakeups, hasMoreWakeups: hasMore, pendingUnknownOperation: null,
      budgetUsage: { observed: usage.available, ...(usage.available && { period: usage.period }),
        ...(supported && { effectivePeriodCalls: policy ? effectivePeriodCalls : null }),
        periodCallsUsed: usage.available ? usage.periodCallsUsed : null,
        periodInputTokensUsed: usage.available ? usage.periodInputTokensUsed : null,
        periodOutputTokensUsed: usage.available ? usage.periodOutputTokensUsed : null,
        periodMoneyMinorUnitsUsed: null, currencyCode: null } };
  }

  // 读取原委托只要求原读权。另核对新巡检的业务准入、岗位和权益，失败时仍交付获权的原记录。
  async function watchAccess(tx: Tx, principal: Principal, signed: PlatformPrincipalLease): Promise<WatchAccess> {
    if (!watch) return { available: false, reason: '当前宿主未装配巡检' };
    if (!enabled) return { available: false, reason: '当前宿主未启用巡检' };
    let reason = '请核对当前成员的巡检权限和业务准入';
    try {
      const lease = await input.authorize(tx, principals, principal, 'run');
      reason = '请核对企业巡检权益和有效期';
      await input.entitlementOn(tx, principal.tenantId);
      reason = '请核对岗位巡检技能和只读能力设置';
      const config = await watch.configuration(tx);
      if (config.delegationEscalation && 'unavailable' in config.delegationEscalation)
        return { available: false, reason: '请核对企业巡检升级岗位的启用状态' };
      reason = '请核对当前成员的巡检权限和业务准入';
      await lease.revalidate();
      return { available: true, config, rolePolicyDigest: roleDigest(await signed.revalidate()) };
    } catch { return { available: false, reason }; }
  }

  function storeFor(tenantId: string, held?: Tx) {
    return createPrismaDelegationMandateStore<Tx>({ tenantId,
      withTransaction: work => held ? work(held) : db.$transaction(work, transactionOptions) });
  }
  function delegationFor(tenantId: string, store = storeFor(tenantId),
    background?: { verify(mandate: AiDelegationMandateDraft): Promise<void>; effectivePeriodCalls: number },
    creation?: WatchConfiguration) {
    return createDelegationMandateService<Tx>({
      store,
      clock: () => clock().toISOString(),
      budgetUsage: {
        async readPeriodUsageIn(tx, { mandate, now }) {
          // 后台轮次与本次企业限制同在持有租户锁的事务里。仅复用限制，每次仍重读原账。
          const effectivePeriodCalls = background?.effectivePeriodCalls
            ?? watchCallLimit(await readWatchPolicyOn(tx, tenantId), mandate, await watch?.configuration(tx));
          const usage = await readWatchUsage(tx, mandate, new Date(now));
          return { ...usage, effectivePeriodCalls };
        }
      },
      authority: {
        async selectPolicyIn(tx, mandate) {
          if (background || !creation || tenantId !== mandate.tenantId || !watchable(mandate)) return null;
          try {
            const policy = await readWatchPolicyOn(tx, tenantId);
            return selectReadMandatePolicy(policy, mandate, creation);
          } catch { return null; }
        },
        async authorizeManagementIn(tx, request) {
          if (background || request.actor.audience !== 'operator' || request.actor.tenantId !== tenantId || request.tenantId !== tenantId) {
            return { allowed: false, reason: 'unauthorized' };
          }
          try {
            await input.assertDataAvailable(tx);
            const principal = { tenantId, subjectId: request.actor.subjectId, audience: 'operator' as const };
            const isStop = request.action === 'pause' || request.action === 'revoke';
            const lease = await input.authorize(tx, principals, principal, isStop ? 'read' : 'run');
            await lease.revalidate();
            if (request.action === 'create') {
              const proposal = request.proposal;
              if (!proposal || proposal.scope.kind !== 'tenant' || proposal.scope.tenantId !== tenantId
                || proposal.principal.userId !== request.actor.subjectId || proposal.principal.audience !== 'operator'
                || !enabled || !watchable(proposal)) return { allowed: false, reason: 'unauthorized' };
            } else {
              if (!request.mandateId) return { allowed: false, reason: 'unauthorized' };
              const owned = await store.lockMandateIn(tx, tenantId, request.mandateId);
              if (!owned || owned.tenantId !== tenantId || owned.principal.userId !== request.actor.subjectId
                || owned.principal.audience !== request.actor.audience
                || owned.presetRef.coreId !== coreId || !managedPreset(owned.presetRef.presetId)) {
                return { allowed: false, reason: 'unauthorized' };
              }
            }
            return { allowed: true };
          } catch {
            return { allowed: false, reason: 'unauthorized' };
          }
        },
        async verifyLivePrincipalIn(tx, request) {
          const { mandate, requiredCapabilities } = request;
          if (!enabled || !watch || !reader || mandate.tenantId !== tenantId || !watchable(mandate) || !mandate.target
            || requiredCapabilities.some(item => item.id !== capability.id || item.version !== capability.version)) {
            return { allowed: false, reason: 'policy_tightened' };
          }
          try {
            await input.assertDataAvailable(tx);
            await input.entitlementOn(tx, tenantId);
            if (background) {
              await background.verify(mandate);
            } else {
              const policy = await readWatchPolicyOn(tx, tenantId);
              const config = await watch.configuration(tx);
              const ceiling = watchCallLimit(policy, mandate, config);
              // 创建时必须完全符合用户确认的预算。存量委托保留原定义，每轮取更低的当前上限。
              if (!ceiling || mandate.revision === 1 && (mandate.policy?.revision !== policy.revision
                || ceiling < mandate.budget.period.maxCalls))
                return { allowed: false, reason: 'policy_tightened' };
              // 原操作回放在公共服务里先于此处返回。只有新的恢复请求需要重读本期额度。
              const usage = mandate.status === 'paused' ? await readWatchUsage(tx, mandate, new Date(request.now)) : undefined;
              if (usage && !hasWatchCalls(usage, ceiling)) return { allowed: false, reason: 'policy_tightened' };
              const principal = { tenantId, subjectId: mandate.principal.userId, audience: 'operator' as const };
              const lease = await principals.lock(tx, principal, tenantId);
              const observation = await reader.readOn(tx, principal, mandate.target.objectId);
              const user = await lease.revalidate();
              if (usage?.available && clock().getTime() >= Date.parse(usage.period.end))
                return { allowed: false, reason: 'authority_unavailable' };
              if (mandate.presetRef.templateVersion !== config.templateVersion || mandate.presetRef.templateDigest !== config.templateDigest
                || mandate.principal.rolePolicyDigest !== roleDigest(user)
                || !observation.eligible || mandate.revision === 1 && observation.revision !== mandate.target.revision)
                return { allowed: false, reason: 'policy_tightened' };
            }
            return { allowed: true, tenantActive: true };
          } catch {
            return { allowed: false, reason: 'principal_permission_revoked' };
          }
        },
        async verifyOriginalReceiptReadIn(tx, request) {
          const { actor, mandate } = request;
          if (background || actor.audience !== 'operator' || actor.tenantId !== tenantId || mandate.tenantId !== tenantId
            || mandate.scope.kind !== 'tenant' || mandate.presetRef.coreId !== coreId
            || !managedPreset(mandate.presetRef.presetId)
            || actor.subjectId !== mandate.principal.userId || mandate.principal.audience !== actor.audience) {
            return { allowed: false, reason: 'unauthorized' };
          }
          try {
            await input.assertDataAvailable(tx);
            const lease = await input.authorize(tx, principals, { tenantId, subjectId: actor.subjectId, audience: 'operator' }, 'read');
            await lease.revalidate();
            return { allowed: true };
          } catch {
            return { allowed: false, reason: 'unauthorized' };
          }
        },
      },
    });
  }

  function managementActor(principal: Principal): DelegationManagementActor {
    return { tenantId: principal.tenantId, subjectId: principal.subjectId, audience: 'operator' };
  }

  // 与巡检、暂停和撤销采用相同的锁序。收据核对只要求原读取资格。
  function readOperation(principal: Principal, mandateId: string, operationId: string) {
    return db.$transaction(async tx => {
      const lease = await principals.lock(tx, principal, principal.tenantId);
      const service = delegationFor(principal.tenantId, storeFor(principal.tenantId, tx));
      const result = await service.readOriginalOperation(managementActor(principal), mandateId, operationId);
      await lease.revalidate();
      return result;
    }, transactionOptions);
  }

  return {
    ...(handoff && { handoff: handoff.service }),
    watch: watch && startReadWatch({ db, clock, host: watch, transactions: input.transactions, definition, ledger,
      async authorize(tx, held, actor) {
        const lease = await input.authorize(tx, held, actor, 'run');
        await lease.revalidate();
      },
      async limit(tx, mandate, signed, config) {
        const policy = await readWatchPolicyOn(tx, mandate.tenantId, signed);
        return watchCallLimit(policy, mandate, config);
      },
      service: (tenantId, tx, verify, effectivePeriodCalls) =>
        delegationFor(tenantId, storeFor(tenantId, tx), { verify, effectivePeriodCalls }) }),
    listMandates(request, principal, query) {
      return input.withMember(request, principal, () => db.$transaction(async tx => {
        // 后台与前台按同一顺序锁定成员再读委托，避免查询与唤醒反向等待。
        const lease = await principals.lock(tx, principal, principal.tenantId);
        const store = storeFor(principal.tenantId, tx);
        const service = delegationFor(principal.tenantId, store);
        const cursor = 'cursor' in query ? decodeCursor(query.cursor) : undefined;
        const page = await service.listOwnedMandates(managementActor(principal), {
          scope: { kind: 'tenant', tenantId: principal.tenantId }, coreId,
          statusFilter: query.statusFilter, limit: 10, ...(cursor ? { cursor } : {}),
          ...('mandateId' in query && { mandateId: query.mandateId }),
        });
        await input.assertDataAvailable(tx);
        const current = await watchAccess(tx, principal, lease);
        // 限制无法解析时停新，保留原委托、控制和收据。不能将损坏的限制回退为模板上限。
        const watchPolicy = await readWatchPolicyOn(tx, principal.tenantId).catch(() => null);
        const watchEnabled = current.available && !!watchPolicy && (watchPolicy.limits.schedule || watchPolicy.limits.domainEvent)
          && Object.values(watchPolicy.limits.periodCalls).some(value => value > 0);
        const now = clock();
        const items: MandateItem[] = [];
        for (const item of page.items) {
          // 列表把自然到期和暂停后到期都投影为 expired。按原头判断最后一段是否曾生效，
          // 暂停期间不能生成应检次数，也不能从历史开通新派发。
          const source = item.status === 'expired' ? await store.lockMandateIn(tx, principal.tenantId, item.mandateId) : item;
          if (!source || source.revision !== item.revision || source.principal.userId !== principal.subjectId) throw conflict();
          // 公共列表取页后还要核权。跨过有效期时按本次 checkedAt 撤下旧控制，保留原头核对历史。
          const visible = item.status !== 'revoked' && Date.parse(item.expiresAt) <= now.getTime()
            ? { ...item, status: 'expired' as const } : item;
          if (visible.status !== item.status && query.statusFilter !== 'all') throw conflict();
          items.push(await projectMandateItem(tx, principal, visible, now, current, source, watchPolicy, lease));
        }
        await lease.revalidate();
        return { items, nextCursor: encodeCursor(page.next), checkedAt: now.toISOString(), hostReady: true, watchEnabled,
          ...(watchPolicy && current.available && { watchPolicy: { revision: watchPolicy.revision, limits: watchPolicy.limits } }) };
      }, transactionOptions));
    },
    createMandate(request, principal, command) {
      return input.withMember(request, principal, () => db.$transaction(async tx => {
        if (!enabled || !watch) return { status: 'rejected' as const, reason: 'watch_unavailable' };
        const lease = await principals.lock(tx, principal, principal.tenantId);
        const current = await lease.revalidate();
        const config = await watch.configuration(tx);
        const mandateId = creationId(principal, command.operationId);
        const store = storeFor(principal.tenantId, tx);
        // 生效时间由首次受理确定。同键比较沿用原值，其他字段仍由公共服务逐项核对。
        const existing = await store.lockMandateIn(tx, principal.tenantId, mandateId);
        if (!existing && Date.parse(command.expiresAt) <= clock().getTime())
          return { status: 'rejected' as const, reason: 'invalid_command' };
        const rolePolicyDigest = roleDigest(current);
        const result = await delegationFor(principal.tenantId, store, undefined, config).createMandate(managementActor(principal), {
          contractVersion: AI_DELEGATION_MANDATE_VERSION,
          operationId: command.operationId,
          mandateId,
          scope: { kind: 'tenant', tenantId: principal.tenantId },
          target: { tenantId: principal.tenantId, coreId, objectType,
            objectId: command.target.objectId, revision: command.target.revision },
          title: command.title,
          purpose: command.purpose,
          principal: {
            userId: principal.subjectId,
            audience: 'operator',
            rolePolicyDigest,
            grantAuditRef: auditPrefix + (auditPrefix.length + command.operationId.length <= 191 ? command.operationId : hash(command.operationId)),
          },
          presetRef: {
            coreId,
            presetId: preset.presetId,
            templateVersion: config.templateVersion,
            templateDigest: config.templateDigest,
          },
          autonomyBoundary: 'read',
          allowedCapabilities: [capability],
          triggerAllowlist: [command.trigger],
          budget: {
            periodWindow: command.periodWindow,
            perWakeup: {
              maxCalls: command.perWakeupCalls,
              maxInputTokens: command.perWakeupInputTokens,
              maxOutputTokens: command.perWakeupOutputTokens,
            },
            period: {
              maxCalls: command.periodCalls,
              maxInputTokens: command.periodInputTokens,
              maxOutputTokens: command.periodOutputTokens,
            },
          },
          concurrency: {
            maxActiveRuns: command.maxActiveRuns,
            maxTotalPendingTasks: command.maxTotalPendingTasks,
            coalesceWindowMs: command.coalesceWindowMs,
            maxCoalescedEventsPerBatch: command.maxCoalescedEventsPerBatch,
          },
          validFrom: existing?.validFrom ?? clock().toISOString(),
          expiresAt: command.expiresAt,
        });
        if (result.status !== 'ok') return { status: 'rejected' as const, reason: result.reason };
        await lease.revalidate();
        if (result.mandate.revision !== 1 || result.mandate.mandateId !== mandateId) throw conflict();
        return { status: 'ok' as const, mandateId, operationId: command.operationId, revision: 1 as const, replayed: result.replayed };
      }, transactionOptions));
    },
    mandateCreation(request, principal, operationId) {
      return input.withMember(request, principal, async () => {
        const mandateId = creationId(principal, operationId);
        const result = await readOperation(principal, mandateId, operationId);
        if (result.status !== 'observed' || result.action !== 'create' || result.revision !== 1
          || result.tenantId !== principal.tenantId || result.mandateId !== mandateId || result.operationId !== operationId)
          return { status: 'unknown' as const, operationId, retryable: false as const };
        return { status: 'ok' as const, mandateId, operationId, revision: 1 as const, replayed: true };
      });
    },
    transitionMandate(request, principal, mandateId, command) {
      return input.withMember(request, principal, async () => {
        const result = await delegationFor(principal.tenantId).transitionMandate(managementActor(principal), {
          contractVersion: AI_DELEGATION_MANDATE_VERSION,
          mandateId,
          operationId: command.operationId,
          expectedRevision: command.expectedRevision,
          action: command.action,
          reason: command.reason,
        });
        if (result.status === 'ok') {
          if (result.mandate.status === 'expired') return { status: 'unavailable' as const };
          return {
            status: 'observed' as const,
            tenantId: principal.tenantId,
            mandateId: result.mandate.mandateId,
            operationId: command.operationId,
            action: command.action,
            revision: result.mandate.revision,
            outcome: result.mandate.status,
          };
        }
        if (result.reason === 'idempotency_conflict') return { status: 'unavailable' as const };
        return {
          status: 'rejected' as const,
          tenantId: principal.tenantId,
          mandateId,
          operationId: command.operationId,
          action: command.action,
          expectedRevision: command.expectedRevision,
          reason: result.reason,
        };
      });
    },
    listWakeups(request, principal, mandateId, query) {
      return input.withMember(request, principal, () => db.$transaction(async tx => {
        const lease = await principals.lock(tx, principal, principal.tenantId);
        const service = delegationFor(principal.tenantId, storeFor(principal.tenantId, tx));
        const access = await service.authorizeMandateReceiptReadIn(tx, { actor: managementActor(principal), mandateId });
        if (!access.allowed || !watchable(access.mandate) || access.mandate.revision !== query.revision) throw conflict();
        const { rows, hasMore } = await readWakeupPageOn(tx, access.mandate, query.beforeEventKey);
        const confirmed = await readRecoveredWakeups(tx, access.mandate, rows);
        const items = rows.map(row => {
          const item = projectWakeupRow(row, principal.tenantId, mandateId, confirmed);
          if (!item) throw conflict();
          return item;
        });
        await lease.revalidate();
        return { mandateId, revision: access.mandate.revision, items, hasMore };
      }, transactionOptions));
    },
    wakeupReceipt(request, principal, mandateId, eventKey) {
      return input.withMember(request, principal, () => db.$transaction(async tx => {
        const lease = await principals.lock(tx, principal, principal.tenantId);
        const service = delegationFor(principal.tenantId, storeFor(principal.tenantId, tx));
        const access = await service.authorizeMandateReceiptReadIn(tx, { actor: managementActor(principal), mandateId });
        const unknown = { status: 'unknown' as const, retryable: false as const };
        if (!access.allowed || !watchable(access.mandate)) return unknown;
        const observation = await readableObservation(tx, principal, access.mandate);
        const receipt = await watchReceipt(tx, access.mandate, eventKey, observation);
        await lease.revalidate();
        if (!receipt) return unknown;
        return { status: 'observed' as const, mandateId, eventKey, ...receipt };
      }, transactionOptions));
    },
    mandateOperation(request, principal, mandateId, operationId) {
      return input.withMember(request, principal, async () => {
        const observed = await readOperation(principal, mandateId, operationId);
        if (observed.status === 'unavailable' || observed.status === 'not_observed') return observed;
        if (observed.action === 'create') return { status: 'unavailable' as const };
        if (observed.status === 'rejected') {
          return {
            status: 'rejected' as const,
            tenantId: observed.tenantId,
            mandateId: observed.mandateId,
            operationId: observed.operationId,
            action: observed.action,
            expectedRevision: observed.expectedRevision,
            reason: observed.reason,
          };
        }
        if (observed.outcome === 'expired') return { status: 'unavailable' as const };
        return {
          status: 'observed' as const,
          tenantId: observed.tenantId,
          mandateId: observed.mandateId,
          operationId: observed.operationId,
          action: observed.action,
          revision: observed.revision,
          outcome: observed.outcome,
        };
      });
    },
  };
}
