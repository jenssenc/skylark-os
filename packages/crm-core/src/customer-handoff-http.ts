/** 交接读取、预览和提交使用同源合同；原收据可在客户已经转交后按本人原键核对。 */
import { z } from "zod";
import { CrmIdSchema } from "./contract-values";
import { CrmCustomerAccessCandidateQuerySchema, CrmCustomerAccessCandidatesSchema } from "./customer-access-contracts";
import { CommitCrmCustomerHandoffSchema, CrmCustomerHandoffPlanSchema, CrmCustomerHandoffPreviewSchema,
  CrmCustomerHandoffReceiptSchema, CrmCustomerHandoffReceiptLookupSchema, CrmCustomerHandoffScopeSchema,
  CrmHandoffInventoryQuerySchema, CrmHandoffInventorySchema, CrmHandoffAttentionSchema,
  CrmHandoffPendingSchema, CrmHandoffReceiveSchema } from "./customer-handoff-contracts";
const params = z.object({ customerId: CrmIdSchema }).strict();
const policy = { resource: "customer", permission: "transfer", purpose: "business", startsNewBusiness: false, params } as const;
export const CRM_CUSTOMER_HANDOFF_HTTP = {
  customerHandoffReceiveReceipt: { resource: "customer", permission: "read", purpose: "original_receipt", startsNewBusiness: false, method: "GET",
    path: "customers/:customerId/handoff/requests/:requestId/operations/:operationId", params: params.extend({ requestId: CrmIdSchema, operationId: CrmIdSchema }),
    summary: "按本人原接手操作核对结果，不代原发起人办理", response: CrmCustomerHandoffReceiptLookupSchema },
  customerHandoffPending: { resource: "customer", permission: "read", purpose: "business", startsNewBusiness: false, method: "GET",
    path: "customers/:customerId/handoff/requests/:requestId", params: params.extend({ requestId: CrmIdSchema }),
    summary: "仅按本人提议或候选接手读取最小责任及原发送结果", response: CrmHandoffPendingSchema },
  customerHandoffReceive: { resource: "customer", permission: "update", purpose: "business", startsNewBusiness: false, method: "POST", params,
    path: "customers/:customerId/handoff/receive", summary: "按现权接手或拒接原交接提议", body: CrmHandoffReceiveSchema, response: CrmCustomerHandoffReceiptSchema },
  customerHandoffInventory: { resource: "customer", permission: "read", purpose: "business", startsNewBusiness: false, method: "POST",
    path: "customer-handoffs/query", summary: "按当前成员与原权限盘点待接手和待追办的客户责任", body: CrmHandoffInventoryQuerySchema, response: CrmHandoffInventorySchema },
  customerHandoffAttention: { ...policy, method: "POST", path: "customers/:customerId/handoff/attention", summary: "暂无接收人时保留原责任并登记获权追办人",
    body: CrmHandoffAttentionSchema, response: CrmCustomerHandoffReceiptSchema },
  customerHandoffScope: { ...policy, method: "GET", path: "customers/:customerId/handoff", summary: "读取可管理客户的交接对象", response: CrmCustomerHandoffScopeSchema },
  customerHandoffCandidates: { ...policy, method: "POST", path: "customers/:customerId/handoff/candidates", summary: "查找当前有效的 CRM 接收人",
    body: CrmCustomerAccessCandidateQuerySchema, response: CrmCustomerAccessCandidatesSchema },
  customerHandoffPreview: { ...policy, method: "POST", path: "customers/:customerId/handoff/preview", summary: "预览并核定完整客户交接方案",
    body: CrmCustomerHandoffPlanSchema, response: CrmCustomerHandoffPreviewSchema },
  customerHandoffCommit: { ...policy, method: "POST", path: "customers/:customerId/handoff/commit", summary: "按原预览原子提交客户与跟进交接",
    body: CommitCrmCustomerHandoffSchema, response: CrmCustomerHandoffReceiptSchema },
  customerHandoffReceipt: { ...policy, method: "GET", purpose: "original_receipt", path: "customers/:customerId/handoff/operations/:operationId",
    params: params.extend({ operationId: CrmIdSchema }), summary: "核对本人客户交接原结果", response: CrmCustomerHandoffReceiptLookupSchema }
} as const;
