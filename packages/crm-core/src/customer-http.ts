/** 客户HTTP合同与政策同源。列表查询通过POST读取以保持严格数值schema；不创建业务。 */
import { z } from "zod";
import { CrmReturnWindowQuerySchema, CrmReturnWindowSchema, CrmTransportQuerySchema, CrmTransportReviewSchema,
  CrmLinkedBusinessAvailabilityQuerySchema, CrmLinkedBusinessAvailabilitySchema } from "./customer-contracts";
import { CrmIdSchema, CrmRenewalQuerySchema, CrmRenewalReviewSchema } from "./contracts";
import { CreateCrmCustomerSchema, CrmCustomerOptionsSchema, CrmCustomerPageSchema, CrmCustomerQuerySchema, CrmCustomerReceiptLookupSchema,
  CrmCustomerReceiptSchema, CrmCustomerSchema, UpdateCrmCustomerSchema } from "./customer-contracts";
export const CRM_CUSTOMER_HTTP = {
  customerBusinessAvailability: { method: "POST", path: "customers/:customerId/business-availability", resource: "customer", permission: "read",
    purpose: "business", startsNewBusiness: false, summary: "按当前成员与人工只读用途核对宿主关联业务接线，不授予对象读权",
    params: z.object({ customerId: CrmIdSchema }).strict(), body: CrmLinkedBusinessAvailabilityQuerySchema, response: CrmLinkedBusinessAvailabilitySchema },
  customerTransportReview: { method: "POST", path: "customers/:customerId/transport-review", resource: "customer", permission: "read",
    purpose: "business", startsNewBusiness: false, summary: "选择本企业已确认的运输合同并按原权限核对异常与签收",
    params: z.object({ customerId: CrmIdSchema }).strict(), body: CrmTransportQuerySchema, response: CrmTransportReviewSchema },
  returnWindow: { method: "POST", path: "customers/return-window", resource: "customer", permission: "read",
    purpose: "business", startsNewBusiness: false, body: CrmReturnWindowQuerySchema, response: CrmReturnWindowSchema,
    summary: "核对本人客户已关联订单的原应还时间及覆盖范围" },
  customerOptions: { method: "GET", path: "customer-options", resource: "customer", permission: "read", purpose: "business", startsNewBusiness: false,
    summary: "读取客户录入可选来源", response: CrmCustomerOptionsSchema },
  customerList: { method: "POST", path: "customers/query", resource: "customer", permission: "read", purpose: "business", startsNewBusiness: false,
    summary: "读取当前获权的客户列表与总数", body: CrmCustomerQuerySchema, response: CrmCustomerPageSchema },
  customerRead: { method: "GET", path: "customers/:customerId", resource: "customer", permission: "read", purpose: "business", startsNewBusiness: false,
    summary: "读取获权客户", params: z.object({ customerId: CrmIdSchema }).strict(), response: CrmCustomerSchema },
  customerRenewalReview: { method: "POST", path: "customers/:customerId/renewal-review", resource: "customer", permission: "read",
    purpose: "business", startsNewBusiness: false, summary: "核对客户显式关联的获权租赁订单和选定时间范围",
    params: z.object({ customerId: CrmIdSchema }).strict(), body: CrmRenewalQuerySchema.extend({
      presetId: z.literal("follow-up").optional() }), response: CrmRenewalReviewSchema },
  customerCreate: { method: "POST", path: "customers", resource: "customer", permission: "create", purpose: "business", startsNewBusiness: true,
    summary: "创建本人负责的企业或个人客户", body: CreateCrmCustomerSchema, response: CrmCustomerReceiptSchema },
  customerUpdate: { method: "POST", path: "customers/:customerId/update", resource: "customer", permission: "update", purpose: "business", startsNewBusiness: false,
    summary: "按原修订修改客户关系资料", params: z.object({ customerId: CrmIdSchema }).strict(), body: UpdateCrmCustomerSchema, response: CrmCustomerReceiptSchema },
  customerReceipt: { method: "GET", path: "customer-operations/:operationId", resource: "customer", permission: "read", purpose: "original_receipt", startsNewBusiness: false,
    summary: "核对本人客户操作的原结果标识", params: z.object({ operationId: CrmIdSchema }).strict(), response: CrmCustomerReceiptLookupSchema }
} as const;
