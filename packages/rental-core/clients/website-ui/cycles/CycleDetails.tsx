/** 本人周期方案与账单只展示服务端原值，押金、租金及实收各自列示。 */
import type { RentalCycleAgreement } from "@rental-os/rental-core/clients/website";
import { useSite } from "../SiteContext";
import { knownMoney } from "../data/money";
import { wallTime } from "../waitlist/DemandEditor";
import { orderStatusLabel } from "../i18n";

const statuses = { draft: ["协议草稿", "Draft agreement"], active: ["协议已生效", "Agreement active"], withdrawn: ["协议已撤回", "Agreement withdrawn"] };
const collections = { unknown: ["收款待核", "Collections unverified"], unpaid: ["本期未收款", "Period unpaid"],
  partial: ["本期部分收款", "Period partially paid"], settled: ["本期已结清", "Period settled"], excess: ["本期超收待处理", "Overpayment needs review"] };
const reviews = { original_changed: ["原订单已变化，请核对原单", "The original order changed. Review the order."],
  original_cancelled: ["原单已撤，账期及收退记录继续保留", "The original order was cancelled. Periods, receipts and refunds are retained."],
  funding_pending: ["原资金尚待核对", "Original funding needs verification"], allocation_pending: ["原款存在待分配份额", "Original funds have unallocated shares"] };
const cadences = { fixed_days: ["固定日数", "Fixed days"], calendar_month: ["自然月", "Calendar month"], calendar_quarter: ["自然季", "Calendar quarter"],
  monthly_anniversary: ["起租日按月周年", "Monthly rental anniversary"], yearly_anniversary: ["起租日按年周年", "Yearly rental anniversary"] };

