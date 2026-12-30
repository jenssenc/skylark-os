/** 各入口只定位同一原事项及原修订。页面注册、当前权限和业务读取分别继续核定。 */
import type { CorePageLocation } from "@rental-os/core-contracts";
import { CRM_CORE_ID, CrmIdSchema, CrmRevisionSchema, CrmMatterScopeSchema, type CrmMatterScope } from "@rental-os/crm-core/contracts";

export function crmPromiseInboxLocation(objectType: CrmMatterScope["objectType"]): CorePageLocation {
  const kind = CrmMatterScopeSchema.shape.objectType.parse(objectType);
  return { coreId: CRM_CORE_ID, pageId: kind === "customer" ? "customer-promises" : "lead-promises" };
}

export function crmMatterLocation(scope: CrmMatterScope, matterId: string, revision: number): CorePageLocation {
  const current = CrmMatterScopeSchema.parse(scope), id = CrmIdSchema.parse(matterId), version = CrmRevisionSchema.parse(revision);
  return { coreId: CRM_CORE_ID, pageId: current.objectType === "customer" ? "customer-matter" : "lead-matter",
    params: { [current.objectType === "customer" ? "customerId" : "leadId"]: current.objectId,
      matterId: id, revision: String(version) } };
}
