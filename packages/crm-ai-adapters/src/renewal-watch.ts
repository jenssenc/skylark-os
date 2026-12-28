/** 销售助手只读巡检。计划使用北京时间，事件只认原结算收据。
 * 每轮只执行一次登记的订单核对。分析和待办仍由成员在原工作台交办、审批。 */
import type { Prisma } from '@prisma/client';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { AI_DELEGATION_MANDATE_VERSION,
  type AiDelegationMandateDraft as Mandate, type AiWakeupTriggerEnvelopeDraft as Envelope } from '@rental-os/platform-contracts/ai-delegation-mandate';
import type { PlatformPrincipalAuthority, PlatformPrincipalLease } from '@rental-os/platform-server/principal';
import type { ReadWatchHost, ReadWatchFact } from '@rental-os/ai-native-server/delegation';
import { CrmCustomerNameSchema } from '@rental-os/crm-core/contracts';
import type { createCrmRenewalMappingReader } from '@rental-os/crm-core/collaboration';

type Tx = Prisma.TransactionClient;
type Actor = PlatformPrincipalLease['principal'];
type Reader = ReturnType<typeof createCrmRenewalMappingReader<Tx>>;
type Observation = Awaited<ReturnType<Reader['readOn']>>;
type Event = Pick<Prisma.AutomationEventGetPayload<{}>, 'id' | 'tenantId' | 'envelope' | 'occurredAt' | 'receiptReference'>;
export type RenewalWatchHost = {
  enabled: boolean;
  orderReturn(fields: Observation['sources'][number]['source']['fields']):
    { state: 'pending'; at: string } | { state: 'not_pending' | 'unverified' };
  lock(tx: Tx, principal: Actor): Promise<PlatformPrincipalLease>;
  configuration(tx: Tx, lease?: PlatformPrincipalLease): Promise<{ templateVersion: string; templateDigest: string; configurationRevision: number }>;
  mapping(principals: Pick<PlatformPrincipalAuthority<Tx>, 'lock'>): Reader;
  verifyEvent(tx: Tx, row: Event): Promise<{ workspaceId?: string; orderId: string }>;
};
const day = 86400000;
const denied = () => Error('AI_RENEWAL_WATCH_UNAVAILABLE');
const activeSince = (m: Mandate) => Math.max(Date.parse(m.updatedAt), Date.parse(m.validFrom));
type RenewalFact = ReadWatchFact & { original: Observation };

// 按原订单的完成时刻限定事件范围，历史结算或其他版本不会挤占本次窗口。
async function settlementWindow(tx: Tx, m: Mandate, observation: Observation, now: Date, host: RenewalWatchHost,
  eligible = (at: number) => at >= activeSince(m)) {
  const trigger = m.triggerAllowlist[0];
  if (trigger.kind !== 'domain_event') throw denied();
  const completed = observation.sources.filter(({ source }) => {
    const at = source.fields.completedAt;
    return source.fields.status === 'completed' && typeof at === 'string'
      && eligible(Date.parse(at)) && Date.parse(at) <= now.getTime();
  });
  const matches: { row: Event & { replayUntil: Date }; source: Observation['sources'][number]['source'] }[] = [];
  if (!completed.length) return { matches, unverified: 0 };
  const rows = await tx.automationEvent.findMany({ where: { tenantId: m.tenantId, coreId: trigger.coreId,
    eventType: trigger.eventType, eventVersion: trigger.eventVersion, state: 'recorded', handoff: 'original_receipt',
    OR: completed.map(({ source }) => ({ AND: [
      { occurredAt: new Date(String(source.fields.completedAt)) },
      { envelope: { path: ['object', 'objectId'], equals: source.reference.objectId } },
      { envelope: { path: ['object', 'container', 'id'], equals: source.reference.container!.id } }
    ] })) }, take: 11, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], select: {
      id: true, tenantId: true, envelope: true, occurredAt: true, receiptReference: true, fingerprint: true, replayUntil: true } });
  if (rows.length > completed.length) throw denied();
  // 触发和覆盖检查共用原收据验证。重复事件不能替另一张订单抵消一次缺检。
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.receiptReference || hash(row.envelope) !== row.fingerprint) continue;
    const ref = await host.verifyEvent(tx, row);
    const source = completed.find(item => item.source.reference.objectId === ref.orderId
      && item.source.reference.container?.id === ref.workspaceId && item.source.fields.completedAt === row.occurredAt.toISOString());
    const key = JSON.stringify([ref.workspaceId, ref.orderId]);
    if (!source || seen.has(key)) throw denied();
    seen.add(key);
    matches.push({ row, source: source.source });
  }
  return { matches, unverified: completed.length - matches.length };
}

