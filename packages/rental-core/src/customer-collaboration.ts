/** 会员主档只供关系核对。沿原租户会员权限和当前经营空间的对象范围读取，绝不投影账号、电话、联系人或订单。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { CollaborationReferenceSchema, type CollaborationObjectParticipant } from "@rental-os/core-contracts/collaboration";
import type { AutomationActor, AutomationObservationPurpose } from "@rental-os/core-contracts/automation";
import type { SystemUserRow } from "@rental-os/platform-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { resolveUserBusinessLocationScope } from "./business-location-scope";
import { assertRentalCustomerVisible } from "./customer-visibility";
import { RENTAL_CORE_ID, RENTAL_CORE_VERSION, RENTAL_WORKSPACE_CONTAINER_TYPE } from "./core-identity";
import { rentalCorePermissionCodes } from "./permissions";

type Tx = Prisma.TransactionClient;
type Authorize = <R>(tx: Tx, actor: AutomationActor, workspaceId: string, purpose: AutomationObservationPurpose,
  work: (tenant: SystemUserRow, workspace: SystemUserRow) => Promise<R>) => Promise<R>;
const denied = () => new ForbiddenException("当前空间无法核实客户或所选主档版本");

export const RENTAL_CUSTOMER_PROJECTION_V1 = Object.freeze({ coreId: RENTAL_CORE_ID,
  implementationVersion: RENTAL_CORE_VERSION, objectType: "customer-profile", containerType: RENTAL_WORKSPACE_CONTAINER_TYPE,
  fields: Object.freeze(["name", "kind"]) });

export function createRentalCustomerObject(authorize: Authorize): CollaborationObjectParticipant<Tx> {
  const projection = RENTAL_CUSTOMER_PROJECTION_V1;
  return { ...projection, async withObject(tx, input, work) {
    const { actor, purpose, intent, fields, reference } = structuredClone(input);
    const workspaceId = reference.container?.id, original = purpose === "original_receipt";
    const identity = getRequestIdentity();
    if (!workspaceId || !CollaborationReferenceSchema.safeParse(reference).success || reference.tenantId !== actor.tenantId
      || reference.coreId !== projection.coreId || reference.objectType !== projection.objectType || reference.container?.type !== projection.containerType
      || identity?.audience !== "operator" || identity.tenantId !== actor.tenantId || identity.userId !== actor.userId
      || (identity.accessSession?.workspaceId ?? identity.workspaceId) !== workspaceId || actor.audience !== "operator"
      || (intent !== "read" && intent !== "link") || (original ? intent !== "read" || fields.length > 0 : purpose !== "business")
      || fields.length !== new Set(fields).size || fields.some(field => !projection.fields.includes(field))) throw denied();
    try {
      return await authorize(tx, actor, workspaceId, purpose, async (tenantUser, workspaceUser) => {
        const permissions = rentalCorePermissionCodes({ tenantUser, workspaceUser, workspaceId, audience: "operator" });
        const permitted = (resource: "member" | "corporate") => permissions.includes(RENTAL_CORE_ID + ":" + resource + ":manage")
          || intent === "read" && permissions.includes(RENTAL_CORE_ID + ":" + resource + ":view");
        if (!permitted("member") && !permitted("corporate")) throw denied();
        const tenantId = actor.tenantId, id = reference.objectId;
        const checkScope = async () => {
          const scope = workspaceUser.dataScope;
          if (!["all", "organization", "store", "own"].includes(scope)) throw denied();
          const locations = await resolveUserBusinessLocationScope(workspaceUser, workspaceId,
            workspaceUser.locationScope ?? { mode: "selected", locationIds: [] }, tx);
          if (scope !== "all" || locations.mode !== "all") {
            if (locations.mode !== "all" && !locations.locationIds.length) throw denied();
            await assertRentalCustomerVisible(tx, tenantId, workspaceId, id, scope, actor.userId,
              locations.mode === "all" ? undefined : locations.locationIds);
          }
        };
        await checkScope();
        const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM customer_profiles
          WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
        if (locked.length !== 1) throw denied();
        const customer = await tx.customerProfile.findFirst({ where: { tenantId, id },
          select: { status: true, mergedIntoCustomerId: true, customerType: true, name: true, corporateName: true, ordinaryRevision: true,
            membership: { select: { status: true } } } });
        if (!customer || !original && (customer.status !== "active" || customer.membership?.status !== "active" || customer.mergedIntoCustomerId
          || await tx.customerMergeMapping.findFirst({ where: { tenantId, sourceCustomerId: id }, select: { id: true } }))) throw denied();
        const kind = customer.customerType === "personal" ? "person" : customer.customerType === "corporate" ? "organization" : null;
        if (!kind || !permitted(kind === "organization" ? "corporate" : "member")) throw denied();
        const name = (kind === "organization" ? customer.corporateName : customer.name)?.trim();
        if (!name || !Number.isSafeInteger(customer.ordinaryRevision) || customer.ordinaryRevision < 1) throw denied();
        // 普通画像修订与企业名称并非同一写入口，必须一起核实；引用不能替代原业务写入 CAS。
        const revision = requestFingerprint({ id, tenantId, workspaceId, revision: customer.ordinaryRevision, kind, name });
        if (intent === "link" && reference.revision !== revision) throw denied();
        const result = await work({ reference: { ...reference, revision },
          fields: Object.fromEntries(fields.map(field => [field, field === "name" ? name : kind])) });
        await checkScope();
        return result;
      });
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ForbiddenException) throw denied();
      throw error;
    }
  } };
}
