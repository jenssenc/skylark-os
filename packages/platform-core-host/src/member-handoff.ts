/** 原成员管理事务内读取交接适用项。只核当前管理人的原读权，不代原成员执行或生成交接账。 */
import { coreObjectKey, CoreMemberHandoffResultSchema, isCoreVersionSupported,
  type CoreMemberHandoffObservation, type CoreMemberHandoffRequest, type CoreMemberHandoffResult,
  type CoreScopeReference, type CoreServerRegistration } from "@rental-os/core-contracts";
import type { CoreHostSqlTransaction } from "@rental-os/core-host/postgres";
import type { SystemUserRow } from "@rental-os/platform-contracts";
import type { PlatformCoreTransaction, PlatformCoreUsers } from "./ports";
import type { PlatformCoreAccess } from "./platform-core-access";

type Reader = Pick<CoreHostSqlTransaction, "$queryRaw">;
const active = new WeakMap<CoreMemberHandoffRequest, Reader>();

/** 只向当前原回调开放有限读口；请求复制、回调结束或换事务均不能重用句柄。 */
export function defineMemberHandoffReader(coreId: string,
  read: (transaction: Reader, request: CoreMemberHandoffRequest) => Promise<CoreMemberHandoffResult>) {
  return async (request: CoreMemberHandoffRequest): Promise<CoreMemberHandoffResult> => {
    const transaction = active.get(request);
    return transaction && request.binding.coreId === coreId ? read(transaction, request)
      : { status: "unavailable", reason: "source_unavailable" };
  };
}

export async function readMemberHandoff<Tx extends PlatformCoreTransaction>(input: {
  transaction: Tx; access: PlatformCoreAccess<Tx>; users: PlatformCoreUsers<Tx>; operator: SystemUserRow;
  memberId: string; coreId: string; version: string; container?: CoreScopeReference["container"];
  registration?: CoreServerRegistration;
  authorizeContainer?(transaction: Tx, user: SystemUserRow, scope: CoreScopeReference): Promise<void>;
}): Promise<CoreMemberHandoffObservation> {
  const { transaction, access, users, operator, memberId, coreId, version, container, registration } = input;
  const scope: CoreScopeReference = { tenantId: operator.tenantId, coreId, ...(container ? { container } : {}) };
  const observed = (result: CoreMemberHandoffResult): CoreMemberHandoffObservation => ({
    tenantId: operator.tenantId, userId: memberId, coreId, version, scope, checkedAt: new Date().toISOString(), result
  });
  const unavailable = (reason: Extract<CoreMemberHandoffResult, { status: "unavailable" }>["reason"]) =>
    observed({ status: "unavailable", reason });
  if (!registration || !registration.server.readMemberHandoff) return unavailable("unsupported");
  if (registration.manifest.id !== coreId || registration.manifest.version !== version
    || registration.server.coreId !== coreId || registration.server.implementationVersion !== version
    || "$transaction" in transaction) return unavailable("revision_changed");
  const scopeDefinition = registration.manifest.scope;
  if (scopeDefinition.kind === "tenant" ? Boolean(container)
    : container ? container.type !== scopeDefinition.containerType || !input.authorizeContainer : scopeDefinition.tenantScope !== true)
    return unavailable("scope_required");
  // 目标已经停用或撤回分配也可能留下责任，不能以其旧授权代替当前经办人的读取资格。
  const validMember = (member?: SystemUserRow): member is SystemUserRow => Boolean(member && member.id === memberId
    && member.tenantId === operator.tenantId && !member.isSaasAdmin);
  const member = await users.findUserById(memberId, transaction);
  if (!validMember(member)) return observed({ status: "restricted" });
  const memberState = (value: SystemUserRow) => JSON.stringify([value.id, value.tenantId, value.isActive,
    value.isSaasAdmin, value.dataScope, value.organizationId, [...value.permissions].sort()]);
  const originalMember = memberState(member);
  await access.requireMemberRead(transaction, operator, coreId);
  if (container) await input.authorizeContainer!(transaction, operator, scope);
  const binding = await access.binding(transaction, scope);
  if (!binding || !isCoreVersionSupported(binding.dataVersion, registration.manifest.data.readable)) return unavailable("not_ready");
  const request: CoreMemberHandoffRequest = Object.freeze({
    principal: Object.freeze({ tenantId: operator.tenantId, subjectId: operator.id, audience: "operator" as const }),
    binding: Object.freeze({ ...binding, ...(binding.container ? { container: Object.freeze({ ...binding.container }) } : {}) }), memberId
  });
  const reader: Reader = { $queryRaw(query, ...values) {
    if (!active.has(request)) throw new Error("原成员交接读取已结束");
    return transaction.$queryRaw(query, ...values);
  } };
  active.set(request, Object.freeze(reader));
  try {
    const parsed = CoreMemberHandoffResultSchema.safeParse(await registration.server.readMemberHandoff(request));
    const current = await users.findUserById(memberId, transaction);
    if (!validMember(current) || memberState(current) !== originalMember) return unavailable("revision_changed");
    await access.requireMemberRead(transaction, operator, coreId);
    if (container) await input.authorizeContainer!(transaction, operator, scope);
    const currentBinding = await access.binding(transaction, scope);
    if (currentBinding?.bindingId !== binding.bindingId || currentBinding?.revision !== binding.revision
      || currentBinding?.dataVersion !== binding.dataVersion) return unavailable("revision_changed");
    if (!parsed.success) return unavailable("source_unavailable");
    const sameScope = (value: CoreScopeReference) => value.tenantId === scope.tenantId && value.coreId === coreId
      && value.container?.id === scope.container?.id && value.container?.type === scope.container?.type;
    if (parsed.data.status === "available") {
      const keys = new Set<string>();
      for (const item of parsed.data.items) {
        const key = JSON.stringify([coreObjectKey(item.reference), item.kind]);
        if (item.ownerId !== memberId || !sameScope(item.reference) || item.operation && !sameScope(item.operation)
          || keys.has(key)) return unavailable("source_unavailable");
        keys.add(key);
      }
    }
    return observed(parsed.data);
  } finally { active.delete(request); }
}
