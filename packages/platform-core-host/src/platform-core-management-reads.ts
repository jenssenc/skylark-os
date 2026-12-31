/**
 * 在原身份和租户管理权限锁下读取当前Core授权、成员分配及绑定修订。
 * 只读当前事实，未创建记录明确缺失，访问仍复核当前会话和管理权。
 */
import type { CoreHostSqlClient } from "@rental-os/core-host/postgres";
import type { PlatformCoreTransaction, PlatformCoreUsers, PlatformCoreTermPolicy } from "./ports";
import {
  CoreMemberAccessQuerySchema, CoreScopeBindingQuerySchema, CoreTenantAccessQuerySchema,
  MemberCoreAssignmentSchema, TenantCoreGrantSchema, type CoreScopeReference, type CoreServerRegistration
} from "@rental-os/core-contracts";
import { CoreAccessError, type CoreDeploymentAvailability } from "@rental-os/core-host";
import type { SystemUserRow } from "@rental-os/platform-contracts";
import { PlatformCoreAccess } from "./platform-core-access";
import { PlatformPrincipalAuthority } from "@rental-os/platform-server/principal";
import { hasEffectivePermission } from "@rental-os/platform-server/permission-match";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { previewMemberAssignment } from "./member-assignment-preview";
import { readMemberFirstResult } from "./member-first-result";
import { readMemberHandoff } from "./member-handoff";
import type { PlatformCoreSessionPermissionProjection } from "./platform-core-session";
export { defineMemberFirstResultReader } from "./member-first-result";
export { defineMemberHandoffReader } from "./member-handoff";

function canManage(user: SystemUserRow, platform: boolean): boolean {
  if (platform) return user.isSaasAdmin === true && (user.permissions.includes("*") || user.permissions.includes("system:tenant:manage"));
  return user.isSaasAdmin !== true && (user.isPlatformAdmin === true
    || user.dataScope === "all" && hasEffectivePermission(user.permissions, "system:user:manage"));
}

