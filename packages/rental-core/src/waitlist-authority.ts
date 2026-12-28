/** 只从原签名会话或当前员工 ALS 建立候补范围。员工授权、客户关系、地点和委托必须同时成立。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma, PrismaClient } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import type { ClientRequestContext } from "./client-context";
import type { CustomerOperationsService } from "./postgres-customer-governance";
import type { ClientAuthService } from "./postgres-client-auth";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { WAITLIST_NOTIFY, WAITLIST_VIEW, type WaitlistDelegated, type WaitlistDemand } from "./waitlist";
import { waitItems, waitLocations } from "./waitlist-validation";
import { canManageWorkspaceWideNotifications } from "./workbench";

export type WaitTx = Prisma.TransactionClient;
export interface WaitScope { tenantId: string; workspaceId: string }
export interface WaitActor extends WaitScope {
  actorId: string; client?: ClientRequestContext; locations?: readonly string[]; permission: string;
}
export function waitActor(client?: ClientRequestContext, permission = WAITLIST_VIEW): WaitActor {
  const current = getRequestIdentity();
  if (!hasRentalBusinessTenantFence() || !current?.tenantId || !current.workspaceId || !current.userId || current.isSaasAdmin)
    throw new ForbiddenException("候补需要当前受权的经营空间");
  const scope = { tenantId: current.tenantId, workspaceId: current.workspaceId, actorId: current.userId, permission };
  if (client) {
    if (current.audience !== "client" || client.customerType !== "personal" || client.tenantId !== scope.tenantId
      || client.workspaceId !== scope.workspaceId || client.customerId !== scope.actorId) throw new ForbiddenException("仅本人可办理个人候补");
    return { ...scope, client };
  }
  const permissions = current.permissions ?? [];
  if (!["operator", "staff"].includes(current.audience ?? "") || !current.dataScope || !current.locationScope
    || (current.dataScope === "organization" && current.locationScope.mode !== "selected")
    || ![WAITLIST_VIEW, permission, "rental-os:member:view", ...(permission === WAITLIST_NOTIFY ? ["system:integration:manage"] : [])]
      .every(code => permissions.includes(code) || permissions.includes("*")))
    throw new ForbiddenException("缺少候补操作或客户资料权限");
  const locations = getRequestLocationIds();
  if (current.locationScope.mode === "selected" && !locations?.length) throw new ForbiddenException("没有授权地点");
  if (permission === WAITLIST_NOTIFY && !canManageWorkspaceWideNotifications(current.dataScope, locations))
    throw new ForbiddenException("批量提醒需要原通知管理范围");
  return { ...scope, locations: locations?.slice() };
}
export function assertPlaces(actor: WaitActor, ids: string[]) {
  if (actor.locations && ids.some(id => !actor.locations!.includes(id))) throw new ForbiddenException("候补涉及未授权地点");
}
/** 作业已持工作区锁，不可反向等待员工请求持有的身份锁。竞争时整笔派发准备回滚，
 * 仍由原任务重核；这里只冻结撤权事实，角色和范围仍由原空间读取器解释。 */
export async function lockWaitApprover(tx: WaitTx, { tenantId, workspaceId }: WaitScope, userId: string) {
  const members = await tx.$queryRaw<Array<{ base: string | null; member: string | null }>>(sql`
    SELECT u."roleId" AS base,m."roleId" AS member FROM "User" u JOIN workspace_members m
      ON m."userId"=u.id AND m."tenantId"=u."tenantId"
    WHERE u."tenantId"=${tenantId} AND u.id=${userId} AND m."workspaceId"=${workspaceId} AND m."isActive"
    FOR SHARE OF u,m NOWAIT`);
  if (members.length !== 1) throw new ForbiddenException("候补批次确认人已失去原经营空间资格");
  const linked = await tx.$queryRaw<Array<{ roleId: string }>>(sql`SELECT "roleId" FROM "UserRole"
    WHERE "userId"=${userId} ORDER BY "roleId" FOR SHARE NOWAIT`);
  const ids = [...new Set([members[0].base, members[0].member, ...linked.map(r => r.roleId)].filter(Boolean))];
  if (!ids.length) return;
  const roles = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB))`;
  const locked = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM "Role" WHERE "tenantId"=${tenantId}
    AND id IN (${roles}) ORDER BY id FOR SHARE NOWAIT`);
  if (locked.length !== ids.length) throw new ForbiddenException("候补批次确认人角色不可用");
  await tx.$queryRaw(sql`SELECT p.id FROM "RolePermission" rp JOIN "Permission" p ON p.id=rp."permissionId"
    WHERE rp."roleId" IN (${roles}) ORDER BY rp."roleId",p.id FOR SHARE OF rp,p NOWAIT`);
}
export async function waitCustomer(tx: WaitTx, { tenantId, workspaceId }: WaitScope, customerId: string) {
  const [customer] = await tx.$queryRaw<{ phone: string }[]>(sql`SELECT a."loginPhone" AS phone FROM customer_profiles c
    JOIN customer_accounts a ON a."tenantId"=c."tenantId" AND a."customerId"=c.id
    JOIN customer_memberships m ON m."tenantId"=c."tenantId" AND m."customerId"=c.id
    JOIN client_channel_workspaces w ON w."tenantId"=c."tenantId" AND w."workspaceId"=${workspaceId}
    WHERE c."tenantId"=${tenantId} AND c.id=${customerId} AND c."customerType"='personal' AND c.status='active'
    AND c."mergedIntoCustomerId" IS NULL AND m.status='active' AND a.status='active' AND w.enabled=TRUE FOR SHARE OF c,a,m,w`);
  if (!customer) throw new ForbiddenException("客户、会员或本人渠道当前不可用");
  return customer;
}
export class WaitAuthority {
  constructor(readonly db: Pick<PrismaClient, "$transaction">, private readonly auth: ClientAuthService,
    private readonly customers: CustomerOperationsService, readonly entitlement: RentalIndustryEntitlement<WaitTx>,
    private readonly secrets: { fingerprint(value: string): string }) {}

