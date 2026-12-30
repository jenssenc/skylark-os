/** 只归属已核凭证。部分付款按实际分行，冲回使用同一原款的剩余份额。 */
import { ConflictException } from "@nestjs/common";
import type { PartnerInput, PartnerSettlement } from "./partner-assets";
import { sumMoney } from "./money";

type Paid = PartnerSettlement["payments"][number];
type Allocations = Paid["allocations"];
type Input = PartnerInput<"pay" | "reverse_payment">;

export function paymentState(due: number, paid: number | null): PartnerSettlement["paymentStatus"] {
  if (due < 0) return "recoverable";
  if (!due) return "not_due";
  if (!paid) return "unpaid";
  if (paid > due) return "overpaid";
  return paid === due ? "paid" : "partial";
}

function balances(bill: PartnerSettlement, input: Input) {
  const remaining = new Map<string, number>();
  if (input.action === "reverse_payment") {
    const original = bill.payments.find(row => row.id === input.paymentId && row.action === "pay");
    if (!original || Date.parse(input.occurredAt) < Date.parse(original.occurredAt))
      throw new ConflictException("冲回须引用本单原付款，发生时间不得早于原款");
    for (const row of original.allocations) remaining.set(row.lineId, row.amount);
  } else {
    for (const line of bill.lines) if (line.confirmed && !line.disputed && line.difference !== null && line.difference > 0)
      remaining.set(line.id, line.difference);
  }
  for (const payment of bill.payments) {
    if (input.action === "reverse_payment" && payment.paymentId !== input.paymentId) continue;
    const sign = input.action === "pay" && payment.action === "reverse_payment" ? 1 : -1;
    for (const { lineId, amount } of payment.allocations) {
      const prior = remaining.get(lineId);
      if (prior !== undefined) remaining.set(lineId, sumMoney([prior, sign * amount]));
    }
  }
  return remaining;
}

export function partnerPaymentAllocations(bill: PartnerSettlement, input: Input): Allocations {
  const remaining = balances(bill, input);
  const positive = [...remaining].filter(([, amount]) => amount > 0);
  // 多行全额结清才可沿各行未付原数自动归属，部分结清不能自创分配比例。
  let allocations = input.allocations;
  if (!allocations) {
    if (remaining.size === 1) allocations = [{ lineId: remaining.keys().next().value!, amount: input.amount }];
    else if (positive.length && positive.length <= 1000 && sumMoney(positive.map(([, amount]) => amount)) === input.amount)
      allocations = positive.map(([lineId, amount]) => ({ lineId, amount }));
    else throw new ConflictException("本次凭证涉及多行，请提供原付款或冲回的分行金额");
  }
  if (sumMoney(allocations.map(row => row.amount)) !== input.amount) throw new ConflictException("分行合计须与实际凭证金额相符");
  for (const { lineId, amount } of allocations) {
    const balance = remaining.get(lineId);
    if (balance === undefined) throw new ConflictException("分行须引用本单已确认的可付款行或该笔原款");
    if (input.action === "reverse_payment" && amount > balance) throw new ConflictException("冲回不能超过该行原付款余额");
  }
  return allocations;
}
