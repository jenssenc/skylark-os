/** 企业客户目录的最小协作投影。只参加原事务的读取和关联复核，映射由公共服务保存。 */
import { ForbiddenException } from "@nestjs/common";
import { CollaborationReferenceSchema, type CollaborationObjectParticipant } from "@rental-os/core-contracts/collaboration";
import type { PlatformCoreTransaction } from "@rental-os/platform-core-host";
import { Id, MULTIMODAL_CORE_ID, MULTIMODAL_CORE_VERSION, MultimodalError } from "./contracts";
import type { MultimodalService } from "./service";
import { customerTransportSummaryIn, transportSummaryFields } from "./customer-transport-summary";
import { createPostgresMultimodalRepository, lockMultimodalTenant, type createPostgresMultimodalExecution } from "./postgres";

export const MULTIMODAL_CUSTOMER_PROJECTION_V1 = Object.freeze({ coreId: MULTIMODAL_CORE_ID,
  implementationVersion: MULTIMODAL_CORE_VERSION, objectType: "party", containerType: "enterprise",
  fields: Object.freeze(["legalName", "entityKind"]) });

export function createMultimodalCustomerParticipants<Tx extends PlatformCoreTransaction>(service: MultimodalService,
  authorize: Parameters<typeof createPostgresMultimodalExecution<Tx>>[1]["authorize"],
  requireOriginalMember?: (tx: Tx, tenantId: string, userId: string) => Promise<void>) {
  const denied = () => new ForbiddenException("当前企业客户或协作字段不可用");
  const projection = MULTIMODAL_CUSTOMER_PROJECTION_V1;
  const participant = (orderId?: string): CollaborationObjectParticipant<Tx> => ({ ...projection, async withObject(tx, input, work) {
    const { actor, intent, purpose, fields, reference } = structuredClone(input);
    const original = purpose === "original_receipt";
    if (!CollaborationReferenceSchema.safeParse(reference).success || reference.tenantId !== actor.tenantId
      || actor.audience !== "operator" || reference.coreId !== projection.coreId || reference.objectType !== projection.objectType
      || reference.container?.type !== projection.containerType || !Id.safeParse(reference.container.id).success
      || !Id.safeParse(reference.objectId).success || (intent !== "read" && intent !== "link")
      || (original ? intent !== "read" || fields.length > 0 : purpose !== "business")
      || new Set(fields).size !== fields.length) throw denied();
    if (orderId) {
      if (original || intent !== "read" || fields.length !== transportSummaryFields.length
        || transportSummaryFields.some(field => !fields.includes(field))) throw denied();
    } else if (fields.some(field => !projection.fields.includes(field))) throw denied();
    const enterpriseId = reference.container.id;
    const principal = { tenantId: actor.tenantId, subjectId: actor.userId, audience: "operator" as const };
    try {
      const access = await authorize(tx, { principal, permission: intent === "link" ? "parties:manage" : "parties:read",
        purpose, write: false, startsNewBusiness: intent === "link" });
      if (access.tenantId !== actor.tenantId || access.userId !== actor.userId) throw denied();
      // 停新可保留本人原收据，但必须仍有分配。普通业务准入和原收据读取不能互相替代。
      if (original) {
        if (!requireOriginalMember) throw denied();
        await requireOriginalMember(tx, access.tenantId, access.userId);
      }
      await lockMultimodalTenant(tx, access.tenantId, false);
      const store = createPostgresMultimodalRepository(tx, access.tenantId, false);
      const read = () => service.directory.collaborationCustomerIn(store, access, enterpriseId, reference.objectId, intent, original);
      const customer = await read();
      if (intent === "link" && customer.revision !== reference.revision) throw denied();
      const result = await work({ reference: { ...reference, revision: customer.revision },
        fields: orderId ? await customerTransportSummaryIn(service, { principal, access, store }, enterpriseId, reference.objectId, customer.entityKind, orderId)
          : Object.fromEntries(fields.map(field => [field, field === "legalName" ? customer.legalName : customer.entityKind])) });
      const current = await read();
      if (current.revision !== customer.revision || current.legalName !== customer.legalName || current.entityKind !== customer.entityKind) throw denied();
      await access.revalidate();
      if (original) await requireOriginalMember!(tx, access.tenantId, access.userId);
      return result;
    } catch (error) {
      if (error instanceof MultimodalError && (error.code === "denied" || error.code === "not_found")) throw denied();
      throw error;
    }
  } });
  // 只读合同参加者仅供当前成员点查，不能替代协作管理目录中的企业客户参加者。
  return { customerObject: participant(), customerTransportForOrder(orderId: string) {
    if (!Id.safeParse(orderId).success) throw denied();
    return { projection: { ...projection, fields: transportSummaryFields }, memberObject: participant(orderId) };
  } };
}
