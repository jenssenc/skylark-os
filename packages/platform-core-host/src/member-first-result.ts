/** 企业启用清单的只读参加者。主体仍是经办管理员；只将成员获权范围交给本 Core。 */
import { CoreMemberFirstResultSchema, corePermissionCode, isCoreVersionSupported, type CoreMemberFirstResult,
  type CoreMemberFirstResultRequest, type CorePrincipal, type CoreServerRegistration, type MemberCoreAssignment } from "@rental-os/core-contracts";
import type { CoreHostSqlTransaction } from "@rental-os/core-host/postgres";
import type { PlatformCoreTransaction, PlatformCoreUsers } from "./ports";
import type { PlatformCoreAccess } from "./platform-core-access";
import type { PlatformCoreSessionPermissionProjection } from "./platform-core-session";
import type { SystemUserRow } from "@rental-os/platform-contracts";

type Reader = Pick<CoreHostSqlTransaction, "$queryRaw">;
const active = new WeakMap<CoreMemberFirstResultRequest, Reader>();

/** 宿主只在本次获权回调中交给已登记的 Core 适配器，复制、重放请求不能取得事务。 */
export function defineMemberFirstResultReader(coreId: string,
  read: (tx: Reader, request: CoreMemberFirstResultRequest) => Promise<CoreMemberFirstResult>) {
  return async (request: CoreMemberFirstResultRequest): Promise<CoreMemberFirstResult> => {
    const reader = active.get(request);
    if (!reader || request.binding.coreId !== coreId) return "unavailable";
    return read(reader, request);
  };
}

export async function readMemberFirstResult<Tx extends PlatformCoreTransaction>(tx: Tx, access: PlatformCoreAccess<Tx>,
  users: PlatformCoreUsers<Tx>, actor: CorePrincipal, assignment: MemberCoreAssignment, version: string,
  registration?: CoreServerRegistration, projection?: PlatformCoreSessionPermissionProjection<Tx>): Promise<CoreMemberFirstResult> {
  const { coreId, userId, tenantId } = assignment;
  // 容器或依赖本人会话的权限投影不能借管理员所在空间核对另一成员。
  if (!registration || registration.manifest.id !== coreId || registration.manifest.version !== version
    || registration.server.coreId !== coreId || registration.server.implementationVersion !== version
    || !registration.server.readMemberFirstResult || registration.manifest.scope.kind !== "tenant"
    || projection?.coreId === coreId || "$transaction" in tx) return "unavailable";
  const member = await users.findUserById(userId, tx);
  const validMember = (current?: SystemUserRow): current is SystemUserRow => Boolean(current && current.isActive
    && !current.mustChangePassword && !current.isSaasAdmin && current.id === userId
    && current.tenantId === tenantId && tenantId === actor.tenantId);
  if (!validMember(member)) return "restricted";
  const memberState = (current: SystemUserRow) => JSON.stringify([current.id, current.tenantId, current.dataScope,
    current.organizationId, [...current.permissions].sort()]);
  const originalMember = memberState(member);
  await access.requireMemberRead(tx, member, coreId);
  const binding = await access.binding(tx, { coreId, tenantId });
  if (!binding || !isCoreVersionSupported(binding.dataVersion, registration.manifest.data.readable)) return "not_ready";
  const granted = new Set(member.permissions);
  const memberPermissions = registration.manifest.permissions.map(item => corePermissionCode(coreId, item))
    .filter(code => granted.has("*") || granted.has(code));
  const request = Object.freeze({ principal: Object.freeze({ ...actor }), binding: Object.freeze(binding), memberId: userId,
    memberPermissions: Object.freeze(memberPermissions) });
  const reader: Reader = { $queryRaw(query, ...values) {
    if (!active.has(request)) throw new Error("原成员核对已结束");
    return tx.$queryRaw(query, ...values);
  } };
  active.set(request, Object.freeze(reader));
  try {
    const result = CoreMemberFirstResultSchema.safeParse(await registration.server.readMemberFirstResult(request));
    const current = await users.findUserById(userId, tx);
    if (!validMember(current) || memberState(current) !== originalMember) return "restricted";
    await access.requireMemberRead(tx, current, coreId);
    const currentBinding = await access.binding(tx, { coreId, tenantId });
    if (currentBinding?.bindingId !== binding.bindingId || currentBinding?.revision !== binding.revision
      || currentBinding?.dataVersion !== binding.dataVersion) return "not_ready";
    return result.success ? result.data : "unavailable";
  } finally { active.delete(request); }
}
