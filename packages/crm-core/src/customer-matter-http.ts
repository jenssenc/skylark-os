/** 事项和原收据复用主关联的客户或线索权限，不开放共享资料或商机旁路。 */
import { z } from "zod";
import { CrmIdSchema } from "./contract-values";
import { CrmMatterTaskEvidenceQuerySchema, CrmMatterTaskEvidenceSchema } from "./customer-matter-contracts";
import { CrmMatterBusinessQuerySchema, CrmMatterBusinessOptionsSchema, CrmMatterBusinessEvidenceSchema } from "./customer-matter-business-contracts";
import { CrmPromiseInboxQuerySchema, CrmPromiseInboxPageSchema, CreateCrmMattersSchema, ChangeCrmMatterSchema, CrmMatterQuerySchema, CrmMatterPageSchema, CrmMatterSummarySchema,
  CrmMatterHistoryQuerySchema, CrmMatterHistorySchema, CrmMatterReceiptSchema, CrmMatterLookupSchema, CrmLeadPromiseInboxPageSchema,
  CrmMatterReplyEvidenceQuerySchema, CrmMatterReplyEvidenceSchema, CrmMatterRequestEvidenceQuerySchema, CrmMatterRequestEvidenceSchema } from "./customer-matter-contracts";

function routes(resource: "customer" | "lead") {
  const root = resource === "customer" ? "customers/:objectId/matters" : "leads/:objectId/matters";
  const params = z.object({ objectId: CrmIdSchema }).strict(), record = params.extend({ matterId: CrmIdSchema });
  const read = { method: "POST", purpose: "business", resource, permission: "read", startsNewBusiness: false, params } as const;
  return {
    taskEvidence: { ...read, params: record, path: [root, "records/:matterId/task-evidence"].join("/"), summary: "逐笔核对原事项关联待办的当前修订、状态、责任人与去向", body: CrmMatterTaskEvidenceQuerySchema, response: CrmMatterTaskEvidenceSchema },
    summary: { ...read, method: "GET", path: `${root}/summary`, summary: "查看本人当前待答复承诺和超期概况", response: CrmMatterSummarySchema },
    record: { ...read, method: "GET", params: record, path: `${root}/records/:matterId`, summary: "核对原事项当前修订", response: CrmMatterPageSchema },
    businessOptions: { ...read, params: record, path: `${root}/records/:matterId/business-options`, summary: "按当前本人事项核对原项目及单据关联候选", body: CrmMatterBusinessQuerySchema, response: CrmMatterBusinessOptionsSchema },
    businessEvidence: { ...read, params: record, path: `${root}/records/:matterId/business-evidence`, summary: "逐项复核项目关联及来源修订，仅返回现权可用依据", body: CrmMatterBusinessQuerySchema, response: CrmMatterBusinessEvidenceSchema },
    list: { ...read, path: `${root}/query`, summary: "按主关联查询事项与期限", body: CrmMatterQuerySchema, response: CrmMatterPageSchema },
    create: { ...read, permission: "update", path: root, summary: "按原沟通登记所选事项与明确的答复承诺", body: CreateCrmMattersSchema, response: CrmMatterReceiptSchema },
    change: { ...read, permission: "update", params: record, path: `${root}/records/:matterId/change`, summary: "按原修订登记改约、答复或问题处理进度", body: ChangeCrmMatterSchema, response: CrmMatterReceiptSchema },
    history: { ...read, params: record, path: `${root}/records/:matterId/history`, summary: "回读事项原期限、依据与各次处理", body: CrmMatterHistoryQuerySchema, response: CrmMatterHistorySchema },
    replyEvidence: { ...read, params: record, path: `${root}/records/:matterId/reply-evidence`, summary: "分别核对员工登记、原渠道受理、送达与客户确认", body: CrmMatterReplyEvidenceQuerySchema, response: CrmMatterReplyEvidenceSchema },
    requestEvidence: { ...read, params: record, path: `${root}/records/:matterId/request-evidence`, summary: "逐项按现权核原岗位请求的受理、责任与结果", body: CrmMatterRequestEvidenceQuerySchema, response: CrmMatterRequestEvidenceSchema },
    receipt: { ...read, method: "GET", purpose: "original_receipt", path: `${root}/operations/:operationId`, params: params.extend({ operationId: CrmIdSchema }), summary: "核对本人原事项操作", response: CrmMatterLookupSchema }
  } as const;
}
const customer = routes("customer"), lead = routes("lead");
export const CRM_MATTER_HTTP = {
  customerPromiseInbox: { method: "POST", purpose: "business", resource: "customer", permission: "read", startsNewBusiness: false,
    path: "customer-promises/query", summary: "按答复期限查询本人客户的待答复或超期承诺", body: CrmPromiseInboxQuerySchema, response: CrmPromiseInboxPageSchema },
  leadPromiseInbox: { method: "POST", purpose: "business", resource: "lead", permission: "read", startsNewBusiness: false,
    path: "lead-promises/query", summary: "按答复期限查询本人线索的待答复或超期承诺", body: CrmPromiseInboxQuerySchema, response: CrmLeadPromiseInboxPageSchema },
  customerMatterRecord: customer.record, leadMatterRecord: lead.record,
  customerMatterBusinessOptions: customer.businessOptions, leadMatterBusinessOptions: lead.businessOptions,
  customerMatterBusinessEvidence: customer.businessEvidence, leadMatterBusinessEvidence: lead.businessEvidence,
  customerMatterReplyEvidence: customer.replyEvidence, leadMatterReplyEvidence: lead.replyEvidence,
  customerMatterRequestEvidence: customer.requestEvidence, leadMatterRequestEvidence: lead.requestEvidence,
  customerMatterTaskEvidence: customer.taskEvidence, leadMatterTaskEvidence: lead.taskEvidence,
  customerMatterSummary: customer.summary, customerMatterList: customer.list, customerMatterCreate: customer.create, customerMatterChange: customer.change,
  customerMatterHistory: customer.history, customerMatterReceipt: customer.receipt,
  leadMatterSummary: lead.summary, leadMatterList: lead.list, leadMatterCreate: lead.create, leadMatterChange: lead.change,
  leadMatterHistory: lead.history, leadMatterReceipt: lead.receipt
} as const;
