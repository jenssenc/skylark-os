/**
 * SUB-01：SaaS 订阅的期限/周年计算（纯函数，无 NestJS/Prisma 依赖，便于单测）。
 *
 * 需求 §4.1：统一区间 `[startAt, endAt)` 半开；正常按年办理用**日历周年**而非固定 365 天；
 * 目标年份无同一日（如 2/29）时取该月最后一日、同一时刻；保存原计费锚点避免逐年续期漂移；
 * 只录截止日时"可用至该日结束"= 下一日本地零点。SaaS 到期**不**使用营业日历（rental-business-day）。
 */

import { timeZoneRules } from "../../common/time-zone";

type Zone = ReturnType<typeof timeZoneRules>;

function serviceZone(timeZone: string): Zone {
  try {
    return timeZoneRules(timeZone);
  } catch {
    throw new Error(`invalid time zone: ${timeZone}`);
  }
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    timeZoneRules(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** 用 UTC 字段保存服务时区的当地日历，避免运行机器时区、年份 0～99 和毫秒舍入影响周年。 */
function localCalendar(at: Date, zone: Zone): Date {
  const time = at.getTime();
  return new Date(time + zone.offsetAt(time));
}

/** 订阅只取重时的第一侧，缺时要拒绝，不能自动顺延截止时间。 */
function instantFromWallTime(wall: Date, zone: Zone, timeZone: string): Date {
  if (Number.isNaN(wall.getTime())) throw new Error("date is outside the supported range");
  const [first] = zone.candidatesAt(wall.getTime());
  if (first === undefined) throw new Error(`nonexistent local time: ${wall.toISOString().slice(0, -1)} in ${timeZone}`);
  return new Date(first);
}

export function calendarYear(at: Date, timeZone: string): number {
  const local = localCalendar(at, serviceZone(timeZone));
  // 仅 Date 支持的首尾两天可能因偏移溢出，二者均不在年界。
  return Number.isNaN(local.getTime()) ? at.getUTCFullYear() : local.getUTCFullYear();
}

/** 只从原锚点推算。闰日落在平年时，setUTCFullYear 会前进到 3 月 1 日。 */
export function addCalendarYears(from: Date, years: number, timeZone = "UTC"): Date {
  if (!Number.isInteger(years)) throw new Error("years must be an integer");
  const zone = serviceZone(timeZone);
  const wall = localCalendar(from, zone);
  const month = wall.getUTCMonth();
  wall.setUTCFullYear(wall.getUTCFullYear() + years);
  if (wall.getUTCMonth() !== month) wall.setUTCDate(0);
  return instantFromWallTime(wall, zone, timeZone);
}

/** 从首次计费锚点加累计服务年数，避免逐年续费导致的闰日漂移。 */
export function anniversaryFromAnchor(anchorIso: string, totalYears: number, timeZone = "UTC"): string {
  const anchor = new Date(anchorIso);
  if (Number.isNaN(anchor.getTime())) throw new Error("invalid anchor date");
  if (!Number.isInteger(totalYears) || totalYears <= 0) throw new Error("totalYears must be a positive integer");
  return addCalendarYears(anchor, totalYears, timeZone).toISOString();
}

export function endFromServiceYears(startIso: string, serviceYears: number, timeZone = "UTC"): string {
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) throw new Error("invalid start date");
  if (!Number.isInteger(serviceYears) || serviceYears <= 0) throw new Error("serviceYears must be a positive integer");
  return addCalendarYears(start, serviceYears, timeZone).toISOString();
}

/** 只录截止日时，半开区间以当地次日零点结束。严格回读以拒绝 2/30 等被自动顺延的日期。 */
export function exclusiveEndFromDate(dateYmd: string, timeZone: string): string {
  const date = dateYmd.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("date must be YYYY-MM-DD");
  const zone = serviceZone(timeZone);
  const wall = new Date(date + "T00:00:00.000Z");
  if (Number.isNaN(wall.getTime()) || wall.toISOString().slice(0, 10) !== date)
    throw new Error(`date is not a real calendar date: ${dateYmd}`);
  wall.setUTCDate(wall.getUTCDate() + 1);
  return instantFromWallTime(wall, zone, timeZone).toISOString();
}

/** 东为正，保留历史秒级偏移。 */
export function timeZoneOffsetMinutes(at: Date, timeZone: string): number {
  return serviceZone(timeZone).offsetAt(at.getTime()) / 60000;
}

/** 半开区间判定：startAt <= now < endAt。缺失起止按"待确认"处理（返回 false，不当作永久）。 */
export function isWithinTerm(nowIso: string, startIso?: string | null, endIso?: string | null): boolean {
  if (!startIso || !endIso) return false;
  const now = new Date(nowIso).getTime();
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  if ([now, start, end].some(Number.isNaN)) return false;
  return start <= now && now < end;
}
