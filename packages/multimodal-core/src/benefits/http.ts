/** 企业与本人权益HTTP声明分开登记；报价占用、接受和取消只能由原报价事务调用，不发布独立执行路由。 */
import { z } from "zod";
import { AwardSuggestion, BenefitPreviewSchema, BenefitReservationViewSchema, BenefitRulePage, BenefitRuleSchema, BenefitsQuery, ChangeBenefitRule, ClaimCoupon,
  CouponIssuePage, ExchangePoints, ExpireBenefits, IssueCoupon, PointsLedgerPage, PreviewBenefits, RevokeCoupon, RevokeSuggestionReward,
  RewardCandidatePage, RewardCandidateQuery, SaveBenefitRule, SuggestionRewardPage } from "./contracts";
import { BenefitsReceiptSchema, CustomerBenefitsReceiptSchema, CustomerCouponPage, CustomerPointsBalanceSchema } from "./receipts";
import { CustomerBenefitOffers, CustomerBenefitsReceiptLookup } from "./customer-contracts";
import { CustomerQuoteBenefitPage, CustomerQuoteBenefitRequest, CustomerQuoteBenefitScope } from "./customer-reads/quote-contracts";
const scope = z.object({ enterpriseId: z.string().uuid() }).strict(), record = scope.extend({ recordId: z.string().uuid() });
const self = scope.extend({ customerId: z.string().uuid() });
const business = { purpose: "business", startsNewBusiness: false } as const;
export const MULTIMODAL_BENEFITS_HTTP = {
  benefitRules: { ...business, method: "GET", path: "enterprises/:enterpriseId/benefits/rules", permission: "benefits:read", summary: "读取本企业券及积分规则", params: scope, query: BenefitsQuery, response: BenefitRulePage as typeof BenefitRulePage },
  benefitRule: { ...business, method: "GET", path: "enterprises/:enterpriseId/benefits/rules/:recordId", permission: "benefits:read", summary: "读取原权益规则版本", params: record, response: BenefitRuleSchema as typeof BenefitRuleSchema },
  saveBenefitRule: { ...business, startsNewBusiness: true, method: "POST", path: "enterprises/:enterpriseId/benefits/rules", permission: "benefits:manage", summary: "保存权益规则草稿或后继版本", params: scope, body: SaveBenefitRule, response: BenefitsReceiptSchema as typeof BenefitsReceiptSchema },
  changeBenefitRule: { ...business, method: "POST", path: "enterprises/:enterpriseId/benefits/rules/:recordId/state", permission: "benefits:publish", summary: "人工发布或停止新发行权益规则", params: record, body: ChangeBenefitRule, response: BenefitsReceiptSchema as typeof BenefitsReceiptSchema },
  benefitCoupons: { ...business, method: "GET", path: "enterprises/:enterpriseId/benefits/coupons", permission: "benefits:read", summary: "查询本企业发行券", params: scope, query: BenefitsQuery, response: CouponIssuePage as typeof CouponIssuePage },
  benefitReservation: { ...business, method: "GET", path: "enterprises/:enterpriseId/benefits/reservations/:recordId", permission: "benefits:read", summary: "读取原报价权益及逐行取消分摊", params: record, response: BenefitReservationViewSchema as typeof BenefitReservationViewSchema },
  issueBenefitCoupon: { ...business, startsNewBusiness: true, method: "POST", path: "enterprises/:enterpriseId/benefits/coupons", permission: "benefits:issue", summary: "按原规则和预算发券", params: scope, body: IssueCoupon, response: BenefitsReceiptSchema as typeof BenefitsReceiptSchema },
  revokeBenefitCoupon: { ...business, method: "POST", path: "enterprises/:enterpriseId/benefits/coupons/:recordId/revoke", permission: "benefits:issue", summary: "撤回尚未占用的普通券，建议奖励券须按原奖励撤回", params: record, body: RevokeCoupon, response: BenefitsReceiptSchema as typeof BenefitsReceiptSchema },
  benefitPointsLedger: { ...business, method: "GET", path: "enterprises/:enterpriseId/benefits/points-ledger", permission: "benefits:read", summary: "读取原积分获得使用到期及撤回流水", params: scope, query: BenefitsQuery, response: PointsLedgerPage as typeof PointsLedgerPage },
  benefitRewards: { ...business, method: "GET", path: "enterprises/:enterpriseId/benefits/rewards", permission: "benefits:read", summary: "读取已审核建议奖励及待追回差额", params: scope, query: BenefitsQuery, response: SuggestionRewardPage as typeof SuggestionRewardPage },
  benefitRewardCandidates: { ...business, method: "GET", path: "enterprises/:enterpriseId/benefits/reward-candidates", permission: "benefits:reward",
    summary: "按奖励形式选择本企业已采纳且未办理同类奖励的客户建议", params: scope, query: RewardCandidateQuery, response: RewardCandidatePage as typeof RewardCandidatePage },
  awardBenefitSuggestion: { ...business, startsNewBusiness: true, method: "POST", path: "enterprises/:enterpriseId/benefits/rewards", permission: "benefits:reward", summary: "按原建议审核事实发放本企业奖励", params: scope, body: AwardSuggestion, response: BenefitsReceiptSchema as typeof BenefitsReceiptSchema },
  revokeBenefitReward: { ...business, method: "POST", path: "enterprises/:enterpriseId/benefits/rewards/:recordId/revoke", permission: "benefits:reward", summary: "撤回建议奖励并保留已消费待追回差额", params: record, body: RevokeSuggestionReward, response: BenefitsReceiptSchema as typeof BenefitsReceiptSchema },
  expireBenefits: { ...business, method: "POST", path: "enterprises/:enterpriseId/benefits/expire", permission: "benefits:manage", summary: "登记一批已到期券积分并释放未成交占用", params: scope, body: ExpireBenefits, response: BenefitsReceiptSchema as typeof BenefitsReceiptSchema },
  previewBenefits: { ...business, method: "POST", path: "enterprises/:enterpriseId/benefits/preview", permission: "benefits:preview", summary: "读取原报价费用并试算候选优惠，不占用券", params: scope, body: PreviewBenefits, response: BenefitPreviewSchema as typeof BenefitPreviewSchema }
} as const;
export const MULTIMODAL_BENEFITS_CLIENT_HTTP = {
  selfQuoteBenefits: { ...business, audience: "client", method: "POST", path: "enterprises/:enterpriseId/customers/:customerId/benefits/quotes/:quoteId/preview",
    permission: "benefits:self", summary: "按本人正式报价核对选券试算与原占用核销，不改变报价或券", params: CustomerQuoteBenefitScope,
    body: CustomerQuoteBenefitRequest, response: CustomerQuoteBenefitPage as typeof CustomerQuoteBenefitPage },
  selfBenefitOffers: { ...business, audience: "client", method: "GET", path: "enterprises/:enterpriseId/customers/:customerId/benefits/offers", permission: "benefits:self", summary: "读取当前可领取或兑换规则的客户投影", params: self, query: BenefitsQuery, response: CustomerBenefitOffers as typeof CustomerBenefitOffers },
  selfBenefitReceipt: { ...business, purpose: "original_receipt", audience: "client", method: "GET", path: "enterprises/:enterpriseId/customers/:customerId/benefits/operations/:operationId", permission: "benefits:self", summary: "按当前客户成员读取本人原领取或兑换结果", params: self.extend({ operationId: z.string().uuid() }), response: CustomerBenefitsReceiptLookup as typeof CustomerBenefitsReceiptLookup },
  selfBenefitCoupons: { ...business, audience: "client", method: "GET", path: "enterprises/:enterpriseId/customers/:customerId/benefits/coupons", permission: "benefits:self", summary: "读取当前客户成员本人及客户共用券", params: self, query: BenefitsQuery, response: CustomerCouponPage as typeof CustomerCouponPage },
  selfBenefitPoints: { ...business, audience: "client", method: "GET", path: "enterprises/:enterpriseId/customers/:customerId/benefits/points", permission: "benefits:self", summary: "读取本人积分及待追回数", params: self, response: CustomerPointsBalanceSchema as typeof CustomerPointsBalanceSchema },
  claimBenefitCoupon: { ...business, startsNewBusiness: true, audience: "client", method: "POST", path: "enterprises/:enterpriseId/benefits/claim", permission: "benefits:self", summary: "本人领取企业已授权开放的券", params: scope, body: ClaimCoupon, response: CustomerBenefitsReceiptSchema as typeof CustomerBenefitsReceiptSchema },
  exchangeBenefitPoints: { ...business, startsNewBusiness: true, audience: "client", method: "POST", path: "enterprises/:enterpriseId/benefits/exchange", permission: "benefits:self", summary: "本人积分兑换本企业券并核发行预算", params: scope, body: ExchangePoints, response: CustomerBenefitsReceiptSchema as typeof CustomerBenefitsReceiptSchema }
} as const;
