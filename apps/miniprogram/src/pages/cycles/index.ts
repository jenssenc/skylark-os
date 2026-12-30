/** 本人周期协议只在当前服务读取。确认前重读原版本，切店与旧回包立即失效。 */
import type { RentalCycleAgreement } from "@rental-os/rental-core/clients/miniprogram";
import { captureCycle, cycleId, cycles } from "../../api/cycles";
import { serverNow } from "../../core/clock";
import { ensureServiceForOrder, resolveOrderService, verifyOrderService } from "../../core/flow";
import { ApiError } from "../../core/http";
import { currentService, currentSession, principalVersion, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { buildUrl, confirmDialog, navigate, requireSignIn, ROUTES } from "../../core/ui";
import { cycleMoney, cycleStatuses, presentCycle } from "./presentation";
const initial = () => ({ loading: false, busy: false, error: "", pending: "", pendingAgreement: "", switchTo: "", serviceName: "",
  rows: [] as Array<{ id: string; title: string; text: string }>, detail: null as ReturnType<typeof presentCycle> | null,
  page: 1, pages: 0, orderId: "", canConfirm: false, confirmExpired: false, wholePeriod: false, accepted: false, acceptedWhole: false });

Page({
  behaviors: [themeBehavior], data: initial(),
  query: {} as Record<string, string>, visible: false, generation: 0,
  unsubscribe: undefined as (() => void) | undefined, timer: undefined as ReturnType<typeof setTimeout> | undefined,
  owner: undefined as ReturnType<typeof captureCycle> | undefined, original: undefined as RentalCycleAgreement | undefined,
  onLoad(query: Record<string, string>) {
    this.query = query;
    this.unsubscribe = sessionEvents.on(event => {
      if (event.type === "refreshed" && this.owner?.current()) return;
      this.withdraw();
      this.setData({ error: "本人或服务已变化，请按当前范围重新读取。" });
    });
  },
  onShow() { this.visible = true; void this.load(); },
  onHide() { this.visible = false; this.withdraw(); },
  onUnload() { this.visible = false; this.withdraw(); this.unsubscribe?.(); },
  withdraw() {
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined; this.owner = undefined; this.original = undefined; this.setData(initial());
  },
  current(generation: number) { return this.visible && generation === this.generation && !!this.owner?.current(); },
  retained() {
    const pending = this.owner?.pending();
    this.setData({ pending: pending?.operationId ?? "", pendingAgreement: pending?.agreementId ?? "" });
  },
  fail(error: unknown) {
    if (error instanceof ApiError && [401, 403].includes(error.status)) { this.withdraw(); this.setData({ error: error.message }); return; }
    this.setData({ error: error instanceof Error ? error.message : "暂时无法读取原周期协议" });
  },
  async load() {
    if (!this.visible || this.data.busy || this.data.loading) return;
    this.withdraw();
    const generation = this.generation;
    if (!requireSignIn(buildUrl(ROUTES.cycles, this.query))) return;
    try {
      const session = currentSession();
      if (!session || session.customer.customerType !== "personal") throw new Error("请使用本人个人账号查看周期协议");
      if (this.query.service && (!cycleId(this.query.service) || this.query.service !== session.serviceCode)) {
        if (!cycleId(this.query.service)) throw new Error("原服务定位无效");
        this.setData({ switchTo: this.query.service, error: "请核对并切换原服务后查看协议。" }); return;
      }
      this.owner = captureCycle(); this.retained(); this.setData({ loading: true, serviceName: currentService()?.name ?? session.serviceCode });
      if (!await verifyOrderService(session.serviceCode) || !this.current(generation)) throw new Error("本人服务绑定待核，请重新进入原服务");
      if (this.query.agreementId !== undefined) {
        if (!cycleId(this.query.agreementId)) throw new Error("周期协议原编号无效");
        const detail = await cycles.detail(this.query.agreementId);
        if (!this.current(generation)) return;
        if (detail.agreementId !== this.query.agreementId || detail.planHash !== detail.plan?.planHash || detail.quoteId !== detail.plan.terms.quoteId
          || detail.currency !== detail.plan.currency || !Object.prototype.hasOwnProperty.call(cycleStatuses, detail.status)) throw new Error("原周期协议不符，请重新读取");
        this.original = detail; this.setData({ detail: presentCycle(detail), orderId: detail.orderId ?? "", wholePeriod: detail.plan.terms.proration === "whole_period" });
        this.deadline();
      } else {
        const page = Number(this.query.page ?? 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new Error("周期协议页码无效");
        const list = await cycles.list({ page, pageSize: 20 });
        if (!this.current(generation)) return;
        if (list.page !== page || list.pageSize !== 20 || !Number.isSafeInteger(list.total) || list.total < 0
          || !Array.isArray(list.items) || new Set(list.items.map(row => row.agreementId)).size !== list.items.length) throw new Error("周期协议目录不符，请重新读取");
        this.setData({ rows: list.items.map(row => ({ id: row.agreementId, title: cycleStatuses[row.status],
          text: row.agreementId + "\n" + row.startAt + " 至 " + row.endAt + "\n" + cycleMoney(row.rent, row.currency) })), page, pages: Math.ceil(list.total / list.pageSize) });
      }
    } catch (error) { if (this.visible && generation === this.generation) this.fail(error); }
    finally { if (this.visible && generation === this.generation) this.setData({ loading: false }); }
  },
  deadline() {
    if (this.timer) clearTimeout(this.timer);
    const original = this.original, generation = this.generation;
    const deadline = original && Math.min(Date.parse(original.plan.expiresAt), Date.parse(original.plan.startAt));
    const remaining = deadline ? deadline - serverNow() : NaN;
    const canConfirm = original?.status === "draft" && !original.orderId && remaining > 0;
    this.setData({ canConfirm, confirmExpired: original?.status === "draft" && !original.orderId && !(remaining > 0) });
    if (canConfirm) this.timer = setTimeout(() => { if (this.current(generation) && this.original === original) {
      this.setData({ accepted: false }); this.deadline();
    } }, Math.min(remaining, 2147483647));
  },
  onAccept(event: WechatMiniprogram.CheckboxGroupChange) {
    if (this.data.busy || this.data.pending || !this.current(this.generation)) return;
    this.setData({ accepted: event.detail.value.includes("terms"), acceptedWhole: event.detail.value.includes("whole") });
  },
  async onConfirm() {
    const original = this.original, owner = this.owner, generation = this.generation;
    if (!original || !owner || !this.current(generation) || this.data.busy || this.data.pending || !this.data.accepted
      || this.data.wholePeriod && !this.data.acceptedWhole || !this.data.canConfirm) return;
    if (!await confirmDialog({ title: "确认周期协议并建立原订单？", content: "按已核原报价、有限租期和责任条款办理，原流程再次核对资源与资格。", confirmText: "确认协议" })) return;
    if (!this.current(generation) || this.original !== original) return;
    this.setData({ busy: true, error: "" });
    try {
      const latest = await cycles.detail(original.agreementId);
      if (!this.current(generation) || this.original !== original) return;
      if (latest.agreementId !== original.agreementId || latest.revision !== original.revision || latest.planHash !== original.planHash
        || JSON.stringify(latest.plan) !== JSON.stringify(original.plan) || latest.status !== "draft" || latest.orderId
        || !(Math.min(Date.parse(latest.plan.expiresAt), Date.parse(latest.plan.startAt)) > serverNow())) {
        this.original = undefined; this.setData({ detail: null, accepted: false, acceptedWhole: false, canConfirm: false });
        throw new Error("原协议、报价或办理截止已变化，请重新读取并确认。");
      }
      const result = await owner.run(() => this.current(generation), { view: original, wholePeriod: this.data.acceptedWhole });
      if (!this.current(generation)) return;
      this.setData({ orderId: result.orderId ?? "", canConfirm: false }); this.retained(); this.onOrder();
    } catch (error) { if (this.current(generation)) { this.fail(error); if (this.current(generation)) this.retained(); } }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async onOriginal() {
    const owner = this.owner, generation = this.generation, expected = this.data.pending;
    if (!owner || !expected || !this.current(generation) || this.data.busy) return;
    this.setData({ busy: true, error: "" });
    try {
      const result = await owner.run(() => this.current(generation), undefined, expected);
      if (!this.current(generation)) return;
      this.setData({ orderId: result.orderId ?? "", canConfirm: false }); this.retained(); this.onOrder();
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onOrder() {
    if (this.current(this.generation) && cycleId(this.data.orderId)) navigate(buildUrl(ROUTES.order, { id: this.data.orderId, service: currentSession()?.serviceCode }));
  },
  onOpen(event: WechatMiniprogram.TouchEvent) {
    const id = event.currentTarget.dataset.id;
    if (this.current(this.generation) && !this.data.busy && this.data.rows.some(row => row.id === id)) navigate(buildUrl(ROUTES.cycles, { agreementId: id, service: currentSession()?.serviceCode }));
  },
  onPage(event: WechatMiniprogram.TouchEvent) {
    const page = Number(event.currentTarget.dataset.page);
    if (this.data.busy || !this.current(this.generation) || !Number.isSafeInteger(page) || page < 1 || page > this.data.pages) return;
    this.query.page = String(page); void this.load();
  },
  onReload() { void this.load(); },
  async onSwitchService() {
    const code = this.data.switchTo, owner = currentSession(), principal = principalVersion();
    if (!owner || !cycleId(code) || this.data.busy) return;
    this.setData({ busy: true });
    try {
      const target = await resolveOrderService(code);
      if (!target || !this.visible || principalVersion() !== principal) throw new Error("原服务暂不可进入，请核对本人账号");
      if (!await ensureServiceForOrder(target.code, target.name)) return;
      const latest = currentSession();
      if (!this.visible || principalVersion() !== principal || latest?.tenantCode !== owner.tenantCode
        || latest.customer.customerId !== owner.customer.customerId || latest.serviceCode !== code) return;
      this.setData({ busy: false }); await this.load();
    } catch (error) { if (this.visible && principalVersion() === principal) this.fail(error); }
    finally { if (this.visible && principalVersion() === principal) this.setData({ busy: false }); }
  }
});
