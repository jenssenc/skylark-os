/** 各端只读服务端按受众裁剪的账单快照。每笔原款只出现一次，分配明细既不重记到账也不发起付款。 */
import type { RentalCycleAgreement } from "../src/recurring-rental";

const notices = {
  issue: ["待出账", "Ready to bill"], bill_issued: ["账单已生成", "Bill issued"],
  payment_due: ["应付时间", "Payment due"], overdue: ["已逾期，原应付时间", "Overdue since"],
  funding_review: ["请核对原单收退与分配", "Review order payments, refunds and allocations"],
  security_review: ["请核对押金及预授权", "Review the deposit and preauthorization"],
  renewal_review: ["租期将结束，请核对续约", "Review renewal before the rental ends"],
  renewal_pending: ["续约待补款，尚未生效", "Renewal awaiting payment, not yet active"]
};
const basis = {
  different_balance: ["原订单按整单余额收款，付款前请核对整单金额与到期租金。", "Payment applies to the full order. Compare its balance with rent due before paying."],
  order_balance: ["到期租金与原单未付金额一致，付款请核对原单。", "Rent due matches the unpaid order balance. Review the order before paying."],
  none_due: ["目前没有已到期的未付租金，后续账期和押金请分别核对。", "No unpaid rent is due now. Check upcoming periods and the deposit separately."],
  review: ["到期金额待核，请先核对原单和收退记录。", "Rent due is unverified. Check the original order, payments and refunds."]
};

export function cycleBalance(view: RentalCycleAgreement, money: (amount: number | null) => string,
  at: (time: string) => string, en = false) {
  const i = en ? 1 : 0, missing = en ? "Unverified" : "待核实";
  const { settlement, funding } = view;
  if (!funding) return null;
  const facts: { label: string; value: string }[] = [];
  const add = (cn: string, english: string, amount?: number | null) => facts.push({ label: en ? english : cn,
    value: typeof amount === "number" && Number.isFinite(amount) ? money(amount) : missing });
  add("已出账未付租金", "Unpaid billed rent", settlement?.billedUnpaid);
  add("其中已到期", "Due now", settlement?.dueNow);
  add("其中已逾期", "Overdue", settlement?.overdue);
  if (settlement?.pendingRenewal) add("尚未生效的续约待收", "Pending renewal balance", settlement.pendingRenewal);
  const security = funding.security;
  add("应收押金", "Required deposit", security?.depositRequired);
  add("未收押金", "Deposit outstanding", security?.depositDue);
  add("应有预授权", "Required preauthorization", security?.preauthorizationRequired);
  if (security?.captured) add("已抵租金的保障款", "Security applied to rent", security.captured);
  if (security?.pendingExtensionDeposit) add("其中续约待补押金", "Deposit for pending renewal", security.pendingExtensionDeposit);
  if (security?.pendingExtensionPreauthorization) add("其中续约待补预授权", "Preauthorization for pending renewal", security.pendingExtensionPreauthorization);
  const period = (n: number) => en ? "Period " + n : "第 " + n + " 期";
  const reminders = (view.reminders ?? []).map(row => [row.sequence && period(row.sequence), notices[row.kind]?.[i] ?? missing,
    row.eventAt && at(row.eventAt)].filter(Boolean).join(" · "));
  const transactions = (settlement?.transactions ?? []).map(row => ({
    title: [row.kind === "payment" ? (en ? "Payment" : "收款") : (en ? "Refund" : "退款"), money(row.amount), at(row.occurredAt)].join(" · "),
    entries: row.applied.map(item => [period(item.sequence), money(item.amount), (en ? "Allocated " : "分配于 ") + at(item.allocatedAt)].join(" · "))
  }));
  return { facts, note: settlement && basis[settlement.basis]?.[i] || basis.review[i], transactions, reminders };
}

export function cycleBalanceText(view: RentalCycleAgreement, money: (amount: number | null) => string, at: (time: string) => string) {
  const data = cycleBalance(view, money, at);
  if (!data) return "";
  return [...data.facts.map(row => row.label + " " + row.value), data.note, ...data.reminders,
    ...data.transactions.map(row => [row.title, ...row.entries].join("\n"))].join("\n");
}
