/** 周期租赁只组织原报价、订单和收款来源。试算不占货、不生成债权；到期与失联均不授权重试。 */
export const CYCLE_VIEW = "rental-core:cycle:view";
export const CYCLE_MANAGE = "rental-core:cycle:manage";
export const CYCLE_BILL = "rental-core:cycle:bill";
export const CYCLE_RECONCILE = "rental-core:cycle:reconcile";

export type RentalCycleCadence = { unit: "fixed_days"; days: number }
  | { unit: "calendar_month" | "calendar_quarter" | "monthly_anniversary" | "yearly_anniversary" };
export interface RentalCycleTerms {
  /** 引用已存在的正式报价。客户、地点、起止、单价、营销、券、币种及保障均不从请求接收。 */
  quoteId: string;
  pricing: "installments" | "per_cycle";
  cadence: RentalCycleCadence;
  proration: "actual_days" | "whole_period";
  issueLeadDays: number;
  dueLeadDays: number;
  liability: string;
  termination: string;
  renewal: "manual";
}
export interface RentalCyclePeriod {
  sequence: number;
  startAt: string; endAt: string;
  periodStartAt: string; periodEndAt: string;
  days: number; periodDays: number;
  issueAt: string; dueAt: string;
  amount: number;
  roundingCent: 0 | 1;
}
export interface RentalCyclePlan {
  terms: RentalCycleTerms;
  timeZone: string; startAt: string; endAt: string;
  locationId: string; quoteNo: string; expiresAt: string;
  currency: string; taxRate: number;
  lines: { quoteLine: number; itemGroupId: string; quantity: number }[];
  /** 原租金（已含原税口径），各项扣减均限租金部分。不重复扣减，也不把押金作租金。 */
  gross: number; marketing: number; coupon: number; membership: number; rent: number;
  payable: number; deposit: number; preauthorization: number;
  periods: RentalCyclePeriod[];
  /** 报价快照和本次完整试算的共同版本。 */
  planHash: string;
}
export interface RentalCycleDraftInput {
  operationId: string; terms: RentalCycleTerms; planHash: string;
}
export interface RentalCycleVersion {
  agreementId: string; revision: number; planHash: string;
}
export interface RentalCycleConfirmInput extends RentalCycleVersion {
  operationId: string; acceptTerms: true; acceptWholePeriod?: true;
}
/** 同一订单的下一段有限承诺。身份、原到期时间、费用与保障均取原单；不能通过续期提交另一份租金。 */
export interface RentalCycleRenewalQuery extends RentalCycleVersion { newEndAt: string }
export interface RentalCycleRenewalInput extends RentalCycleRenewalQuery {
  operationId: string; previewHash: string; acceptTerms: true; acceptWholePeriod?: true;
}
export interface RentalCycleRenewalPreview extends RentalCycleRenewalQuery {
  orderId: string; originalEndAt: string; currency: string; previewHash: string;
  rentalAmount: number; payableAmount: number; depositDelta: number; preAuthDelta: number;
  paymentRequired: boolean; periods: RentalCyclePeriod[];
}
export interface RentalCycleRenewal extends RentalCycleRenewalPreview {
  extensionId: string; confirmedAt: string; effectiveAt?: string;
  status: "pending_payment" | "effective" | "cancelled" | "expired";
}
export interface RentalCycleIssueInput extends RentalCycleVersion {
  operationId: string; sequence: number;
}
export interface RentalCycleAllocateInput extends RentalCycleVersion {
  operationId: string; billId: string; sourceId: string; sourceHash: string; amount: number;
}
export interface RentalCycleCashSource {
  sourceId: string; sourceHash: string; kind: "payment" | "refund"; occurredAt: string; amount: number; remaining: number;
}
export interface RentalCycleAllocation {
  allocationId: string; sourceId: string; kind: "payment" | "refund"; allocatedAt: string; amount: number;
}
export interface RentalCycleWithdrawInput extends RentalCycleVersion {
  operationId: string; reason: string;
}
export type RentalCycleStatus = "draft" | "withdrawn" | "active";
export interface RentalCycleReceipt extends RentalCycleVersion {
  operationId: string; action: "draft" | "withdraw" | "confirm" | "issue" | "allocate" | "renew";
  state: "committed"; occurredAt: string;
  orderId?: string; sequence?: number; billId?: string; allocationId?: string;
  /** 申请原收据不因后来补款而变化，当前生效状态读协议明细。 */
  extensionId?: string; extensionState?: "pending_payment" | "effective";
}
export type RentalCycleOriginal = RentalCycleReceipt | { state: "unknown"; operationId: string; retryable: false };
export interface RentalCycleListQuery {
  page?: number; pageSize?: number; status?: RentalCycleStatus; locationId?: string;
}
export interface RentalCycleSummary extends RentalCycleVersion {
  status: RentalCycleStatus; createdAt: string; quoteId: string; locationId: string;
  startAt: string; endAt: string; currency: string; rent: number;
  orderId?: string;
}
export interface RentalCyclePage { items: RentalCycleSummary[]; page: number; pageSize: number; total: number }
export interface RentalCycleBill {
  billId: string; sequence: number; issuedAt: string; amount: number;
  dueAt: string; allocations: RentalCycleAllocation[];
  collected: number | null; refunded: number | null; unpaid: number | null;
  collection: "unknown" | "unpaid" | "partial" | "settled" | "excess";
  overdue: boolean | null;
}
export interface RentalCycleAgreement extends RentalCycleSummary {
  plan: RentalCyclePlan; observedAt: string;
  confirmedAt?: string; orderStatus?: string;
  bills: RentalCycleBill[];
  /** 手动续约沿原订单追加；只有 effective 的独立服务区间进入出账计划。 */
  renewals?: RentalCycleRenewal[];
  /** 仅原单范围内的真实资金投影。未完成核对时不展示推测的本期付款入口。 */
  funding?: { collected: number; refunded: number; due: number; depositHeld: number; preauthorizationHeld: number;
    pending: boolean; unallocated: number; unallocatedRefund: number };
  /** 仅受权核销人员可见，客户不可取得待分配流水。 */
  sources?: RentalCycleCashSource[];
  nextIssue?: number;
  review?: "original_changed" | "original_cancelled" | "funding_pending" | "allocation_pending";
}
