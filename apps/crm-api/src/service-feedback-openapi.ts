/** 宿主显式公布已装配服务操作；请求/最小结果仍消费CRM的同源schema。 */
import { coreOpenApiSchema } from "@rental-os/core-contracts";
import { serviceOperationOpenApi } from "@rental-os/platform-server/service-identities";
import { CRM_OUTREACH_FEEDBACK_SERVICE_HTTP, CRM_OUTREACH_PENDING_SERVICE_HTTP, CRM_LEAD_OUTREACH_FEEDBACK_SERVICE_HTTP, CRM_ACQUISITION_SERVICE_HTTP } from "@rental-os/crm-core/contracts";

export function createCrmServiceFeedbackOpenApi<T extends { paths: Record<string, unknown> }>(document: T,
  selected: { outreachFeedback: boolean; acquisition: boolean } = { outreachFeedback: true, acquisition: false }): T {
  const paths = { ...document.paths };
  const operations = [
    ...(selected.outreachFeedback ? [...CRM_OUTREACH_FEEDBACK_SERVICE_HTTP, ...CRM_OUTREACH_PENDING_SERVICE_HTTP, ...CRM_LEAD_OUTREACH_FEEDBACK_SERVICE_HTTP] : []),
    ...(selected.acquisition ? CRM_ACQUISITION_SERVICE_HTTP : [])
  ];
  for (const operation of operations) {
    const path = `/api/integrations/services/crm/${operation.operation}/v${operation.version}`;
    if (paths[path]) throw new Error("CRM服务文档路径不能重复");
    const acquisition = operation.operation === "acquisition.candidate";
    const pending = operation.operation.endsWith(".pending");
    paths[path] = serviceOperationOpenApi({
      summary: acquisition ? "在选定发布计划内接纳来源候选；不创建正式线索或联系许可"
        : pending ? "登记待核邮件报告，保留原关联依据" : "接纳已关联邮件反馈；未知运输结果不改写",
      request: coreOpenApiSchema(operation.body), result: coreOpenApiSchema(operation.response),
      success: acquisition ? "原报告、候选和累计数量同事务提交；重复事件返回原最小结果"
        : pending ? "返回原报告的关联状态；待核不代表已回复、退订或送达" : "原反馈与停止同事务提交；重复事件返回原结果",
      invalid: acquisition ? "输入不符合来源字段及证据合同" : "输入不符合原消息关联合同",
      notFound: acquisition ? "原计划不在当前本人范围" : "原邮件不在当前本人关系",
      conflict: acquisition ? "原发布、累计额度或来源事件冲突，不能改键重做" : "原事件或运输关联冲突，不能改键重做"
    });
  }
  return { ...document, paths };
}
