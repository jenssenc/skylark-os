/** 原候选到可信宿主的单次部署提交。不可变意图先持久化，再调用静态执行端口；
 * 发布/事务失应答保留原 ID，只观察原结果，不把回调返回或文件存在推导为部署成功。 */
import { isDeepStrictEqual } from "node:util";
import { CoreAccessError } from "@rental-os/core-host";
import type { CoreHostSqlClient } from "@rental-os/core-host/postgres";
import { PlatformPrincipalAuthority } from "@rental-os/platform-server/principal";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { PlatformCoreTransaction, PlatformCoreUsers } from "../ports";
import { CorePackagePreparationRecordSchema, type CorePackagePreparationStore, type CorePackageDeploymentSourceGuard } from "./ports";
import { CorePackageDeploymentOperationSchema, CorePackageDeploymentRequestSchema, CorePackageDeploymentQuerySchema, CorePackageDeploymentReviewSchema,
  CorePackageDeploymentObservationSchema, CorePackageDeploymentStateQuerySchema, CorePackageDeploymentStateSchema,
  type CorePackageDeploymentApplication, type CorePackageDeploymentExecutor,
  type CorePackageDeploymentOperation, type CorePackageDeploymentObservation, type CorePackageDeploymentResult, type CorePackageDeploymentState } from "./deployment-ports";

