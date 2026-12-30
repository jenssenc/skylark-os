/** 缺货成交。查货不登记、不锁货。候选只定位完整方案，必须经本人重新报价、确认并走原建单。 */
import type { ClientCreateQuoteRequest } from "./client-contracts";
import type { RentalCurrency, RentalFulfillmentMode, RentalPricingUnit, RentalWaitlistPolicy } from "./contracts";

export const WAITLIST_VIEW = "rental-core:waitlist:view";
export const WAITLIST_MANAGE = "rental-core:waitlist:manage";
export const WAITLIST_NOTIFY = "rental-core:waitlist:notify";
export const WAITLIST_ANALYZE = "rental-core:waitlist:analyze";
export const WAITLIST_STATUSES = ["active", "paused", "cancelled", "expired", "converted"] as const;
export type WaitlistStatus = typeof WAITLIST_STATUSES[number];
export interface WaitlistLine {
  lineId: string; itemGroupId: string; quantity: number;
  /** 附件也是必需行，指向同清单的主行；数量为实际总量。 */
  parentLineId?: string; pricingGroupId?: string; pricingUnit?: RentalPricingUnit; usageQuantity?: number;
  /** 不选即准确型号；列入备选仍需原兼容证据。 */
  alternativeItemGroupIds?: string[];
  requirements?: Record<string, string>;
}
export interface WaitlistDemand {
  lines: WaitlistLine[]; startAt: string; endAt: string; timeZone: string;
  earliestStartAt?: string; latestStartAt?: string;
  fulfillmentMode: RentalFulfillmentMode; fulfillmentLocationId: string; returnLocationId?: string;
  alternativeLocations?: Array<{ fulfillmentLocationId: string; returnLocationId?: string; fulfillmentMode: RentalFulfillmentMode }>;
  deliveryAddressId?: string; services?: ClientCreateQuoteRequest["services"];
  budget?: { amount: number; currency: RentalCurrency };
}
export interface WaitlistConsent { sms: boolean; intervalHours?: number }
export interface WaitlistFields { demand: WaitlistDemand; expiresAt?: string; consent?: WaitlistConsent }
export interface WaitlistCandidate {
  candidateId: string; kind: "original" | "reschedule" | "location" | "substitute";
  observedAt: string; expiresAt: string; request: ClientCreateQuoteRequest;
  differences: string[]; basis: string[];
}
/** lineId 兼容旧读口；共用池的缺量只计一次，不能把首行当成完整来源。 */
export interface WaitlistShortage {
  lineId: string; lineIds?: string[]; itemGroupId: string; missingQuantity?: number; reason: string;
  /** 仅取原样查货当时该缺件池可核的恢复限制。旧观察缺省，不能从其他候选或当前库存补写。 */
  recoveryReasons?: string[];
}
/** 原样清单在同次查货中的库存判定，不承诺整单可租、资格通过或已预留。 */
export interface WaitlistInventoryLine {
  lineId: string; itemGroupId: string; quantity: number; unit: string | null;
  status: "satisfied" | "blocked" | "unknown";
}
export interface WaitlistMatch {
  observedAt: string; status: "available" | "shortage" | "unsupported" | "restricted" | "unavailable" | "incomplete";
  complete: boolean; candidates: WaitlistCandidate[]; shortages: WaitlistShortage[]; reasons: string[];
  originalInventory?: WaitlistInventoryLine[];
}
export type WaitlistTarget = { intentId: string; expectedRevision: number };
export type WaitlistSearch = WaitlistTarget | { demand: WaitlistDemand };
export interface WaitlistQuoteInput {
  operationId: string; source: WaitlistSearch; candidateId: string; observedAt: string; confirmed: true;
}
export interface WaitlistQuote {
  quoteId: string; expiresAt: string; currency: RentalCurrency; payableAmount: number;
  depositAmount: number; receivableAmount: number; preAuthAmount: number;
  /** 本次应付减同需求、同税率同币种的原样正式报价；缺依据时两字段均缺省。 */
  difference?: number; comparedQuoteId?: string;
}
export interface WaitlistOrderInput { operationId: string; quoteId: string; quoteOperationId: string; confirmed: true }
/** 仅原订单及候补均可见时返回来源，不返回原操作键、委托号或历史地址。 */
export type WaitlistOrderSource = { orderId: string; kind: WaitlistCandidate["kind"]; observedAt: string } & (
  { source: "instant" } | { source: "intent"; intentId: string; revision: number });
