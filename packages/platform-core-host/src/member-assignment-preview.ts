/** 同一管理员事务内的成员入口差异。只核 Core 分配；不代成员登录、试办或批准动作。 */
import { createHash } from "node:crypto";
import { CoreMemberAssignmentPreviewSchema, corePermissionCode,
  type CoreMemberAssignmentPreview, type MemberCoreAssignment, type TenantCoreGrant } from "@rental-os/core-contracts";
import { CoreAccessError, type CoreDeploymentAvailability } from "@rental-os/core-host";
import { createPostgresCoreDeploymentAdmission } from "@rental-os/core-host/postgres-deployment-admission";
import type { SystemUserRow } from "@rental-os/platform-contracts";
import { hasEffectivePermission } from "@rental-os/platform-server/permission-match";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import type { PlatformCoreTransaction, PlatformCoreUsers } from "./ports";

function accessFacts(user: SystemUserRow) {
  return [user.id, user.tenantId, user.isActive, user.isPlatformAdmin, [...user.roleIds].sort(), user.scope, user.dataScope,
    user.organizationId, [...user.permissions].sort()];
}

/** 调用前须经原主体锁锁住双方账号、角色与权限；不使用客户端传来的岗位或业务范围。 */
export async function previewMemberAssignment<Tx extends PlatformCoreTransaction>(tx: Tx, users: PlatformCoreUsers<Tx>,
  deployment: CoreDeploymentAvailability, operator: SystemUserRow, userId: string, coreId: string,
  state: MemberCoreAssignment["state"], current?: MemberCoreAssignment, grant?: TenantCoreGrant): Promise<CoreMemberAssignmentPreview> {
  const tenantId = operator.tenantId;
  if (getRequestIdentity()?.locationScope?.mode === "selected") throw new CoreAccessError("denied", "当前管理范围受限");
  const manifest = deployment.memberManifest?.(coreId);
  if (!manifest || manifest.id !== coreId) throw new CoreAccessError("core_unavailable", "缺少当前业务分配依据");
  const member = users.findManagedMember ? await users.findManagedMember(tx, userId, tenantId) : await users.findUserById(userId, tx);
  if (!member || member.tenantId !== tenantId || member.id !== userId || member.isSaasAdmin)
    throw new CoreAccessError("denied", "目标成员不在当前管理范围");
  // 角色内容和人员任职可以各自变更，即使恢复原权限集合，也不能沿用上次预览。
  const accounts = new Set([operator.id, member.id]), roles = new Set([...operator.roleIds, ...member.roleIds]);
  const revisions = await tx.$queryRaw<Array<{ kind: "account" | "role"; id: string; updatedAt: Date }>>`
    SELECT 'account' AS kind, "id", "updatedAt" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" IN (${operator.id}, ${member.id})
    UNION ALL
    SELECT 'role' AS kind, "id", "updatedAt" FROM "Role" WHERE "tenantId" = ${tenantId} AND "id" = ANY(${[...roles]}::text[])
    ORDER BY kind, "id"`;
  for (const row of revisions) {
    if (!Number.isFinite(row.updatedAt?.getTime()) || !(row.kind === "account" ? accounts : roles).delete(row.id))
      throw new CoreAccessError("revision_conflict", "成员或岗位版本已变化");
  }
  if (accounts.size || roles.size) throw new CoreAccessError("revision_conflict", "缺少成员或岗位版本");

  const adding = state === "assigned", unchanged = adding === (current?.state === "assigned");
  const admission = adding && grant?.state === "enabled" ? await createPostgresCoreDeploymentAdmission(tx).readCurrent(coreId) : undefined;
  const reason = unchanged || !adding ? undefined : member.id === operator.id ? "self"
    : !member.isActive ? "inactive" : member.isPlatformAdmin && !operator.isPlatformAdmin ? "restricted"
    : grant?.state !== "enabled" ? "tenant_disabled" : admission?.state !== "accepting" ? "not_ready" : undefined;
  const matchingPermissions: string[] = [], missingPermissions: string[] = [];
  for (const item of manifest.permissions) {
    const code = corePermissionCode(coreId, item);
    (hasEffectivePermission(member.permissions, code) ? matchingPermissions : missingPermissions).push(item.name);
  }
  const preview = { tenantId, actorId: operator.id, userId, coreId, version: manifest.version, state,
    expectedRevision: current?.revision ?? 0, change: unchanged ? "unchanged" : reason ? "ungrantable" : adding ? "add" : "remove",
    reason, displayName: member.displayName, account: member.account, roleNames: member.roleNames, dataScope: member.dataScope,
    scope: manifest.scope, matchingPermissions, missingPermissions };
  const fingerprint = createHash("sha256").update(JSON.stringify([preview, accessFacts(operator), accessFacts(member),
    revisions.map(row => [row.kind, row.id, row.updatedAt]), manifest.source.commit, current?.state, grant?.revision,
    admission?.state === "accepting" ? admission.revision : admission?.state])).digest("hex");
  return CoreMemberAssignmentPreviewSchema.parse({ ...preview, fingerprint });
}
