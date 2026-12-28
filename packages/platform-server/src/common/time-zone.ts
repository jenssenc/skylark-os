/** 自动化和订阅共用的 IANA 换算。只按时区和时刻复用 ICU 结果，缺时、重时由各调用方裁定。 */
const zones = new Map<string, ReturnType<typeof createZone>>();
const PROBE_STEP = 6 * 3_600_000;
const PROBE_RANGE = 48 * 3_600_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

export function timeZoneRules(timeZone: string) {
  if (typeof timeZone !== "string" || !timeZone) throw new RangeError("invalid time zone");
  const cached = zones.get(timeZone);
  if (cached) return cached;
  const zone = createZone(timeZone);
  if (zones.size >= 32) zones.delete(zones.keys().next().value!);
  zones.set(timeZone, zone);
  return zone;
}

function createZone(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US-u-nu-latn", {
    timeZone, hour: "2-digit", hourCycle: "h23", timeZoneName: "longOffset"
  });
  const name = formatter.resolvedOptions().timeZone;
  // 一年预览中相邻日期共享大部分探测点。时区、探测点和反查结果分别有界。
  const offsets = new Map<number, number>();
  const instants = new Map<number, readonly number[]>();
  function offsetAt(time: number): number {
    if (!Number.isFinite(time)) throw new Error("invalid date");
    if (name === "UTC") return 0;
    const known = offsets.get(time);
    if (known !== undefined) return known;
    const zone = formatter.formatToParts(time).find(part => part.type === "timeZoneName")?.value;
    // 历史偏移可能带秒，不能先取整到分钟。
    const match = zone?.match(/^GMT(?:([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?$/u);
    if (!match) throw new Error("automation_schedule_offset_unavailable");
    const [, sign, hours = "0", minutes = "0", seconds = "0"] = match;
    const offset = (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * (sign === "-" ? -1000 : 1000);
    if (offsets.size >= 2048) offsets.clear();
    offsets.set(time, offset);
    return offset;
  }

  /** wall 是用 UTC 字段表示的当地钟面值。回读每个候选，保留全部重时供调用方选择。 */
  function candidatesAt(wall: number): readonly number[] {
    if (name === "UTC") return [wall];
    const cached = instants.get(wall);
    if (cached) return cached;
    // 向两侧对齐六小时网格。不同分钟的计划可共享探测点，最终仍在准确候选时刻核对偏移。
    const first = Math.floor((wall - PROBE_RANGE) / PROBE_STEP) * PROBE_STEP;
    const last = Math.ceil((wall + PROBE_RANGE) / PROBE_STEP) * PROBE_STEP;
    const nearby = new Set<number>();
    for (let probe = first; probe <= last; probe += PROBE_STEP) {
      if (Math.abs(probe) <= MAX_DATE_MS) nearby.add(offsetAt(probe));
    }
    const candidates = [...nearby].map(offset => wall - offset)
      .filter(at => Math.abs(at) <= MAX_DATE_MS && at + offsetAt(at) === wall).sort((a, b) => a - b);
    if (instants.size >= 1024) instants.clear();
    instants.set(wall, Object.freeze(candidates));
    return candidates;
  }

  return Object.freeze({ name, offsetAt, candidatesAt });
}