export interface WaitlistCommand { operationId: string; confirmed: true; reason?: string }
export type WaitlistRegister = WaitlistCommand & { fields: WaitlistFields };
export type WaitlistRevise = WaitlistRegister & WaitlistTarget;
export type WaitlistControl = WaitlistCommand & WaitlistTarget & { action: "pause" | "resume" | "cancel" };
/** 由本人发放，可提前撤销。员工只能代办候补，不可代同意、代下单。 */
export interface WaitlistDelegate extends WaitlistCommand { employeeId: string; locationId: string; expiresAt: string }
export interface WaitlistDelegation {
  delegationId: string; employeeId: string; locationId: string; expiresAt: string; state: "active" | "revoked" | "expired";
}
export interface WaitlistDelegated { customerId: string; delegationId: string }
/** 对外只给可解释的机会原因。渠道回执和发送人的权限细节留在原账，不透出供应商消息。 */
export const WAITLIST_NOTICE_REASONS = [
  "not_consented", "contact_unavailable", "contact_changed", "channel_unavailable", "frequency_limited",
  "intent_changed", "opportunity_expired", "supply_lost", "supply_changed", "invalid_source", "notice_unavailable",
  "authority_changed", "permission_unavailable", "channel_failed", "delivery_unknown"
] as const;
export type WaitlistNoticeReason = typeof WAITLIST_NOTICE_REASONS[number];
export interface WaitlistOpportunity {
  opportunityId: string; revision: number; observedAt: string; expiresAt: string;
  status: "pending" | "queued" | "accepted" | "delivered" | "failed" | "unknown" | "skipped";
  reason?: WaitlistNoticeReason; openedAt?: string; acceptedAt?: string; deliveredAt?: string;
}
export interface WaitlistIntent {
  intentId: string; revision: number; status: WaitlistStatus; fields: WaitlistFields;
  createdAt: string; updatedAt: string; queuedAt: string; expiresAt: string;
  source: "personal" | "delegated"; reserved: false;
  lastObservation?: Pick<WaitlistMatch, "observedAt" | "status" | "shortages" | "reasons">;
  orderId?: string; quoteId?: string; customerId?: string;
  /** 已有可核实原单，关联仍待补齐。status/revision 只描述已落账的意向，不能重复下单。 */
  associationPending?: true;
}
/** 原清单修订、通知履历和本人委托均按页读取，默认 20 条，上限 100 条。 */
export interface WaitlistPaging { page?: number; pageSize?: number }
export interface WaitlistDetail extends WaitlistIntent {
  /** 仅本修订的最新正式报价或已转订单的原价单。无读权或缺证时省略，未消费不表示可以重提订单。 */
  quoteStage?: "not_quoted" | "unconsumed" | "expired" | "consumed";
  quoteExpiresAt?: string;
  page: number; pageSize: number; moreHistory: boolean; moreOpportunities: boolean;
  /** queuedAt 取各次原修订。缺历史依据时不以今天的队列或登记时间代填。 */
  history: Array<{ revision: number; action: string; occurredAt: string; queuedAt?: string; source: "personal" | "delegated" | "system" }>;
  opportunities: WaitlistOpportunity[];
}
export interface WaitlistListQuery extends WaitlistPaging {
  status?: WaitlistStatus; locationId?: string; itemGroupId?: string; from?: string; before?: string;
  reason?: WaitlistMatch["status"];
}
/** 员工从原客户进入时在服务端分页前收窄；本人接口不接受指定客户。 */
export interface WaitlistStaffListQuery extends WaitlistListQuery { customerId?: string }
export interface WaitlistPage { items: WaitlistIntent[]; page: number; pageSize: number; total: number }
export type WaitlistAction = "register" | "revise" | "pause" | "resume" | "cancel" | "delegate" | "revoke" | "open" | "quote" | "order" | "notify";
export interface WaitlistReceipt {
  state: "committed"; operationId: string; action: WaitlistAction; intentId?: string; revision?: number;
  status?: WaitlistStatus; delegationId?: string; quote?: WaitlistQuote; orderId?: string; duplicate?: boolean;
  /** 意向登记和变更的原修订截止时间（含租户保留上限）。候补不保留库存。 */
  expiresAt?: string; reserved?: false;
  /** 原订单已成功、候补关联尚未补齐。仅沿原单核对，不返回尚未落库的转单修订，不可重新下单。 */
  associationPending?: true;
  batchId?: string; opportunities?: number;
  /** 批次提交只确认逐项入队；查同一原号时按当前授权回读各原任务的运输事实。 */
  notices?: Array<WaitlistOpportunity & { intentId: string;
    /** 仅原后台确认人可见。供原通知管理的回执查询定位，不授重发权，不返回渠道凭据。 */
    notificationLogId?: string; receiptQueryable?: boolean }>;
}
/** 仅本人交易已在原账封存的明确拒绝允许回到清单另行选择。未找到收据始终为 unknown。 */
export interface WaitlistRejection {
  state: "rejected"; operationId: string; action: "quote" | "order"; retryable: false;
  reason: "selection_changed" | "order_not_accepted";
}
export type WaitlistOriginal = WaitlistReceipt | WaitlistRejection | { state: "unknown"; operationId: string; retryable: false };
export interface WaitlistPeriod { from: string; before: string; asOf: string; locationId?: string; itemGroupId?: string }
/** 登记期取意向首次登记或当次观察，截止按原成交和后续撤单各自的时间。每行只对应一份正式报价。 */
export interface WaitlistConversionQuery extends WaitlistPaging {
  period: WaitlistPeriod;
  source?: "intent" | "instant";
  intentId?: string;
  stage?: "quoted" | "converted" | "cancelled";
}
export interface WaitlistConversion {
  source: "intent" | "instant";
  intentId?: string; revision?: number;
  observedAt: string; kind: WaitlistCandidate["kind"];
  quoteId: string; quotedAt: string; quoteExpiresAt: string;
  stage: "quoted" | "converted" | "cancelled";
  orderId?: string; convertedAt?: string;
  cancelledAt?: string; cancellation?: "payment_timeout" | "cancelled" | "unknown";
  /** 原订单在截止前已生效的部分取消，按序号列出；不把后续减少的件数算成新的成交。 */
  reductions: Array<{ sequence: number; appliedAt: string; items: Array<{ lineId: string; quantity: number }> }>;
}
export interface WaitlistConversionPage {
  period: WaitlistPeriod; page: number; pageSize: number; total: number; items: WaitlistConversion[];
}
/** 仅在候补、原订单和资产经营权限的交集内返回。金额按原单身份去重，缺件不承载整单金额。 */
export interface WaitlistInsight {
  period: WaitlistPeriod;
  timeZone: string;
  groups: Array<{ source: "instant" | "intent"; currency: RentalCurrency; taxRate: number; quotes: number; quoted: number;
    orders: number; ordered: number | null; cancelled: number; cancelledAmount: number | null;
    /** 未撤单只看原成交。已核净现金按有归属的原流水单独统计，包括撤单后的实退。 */
    retainedOrders: number; retainedAmount: number | null; cashOrders: number; attributedCash: number | null }>;
  demands: Array<{ intentId: string; status: WaitlistStatus; revision: number; requestedAt: string; lastCheckedAt: string | null;
    missingAt: string | null; recoveredAt: string | null; expectedAt: string | null; lines: number;
    /** 仅还原同一排队清单末次缺件观察。无原件不按当前商品补单位，不推定其余行有货。 */
    inventoryAt: string | null; inventoryRevision: number | null; inventoryComplete: boolean | null;
    requestedLines: Array<WaitlistInventoryLine & { parentLineId?: string }>;
    /** 恢复依据只来自此池的原样观察。备选方案或当前占用不补历史。 */
    inventoryPools: Array<{ itemGroupId: string; lineIds: string[]; missingQuantity: number | null; recoveryReasons?: string[] }>;
    /** 同一库存池仅列一次。原数量为首次缺件量，恢复取末次缺件后首次观察到的原样整单。 */
    shortages: Array<WaitlistShortage & { firstMissingAt: string; lastMissingAt: string;
      lastMissingQuantity: number | null; recoveredAt: string | null }> }>;
  trades: Array<{ source: "instant" | "intent"; intentId: string | null; quoteId: string; kind: WaitlistCandidate["kind"];
    quoted: number; currency: RentalCurrency; taxRate: number; orderId: string | null; ordered: number | null;
    cancelled: boolean; gaps: string[]; assets: Array<{ assetId: string; month: string; rent: number }>;
    /** 原订单每个经营对象只列一次现金，与跨月租金额分开，时点缺失或不守恒时不提供。 */
    assetCash: Array<{ assetId: string; collected: number; refunded: number; voided: number; net: number }> | null;
    attributedCash: number | null }>;
}
export interface WaitlistStatistics {
  period: WaitlistPeriod; registered: number; converted: number; conversionRate: number | null;
  active: number; paused: number; cancelled: number; expired: number; cancelledOrders: number;
  opportunities: number; accepted: number; delivered: number; opened: number; quotes: number; orders: number;
  instantSearches: number; instantQuotes: number; instantOrders: number; instantCancelledOrders: number;
  shortages: Array<{ itemGroupId: string; intents: number; missingQuantity: number | null }>;
}
export interface WaitlistBatch extends RentalWaitlistPolicy {
  locationId: string; batchKey: string;
  entries: Array<{ intentId: string; revision: number; eligible: boolean; reason?: string }>;
}
