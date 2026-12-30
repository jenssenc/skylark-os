/** 服务身份管理沿原人类会话围栏；运行时只传显式 ServicePrincipal，负责人不作为当前用户。 */
import { ForbiddenException } from "@nestjs/common";
import type { SystemUserRow } from "@rental-os/platform-contracts";
import { SERVICE_IDENTITIES_PERMISSION } from "@rental-os/platform-contracts/service-identities";
import type { ServicePrincipal, ServiceOperationTarget } from "@rental-os/core-contracts/service-identities";
import type { PlatformAuthTransaction } from "../platform/platform-auth-data-store";
import { lockOperatorRoles } from "../platform/platform-operator-roles";
import type { PlatformPrincipalAuthority } from "../platform/platform-principal.authority";
import { hasEffectivePermission } from "../../permission-match";
import type { ServiceIdentityTransaction } from "./store";

/** 只锁定原负责人身份事实，不切换当前请求主体、不创建会话。调用方仍须复读本人及业务对象权限。
 * 与服务授予、投递和原结果核对共用原事务，不能按普通页面读取降为共享锁。 */
export async function lockServiceOwnerFacts(tx: ServiceIdentityTransaction, { tenantId, userId }: { tenantId: string; userId: string }) {
  if (!tx || "$transaction" in tx || typeof tx.$queryRaw !== "function" || typeof tx.$executeRaw !== "function")
    throw new ForbiddenException("服务读取必须在原事务内");
  const tenants = await tx.$queryRaw<Array<{ status: string }>>
    `SELECT "status"::text AS status FROM "Tenant" WHERE "id" = ${tenantId} FOR UPDATE`;
  const users = await tx.$queryRaw<Array<{ roleId: string | null }>>
    `SELECT "roleId" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" = ${userId} FOR UPDATE`;
  if (tenants.length !== 1 || tenants[0].status.toLowerCase() !== "active" || users.length !== 1)
    throw new ForbiddenException("服务负责人当前租户或账号不可用");
  if (!await lockOperatorRoles(tx, tenantId, userId, users[0].roleId))
    throw new ForbiddenException("服务负责人角色或权限已变化");
}

export interface ServiceIdentityManagement<Tx extends ServiceIdentityTransaction> {
  withCurrent<T>(transaction: Tx, work: (user: SystemUserRow) => Promise<T>): Promise<T>;
}
export function assertIntegrationManagementUser(user: SystemUserRow): void {
  if (user.isSaasAdmin || !user.isActive || user.mustChangePassword || user.dataScope !== "all"
    || !hasEffectivePermission(user.permissions, SERVICE_IDENTITIES_PERMISSION))
    throw new ForbiddenException("需要本租户当前完整集成管理权限");
}
export class PlatformServiceIdentityManagement<Tx extends ServiceIdentityTransaction & PlatformAuthTransaction>
implements ServiceIdentityManagement<Tx> {
  constructor(private readonly principals: PlatformPrincipalAuthority<Tx>) {}
  async withCurrent<T>(tx: Tx, work: (user: SystemUserRow) => Promise<T>): Promise<T> {
    const principal = this.principals.current(), lease = await this.principals.lock(tx, principal, principal.tenantId);
    assertIntegrationManagementUser(lease.user);
    const result = await work(lease.user);
    assertIntegrationManagementUser(await lease.revalidate());
    return result;
  }
}

/** 配额与能力沿当前经营/订阅权威；服务身份不占用人类席位，缺参加者保持 unavailable。 */
export interface ServiceIdentityEntitlements<Tx extends ServiceIdentityTransaction> {
  /** 原身份行已写入同一Tx后核实并占用/释放；拒绝使身份与凭据整体回滚。 */
  synchronize(transaction: Tx, input: { tenantId: string; serviceId: string; active: boolean }): Promise<void>;
  assertUse(transaction: Tx, principal: ServicePrincipal, target: ServiceOperationTarget): Promise<void>;
}
