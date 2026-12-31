/** 有界日历计算。预览与调度按同一 IANA 当地日期核对星期和可选月内日期。 */
import { AutomationScheduleSchema, type AutomationSchedule } from "@rental-os/core-contracts/automation";
import type { AutomationScheduleOccurrence, AutomationSchedulePreview } from "@rental-os/platform-contracts/automation";
import { timeZoneRules } from "../../common/time-zone";

const DAY = 86_400_000, MINUTE = 60_000;
const dateLabel = (day: number) => new Date(day).toISOString().split("T", 1)[0];
const isoTime = (value: string) => {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) throw new Error("automation_schedule_time_invalid");
  return time;
};

function checkedSchedule(input: unknown) {
  const schedule = AutomationScheduleSchema.parse(input);
  const zone = timeZoneRules(schedule.timeZone);
  schedule.timeZone = zone.name;
  if (new Set(schedule.weekdays).size !== schedule.weekdays.length) throw new Error("automation_schedule_weekday_duplicate");
  if (schedule.monthDays && new Set(schedule.monthDays).size !== schedule.monthDays.length)
    throw new Error("automation_schedule_month_day_duplicate");
  const starts = isoTime(schedule.startsAt), ends = schedule.endsAt === null ? Infinity : isoTime(schedule.endsAt);
  if (ends <= starts) throw new Error("automation_schedule_end_invalid");
  return { schedule, zone, starts, ends };
}

export function parseAutomationSchedule(input: unknown): AutomationSchedule {
  return checkedSchedule(input).schedule;
}

function policies({ missingTime, repeatedTime, catchUp, catchUpLimit, catchUpHours, overlap }: AutomationSchedule) {
  return { missingTime, repeatedTime, catchUp, catchUpLimit, catchUpHours, overlap };
}

/** 最多覆盖366个自然日、100个返回项；DST缺失跳过，重复时刻只选择已保存的一侧。 */
export function previewAutomationSchedule(input: unknown, after: string, through: string, limit = 20): AutomationSchedulePreview {
  return preview(checkedSchedule(input), isoTime(after), isoTime(through), limit);
}

function preview({ schedule, zone, starts, ends }: ReturnType<typeof checkedSchedule>,
  from: number, until: number, limit: number): AutomationSchedulePreview {
  if (until <= from || until - from > 366 * DAY || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("automation_schedule_preview_range_invalid");
  const occurrences: AutomationScheduleOccurrence[] = [], skippedMissingDates: string[] = [];
  let truncated = false;
  // 预览 (from, until] 与计划 [starts, ends) 按毫秒相交，跨日偏移两侧各多查一天。
  const after = Math.max(from, starts - 1), through = Math.min(until, ends - 1);
  if (after >= through) return { occurrences, skippedMissingDates, truncated, policies: policies(schedule) };
  const [hour, minute] = schedule.localTime.split(":").map(Number);
  const timeOfDay = (hour * 60 + minute) * MINUTE;
  const firstDay = Math.floor((after + 1) / DAY) * DAY - DAY;
  const lastDay = through + DAY;
  const everyDay = schedule.weekdays.length === 7 && !schedule.monthDays;
  for (let day = firstDay; day <= lastDay; day += DAY) {
    // 这里的 UTC 字段表示目标时区的日历日。短月缺少的日期自然跳过。
    if (!everyDay) {
      const date = new Date(day);
      if (!schedule.weekdays.includes(date.getUTCDay()) || (schedule.monthDays && !schedule.monthDays.includes(date.getUTCDate()))) continue;
    }
    const desired = day + timeOfDay;
    const candidates = zone.candidatesAt(desired);
    if (!candidates.length) {
      // 缺失时刻没有 UTC 候选。仅当实际窗口的当地钟面跨过它时才报告跳过。
      if (after + zone.offsetAt(after) < desired && through + zone.offsetAt(through) > desired)
        skippedMissingDates.push(dateLabel(day));
      continue;
    }
    if (truncated) continue;
    const at = schedule.repeatedTime === "earlier" ? candidates[0] : candidates[candidates.length - 1];
    if (at <= after || at > through) continue;
    // 每个当地日最多一次。达到上限后仍须报告余下的缺时，但无需构造多余的响应行。
    if (occurrences.length === limit) {
      truncated = true;
      if (zone.name === "UTC") break;
      continue;
    }
    occurrences.push({ at: new Date(at).toISOString(), localDate: dateLabel(day),
      localTime: schedule.localTime, timeZone: zone.name,
      offsetMinutes: (desired - at) / MINUTE, selection: candidates.length === 1 ? "only" : schedule.repeatedTime });
  }
  return { occurrences, skippedMissingDates, truncated, policies: policies(schedule) };
}

/** cursor由持久事务推进；过长停机先截到明确补跑窗口，不逐分钟追补历史。skip只接受最近60秒。 */
export function dueAutomationSchedule(input: unknown, cursor: string, now: string): AutomationSchedulePreview {
  const checked = checkedSchedule(input), { schedule } = checked;
  const end = isoTime(now), previous = isoTime(cursor);
  if (previous >= end) return { occurrences: [], skippedMissingDates: [], truncated: false, policies: policies(schedule) };
  const window = schedule.catchUp === "skip" ? MINUTE : schedule.catchUpHours * 3_600_000;
  const from = Math.max(previous, end - window);
  const result = preview(checked, from, end, 100);
  const maximum = schedule.catchUp === "bounded" ? schedule.catchUpLimit : 1;
  const occurrences = result.occurrences.slice(-maximum);
  return { ...result, occurrences, truncated: result.truncated || occurrences.length < result.occurrences.length || from > previous };
}