export function composeCorePackageDeployment<Tx extends PlatformCoreTransaction>(input: {
  database: CoreHostSqlClient<Tx>; users: PlatformCoreUsers<Tx>; store?: CorePackagePreparationStore;
  guard: CorePackageDeploymentSourceGuard; executor?: CorePackageDeploymentExecutor; now?: () => number;
}): CorePackageDeploymentApplication {
  const now = input.now ?? Date.now, principals = new PlatformPrincipalAuthority(input.users, now, input.users.currentIdentity);
  const executor = input.executor && { id: input.executor.id, authorize: input.executor.authorize.bind(input.executor),
    submit: input.executor.submit.bind(input.executor), observe: input.executor.observe.bind(input.executor),
    releaseAuthorization: input.executor.releaseAuthorization?.bind(input.executor) };
  const unavailable = (): CorePackageDeploymentResult => ({ status: "unavailable", error: {
    code: "deployment_executor_unavailable", message: "宿主未接入可信部署执行器及持久派发存储，候选仍为待部署"
  } });
  const unknown = (query: { sha256: string; dispatchId: string }): CorePackageDeploymentObservation => ({ status: "unknown", ...query });
  async function locked<T>(work: (actor: CorePackageDeploymentOperation["actor"]) => Promise<T>): Promise<T> {
    const original = structuredClone(getRequestIdentity());
    return input.database.$transaction(async transaction => {
      const actor = principals.current(), lease = await principals.lock(transaction, actor, actor.tenantId);
      const check = (user: typeof lease.user) => {
        if (actor.tenantId !== "tenant_platform" || !user.isSaasAdmin
          || !user.permissions.includes("*") && !user.permissions.includes("system:tenant:manage")
          || !isDeepStrictEqual(original, getRequestIdentity()))
          throw new CoreAccessError("denied", "部署提交及原结果须由当前平台 SaaS 管理主体读取");
      };
      check(lease.user);
      try { return await work({ tenantId: actor.tenantId, userId: actor.subjectId }); }
      finally { check(await lease.revalidate()); }
    }, { isolationLevel: "ReadCommitted", timeout: 30_000 });
  }
  function original(query: { sha256: string; dispatchId?: string }, actor: CorePackageDeploymentOperation["actor"], approval?: string) {
    const value = input.store?.readDeployment?.(query.sha256);
    const reverse = query.dispatchId ? input.store?.readDeploymentById?.(query.dispatchId) : undefined;
    if (reverse && (!value || !isDeepStrictEqual(value, reverse))
      || value && query.dispatchId && input.store?.readDeploymentById && !reverse)
      throw new CoreAccessError("operation_conflict", "原候选和派发号的双向绑定不完整，保留原 ID 核对");
    if (!value) return undefined;
    const operation = CorePackageDeploymentOperationSchema.parse(value);
    if (operation.sha256 !== query.sha256 || query.dispatchId !== undefined && operation.dispatchId !== query.dispatchId
      || !isDeepStrictEqual(operation.actor, actor) || approval !== undefined && operation.approvalReference !== approval)
      throw new CoreAccessError("operation_conflict", "原候选已绑定另一派发、主体或批准，须核对原 ID");
    return operation;
  }
  async function observe(operation: CorePackageDeploymentOperation): Promise<CorePackageDeploymentObservation> {
    const query = { sha256: operation.sha256, dispatchId: operation.dispatchId };
    if (!executor || executor.id !== operation.executorId) return unknown(query);
    try {
      const saved = input.store!.read(query.sha256);
      if (saved.status !== "recorded") return unknown(query);
      const record = CorePackagePreparationRecordSchema.parse(saved.record);
      if (record.sha256 !== query.sha256 || requestFingerprint(record.plan) !== query.sha256) return unknown(query);
      const observed = CorePackageDeploymentObservationSchema.parse(await executor.observe(structuredClone(operation)));
      if (observed.sha256 !== query.sha256 || observed.dispatchId !== query.dispatchId) return unknown(query);
      // 成功来自同目标实际锁；失败必须证实仍为原组合。部分切换及缺依据保持 unknown。
      if (observed.status === "succeeded" && !isDeepStrictEqual(observed.current, record.plan.candidate)
        || observed.status === "failed" && !isDeepStrictEqual(observed.current, record.plan.base)) return unknown(query);
      return observed;
    } catch { return unknown(query); }
  }
  return {
    async review(value) {
      const { sha256, approvalReference } = CorePackageDeploymentReviewSchema.parse(value);
      return input.guard.withAccess(sha256, async (_record, _transaction, _revalidate, review) => review ?? {
        status: "unavailable" as const, error: { code: "deployment_materials_unavailable", message: "宿主未提供可信目标及交付材料" }
      }, { approvalReference });
    },
    async dispatch(value) {
      const request = CorePackageDeploymentRequestSchema.parse(value);
      const query = { sha256: request.sha256, dispatchId: request.dispatchId };
      const prior = await locked(actor => Promise.resolve(original(query, actor, request.approvalReference)));
      if (prior) return locked(async actor => {
        const current = original(query, actor, request.approvalReference);
        return current ? observe(current) : unknown(query);
      });
      if (!executor || !input.store?.claimDeployment || !input.store.readDeployment) return unavailable();
      let claimedOrUncertain = false;
      try {
        await input.guard.withAccess(request.sha256, async (record, transaction, revalidate, review) => {
          const identity = getRequestIdentity();
          if (identity?.tenantId !== "tenant_platform" || !identity.userId || identity.audience !== "operator")
            throw new CoreAccessError("denied", "部署提交缺少原平台管理主体");
          const operation = CorePackageDeploymentOperationSchema.parse({ ...request, format: "core-deployment-dispatch-1",
            executorId: executor.id, actor: { tenantId: identity.tenantId, userId: identity.userId }, requestedAt: new Date(now()).toISOString() });
          const authorization = await executor.authorize(transaction, structuredClone(operation), structuredClone(record), review);
          try {
            await revalidate();
            // 文件意图不随外部提交或数据库事务失败撤回；崩溃窗口只能沿同 ID 观察/人工恢复。
            claimedOrUncertain = true;
            const claim = input.store!.claimDeployment!(operation);
            claimedOrUncertain = claim.claimed;
            const checked = original(query, operation.actor, operation.approvalReference);
            if (!checked || !isDeepStrictEqual(claim.operation, checked) || checked.executorId !== executor.id)
              throw new CoreAccessError("operation_conflict", "部署派发意图与原候选不一致");
            if (claim.claimed) await executor.submit(structuredClone(checked), structuredClone(record), authorization || undefined);
          } finally { if (authorization) executor.releaseAuthorization?.(authorization); }
        }, { approvalReference: request.approvalReference, executorId: executor.id });
      } catch (error) {
        if (claimedOrUncertain) return unknown(query);
        throw error;
      }
      return locked(async actor => {
        const operation = original(query, actor, request.approvalReference);
        return operation ? observe(operation) : unknown(query);
      }).catch(() => unknown(query));
    },
    async receipt(value) {
      const query = CorePackageDeploymentQuerySchema.parse(value);
      return locked(async actor => {
        const operation = original(query, actor);
        return operation ? observe(operation) : unknown(query);
      });
    },
    async state(value) {
      const query = CorePackageDeploymentStateQuerySchema.parse(value);
      return locked(async actor => {
        // 先核原经办关系。候选来源撤销不阻止同一主体独立读取已持久化的原结果。
        const operation = original(query, actor);
        let candidate: CorePackageDeploymentState["candidate"] = { status: "unknown" };
        try {
          const saved = input.store?.read(query.sha256);
          if (saved?.status === "recorded") {
            const record = CorePackagePreparationRecordSchema.parse(saved.record);
            if (record.sha256 === query.sha256 && requestFingerprint(record.plan) === query.sha256)
              candidate = { status: "prepared", record };
          }
        } catch { /* 原文件不完整只保留待核，不能推定候选或派发未发生。 */ }
        let binding: CorePackageDeploymentState["binding"] = { status: input.store?.readDeployment
          && input.store.readDeploymentById ? "not_observed" : "unknown" };
        if (operation) {
          const result = await observe(operation);
          const current = original({ sha256: query.sha256, dispatchId: operation.dispatchId }, actor);
          if (!current || !isDeepStrictEqual(current, operation))
            throw new CoreAccessError("operation_conflict", "读取中原派发绑定已变化，请继续核对原 ID");
          binding = { status: "recorded", operation, result };
        }
        return CorePackageDeploymentStateSchema.parse({ status: "observed", sha256: query.sha256, candidate, binding,
          submissionAvailable: Boolean(executor && input.store?.claimDeployment && input.store.readDeployment), executionGranted: false });
      });
    }
  };
}
