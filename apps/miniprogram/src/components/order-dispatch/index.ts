/** 本人按需读取最小运输投影。隐藏或会话变化后撤下上次结果，迟到响应不回填。 */
import type { DispatchPersonalProgress } from "@rental-os/rental-core/clients/miniprogram";
import { dispatch } from "../../api/dispatch";
import { contextVersion, currentSession, principalVersion, sessionEvents } from "../../core/session";

type Stop = DispatchPersonalProgress["stops"][number];
const statuses: Record<Stop["status"], string> = {
  scheduled: "已安排", travelling: "前往交接地点", arrived: "已到场，待交接",
  in_transit: "回收在途", completed: "本次运输已完成", follow_up: "待商户跟进"
};
type Row = { direction: string; label: string; status: string; plannedAt: string };
interface Instance {
  data: { orderId: string; available: boolean; busy: boolean; loaded: boolean; error: string; returned: boolean; rows: Row[] };
  setData(data: Record<string, unknown>): void;
  epoch: number; shown: boolean; unsubscribe?: () => void;
  clear(returned?: boolean): void;
  current(epoch: number, scope: string, orderId: string): boolean;
}
function owner() {
  const session = currentSession();
  return session?.customer.customerType === "personal"
    ? JSON.stringify([principalVersion(), contextVersion(), session.tenantCode, session.customer.customerId, session.serviceCode]) : "";
}

Component({
  options: { addGlobalClass: true },
  properties: { orderId: { type: String, value: "", observer(this: Instance) { this.clear(); } } },
  data: { available: false, busy: false, loaded: false, error: "", returned: false, rows: [] as Row[] },
  lifetimes: {
    attached(this: Instance) {
      this.shown = true; this.clear();
      this.unsubscribe = sessionEvents.on(() => this.clear());
    },
    detached(this: Instance) { this.shown = false; this.unsubscribe?.(); this.unsubscribe = undefined; this.clear(); }
  },
  pageLifetimes: {
    show(this: Instance) { this.shown = true; this.clear(true); },
    hide(this: Instance) { this.shown = false; this.clear(true); }
  },
  methods: {
    clear(this: Instance, returned = false) {
      this.epoch = (this.epoch ?? 0) + 1;
      this.setData({ available: !!owner() && !!this.data.orderId, busy: false, loaded: false, error: "", returned, rows: [] });
    },
    current(this: Instance, epoch: number, scope: string, orderId: string) {
      return this.shown && this.epoch === epoch && !!scope && scope === owner() && orderId === this.data.orderId;
    },
    async refresh(this: Instance) {
      if (this.data.busy || !owner() || !this.data.orderId || !this.shown) return;
      this.clear();
      const epoch = this.epoch, scope = owner(), orderId = this.data.orderId;
      this.setData({ busy: true });
      try {
        const view = await dispatch.progress(orderId);
        if (!this.current(epoch, scope, orderId)) return;
        if (view?.orderId !== orderId || !Array.isArray(view.stops)
          || new Set(view.stops.map(row => row.direction)).size !== view.stops.length
          || view.stops.some(row => !["outbound", "collection"].includes(row.direction)
            || !Object.prototype.hasOwnProperty.call(statuses, row.status) || !Number.isFinite(Date.parse(row.plannedAt)))) throw new Error();
        this.setData({ loaded: true, rows: view.stops.map(row => ({ direction: row.direction,
          label: row.direction === "outbound" ? "送货" : "回收", status: statuses[row.status],
          plannedAt: new Date(row.plannedAt).toISOString().slice(0, 19).replace("T", " ") + " UTC" })) });
      } catch {
        if (this.current(epoch, scope, orderId)) this.setData({ loaded: false, rows: [], error: "运输进度或查看权限暂不可核对，请以原本人和所属服务重新读取。" });
      } finally { if (this.current(epoch, scope, orderId)) this.setData({ busy: false }); }
    }
  }
});
