/** 只核有实际装卸或交接的经营时段。时区、周模板和已发布例外取自同一次观察。 */
import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import { DEFAULT_BUSINESS_TIME_ZONE, businessDayIndex, businessDateKeyFromIndex, businessHoursError,
  businessTimeOfDay, isValidTimeZone } from "./business-day";
import type { DispatchActor, DispatchTx } from "./transport-dispatch-access";
import { matchesRentalCategoryCode } from "./category-identity";

const hour = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const windows = z.array(z.object({ start: hour, end: hour }));
const hours = z.object({ windows, delivery: windows.optional() });
const day = z.object({ date: z.string(), closed: z.boolean(), businessStatus: z.enum(["open", "limited", "closed", "self_service"]).optional(),
  hours: hours.optional() });
const area = z.object({ province: z.string().min(1), city: z.string().min(1), district: z.string().optional() });
const settings = z.object({ calendar: z.object({ timeZone: z.string().refine(isValidTimeZone).default(DEFAULT_BUSINESS_TIME_ZONE), weeklyHours: z.array(hours).optional() }),
  fulfillment: z.object({ enabledModes: z.array(z.string()), deliveryServiceArea: z.object({ mode: z.enum(["all", "allowlist"]),
    areas: z.array(area) }).optional() }) });

export async function dispatchCalendar(tx: DispatchTx, actor: DispatchActor, categoryCode: string, visits: { from: number; to: number }[]) {
  const { tenantId, workspaceId } = actor;
  const row = await tx.rentalTenantBusinessSettings.findFirst({ where: { tenantId, workspaceId },
    select: { settings: true, settingsRevision: true, categoryCode: true } });
  const config = settings.safeParse(row?.settings).data;
  if (!config || !row || !matchesRentalCategoryCode(row.categoryCode, categoryCode)) throw new ConflictException("调度缺少有效经营设置或品类依据");
  const { timeZone, weeklyHours } = config.calendar;
  const intervals = visits.flatMap(({ from, to }) => {
    const start = new Date(from).toISOString(), last = new Date(to - 1).toISOString();
    const first = businessDayIndex(start, timeZone), end = businessDayIndex(last, timeZone);
    if (end - first > 366 || end < first) throw new ConflictException("单站装卸时段超出可核营业范围");
    return Array.from({ length: end - first + 1 }, (_, i) => ({ date: businessDateKeyFromIndex(first + i),
      start: i === 0 ? businessTimeOfDay(start, timeZone) : "00:00",
      last: first + i === end ? businessTimeOfDay(last, timeZone) : "23:59" }));
  });
  const years = [...new Set(intervals.map(row => Number(row.date.slice(0, 4))))];
  const calendars = await tx.rentalBusinessCalendar.findMany({ where: { tenantId, workspaceId, status: "published", year: { in: years } },
    select: { year: true, days: true, version: true, revision: true }, orderBy: { year: "asc" } });
  const byYear = new Map<number, Map<string, z.infer<typeof day>>>();
  for (const calendar of calendars) {
    const days = z.array(day).safeParse(calendar.days).data;
    const index = new Map(days?.map(row => [row.date, row]));
    if (!days || index.size !== days.length || byYear.has(calendar.year)) throw new ConflictException("原营业日历存在重复或缺失的依据");
    byYear.set(calendar.year, index);
  }
  for (const part of intervals) {
    const published = byYear.get(Number(part.date.slice(0, 4))), entry = published?.get(part.date);
    const schedule = entry?.hours ?? weeklyHours?.[new Date(part.date + "T00:00:00Z").getUTCDay()];
    const status = entry?.businessStatus ?? (entry?.closed ? "closed" : "open");
    if (published && !entry || status === "closed" || status === "self_service" || status === "limited" && !schedule
      || weeklyHours?.length && !schedule || part.start > part.last) throw new ConflictException(`${part.date} 装卸或交接缺少可核营业时段`);
    if (!schedule) continue;
    if (businessHoursError(schedule, part.date) || !(schedule.delivery ?? schedule.windows).some(window =>
      window.start <= part.start && window.end >= part.last) || !schedule.windows.some(window => window.start <= part.start && window.end >= part.last))
      throw new ConflictException(`${part.date} 装卸或交接跨出原营业或配送时段`);
  }
  return { timeZone, fulfillment: config.fulfillment, settingsRevision: row.settingsRevision,
    versions: calendars.map(({ year, version, revision }) => ({ year, version, revision })) };
}
