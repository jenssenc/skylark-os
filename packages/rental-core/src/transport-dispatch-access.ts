/** 调度权与原订单、调拨权独立。人员排班也须当前成员与全部原地点获权，派单不授予额外订单范围。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { getRequestDataScope, getRequestLocationIds, getRequestUserId } from "@rental-os/platform-server/request-identity";
import { isDeepStrictEqual } from "node:util";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { resolveUserBusinessLocationScope } from "./business-location-scope";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import type { RentalApplication } from "./application";
import { DISPATCH_EXECUTE, DISPATCH_MANAGE, DISPATCH_RESOURCE, DISPATCH_VIEW, type DispatchPlan } from "./transport-dispatch";

export type DispatchTx = Prisma.TransactionClient;
export type DispatchServices = Pick<RentalApplication, "database" | "authSource" | "foundation"> & {
  entitlement: RentalIndustryEntitlement<DispatchTx>;
  fileAccess: Pick<RentalApplication["integrations"]["fileAccess"], "assertRead">;
};
const inactive = () => new ForbiddenException("当前身份、经营空间或调度权限不可用");
export function dispatchActor(permission: string) {
  const identity = structuredClone(getRentalHumanRequestIdentity()), locations = structuredClone(getRequestLocationIds());
  const allowed = (code: string) => !!identity?.permissions?.some(value => value === "*" || value === code);
  if (!hasRentalBusinessTenantFence() || !identity?.tenantId || !identity.workspaceId || !identity.userId || identity.isSaasAdmin
    || !["operator", "staff"].includes(identity.audience ?? "") || !identity.dataScope || !identity.locationScope
    || identity.dataScope === "organization" && identity.locationScope.mode !== "selected"
    || identity.locationScope.mode === "selected" && !locations?.length || !allowed(DISPATCH_VIEW) || !allowed(permission)) throw inactive();
  const { tenantId, workspaceId, userId, audience } = identity;
  const own = identity.dataScope === "own";
  const orderWhere = requestRentalOrderVisibilityWhere({ getRequestDataScope, getRequestLocationIds, getRequestUserId });
  const site = (id: string) => {
    if (!id || locations && !locations.includes(id)) throw new ForbiddenException("路线涉及未获权地点");
  };
  const route = (plan: DispatchPlan, createdBy: string) => {
    site(plan.locationId);
    const manager = allowed(DISPATCH_MANAGE) && (!own || createdBy === userId);
    const assigned = allowed(DISPATCH_EXECUTE) && plan.driverId === userId;
    if (!allowed("rental-os:order:view") || !(manager || assigned))
      throw new NotFoundException("当前范围未找到路线");
  };
  const current = () => {
    if (!isDeepStrictEqual(identity, getRentalHumanRequestIdentity()) || !isDeepStrictEqual(locations, getRequestLocationIds())) throw inactive();
  };
  return { tenantId, workspaceId, userId, audience, own, locations, orderWhere, site, route, allowed, current };
}
export type DispatchActor = ReturnType<typeof dispatchActor>;

export async function enterDispatch(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, original: boolean) {
  actor.current();
  await lockRentalBusinessTenant(tx, actor.tenantId);
  if (!original) await services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.dispatch);
  const workspace = await tx.businessWorkspace.findFirst({ where: { tenantId: actor.tenantId, id: actor.workspaceId,
    status: "ACTIVE" }, select: { id: true } });
  if (!workspace) throw inactive();
  actor.current();
}

export async function checkDriver(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, userId: string,
  sites: Iterable<string>, orderIds: string[]) {
  const { tenantId, workspaceId } = actor;
  const principal = await services.authSource.resolveTrustedWorkspacePrincipal({ tenantId, workspaceId, userId }, tx);
  const user = principal?.user;
  if (!principal?.workspaceValid || principal.workspaceId !== workspaceId || !user?.isActive || user.tenantId !== tenantId
    || user.isSaasAdmin || user.mustChangePassword || !user.locationScope || !user.dataScope || user.id !== userId
    || ![DISPATCH_VIEW, DISPATCH_EXECUTE, "rental-os:order:view"].every(code => user.permissions.includes(code) || user.permissions.includes("*")))
    throw new ForbiddenException("接单人缺少有效成员、调度执行或原订单权限");
  const scope = await resolveUserBusinessLocationScope(user, workspaceId, user.locationScope, tx);
  if (scope.mode === "selected" && [...sites].some(id => !scope.locationIds.includes(id)))
    throw new ForbiddenException("接单人的授权地点未覆盖整条路线");
  if (orderIds.length && user.dataScope === "own") {
    const visibility = requestRentalOrderVisibilityWhere({ getRequestDataScope: () => "own", getRequestUserId: () => userId,
      getRequestLocationIds: () => scope.mode === "selected" ? scope.locationIds : undefined });
    const count = await tx.rentalOrder.count({ where: { tenantId, workspaceId, id: { in: orderIds }, AND: [visibility] } });
    if (count !== new Set(orderIds).size) throw new ForbiddenException("接单人的本人范围未覆盖原订单");
  }
}

export function resourceAuthority(actor: DispatchActor) {
  if (actor.own || !actor.allowed(DISPATCH_RESOURCE) && !actor.allowed(DISPATCH_MANAGE)) throw inactive();
}
