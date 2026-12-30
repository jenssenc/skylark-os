/** 按同一协议内的原接收累计分成。只折叠已经确认的结算行，争议、实付和经营净贡献不进入基数。 */
import { cumulativeCents } from "./acquisition-cost-basis";
import { sumMoney } from "./money";
import type { PartnerSettlementLine, PartnerTerms } from "./partner-assets";

type Fee = PartnerTerms["fee"];
export type ConfirmedPartnerAmounts = {
  byMonth: Map<string, PartnerSettlementLine & { firstConfirmedRevision: number }>;
  basis: number;
};

function shareAt(basis: number, rateBps: number) {
  const cents = Math.round(Math.abs(basis) * 100);
  return Math.sign(basis) * cumulativeCents(cents, rateBps, 10_000) / 100;
}

/** 同月追加替换该月的计提基数。对累计值取整再求差，逐次退款和冲销不会反复扣同一分尾差。 */
export function partnerLineAmounts(fee: Fee, history: ConfirmedPartnerAmounts | undefined, month: string,
  base: number | null, deductions: number | null): Pick<PartnerSettlementLine, "previouslyConfirmed" | "payable" | "difference" | "share"> {
  const prior = history?.byMonth.get(month);
  const previouslyConfirmed = prior?.payable ?? 0;
  if (base === null || fee.deduction !== "none" && deductions === null)
    return { previouslyConfirmed, payable: null, difference: null };
  if (fee.mode === "fixed") {
    const payable = sumMoney([base, -(deductions ?? 0)]);
    return { previouslyConfirmed, payable, difference: sumMoney([payable, -previouslyConfirmed]) };
  }
  const changed = sumMoney([deductions ?? 0, -(prior?.deductions ?? 0)]);
  const basisBefore = history?.basis ?? 0;
  const basisAfter = sumMoney([basisBefore, base, -(prior?.base ?? 0), fee.deduction === "basis" ? -changed : 0]);
  const deductionChange = fee.deduction === "payable" ? changed : 0;
  const difference = sumMoney([shareAt(basisAfter, fee.rateBps), -shareAt(basisBefore, fee.rateBps), -deductionChange]);
  return { previouslyConfirmed, difference, payable: sumMoney([previouslyConfirmed, difference]),
    share: { rateBps: fee.rateBps, basisBefore, basisAfter, deductionChange } };
}
