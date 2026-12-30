/** 原平台身份、成员分配、Core准入、绑定及审计接入；没有默认租户或角色授权。 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { HTTP } from "./http";
import { isCoreVersionSupported, type CoreScopeRequest } from "@rental-os/core-contracts";
import type { CoreDeploymentAvailability } from "@rental-os/core-host";
import type { CoreHostSqlClient } from "@rental-os/core-host/postgres";
import { PlatformPrincipalAuthority } from "@rental-os/platform-server/principal";
import { PlatformCoreAccess, type PlatformCoreTransaction, type PlatformCoreUsers, type PlatformCoreTermPolicy,
  type PlatformCoreBusinessAudit } from "@rental-os/platform-core-host";
import { CORE_ID, DATA_READABLE, ItemError } from "./contracts";
import { ItemService } from "./service";
import { createPostgresExecution, assessRemoval } from "./postgres";
import { createServer } from "./server";

export function composePlatformHost<Tx extends PlatformCoreTransaction>(input: {
  database: CoreHostSqlClient<Tx> & Pick<Tx, "$queryRaw">; users: PlatformCoreUsers<Tx>;
  audit: PlatformCoreBusinessAudit<Tx>; term: PlatformCoreTermPolicy<Tx>; deployment: CoreDeploymentAvailability;
  deploymentForTransaction?: (tx: Tx) => CoreDeploymentAvailability;
}) {
  const principals = new PlatformPrincipalAuthority<Tx>(input.users);
  const access = new PlatformCoreAccess<Tx>(input.term, input.deployment, input.deploymentForTransaction);
  const execution = createPostgresExecution<Tx>(input.database, {
    async authorize(tx, principal, action) {
      const lease = await principals.lock(tx, principal, principal.tenantId);
      const epoch = () => {
        const current = getRequestIdentity(), session = current?.accessSession;
        if (!session?.sessionId || current?.audience !== "operator" || current.userId !== lease.principal.subjectId
          || current.tenantId !== lease.principal.tenantId || current.isSaasAdmin)
          throw new ItemError("denied", "原会话身份已变化");
        return createHash("sha256").update(JSON.stringify([current.tenantId, current.userId,
          session.sessionId, session.expiresAt, session.workspaceId])).digest("hex");
      };
      const sessionEpoch = epoch();
      let newWrite = false;
      const authorize = async () => {
        const user = await lease.revalidate();
        if (epoch() !== sessionEpoch || user.isSaasAdmin || !action.policy.permissions.length
          || !action.policy.permissions.every(code => user.permissions.includes("*") || user.permissions.includes(code)))
          throw new ItemError("denied", "当前成员缺少条目操作或原收据读权");
        if (action.route.purpose === "business") {
          await access.requireMember(tx, user, CORE_ID);
          await access.requireBusinessAdmission(tx, CORE_ID);
          if (newWrite && action.route.startsNewBusiness) await access.requireNewBusiness(tx, user.tenantId);
        } else if (action !== HTTP.receipt) throw new ItemError("denied", "原操作入口只允许读取");
        const binding = await access.binding(tx, { coreId: CORE_ID, tenantId: user.tenantId });
        if (!binding || binding.container || !isCoreVersionSupported(binding.dataVersion, DATA_READABLE))
          throw new ItemError("denied", "条目原绑定不可读");
        await lease.revalidate();
        return { user, binding };
      };
      const { user, binding } = await authorize();
      const revalidate = async () => {
        const current = await authorize();
        if (binding.bindingId !== current.binding.bindingId || binding.revision !== current.binding.revision
          || binding.dataVersion !== current.binding.dataVersion || user.dataScope !== current.user.dataScope
          || user.organizationId !== current.user.organizationId || !isDeepStrictEqual(user.locationScope, current.user.locationScope))
          throw new ItemError("denied", "原用户范围或条目绑定已变化");
      };
      // 条目无容器，只授权本人数据；签名会话中的空间标记不是经营空间准入。
      return { context: { coreId: CORE_ID, tenantId: user.tenantId, actorId: user.id, audience: lease.principal.audience,
        sessionEpoch, dataScope: "own", organizationId: user.organizationId, locationScope: user.locationScope },
        async authorizeNew() {
          if (action.policy.sideEffect !== "commit" || newWrite) throw new ItemError("denied", "不能重复授权写入");
          newWrite = true;
          await revalidate();
        }, revalidate };
    },
    audit: (tx, receipt) => input.audit.recordCoreBusinessReceipt(tx, { tenantId: receipt.item.tenantId,
      userId: receipt.actorId, coreId: CORE_ID, targetType: `${CORE_ID}.item`, targetId: receipt.item.id,
      operationId: receipt.operationId, revision: receipt.item.revision, fingerprint: receipt.fingerprint, state: receipt.item.state })
  });
  const resolveAuthorizedBinding = (request: CoreScopeRequest) => input.database.$transaction(async tx => {
    const lease = await principals.lock(tx, request.principal, request.scope.tenantId);
    if (lease.user.isSaasAdmin || request.scope.coreId !== CORE_ID || request.scope.container) throw new ItemError("denied", "条目范围不符");
    await access.requireMember(tx, lease.user, CORE_ID); await access.requireBusinessAdmission(tx, CORE_ID);
    const binding = await access.binding(tx, request.scope); await lease.revalidate(); return binding;
  }, { isolationLevel: "ReadCommitted" });
  return { service: new ItemService(execution), principals, server: createServer({ resolveAuthorizedBinding,
    // resolveAuthorizedBinding已退出原事务；此处复核原迁移账和实际结构后才返回就绪。
    readReadiness: async binding => { await input.deployment.requireAvailable(CORE_ID, binding.tenantId); return { status: "ready" }; },
    assessRemoval: tenantId => assessRemoval(input.database, tenantId) }) };
}
