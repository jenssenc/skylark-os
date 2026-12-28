/** 显式计费HTTP定义，由中心Guard/OpenAPI/Nest登记；计算是只读POST，发布只供获权企业人工办理。 */
import { z } from "zod";
import { BillingCalculationSchema, BillingQuery, CalculateBilling, ChangeBillingVersionState, ChangePricingRuleVersionState, ChangeChargeState,
  ChargeDefinitionPage, ChargeDefinitionSchema, PricingRulePage, PricingRuleSchema, SaveChargeDefinition, SavePricingRule,
  SaveTaxProfile, TaxProfilePage, TaxProfileSchema } from "./contracts";
import { BillingReceiptSchema } from "./receipts";
const scope = z.object({ enterpriseId: z.string().uuid() }).strict(), record = scope.extend({ recordId: z.string().uuid() });
const business = { purpose: "business", startsNewBusiness: false } as const;
export const MULTIMODAL_BILLING_HTTP = {
  billingCharges: { ...business, method: "GET", path: "enterprises/:enterpriseId/billing/charges", permission: "billing:read", summary: "查询企业收费项与科目映射", params: scope, query: BillingQuery, response: ChargeDefinitionPage as typeof ChargeDefinitionPage },
  billingCharge: { ...business, method: "GET", path: "enterprises/:enterpriseId/billing/charges/:recordId", permission: "billing:read", summary: "读取收费项", params: record, response: ChargeDefinitionSchema as typeof ChargeDefinitionSchema },
  saveBillingCharge: { ...business, startsNewBusiness: true, method: "POST", path: "enterprises/:enterpriseId/billing/charges", permission: "billing:manage", summary: "保存收费项及科目映射", params: scope, body: SaveChargeDefinition, response: BillingReceiptSchema as typeof BillingReceiptSchema },
  changeBillingCharge: { ...business, method: "POST", path: "enterprises/:enterpriseId/billing/charges/:recordId/state", permission: "billing:manage", summary: "启停收费项或删除无引用草稿", params: record, body: ChangeChargeState, response: BillingReceiptSchema as typeof BillingReceiptSchema },
  billingTaxes: { ...business, method: "GET", path: "enterprises/:enterpriseId/billing/taxes", permission: "billing:read", summary: "查询企业税务版本", params: scope, query: BillingQuery, response: TaxProfilePage as typeof TaxProfilePage },
  billingTax: { ...business, method: "GET", path: "enterprises/:enterpriseId/billing/taxes/:recordId", permission: "billing:read", summary: "读取原税务版本", params: record, response: TaxProfileSchema as typeof TaxProfileSchema },
  saveBillingTax: { ...business, startsNewBusiness: true, method: "POST", path: "enterprises/:enterpriseId/billing/taxes", permission: "billing:manage", summary: "保存税务草稿或创建后继版本", params: scope, body: SaveTaxProfile, response: BillingReceiptSchema as typeof BillingReceiptSchema },
  publishBillingTax: { ...business, method: "POST", path: "enterprises/:enterpriseId/billing/taxes/:recordId/state", permission: "billing:publish", summary: "发布或停用税务版本", params: record, body: ChangeBillingVersionState, response: BillingReceiptSchema as typeof BillingReceiptSchema },
  billingRules: { ...business, method: "GET", path: "enterprises/:enterpriseId/billing/rules", permission: "billing:read", summary: "查询报价及采购计费版本", params: scope, query: BillingQuery, response: PricingRulePage as typeof PricingRulePage },
  billingRule: { ...business, method: "GET", path: "enterprises/:enterpriseId/billing/rules/:recordId", permission: "billing:read", summary: "读取计费版本及发布快照", params: record, response: PricingRuleSchema as typeof PricingRuleSchema },
  saveBillingRule: { ...business, startsNewBusiness: true, method: "POST", path: "enterprises/:enterpriseId/billing/rules", permission: "billing:manage", summary: "保存计费草稿或创建后继版本", params: scope, body: SavePricingRule, response: BillingReceiptSchema as typeof BillingReceiptSchema },
  publishBillingRule: { ...business, method: "POST", path: "enterprises/:enterpriseId/billing/rules/:recordId/state", permission: "billing:publish", summary: "发布、停用或排定计费版本停止新使用", params: record, body: ChangePricingRuleVersionState, response: BillingReceiptSchema as typeof BillingReceiptSchema },
  calculateBilling: { ...business, method: "POST", path: "enterprises/:enterpriseId/billing/calculate", permission: "billing:calculate", summary: "按已发布版本试算销售或采购费用，不保存报价或实际费用", params: scope, body: CalculateBilling, response: BillingCalculationSchema as typeof BillingCalculationSchema }
} as const;
