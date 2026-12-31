/** 本人按需核对原订单的最小运输投影。隐藏、切换主体及范围后撤下旧结果。 */
import { useEffect, useRef, useState } from "react";
import type { DispatchPersonalProgress } from "@rental-os/rental-core/clients/website";
import { dispatchApi } from "../data/authClient";
import { Package } from "./SiteIcon";

type Stop = DispatchPersonalProgress["stops"][number];
const states: Record<Stop["status"], [string, string]> = {
  scheduled: ["已安排", "Scheduled"], travelling: ["前往交接地点", "Travelling to the handover"],
  arrived: ["已到场，待交接", "Arrived, awaiting handover"], in_transit: ["回收在途", "Return in transit"],
  completed: ["本次运输已完成", "This transport is complete"], follow_up: ["待商户跟进", "Merchant follow-up required"]
};

export function OrderDispatchProgress({ orderId, current, en }: { orderId: string; current(): boolean; en: boolean }) {
  const [view, setView] = useState<DispatchPersonalProgress>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const [returned, setReturned] = useState(false);
  const version = useRef(0), active = useRef(false), running = useRef<number | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    version.current++;
    setView(undefined); setBusy(false); setFailed(false); setReturned(false);
    const leave = () => {
      version.current++;
      setView(undefined); setBusy(false); setFailed(false); setReturned(true);
    };
    const hide = () => { if (document.hidden) leave(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => {
      active.current = false; version.current++;
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
    };
  }, [orderId, current]);

  async function read() {
    if (!active.current || running.current === version.current || document.hidden || !current()) return;
    const captured = ++version.current;
    const valid = () => active.current && !document.hidden && captured === version.current && current();
    running.current = captured;
    setBusy(true); setView(undefined); setFailed(false); setReturned(false);
    try {
      const result = await dispatchApi.progress(orderId);
      if (!valid()) return;
      if (result?.orderId !== orderId || !Array.isArray(result.stops)
        || new Set(result.stops.map(row => row.direction)).size !== result.stops.length
        || result.stops.some(row => !["outbound", "collection"].includes(row.direction)
          || !Object.prototype.hasOwnProperty.call(states, row.status) || !Number.isFinite(Date.parse(row.plannedAt)))) throw new Error();
      setView(result);
    } catch {
      if (valid()) { setView(undefined); setFailed(true); }
    } finally {
      if (running.current === captured) running.current = undefined;
      if (valid()) setBusy(false);
    }
  }
  if (!current()) return null;
  return <section className="order-section" aria-busy={busy}>
    <h2><Package aria-hidden="true" />{en ? "Delivery and collection" : "配送与回收进度"}</h2>
    <p>{en ? "Review transport progress together with the original order’s handover and warehouse records."
      : "运输进度请结合原订单的实际交付、交回与仓库验收记录核对。"}</p>
    <button type="button" className="button button-outline" disabled={busy} onClick={() => void read()}>
      {busy ? (en ? "Loading…" : "读取中…") : view ? (en ? "Refresh progress" : "刷新运输进度")
        : (en ? "Read transport progress" : "查看配送与回收进度")}
    </button>
    {failed && <p role="alert">{en ? "Progress or access could not be verified. Read again with the original customer and service."
      : "运输进度或查看权限暂不可核对，请以原本人和所属服务重新读取。"}</p>}
    {returned && <p role="status">{en ? "Read progress again after returning to this page." : "返回页面后请重新读取运输进度。"}</p>}
    {view?.stops.length === 0 && <p role="status">{en ? "This order has no self-operated transport arrangement."
      : "当前原单尚无自营运输安排。"}</p>}
    {view && view.stops.length > 0 && <dl className="spec-list">{view.stops.map(stop => <div key={stop.direction}>
      <dt>{stop.direction === "outbound" ? (en ? "Delivery" : "送货") : (en ? "Collection" : "回收")}</dt>
      <dd>{states[stop.status][en ? 1 : 0]}<br />{en ? "Planned arrival " : "计划到场 "}
        <time dateTime={stop.plannedAt}>{new Date(stop.plannedAt).toISOString().slice(0, 19).replace("T", " ")} UTC</time></dd>
    </div>)}</dl>}
  </section>;
}