// 只在原受权对象窗口内确认具体事件。键、时间、因果链和结算收据全部取自原事件。
async function settlements(tx: Tx, host: RenewalWatchHost, m: Mandate, observation: Observation, now: Date) {
  const trigger = m.triggerAllowlist[0];
  const { matches } = await settlementWindow(tx, m, observation, now, host);
  const result: { envelope: Envelope; replayUntil: Date }[] = [];
  for (const { row, source } of matches) {
    if (row.replayUntil <= now) continue;
    result.push({ replayUntil: row.replayUntil, envelope: { contractVersion: AI_DELEGATION_MANDATE_VERSION, tenantId: m.tenantId, eventKey: row.id,
      occurredAt: row.occurredAt.toISOString(), trigger, sourceRef: source.reference,
      causalityChain: [{ origin: 'external_event', eventId: row.id }] } });
  }
  return result;
}

/** 旧巡检按最初约定的结束时间统计。回查时复算原摘要，保留当时的统计口径。 */
function originalSummary(observation: Observation, at: Date) {
  const until = at.getTime() + 7 * day;
  const due = observation.sources.filter(({ source }) => {
    const end = source.fields.endAt;
    return typeof end === 'string' && Date.parse(end) >= at.getTime() && Date.parse(end) < until;
  });
  return { observationHash: observation.hash, count: observation.sources.length, due: due.length,
    partial: observation.mappingCoverage === 'partial' };
}

export function watchSummary(observation: Observation, at: Date, orderReturn: RenewalWatchHost['orderReturn']) {
  const start = at.getTime(), until = start + 7 * day;
  let due = 0, unverified = 0;
  for (const { source } of observation.sources) {
    const result = orderReturn(source.fields);
    if (result.state === 'not_pending') continue;
    const time = result.state === 'pending' ? Date.parse(result.at) : NaN;
    if (!Number.isFinite(time)) unverified++;
    else if (time >= start && time < until) due++;
  }
  return { basis: 'current_return_v2', observationHash: observation.hash, count: observation.sources.length,
    due, unverified, partial: observation.mappingCoverage === 'partial' };
}

function summary(observation: Observation | undefined, at: Date, resultHash: string, orderReturn: RenewalWatchHost['orderReturn']) {
  const current = observation && watchSummary(observation, at, orderReturn);
  // 消息中心只消费类别。原依据已变化时不再传递上轮是否有临期订单。
  let receiptSummary = '原核对已结束，当前客户或关联订单依据需重新核实';
  let review: 'result' | 'sources_changed' | undefined = 'sources_changed';
  if (current && hash(current) === resultHash) {
    receiptSummary = '核对 ' + current.count + ' 条已关联订单，检查时起 7 天内待归还的有 ' + current.due + ' 条'
      + (current.unverified ? '，另有 ' + current.unverified + ' 条归还时间待核对' : '')
      + (current.partial ? '（仅部分可见）' : '');
    if (!current.unverified) review = current.due ? 'result' : undefined;
  } else if (observation) {
    const legacy = originalSummary(observation, at);
    if (hash(legacy) === resultHash) {
      receiptSummary = '核对 ' + legacy.count + ' 条已关联订单，检查时起 7 天内按最初约定到期的有 ' + legacy.due
        + ' 条（旧版统计，请核对当前归还时间）' + (legacy.partial ? '（仅部分可见）' : '');
      if (current && !current.unverified && current.due === legacy.due) review = current.due ? 'result' : undefined;
    }
  }
  return { receiptSummary, review };
}

export function renewalWatchHost(host: RenewalWatchHost): ReadWatchHost<RenewalFact> {
  function fact(original: Observation, actor: Actor, id: string): RenewalFact {
    const { reference, fields } = original.target;
    if (reference.tenantId !== actor.tenantId || reference.coreId !== 'crm' || reference.objectType !== 'customer'
      || reference.objectId !== id || reference.container || !reference.revision) throw denied();
    return { original, hash: original.hash, revision: reference.revision, label: CrmCustomerNameSchema.safeParse(fields.name).data,
      eligible: original.sources.length > 0, partial: original.mappingCoverage !== 'complete' };
  }
  return {
    enabled: host.enabled && typeof host.orderReturn === 'function',
    lock: (tx, actor) => host.lock(tx, actor),
    configuration: (tx, lease) => host.configuration(tx, lease),
    mapping(principals) {
      const reader = host.mapping(principals);
      return {
        async readOn(tx, actor, id) { return fact(await reader.readOn(tx, actor, id), actor, id); },
        async revalidateOn(tx, actor, previous) {
          const next = await reader.revalidateOn(tx, actor, previous.original);
          return fact(next, actor, previous.original.target.reference.objectId);
        },
      };
    },
    events: {
      pending: (tx, mandate, value, now) => settlements(tx, host, mandate, value.original, now),
      window: (tx, mandate, value, now, eligible) => settlementWindow(tx, mandate, value.original, now, host, eligible),
    },
    resultHash: (value, at) => hash(watchSummary(value.original, at, host.orderReturn)),
    summary: (value, at, resultHash) => summary(value?.original, at, resultHash, host.orderReturn),
  };
}
