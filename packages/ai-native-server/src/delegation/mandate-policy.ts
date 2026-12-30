/** 委托沿原自动化日历核对计划。这里只还原生效条件和预算边界，
 * 不创建作业，不推进事件游标，也不授予角色、派发或结算权限。 */
import { parseAutomationSchedule } from '@rental-os/platform-server/automation';
import { CoreAiDelegationEscalationSchema, type CoreAiReadWatchConfiguration } from '@rental-os/core-contracts/ai';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { isValidDelegationPolicyDraft, type AiDelegationMandateDraft as Mandate,
  type AiDelegationPolicyDraft as Policy } from '@rental-os/platform-contracts/ai-delegation-mandate';

export interface ReadMandatePolicy {
  revision: number;
  limits: { schedule: boolean; domainEvent: boolean; periodCalls: Record<Mandate['budget']['periodWindow'], number> };
  /** From the effective enterprise policy, never from a client command. An
   * unconfigured schedule cannot inherit one from another trigger. */
  continuity?: {
    timeZone: string;
    schedules?: Readonly<Record<string, NonNullable<Policy['schedule']>>>;
    eventCatchUpHours?: number;
    escalation?: Policy['escalation'];
  };
}

const hour = 3600000;
const unavailable = () => Error('AI_DELEGATION_POLICY_UNAVAILABLE');
function legacySchedule(id: string): Policy['schedule'] {
  if (id !== 'weekday-09-00' && id !== 'daily-09-00') return;
  return { localTime: '09:00', weekdays: id === 'daily-09-00' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5],
    catchUp: 'latest', catchUpHours: 15, catchUpLimit: 1, missingTime: 'skip', repeatedTime: 'earlier', overlap: 'queue_one' };
}

/** A signed schedule id and its local calendar are a pair. Existing fixed
 * triggers keep their original meaning even if new templates are installed. */
export function delegationCalendar(m: Mandate, startsAt = Math.max(Date.parse(m.updatedAt), Date.parse(m.validFrom))) {
  const trigger = m.triggerAllowlist[0];
  if (m.triggerAllowlist.length !== 1 || trigger.kind !== 'schedule') throw unavailable();
  const schedule = m.policy ? m.policy.schedule : legacySchedule(trigger.scheduleId);
  if (!schedule) throw unavailable();
  return parseAutomationSchedule({ kind: 'daily', timeZone: m.policy ? m.policy.timeZone : 'Asia/Shanghai', ...schedule,
    startsAt: new Date(startsAt).toISOString(), endsAt: new Date(m.expiresAt).toISOString() });
}

export function delegationCatchUpDeadline(m: Mandate, occurredAt: number, replayUntil?: number) {
  const trigger = m.triggerAllowlist[0];
  if (!Number.isFinite(occurredAt) || m.triggerAllowlist.length !== 1) throw unavailable();
  if (trigger.kind === 'schedule') {
    const schedule = delegationCalendar(m, occurredAt);
    return occurredAt + (schedule.catchUp === 'skip' ? 60000 : schedule.catchUpHours * hour);
  }
  if (replayUntil === undefined || !Number.isFinite(replayUntil)) throw unavailable();
  return m.policy?.eventCatchUpHours === undefined ? replayUntil
    : Math.min(replayUntil, occurredAt + m.policy.eventCatchUpHours * hour);
}

/** Each deadline is relative to the first obligation, never to a retry or delivery. */
export function delegationEscalationDeadlines(m: Mandate, firstDueAt: string) {
  const start = Date.parse(firstDueAt);
  if (!m.policy || !isValidDelegationPolicyDraft(m.policy) || !m.policy.escalation
    || !(start >= Date.parse(m.validFrom) && start < Date.parse(m.expiresAt))) return null;
  const levels = m.policy.escalation.map(({ roleId, afterMinutes }) => ({ roleId, at: start + afterMinutes * 60000 }));
  if (levels.some(({ at }) => !Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime()))) return null;
  return levels.map(({ roleId, at }) => ({ roleId, deadline: new Date(at).toISOString() }));
}

/** Budget periods are local civil periods, not elapsed 24-hour intervals. Both
 * occurrences of a repeated local hour belong to one bucket. The legacy ledger
 * counted at fixed UTC+8, independent of the viewer and the current policy. */