  contactKey(scope: WaitScope, customerId: string, phone: string) {
    return this.secrets.fingerprint(JSON.stringify([scope.tenantId, scope.workspaceId, customerId, "waitlist.sms", phone.trim()]));
  }

  async enter(tx: WaitTx, actor: WaitActor, originalReceipt = false) {
    const { tenantId } = actor;
    // 客户原签名锁必须在 Tenant 共享锁之前。锁在同一个业务事务内持有到最终复验。
    const lease = actor.client && await this.auth.lockCurrentSession(tx, actor.client);
    const check = async () => {
      await lockRentalBusinessTenant(tx, tenantId);
      // 仅回读已提交原号时不重新要求行业选装；仍保留身份、客户、空间、对象和 Core 现行门禁。
      if (!originalReceipt) await this.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.waitlist);
      const current = waitActor(actor.client, actor.permission);
      if (current.actorId !== actor.actorId || current.workspaceId !== actor.workspaceId || current.tenantId !== tenantId
        || JSON.stringify(current.locations) !== JSON.stringify(actor.locations)) throw new ForbiddenException("候补权限已变化");
      if (lease && (await lease.revalidate()).membershipStatus !== "active" && !originalReceipt) throw new ForbiddenException("当前会员不可办理候补");
    };
    await check(); return check;
  }
  run<T>(actor: WaitActor, work: (tx: WaitTx) => Promise<T>, isolationLevel: "ReadCommitted" | "RepeatableRead" = "ReadCommitted") {
    return this.db.$transaction(async tx => {
      const check = await this.enter(tx, actor);
      const result = await work(tx); await check(); return result;
    }, { isolationLevel, timeout: 15000 });
  }
  customerScope(actor: WaitActor) {
    return actor.client ? sql`SELECT ${actor.actorId}::text` : this.customers.waitlistCustomerScope(actor.tenantId, actor.workspaceId);
  }
  async visible(tx: WaitTx, actor: WaitActor, customerId: string, ids: string[]) {
    assertPlaces(actor, ids);
    if (actor.client) {
      if (actor.actorId !== customerId) throw new NotFoundException("候补不存在");
    } else await this.customers.assertWaitlistCustomerAccess(tx, actor.tenantId, actor.workspaceId, customerId);
  }
  async delegate(tx: WaitTx, actor: WaitActor, customerId: string, ids: string[], grant?: WaitlistDelegated) {
    await this.visible(tx, actor, customerId, ids);
    if (actor.client) return;
    if (!grant || grant.customerId !== customerId || ids.length !== 1) throw new ForbiddenException("代办限本人委托的单个地点");
    const rows = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_waitlist_delegations
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${grant.delegationId}
      AND "customerId"=${customerId} AND "employeeId"=${actor.actorId} AND "locationId"=${ids[0]}
      AND "revokedAt" IS NULL AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`);
    if (!rows.length) throw new ForbiddenException("原候补委托不存在、已撤销或已到期");
  }
  async demand(tx: WaitTx, actor: WaitActor, customerId: string, d: WaitlistDemand, grant?: WaitlistDelegated) {
    const places = waitLocations(d), items = waitItems(d);
    await this.delegate(tx, actor, customerId, places, grant);
    const { tenantId, workspaceId } = actor;
    const contact = await waitCustomer(tx, actor, customerId);
    if (await tx.rentalFulfillmentLocation.count({ where: { tenantId, workspaceId, id: { in: places }, status: "enabled" } }) !== places.length
      || await tx.rentalItemGroup.count({ where: { tenantId, workspaceId, id: { in: items }, status: "enabled" } }) !== items.length
      || (d.deliveryAddressId && !await tx.customerDeliveryAddress.findFirst({ where: { tenantId, customerId, id: d.deliveryAddressId, status: "active" }, select: { id: true } })))
      throw new ConflictException("候补地点、商品或地址不可用，请重新选择");
    return contact;
  }
}
