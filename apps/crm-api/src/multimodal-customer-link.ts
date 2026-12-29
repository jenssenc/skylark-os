/** 合并已有协作与 MM 企业客户映射。仅关联不登记事件或动作，不替代两端的对象授权。 */
import { ForbiddenException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { isCoreVersionSupported, type CoreManifest } from "@rental-os/core-contracts";
import { registerCoreCollaborations, type CollaborationDefinition, type CollaborationObjectParticipant } from "@rental-os/core-contracts/collaboration";
import { CoreAccessError } from "@rental-os/core-host";
import type { PlatformCoreAccess, PlatformCoreTransaction } from "@rental-os/platform-core-host";
import type { AutomationCoreParticipants, AutomationIdentityTransaction } from "@rental-os/platform-server/automation";
import type { CollaborationCoreParticipants, CollaborationMemberProjection } from "@rental-os/platform-server/collaboration";
import { hasEffectivePermission } from "@rental-os/platform-server/permission-match";

export function withMultimodalCustomerLink<Tx extends PlatformCoreTransaction & AutomationIdentityTransaction>(input: {
  manifests: readonly CoreManifest[]; automation: AutomationCoreParticipants<Tx>; access: PlatformCoreAccess<Tx>;
  crm: CollaborationObjectParticipant<Tx>; customer: CollaborationObjectParticipant<Tx>;
  projection: CollaborationMemberProjection; original?: CollaborationCoreParticipants<Tx>;
}): CollaborationCoreParticipants<Tx> {
  const { original, customer, projection, crm, manifests, access } = input;
  if (projection.coreId !== "multimodal" || projection.containerType !== "enterprise" || projection.objectType !== "party"
    || !isDeepStrictEqual(projection.fields, ["legalName", "entityKind"]) || customer.coreId !== projection.coreId
    || customer.objectType !== projection.objectType || customer.implementationVersion !== projection.implementationVersion
    || crm.coreId !== "crm" || crm.objectType !== "customer") throw new Error("所选 Core 未提供同版企业客户映射参加者");
  const definition: CollaborationDefinition = { id: "multimodal.customer-link", version: 1, title: "物流企业客户关联",
    mode: "mapping_only", steps: [], source: { ...projection, fields: [...projection.fields] },
    target: { coreId: crm.coreId, implementationVersion: crm.implementationVersion, objectType: crm.objectType,
      lookup: "customers", fields: ["name", "kind"] } };
  const registry = registerCoreCollaborations({ manifests, events: input.automation.events, actions: input.automation.actions,
    definitions: [...original?.registry.entries ?? [], definition] });
  const objects = [...original?.objects ?? []];
  // 三 Core 复用原服务跟进所持的同一 CRM 参加者，不接受同名不同实例。
  if (!objects.includes(crm)) objects.push(crm);
  objects.push(customer);
  const required = ["crm:customer:read", "crm:customer-field-name:read", "multimodal:enterprise:read", "multimodal:parties:read"];
  return { registry, objects, async assertDefinition(tx, user, selected, purpose) {
    if (selected.id !== definition.id && original) return original.assertDefinition(tx, user, selected, purpose);
    const denied = () => new ForbiddenException("当前成员不可使用物流企业客户关联");
    if (purpose !== "business" || !isDeepStrictEqual(selected, definition) || !user.isActive || user.mustChangePassword
      || user.isSaasAdmin || !["own", "all"].includes(user.dataScope) || user.locationScope?.mode === "selected"
      || required.some(permission => !hasEffectivePermission(user.permissions, permission))) throw denied();
    try {
      for (const coreId of ["crm", "multimodal"]) {
        const manifest = manifests.find(item => item.id === coreId);
        await access.requireMember(tx, user, coreId);
        await access.requireBusinessAdmission(tx, coreId);
        const binding = await access.binding(tx, { tenantId: user.tenantId, coreId });
        if (!binding || binding.container || !manifest || !isCoreVersionSupported(binding.dataVersion, manifest.data.readable)) throw denied();
      }
    } catch (error) {
      if (error instanceof CoreAccessError) throw denied();
      throw error;
    }
  } };
}
