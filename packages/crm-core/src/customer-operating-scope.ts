/** 已核明为单一经营主体的存量 CRM 绑定。此适配只缩小可匹配的来源，不授予任何一侧的成员或对象权限。
 * 多家企业、仍有历史歧义的绑定不参与。不得用登录人的某个岗位推断存量客户归属。 */
import { ForbiddenException } from "@nestjs/common";
import { z } from "zod";
import type { CoreBinding } from "@rental-os/core-contracts";
import type { CollaborationObjectParticipant } from "@rental-os/core-contracts/collaboration";
import { CRM_CORE_ID } from "./contracts";

const id = z.string().min(1).max(191).regex(/^[^\s\u0000-\u001f\u007f]+$/u);
const bindingSchema = z.object({ tenantId: id, bindingId: id, revision: z.number().int().positive().safe(),
  scope: z.literal("single_operator"), rentalWorkspaceIds: z.array(id).max(500).default([]),
  multimodalEnterpriseId: id.optional()
}).strict();
type Binding = z.infer<typeof bindingSchema>;
type Review = Parameters<NonNullable<CollaborationObjectParticipant<unknown>["requireMapping"]>>[1];
export interface CrmOperatingScope {
  requireCustomerRelation(binding: CoreBinding, request: Review): void;
}
const unavailable = () => new ForbiddenException("无法核定经营归属、双方主体类型或当前版本，请核对原档案");

export function createCrmOperatingScope(configuration: unknown): CrmOperatingScope {
  const byTenant = new Map<string, Binding>();
  // 一份声明只覆盖一个固定绑定。配置无效不能妨碍普通客户工作或既有订单协作。
  try {
    const data = typeof configuration === "string" ? JSON.parse(configuration) : configuration;
    const declared = z.array(bindingSchema).max(10000).parse(data ?? []);
    for (const entry of declared) {
      if (byTenant.has(entry.tenantId) || new Set(entry.rentalWorkspaceIds).size !== entry.rentalWorkspaceIds.length) throw unavailable();
      byTenant.set(entry.tenantId, entry);
    }
  } catch { byTenant.clear(); }
  return { requireCustomerRelation(binding, { actor, source, target, definition, intent, purpose }) {
    const record = byTenant.get(actor.tenantId), origin = source.reference, customer = target.reference;
    if (!record || binding.container || binding.coreId !== CRM_CORE_ID || binding.tenantId !== actor.tenantId
      || record.bindingId !== binding.bindingId || record.revision !== binding.revision || actor.audience !== "operator"
      || customer.tenantId !== actor.tenantId || origin.tenantId !== actor.tenantId || customer.container
      || customer.coreId !== CRM_CORE_ID || customer.objectType !== "customer" || definition.mode !== "mapping_only"
      || definition.version !== 1 || purpose === "original_receipt" && intent !== "read") throw unavailable();
    const rental = origin.coreId === "rental" && definition.id === "rental.customer-relation" && origin.objectType === "customer-profile"
      && origin.container?.type === "rental-workspace" && record.rentalWorkspaceIds.includes(origin.container.id);
    const freight = origin.coreId === "multimodal" && definition.id === "multimodal.customer-link" && origin.objectType === "party"
      && origin.container?.type === "enterprise" && !!record.multimodalEnterpriseId && origin.container.id === record.multimodalEnterpriseId;
    if (!rental && !freight) throw unavailable();
    // 纯收据与历史定位没有字段，不扩大投影。候选、修正、启用在两端原锁内重新检查。
    if (intent === "read" && !Object.keys(source.fields).length && !Object.keys(target.fields).length) return;
    const kind = rental ? source.fields.kind : source.fields.entityKind === "individual" ? "person" : source.fields.entityKind;
    if ((kind !== "person" && kind !== "organization") || kind !== target.fields.kind) throw unavailable();
  } };
}