export function composePlatformCoreManagementReads<Tx extends PlatformCoreTransaction>(input: {
  database: CoreHostSqlClient<Tx>;
  users: PlatformCoreUsers<Tx>;
  term: PlatformCoreTermPolicy<Tx>;
  deployment: CoreDeploymentAvailability;
  deploymentForTransaction?: (transaction: Tx) => CoreDeploymentAvailability;
  registrations?: ReadonlyMap<string, CoreServerRegistration>;
  permissionProjection?: PlatformCoreSessionPermissionProjection<Tx>;
  authorizeContainer?(transaction: Tx, user: SystemUserRow, scope: CoreScopeReference): Promise<void>;
}) {
  const principals = new PlatformPrincipalAuthority<Tx>(input.users, Date.now, input.users.currentIdentity);
  const access = new PlatformCoreAccess<Tx>(input.term, input.deployment, input.deploymentForTransaction);
  const read = <T>(platform: boolean, tenantId: string, memberId: string | undefined,
    work: (transaction: Tx, user: SystemUserRow) => Promise<T>, check?: "preview" | "firstResult" | "handoff") => input.database.$transaction(async transaction => {
      const actor = principals.current();
      if (!platform && tenantId !== actor.tenantId) throw new CoreAccessError("denied", "读取Core管理事实须在当前租户内");
      const allowed = (user: SystemUserRow) => canManage(user, platform) && (check !== "firstResult" && check !== "handoff"
        || getRequestIdentity()?.locationScope?.mode !== "selected"
          && (user.isPlatformAdmin || hasEffectivePermission(user.permissions, "system:tenant:manage")));
      const lease = await principals.lock(transaction, actor, tenantId, memberId, false, Boolean(check));
      if (!allowed(lease.user)) throw new CoreAccessError("denied", "当前主体缺少Core管理读取权限");
      const readerState = (user: SystemUserRow) => JSON.stringify([user.id, user.tenantId, user.dataScope,
        user.organizationId, [...user.permissions].sort()]);
      const originalReader = check === "handoff" ? readerState(lease.user) : undefined;
      const result = await work(transaction, lease.user);
      const current = await lease.revalidate();
      if (!allowed(current) || originalReader !== undefined && readerState(current) !== originalReader)
        throw new CoreAccessError("denied", "Core管理读取时权限已变化");
      return result;
    }, { isolationLevel: "ReadCommitted" });

  return {
    tenantGrant(value: unknown) {
      const query = CoreTenantAccessQuerySchema.parse(value);
      return read(true, query.tenantId, undefined, async transaction => {
        const rows = await transaction.$queryRaw<Array<{ state: string; revision: bigint | number; operationId: string }>>`
          SELECT state, revision, operation_id AS "operationId" FROM platform_tenant_core_grants
          WHERE tenant_id = ${query.tenantId} AND core_id = ${query.coreId}`;
        if (!rows[0]) return { status: "unavailable" as const };
        return { status: "recorded" as const, grant: TenantCoreGrantSchema.parse({ ...rows[0], revision: Number(rows[0].revision),
          tenantId: query.tenantId, coreId: query.coreId }) };
      });
    },
    memberAssignment(value: unknown) {
      const query = CoreMemberAccessQuerySchema.parse(value);
      if ([query.firstResult, query.preview, query.handoff].filter(Boolean).length > 1)
        throw new CoreAccessError("denied", "请分别核对分配差异、首次办理与交接事项");
      const actor = principals.current();
      return read(false, actor.tenantId, query.userId, async (transaction, operator) => {
        const rows = await transaction.$queryRaw<Array<{ state: string; revision: bigint | number; operationId: string }>>`
          SELECT state, revision, operation_id AS "operationId" FROM platform_member_core_assignments
          WHERE tenant_id = ${actor.tenantId} AND core_id = ${query.coreId} AND user_id = ${query.userId}`;
        const assignment = rows[0] && MemberCoreAssignmentSchema.parse({ ...rows[0], revision: Number(rows[0].revision),
          tenantId: actor.tenantId, coreId: query.coreId, userId: query.userId });
        const result = assignment ? { status: "recorded" as const, assignment } : { status: "unavailable" as const };
        if (query.handoff) return { ...result, handoff: await readMemberHandoff({ transaction, access, users: input.users,
          operator, memberId: query.userId, coreId: query.coreId, version: query.handoff.version,
          container: query.handoff.container, registration: input.registrations?.get(query.coreId),
          authorizeContainer: input.authorizeContainer }) };
        if (query.firstResult && assignment?.state === "assigned") {
          if (assignment.revision !== query.firstResult.revision)
            throw new CoreAccessError("revision_conflict", "成员分配已变化，请刷新核对");
          const firstResult = await readMemberFirstResult(transaction, access, input.users, actor, assignment,
            query.firstResult.version, input.registrations?.get(query.coreId), input.permissionProjection);
          return { status: "recorded" as const, assignment, firstResult };
        }
        if (!query.preview) return result;
        const grants = query.preview === "assigned" ? await transaction.$queryRaw<Array<{ state: string; revision: bigint | number; operationId: string }>>`
          SELECT state, revision, operation_id AS "operationId" FROM platform_tenant_core_grants
          WHERE tenant_id = ${actor.tenantId} AND core_id = ${query.coreId} FOR SHARE` : [];
        const grant = grants[0] && TenantCoreGrantSchema.parse({ ...grants[0], revision: Number(grants[0].revision),
          tenantId: actor.tenantId, coreId: query.coreId });
        const deployment = input.deploymentForTransaction?.(transaction) ?? input.deployment;
        return { ...result, preview: await previewMemberAssignment(transaction, input.users, deployment, operator,
          query.userId, query.coreId, query.preview, assignment, grant) };
      }, query.handoff ? "handoff" : query.firstResult ? "firstResult" : query.preview ? "preview" : undefined);
    },
    binding(value: unknown) {
      const query = CoreScopeBindingQuerySchema.parse(value);
      const actor = principals.current();
      return read(false, actor.tenantId, undefined, async transaction => {
        const binding = await access.binding(transaction, { ...query, tenantId: actor.tenantId });
        return binding ? { status: "recorded" as const, binding } : { status: "unavailable" as const };
      });
    }
  };
}