export function delegationBudgetPeriod(m: Mandate, now: Date) {
  const zone = m.policy ? m.policy.timeZone : 'Etc/GMT-8';
  if (!zone || /^[+-]/u.test(zone) || !Number.isFinite(now.getTime())) throw unavailable();
  const clock = new Intl.DateTimeFormat('en-CA-u-ca-gregory-nu-latn', { timeZone: zone,
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23' });
  const bucket = (at: number) => {
    const values = Object.fromEntries(clock.formatToParts(at).map(part => [part.type, Number(part.value)]));
    const day = Date.UTC(values.year, values.month - 1, values.day) / 86400000;
    switch (m.budget.periodWindow) {
      case 'hourly': return day * 24 + values.hour;
      case 'daily': return day;
      case 'weekly': return Math.floor((day + 3) / 7); // Monday
      case 'monthly': return values.year * 12 + values.month;
      default: throw unavailable();
    }
  };
  const instant = now.getTime(), current = bucket(instant);
  const edge = (direction: -1 | 1) => {
    let inside = instant, outside = instant + direction * hour;
    for (let span = 1; bucket(outside) === current; span *= 2) {
      if (span > 24 * 32) throw unavailable();
      inside = outside;
      outside += direction * span * hour;
    }
    while (Math.abs(outside - inside) > 1) {
      const middle = Math.floor((inside + outside) / 2);
      if (bucket(middle) === current) inside = middle;
      else outside = middle;
    }
    return new Date(direction === -1 ? inside : outside).toISOString();
  };
  return { start: edge(-1), end: edge(1) };
}

// 旧宿主只提供模板绑定，不能据此生成升级岗位。新宿主须在同一事务读取原分配及启用岗位。
export type WatchConfiguration = Pick<CoreAiReadWatchConfiguration, 'templateVersion' | 'templateDigest'>
  & Partial<Pick<CoreAiReadWatchConfiguration, 'configurationRevision' | 'delegationEscalation'>>;

function escalationTerms(m: Mandate, policy: ReadMandatePolicy, config?: WatchConfiguration) {
  const supplied = policy.continuity?.escalation;
  if (config?.delegationEscalation === undefined) return supplied === undefined ? {} : { escalation: supplied };
  const source = config.delegationEscalation, capability = m.allowedCapabilities[0];
  if (!source || 'unavailable' in source || supplied !== undefined || source.tenantId !== m.tenantId || source.subjectId !== m.principal.userId
    || source.coreId !== m.presetRef.coreId || source.presetId !== m.presetRef.presetId
    || source.templateVersion !== m.presetRef.templateVersion || config.templateVersion !== source.templateVersion
    || config.templateDigest !== m.presetRef.templateDigest || m.allowedCapabilities.length !== 1
    || source.capability.id !== capability.id || source.capability.version !== capability.version
    || config.configurationRevision === undefined || !Number.isSafeInteger(config.configurationRevision)
    || config.configurationRevision < 1) throw unavailable();
  return { escalation: CoreAiDelegationEscalationSchema.parse(source.levels), escalationRevision: config.configurationRevision };
}

/** Only a trusted policy reader supplies these terms. The ceiling confirmed by
 * the member is already in the immutable mandate's budget. */
export function selectReadMandatePolicy(policy: ReadMandatePolicy, m: Mandate, config?: WatchConfiguration): Policy {
  const { revision, limits, continuity } = policy;
  const trigger = m.triggerAllowlist[0];
  if (m.triggerAllowlist.length !== 1 || !Number.isSafeInteger(revision) || revision < 0) throw unavailable();
  const ceiling = limits.periodCalls[m.budget.periodWindow];
  if (!Number.isSafeInteger(ceiling) || ceiling < 0 || ceiling > 200) throw unavailable();
  const timeZone = continuity === undefined ? 'Asia/Shanghai' : continuity.timeZone;
  let schedule: Policy['schedule'];
  if (trigger.kind === 'schedule') {
    const id = trigger.scheduleId;
    schedule = continuity === undefined ? legacySchedule(id)
      : continuity.schedules && Object.hasOwn(continuity.schedules, id) ? continuity.schedules[id] : undefined;
    if (!schedule) throw unavailable();
  }
  const terms = { timeZone, ...(schedule && { schedule }),
    ...(trigger.kind === 'domain_event' && continuity?.eventCatchUpHours !== undefined && { eventCatchUpHours: continuity.eventCatchUpHours }),
    ...escalationTerms(m, policy, config) };
  const selected = structuredClone({ ...terms, revision,
    sourceHash: hash({ tenantId: m.tenantId, preset: m.presetRef, trigger, revision, terms,
      enabled: trigger.kind === 'schedule' ? limits.schedule : limits.domainEvent, window: m.budget.periodWindow, ceiling }) });
  if (!isValidDelegationPolicyDraft(selected) || /^[+-]/u.test(selected.timeZone)) throw unavailable();
  if (schedule) delegationCalendar({ ...m, policy: selected }, Date.parse(m.validFrom));
  else new Intl.DateTimeFormat('en', { timeZone: selected.timeZone });
  return selected;
}

/** Changed limits narrow today's admission. A new calendar or escalation path
 * cannot silently change the mandate or start a new accounting period. */
export function watchCallLimit(policy: ReadMandatePolicy, m: Mandate, config?: WatchConfiguration) {
  try {
    const trigger = m.triggerAllowlist[0];
    const { limits } = policy;
    if ((trigger.kind === 'schedule' ? limits.schedule : limits.domainEvent) !== true) return 0;
    const selected = selectReadMandatePolicy(policy, m, config);
    if (m.policy) {
      const { revision, sourceHash, ...original } = m.policy;
      const { revision: current, sourceHash: digest, ...terms } = selected;
      if (current < revision || current === revision && digest !== sourceHash || hash(original) !== hash(terms)) return 0;
    } else if (selected.escalation) {
      // 没有固化升级对象的历史委托不能继承今天新增的岗位和期限。
      return 0;
    } else if (policy.continuity !== undefined) {
      const { revision: _, sourceHash: __, ...old } = selectReadMandatePolicy({ revision: policy.revision, limits }, m);
      if (selected.timeZone !== old.timeZone || hash(selected.schedule ?? null) !== hash(old.schedule ?? null)
        || selected.eventCatchUpHours !== undefined) return 0;
    }
    return Math.min(m.budget.period.maxCalls, limits.periodCalls[m.budget.periodWindow]);
  } catch { return 0; }
}
