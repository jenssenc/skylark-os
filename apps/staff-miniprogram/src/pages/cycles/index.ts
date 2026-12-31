/** 员工按当前地点核对原周期协议、账单与原单。本人确认保留在客户侧，财务字段按原投影展示。 */
import type { RentalCycleAgreement, RentalCyclePeriod } from "@rental-os/rental-core/clients/staff";
import { cycleBalanceText, cycleCashLabel, cycleFulfillment, cycleQuoteText } from "@rental-os/rental-core/clients/staff";
import { canReadCycles, cycles } from "../../api/cycles";
import { contextEvents, currentLocation, loadContext } from "../../core/context";
import { describeError } from "../../core/errors";
import { orderStatusLabel } from "../../core/labels";
import { can, isSignedIn, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { buildUrl, navigate, relaunch, ROUTES } from "../../core/ui";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { accountingMoney, accountingTime } from "../asset-ledger/accounting-record";

const statuses = { draft: "协议草稿", active: "协议已生效", withdrawn: "协议已撤回" };
const renewalStates = { pending_payment: "资金待核，尚未生效", effective: "续约已生效", cancelled: "续约已取消", expired: "续约已过期" };
const collections = { unknown: "收款待核", unpaid: "本期未收款", partial: "本期部分收款", settled: "本期已结清", excess: "本期超收待处理" };
const reviews = { original_changed: "原订单已变化，请核对原单", original_cancelled: "原单已撤，账期及收退记录继续保留",
  funding_pending: "原资金尚待核对", allocation_pending: "原款存在待分配份额" };
const idValid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,191}$/u.test(value);
const initial = () => ({ loading: false, error: "", title: "", facts: "", items: "", funding: "", balance: "", review: "", location: "", orderId: "",
  rows: [] as Array<{ id: string; title: string; text: string }>, periods: [] as Array<{ key: string; title: string; text: string }>,
  fulfillment: [] as ReturnType<typeof cycleFulfillment>,
  renewalNote: "", renewals: [] as Array<{ id: string; title: string; facts: string; periods: Array<{ key: string; title: string; text: string }> }>,
  bills: [] as Array<{ id: string; title: string; text: string }>, page: 1, pages: 0, loaded: false, canOrder: false });
