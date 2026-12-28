/** datetime-local 沿设备时区显示，现场核验可保留秒，其他入口维持原分钟格式。 */
export function isoToLocalInput(iso: string | undefined, seconds = false): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const minute = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return seconds && d.getSeconds() ? minute + ":" + pad(d.getSeconds()) : minute;
}

/** 按设备时区录入，交原合同统一的 UTC 时间；不接受夏令时切换时不存在的时刻。 */
export function localInputToIso(localVal: string, seconds = false): string {
  if (!localVal) return "";
  const d = new Date(localVal);
  if (!Number.isFinite(d.getTime())) return "";
  const iso = d.toISOString();
  const normalized = seconds && localVal.length === 19 && localVal.endsWith(":00") ? localVal.slice(0, 16) : localVal;
  return isoToLocalInput(iso, seconds) === normalized ? iso : "";
}
