/** 销售助手持续委托前端来源适配。仅转发原服务端有界列表、创建、状态变更与原键核对，不缓存权限或模拟结果。 */
import type { AgentContinuousMandatesSource } from "@rental-os/platform-admin/core";
import type { AdminRuntime } from "@rental-os/platform-admin/runtime";
import {
  CRM_FOLLOWUP_PRESET,
  CrmRenewalMandateCreationLookupSchema,
  CrmRenewalMandateTriggerSchema,
  CrmCreateRenewalMandateReceiptSchema,
  CrmCreateRenewalMandateSchema,
  CrmRenewalMandateOutcomeSchema,
  CrmRenewalMandatePageSchema,
  CrmRenewalMandateQuerySchema,
  CrmRenewalMandateTransitionSchema
} from "@rental-os/crm-core/contracts";

export function createCrmRenewalMandatesSource(runtime: AdminRuntime): AgentContinuousMandatesSource {
  const base = "/cores/crm/agent/mandates";
  return {
    creationForm: {
      preset: CRM_FOLLOWUP_PRESET,
      title: ["到期客户续租跟进", "Renewal follow-up"],
      purpose: ["核对本人负责客户的关联订单，准备续租跟进建议。创建待办须由本人审批。",
        "Review linked orders for my customers and prepare renewal suggestions. I must approve each new task."],
      boundary: ["只登记跟进草稿的授权范围。请填写已配置的计划或事件。登记成功不代表已接通触发器，创建 CRM 待办仍需逐条审批。",
        "Use a configured schedule or event. Registration permits draft preparation only. It does not connect a trigger or approve CRM tasks."],
      eventCoreIds: CrmRenewalMandateTriggerSchema.options.flatMap(({ shape }) => "coreId" in shape ? shape.coreId.options : []),
    },
    async list({ statusFilter, cursor, signal }) {
      const payload = CrmRenewalMandateQuerySchema.parse({ statusFilter, ...(cursor ? { cursor } : {}) });
      const response = await runtime.request(base + "/query", { method: "post", data: payload, signal });
      const page = CrmRenewalMandatePageSchema.parse(response);
      // This host reads the wakeup journal, but has no live slot reader.
      return { ...page, items: page.items.map(item => ({ ...item, occupancyObserved: false })) };
    },
    async create({ signal, ...command }) {
      const checked = CrmCreateRenewalMandateSchema.safeParse(command);
      if (!checked.success) return { status: "rejected", reason: "invalid_command" };
      const payload = checked.data;
      const response = await runtime.request(base, {
        method: "post",
        data: payload,
        signal,
        retryAuthentication: false,
      });
      return CrmCreateRenewalMandateReceiptSchema.parse(response);
    },
    async reconcileCreation({ operationId, signal }) {
      const response = await runtime.request(base + "/creation/" + encodeURIComponent(operationId), { signal });
      return CrmRenewalMandateCreationLookupSchema.parse(response);
    },
    async transition({ mandateId, expectedRevision, operationId, action, reason, signal }) {
      const payload = CrmRenewalMandateTransitionSchema.parse({ expectedRevision, operationId, action, reason });
      const response = await runtime.request(base + "/" + encodeURIComponent(mandateId) + "/transition", {
        method: "post",
        data: payload,
        signal,
        retryAuthentication: false,
      });
      return CrmRenewalMandateOutcomeSchema.parse(response);
    },
    async reconcileOperation({ mandateId, operationId, signal }) {
      const response = await runtime.request(
        base + "/" + encodeURIComponent(mandateId) + "/operations/" + encodeURIComponent(operationId),
        { signal }
      );
      return CrmRenewalMandateOutcomeSchema.parse(response);
    },
  };
}