Page({
  behaviors: [themeBehavior], data: initial(),
  query: {} as Record<string, string>, visible: false, generation: 0, scope: "",
  original: undefined as RentalCycleAgreement | undefined,
  offSession: undefined as (() => void) | undefined, offContext: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) { this.query = query; },
  onShow() { this.visible = true; void this.load(); },
  onHide() { this.visible = false; this.withdraw(); },
  onUnload() { this.visible = false; this.withdraw(); },
  withdraw() {
    this.generation++; this.scope = ""; this.original = undefined;
    this.offSession?.(); this.offContext?.(); this.offSession = undefined; this.offContext = undefined;
    this.setData(initial());
  },
  current(generation: number) { return this.visible && generation === this.generation && !!this.scope && this.scope === assetPageScopeKey() && canReadCycles(); },
  async load() {
    if (!this.visible || this.data.loading) return;
    this.withdraw();
    if (!isSignedIn()) { relaunch(ROUTES.login); return; }
    const generation = this.generation;
    this.setData({ loading: true });
    try {
      await loadContext();
      if (!this.visible || generation !== this.generation) return;
      const scope = assetPageScopeKey();
      if (!scope || !canReadCycles()) throw new Error("缺少周期协议或原业务读取权限");
      this.scope = scope;
      const changed = () => { if (!this.current(generation)) { this.withdraw(); this.setData({ error: "本人、空间或地点已变化，请重新读取原协议。" }); } };
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
      this.setData({ location: currentLocation()?.name ?? "全部受权地点" });
      if (this.query.agreementId !== undefined) {
        if (!idValid(this.query.agreementId)) throw new Error("原周期协议编号无效");
        const view = await cycles.detail(this.query.agreementId);
        if (!this.current(generation)) return;
        if (view.agreementId !== this.query.agreementId || view.planHash !== view.plan?.planHash || view.quoteId !== view.plan.terms.quoteId
          || view.currency !== view.plan.currency || !Object.prototype.hasOwnProperty.call(statuses, view.status)
          || currentLocation()?.id && view.locationId !== currentLocation()?.id) throw new Error("原周期协议不在当前对象或地点范围");
        this.original = view; this.present(view);
      } else {
        const page = Number(this.query.page ?? 1), locationId = currentLocation()?.id;
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new Error("周期协议页码无效");
        const result = await cycles.list({ page, pageSize: 20, ...(locationId && { locationId }) });
        if (!this.current(generation)) return;
        if (result.page !== page || result.pageSize !== 20 || !Number.isSafeInteger(result.total) || result.total < 0
          || !Array.isArray(result.items) || new Set(result.items.map(row => row.agreementId)).size !== result.items.length
          || result.items.some(row => !idValid(row.agreementId) || !Object.prototype.hasOwnProperty.call(statuses, row.status)
            || locationId && row.locationId !== locationId)) throw new Error("周期目录与当前地点范围不符");
        this.setData({ loaded: true, rows: result.items.map(row => ({ id: row.agreementId, title: statuses[row.status],
          text: [row.agreementId, row.startAt + " 至 " + row.endAt, accountingMoney(row.rent, row.currency)].join("\n") })), page, pages: Math.ceil(result.total / result.pageSize) });
      }
    } catch (error) {
      if (!this.visible || generation !== this.generation) return;
      this.original = undefined; this.setData({ ...initial(), error: describeError(error).message });
    } finally { if (this.visible && generation === this.generation) this.setData({ loading: false }); }
  },
  present(view: RentalCycleAgreement) {
    const { plan } = view, money = (value: number | null) => accountingMoney(value, view.currency), at = (value: string) => accountingTime(value, plan.timeZone);
    const pricing = cycleQuoteText(plan, money);
    const periods = (rows: RentalCyclePeriod[], currency: string) => rows.map(row => ({ key: String(row.sequence),
      title: "期次 " + row.sequence + " · " + accountingMoney(row.amount, currency),
      text: ["服务区间 " + at(row.startAt) + " 至 " + at(row.endAt), "原周期区间 " + at(row.periodStartAt) + " 至 " + at(row.periodEndAt),
        "服务天数／原周期天数 " + row.days + " / " + row.periodDays, "出账时点 " + at(row.issueAt), "应付时点 " + at(row.dueAt), "原尾差（分） " + row.roundingCent].join("\n") }));
    this.setData({ loaded: true, title: statuses[view.status], orderId: view.orderId ?? "", canOrder: can("rental-os:order:view"),
      review: view.review ? reviews[view.review] : "",
      facts: ["协议编号 " + view.agreementId, "原协议修订 " + view.revision, "核对时点 " + at(view.observedAt), "营业时区 " + plan.timeZone,
        ...(plan.enterprisePayer ? ["企业合同及付款主体 " + plan.enterprisePayer.name + " · " + plan.enterprisePayer.noticeVersion] : []),
        ...(view.correction ? ["原变更编号 " + view.correction.changeId + " · 更正于 " + at(view.correction.recordedAt),
          "更正前后租金 " + money(view.correction.originalRent) + " → " + money(view.correction.revisedRent),
          ...view.correction.periods.map(row => "期次 " + row.sequence + " · " + money(row.originalAmount) + " → " + money(row.amount))] : []),
        "原报价 " + plan.quoteNo + " · " + view.quoteId, "原报价有效至 " + at(plan.expiresAt),
        "原协议租期 " + at(plan.startAt) + " 至 " + at(plan.endAt), "原领取地点 " + plan.locationId,
        ...(view.confirmedAt ? ["客户确认时间 " + at(view.confirmedAt)] : []),
        ...(view.orderId ? ["原订单 " + view.orderId, "原订单当前状态 " + (view.orderStatus ? orderStatusLabel(view.orderStatus) : "待核实")] : []),
        plan.terms.pricing === "installments" ? "整段租金分期收款" : "逐周期形成租金",
        plan.terms.proration === "whole_period" ? "不足整期按整期收费，须客户明确确认" : "按原周期实际天数折算",
        "责任约定 " + plan.terms.liability, "终止约定 " + plan.terms.termination,
        "周期计划租金 " + money(plan.rent), "原报价应付 " + money(plan.payable), "押金 " + money(plan.deposit), "预授权 " + money(plan.preauthorization)].join("\n"),
      items: [...pricing.lines.map(row => row.text), pricing.summary].join("\n\n"),
      balance: can("rental-os:finance:view") ? cycleBalanceText(view, money, at) : "",
      fulfillment: cycleFulfillment(view, at, false, can("rental-os:finance:view") ? money : undefined),
      funding: view.funding && can("rental-os:finance:view") ? ["原单累计实收 " + money(view.funding.collected), "原单累计实退 " + money(view.funding.refunded),
        "原单未付 " + money(view.funding.due), "原单持有押金 " + money(view.funding.depositHeld), "原单持有预授权 " + money(view.funding.preauthorizationHeld),
        view.funding.pending && "原资金尚待核对"].filter(Boolean).join("\n") : "",
      periods: periods(plan.periods, view.currency),
      renewalNote: view.status !== "active" ? "" : !view.renewals ? "续约记录待核，请核对原订单。" : view.renewals.length ? "" : "截至核对时点暂无续约申请。",
      renewals: (view.renewals ?? []).map(row => ({ id: row.extensionId, title: renewalStates[row.status] ?? "续约状态待核",
        facts: ["原申请 " + row.extensionId, "申请确认时间 " + at(row.confirmedAt),
          row.status === "effective" && "续约生效时间 " + (row.effectiveAt ? at(row.effectiveAt) : "待核实"),
          "原到期 " + at(row.originalEndAt), "申请续至 " + at(row.newEndAt), "续约租金 " + accountingMoney(row.rentalAmount, row.currency),
          "续约申请金额 " + accountingMoney(row.payableAmount, row.currency), "增加押金 " + accountingMoney(row.depositDelta, row.currency),
          "增加预授权 " + accountingMoney(row.preAuthDelta, row.currency), row.status === "effective" ? "已接续账期" : "原申请试算账期"].filter(Boolean).join("\n"),
        periods: periods(row.periods, row.currency) })),
      bills: view.bills.map(row => ({ id: row.billId, title: "期次 " + row.sequence + " · " + collections[row.collection],
        text: ["账单编号 " + row.billId, "出账时点 " + at(row.issuedAt), "应付时点 " + at(row.dueAt), "本期租金 " + money(row.amount),
          ...(row.issuedAmount == null ? [] : ["原出账金额 " + money(row.issuedAmount)]),
          ...(row.collection === "excess" ? ["本期超收 " + money(row.excess ?? null)] : []),
          ...(row.corporateApplied == null ? [] : ["本期企业净核销 " + money(row.corporateApplied)]),
          "本期已核收款 " + money(row.collected), "本期已核退款 " + money(row.refunded), "本期未付 " + money(row.unpaid),
          row.overdue == null ? "逾期待核" : row.overdue ? "已逾期" : "截至时点未逾期",
          ...row.allocations.map(item => "原款 " + item.sourceId + " · " + cycleCashLabel(item, at) + " " + money(item.amount)
            + " · 归属编号 " + item.allocationId + " · 登记于 " + at(item.allocatedAt))].join("\n") }))
    });
  },
  onReload() { void this.load(); },
  onOpen(event: WechatMiniprogram.TouchEvent) {
    const id = event.currentTarget.dataset.id;
    if (this.current(this.generation) && this.data.rows.some(row => row.id === id)) navigate(buildUrl(ROUTES.cycles, { agreementId: id }));
  },
  onOrder() {
    if (this.current(this.generation) && idValid(this.original?.orderId) && can("rental-os:order:view")) navigate(buildUrl(ROUTES.order, { id: this.original!.orderId }));
  },
  onPage(event: WechatMiniprogram.TouchEvent) {
    const page = Number(event.currentTarget.dataset.page);
    if (!this.current(this.generation) || this.data.loading || !Number.isSafeInteger(page) || page < 1 || page > this.data.pages) return;
    this.query.page = String(page); void this.load();
  }
});