export function CycleDetails({ view }: { view: RentalCycleAgreement }) {
  const { language, t } = useSite(), en = language === "en", index = en ? 1 : 0;
  const { plan } = view, missing = en ? "Pending verification" : "待核实";
  const money = (amount: unknown) => knownMoney(amount, view.currency) ?? missing;
  const at = (value: string) => { try { return wallTime(value, plan.timeZone).replace("T", " "); } catch { return missing; } };
  const pair = (label: string, value: string | number) => <p>{label} · {value}</p>;
  return <>
    <section className="wait-item">
      <h3>{statuses[view.status]?.[index] ?? missing} · {view.agreementId}</h3>
      {pair(en ? "Agreement revision" : "原协议修订", view.revision)}
      {pair(en ? "Read as of" : "核对时点", at(view.observedAt))}
      {pair(en ? "Business time zone" : "营业时区", plan.timeZone)}
      {pair(en ? "Original quote" : "原报价", plan.quoteNo + " · " + view.quoteId)}
      {pair(en ? "Original quote expires" : "原报价有效至", at(plan.expiresAt))}
      {pair(en ? "Rental term" : "有限承诺租期", at(plan.startAt) + " — " + at(plan.endAt))}
      {pair(en ? "Pickup location ID" : "原领取地点编号", plan.locationId)}
      {pair(en ? "Pricing" : "周期计价", plan.terms.pricing === "installments" ? (en ? "Fixed-term rent in installments" : "整段租金分期收款") : (en ? "Rent charged per cycle" : "逐周期形成租金"))}
      {pair(en ? "Cycle rule" : "周期规则", (cadences[plan.terms.cadence.unit]?.[index] ?? missing)
        + (plan.terms.cadence.unit === "fixed_days" ? " · " + plan.terms.cadence.days + (en ? " days" : " 天") : ""))}
      {pair(en ? "Partial periods" : "首尾不足期", plan.terms.proration === "whole_period" ? (en ? "Charge the whole period" : "按整期收费") : (en ? "Prorate by actual days in the original period" : "按原周期实际天数折算"))}
      {pair(en ? "Renewal" : "续约方式", en ? "Manually confirmed renewal" : "人工确认续约")}
      {pair(en ? "Liability" : "责任约定", plan.terms.liability)}
      {pair(en ? "Termination" : "终止约定", plan.terms.termination)}
      <div className="wait-grid">
        {pair(en ? "Original rent" : "原租金", money(plan.gross))}
        {pair(en ? "Marketing reduction" : "原营销扣减", money(plan.marketing))}
        {pair(en ? "Coupon reduction" : "原优惠券扣减", money(plan.coupon))}
        {pair(en ? "Membership reduction" : "原会员扣减", money(plan.membership))}
        {pair(en ? "Planned rent" : "周期计划租金", money(plan.rent))}
        {pair(en ? "Quote payable" : "原报价应付", money(plan.payable))}
        {pair(en ? "Deposit" : "押金", money(plan.deposit))}
        {pair(en ? "Preauthorization" : "预授权", money(plan.preauthorization))}
      </div>
      {view.review && <p role="status">{reviews[view.review]?.[index] ?? missing}</p>}
      {view.orderStatus && pair(en ? "Original order status" : "原订单状态", orderStatusLabel(view.orderStatus, t))}
    </section>
    <section className="wait-item"><h3>{en ? "Original items" : "原周期商品"}</h3>
      {plan.lines.map(line => <p key={line.quoteLine}>{en ? "Quote line index" : "原报价行索引"} {line.quoteLine} · {line.itemGroupId} · {line.quantity}</p>)}
    </section>
    <section className="wait-item"><h3>{en ? "Original period schedule" : "原账期计划"}</h3>
      {plan.periods.map(row => <details key={row.sequence} className="wait-item">
        <summary>{en ? "Period" : "期次"} {row.sequence} · {money(row.amount)} · {at(row.startAt)} — {at(row.endAt)}</summary>
        {pair(en ? "Original cycle interval" : "原周期区间", at(row.periodStartAt) + " — " + at(row.periodEndAt))}
        {pair(en ? "Service / cycle days" : "服务天数／原周期天数", row.days + " / " + row.periodDays)}
        {pair(en ? "Issue time" : "出账时点", at(row.issueAt))}
        {pair(en ? "Payment due" : "应付时点", at(row.dueAt))}
        {pair(en ? "Rounding adjustment (cents)" : "原尾差（分）", row.roundingCent)}
      </details>)}
    </section>
    {view.funding && <section className="wait-item"><h3>{en ? "Original order funds" : "原单资金"}</h3>
      {pair(en ? "Total collected" : "原单累计实收", money(view.funding.collected))}
      {pair(en ? "Total refunded" : "原单累计实退", money(view.funding.refunded))}
      {pair(en ? "Order amount unpaid" : "原单未付", money(view.funding.due))}
      {pair(en ? "Deposit held" : "原单持有押金", money(view.funding.depositHeld))}
      {pair(en ? "Preauthorization held" : "原单持有预授权", money(view.funding.preauthorizationHeld))}
      {view.funding.pending && <p role="status">{en ? "Original funding needs verification" : "原资金尚待核对"}</p>}
    </section>}
    <section className="wait-item"><h3>{en ? "Original period bills" : "原周期账单"}</h3>
      {!view.bills.length && <p>{en ? "No issued bills were returned." : "本次未返回已出账记录。"}</p>}
      {view.bills.map(row => <details key={row.billId} className="wait-item"><summary>
        {en ? "Period" : "期次"} {row.sequence} · {collections[row.collection]?.[index] ?? missing} · {money(row.amount)}
      </summary>
        {pair(en ? "Bill ID" : "账单编号", row.billId)}
        {pair(en ? "Issued" : "出账时点", at(row.issuedAt))}
        {pair(en ? "Payment due" : "应付时点", at(row.dueAt))}
        {pair(en ? "Verified collections" : "本期已核收款", money(row.collected))}
        {pair(en ? "Verified refunds" : "本期已核退款", money(row.refunded))}
        {pair(en ? "Amount unpaid" : "本期未付", money(row.unpaid))}
        {pair(en ? "Overdue" : "逾期", row.overdue == null ? missing : row.overdue ? (en ? "Overdue" : "已逾期") : (en ? "Not overdue as of this read" : "截至时点未逾期"))}
        {row.allocations.map(item => <p key={item.allocationId}>{en ? "Original funds" : "原款"} {item.sourceId} · {en ? "Allocation" : "归属编号"} {item.allocationId}
          {" · "}{item.kind === "payment" ? (en ? "Payment" : "收款") : (en ? "Refund" : "退款")} · {money(item.amount)} · {at(item.allocatedAt)}</p>)}
      </details>)}
    </section>
  </>;
}
