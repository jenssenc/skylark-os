/** 本单承运进度只读获权原来源。签收和仓库实收继续走原检查，页面变化撤回旧结果。 */
import { canReadCarrierProgress, carrierOrderCurrent, readCarrierProgress,
  type StaffCarrierOrder } from "../../api/carrier-shipment";
import { contextEvents } from "../../core/context";
import { describeError } from "../../core/errors";
import { sessionEvents } from "../../core/session";

interface Runtime {
  epoch: number;
  visible: boolean;
  order: StaffCarrierOrder | null;
  offSession?: () => void;
  offContext?: () => void;
}
const runtimes = new WeakMap<object, Runtime>();
function runtime(owner: object): Runtime {
  let state = runtimes.get(owner);
  if (!state) {
    state = { epoch: 0, visible: true, order: null };
    runtimes.set(owner, state);
  }
  return state;
}
type Progress = Awaited<ReturnType<typeof readCarrierProgress>>;
const empty = () => ({ loaded: false, busy: false, error: "", status: "", missingParcels: false,
  rows: [] as Progress["rows"], parcels: [] as Progress["parcels"], gaps: [] as string[] });

Component({
  options: { addGlobalClass: true },
  properties: { order: { type: Object, value: null as StaffCarrierOrder | null,
    observer() { if (runtimes.has(this)) this.openOrder(); } } },
  data: empty(),
  lifetimes: {
    attached() {
      const state = runtime(this);
      const changed = () => {
        if (state.order && !canReadCarrierProgress(state.order)) {
          this.withdraw();
          this.setData({ error: "本人、权限或地点范围已改变，请重新读取原订单。" });
        }
      };
      state.offSession = sessionEvents.on(changed);
      state.offContext = contextEvents.on(changed);
      this.openOrder();
    },
    detached() {
      const state = runtime(this);
      state.visible = false; this.withdraw(); state.offSession?.(); state.offContext?.(); runtimes.delete(this);
    }
  },
  pageLifetimes: {
    hide() { const state = runtime(this); state.visible = false; this.withdraw(); },
    show() { runtime(this).visible = true; }
  },
  methods: {
    withdraw() {
      const state = runtime(this);
      state.epoch++; state.order = null;
      this.setData(empty());
    },
    async openOrder() {
      const state = runtime(this);
      this.withdraw();
      const order = this.properties.order as StaffCarrierOrder | null;
      if (!state.visible || !order || !carrierOrderCurrent(order)) return;
      if (!canReadCarrierProgress(order)) {
        this.setData({ error: "查看承运进度需要当前订单和调度查看权限。" });
        return;
      }
      state.order = order;
      const epoch = state.epoch;
      const current = () => runtimes.get(this) === state && state.visible && state.epoch === epoch
        && state.order === order && canReadCarrierProgress(order);
      this.setData({ busy: true });
      try {
        const progress = await readCarrierProgress(order);
        if (current()) this.setData({ ...progress, loaded: true });
      } catch (error) {
        if (current()) this.setData({ error: describeError(error).message });
      } finally { if (current()) this.setData({ busy: false }); }
    },
    onReload() { if (!this.data.busy) this.triggerEvent("reload"); }
  }
});
