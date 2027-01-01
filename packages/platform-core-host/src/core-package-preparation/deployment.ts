/** 原候选到可信宿主的单次部署提交。不可变意图先持久化，再调用静态执行端口；
 * 发布/事务失应答保留原 ID，只观察原结果；慢观察在管理事务外，前后独立复权并核同原件。 */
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
    assertSubmissionAvailable: input.executor.assertSubmissionAvailable?.bind(input.executor),
    revalidateAuthorization: input.executor.revalidateAuthorization?.bind(input.executor),
    releaseAuthorization: input.executor.releaseAuthorization?.bind(input.executor) };
  const unavailable = (): CorePackageDeploymentResult => ({ status: "unavailable", error: {
    code: "deployment_executor_unavailable", message: "宿主未接入可信部署执行器及持久派发存储，候选仍为待部署"
  } });
  const unknown = (query: { sha256: string; dispatchId: string }): CorePackageDeploymentObservation => ({ status: "unknown", ...query });
  async function locked<T>(work: (actor: CorePackageDeploymentOperation["actor"]) => Promise<T>,
    original = structuredClone(getRequestIdentity())): Promise<T> {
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
  function snapshot(query: { sha256: string; dispatchId?: string }, actor: CorePackageDeploymentOperation["actor"], approval?: string) {
    const operation = original(query, actor, approval);
    // state 可只带 SHA；发现原号后也沿同一反向绑定核回。旧可选存储的兼容规则不变。
    if (operation && !query.dispatchId && !isDeepStrictEqual(operation,
      original({ sha256: query.sha256, dispatchId: operation.dispatchId }, actor, approval)))
      throw new CoreAccessError("operation_conflict", "读取中原派发绑定已变化，请继续核对原 ID");
    let candidate: CorePackageDeploymentState["candidate"] = { status: "unknown" };
    try {
      const saved = input.store?.read(query.sha256);
      if (saved?.status === "recorded") {
        const record = CorePackagePreparationRecordSchema.parse(saved.record);
        if (record.sha256 === query.sha256 && requestFingerprint(record.plan) === query.sha256)
          candidate = { status: "prepared", record };
      }
    } catch { /* 原文件不完整只保留待核，不能推定候选或派发未发生。 */ }
    return { operation, candidate };
  }
  async function readSnapshot(query: { sha256: string; dispatchId?: string }, approval: string | undefined,
    identity: ReturnType<typeof getRequestIdentity>) {
    let actor: CorePackageDeploymentOperation["actor"] | undefined;
    const saved = await locked(async current => { actor = current; return snapshot(query, current, approval); }, identity);
    // 最后一次会话复验及事务提交也是等待点；返回前同步核原件，不能交出等待中已换版的正文。
    if (!actor || !isDeepStrictEqual(saved, snapshot(query, actor, approval)))
      throw new CoreAccessError("operation_conflict", "读取中原派发或候选已变化，请继续核对原 ID");
    if (!isDeepStrictEqual(identity, getRequestIdentity()))
      throw new CoreAccessError("denied", "部署原结果的请求身份已变化");
    return saved;
  }
  async function observe(operation: CorePackageDeploymentOperation, candidate: CorePackageDeploymentState["candidate"]): Promise<CorePackageDeploymentObservation> {
    const query = { sha256: operation.sha256, dispatchId: operation.dispatchId };
    if (!executor || executor.id !== operation.executorId || candidate.status !== "prepared") return unknown(query);
    try {
      const record = candidate.record;
      const observed = CorePackageDeploymentObservationSchema.parse(await executor.observe(structuredClone(operation)));
      if (observed.sha256 !== query.sha256 || observed.dispatchId !== query.dispatchId) return unknown(query);
      // 成功来自同目标实际锁；失败必须证实仍为原组合。部分切换及缺依据保持 unknown。
      if (observed.status === "succeeded" && !isDeepStrictEqual(observed.current, record.plan.candidate)
        || observed.status === "failed" && !isDeepStrictEqual(observed.current, record.plan.base)) return unknown(query);
      return observed;
    } catch { return unknown(query); }
  }
  async function readObserved(query: { sha256: string; dispatchId?: string }, approval?: string,
    identity = structuredClone(getRequestIdentity()), before?: Awaited<ReturnType<typeof readSnapshot>>) {
    const initial = before ?? await readSnapshot(query, approval, identity);
    // 此处已退出第一段身份事务；目标失联或暂停不会长期占用管理员行锁/连接。
    const result = initial.operation ? await observe(initial.operation, initial.candidate) : undefined;
    const current = await readSnapshot(query, approval, identity);
    if (!isDeepStrictEqual(initial, current))
      throw new CoreAccessError("operation_conflict", "观察期间原派发或候选已变化，请继续核对原 ID");
    return { ...current, result };
  }
  return {
    async review(value) {
      const { sha256, approvalReference } = CorePackageDeploymentReviewSchema.parse(value);
      return input.guard.withAccess(sha256, async (_record, _transaction, _revalidate, review) => review ? {
        // 对外沿原白名单投影；派发仍在下方原事务中使用完整材料，不能从页面取回构建依据。
        status: review.status, deployment: review.deployment, sha256: review.sha256, targetId: review.targetId,
        baseLockSha256: review.baseLockSha256, candidateLockSha256: review.candidateLockSha256,
        currentReceipt: review.currentReceipt, recoveryReceipt: review.recoveryReceipt, validUntil: review.validUntil
      } : {
        status: "unavailable" as const, error: { code: "deployment_materials_unavailable", message: "宿主未提供可信目标及交付材料" }
      }, { approvalReference });
    },
    async dispatch(value) {
      const request = CorePackageDeploymentRequestSchema.parse(value);
      const query = { sha256: request.sha256, dispatchId: request.dispatchId };
      const identity = structuredClone(getRequestIdentity());
      const prior = await readSnapshot(query, request.approvalReference, identity);
      if (prior.operation) return (await readObserved(query, request.approvalReference, identity, prior)).result ?? unknown(query);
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
            if (executor.revalidateAuthorization) {
              if (!authorization) throw new CoreAccessError("denied", "持久派发前缺少原短时部署依据");
              const assertCurrent = await executor.revalidateAuthorization(authorization);
              if (typeof assertCurrent !== "function") throw new CoreAccessError("denied", "持久派发前缺少原部署末次复核");
              assertCurrent();
            }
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
      return readObserved(query, request.approvalReference, identity).then(value => value.result ?? unknown(query)).catch(() => unknown(query));
    },
    async receipt(value) {
      const query = CorePackageDeploymentQuerySchema.parse(value);
      return (await readObserved(query)).result ?? unknown(query);
    },
    async state(value) {
      const query = CorePackageDeploymentStateQuerySchema.parse(value);
      const identity = structuredClone(getRequestIdentity());
      const before = await readSnapshot(query, undefined, identity);
      let submissionAvailable = Boolean(executor && input.store?.claimDeployment && input.store.readDeployment);
      // 接点检查可能等待隔离通道；不占管理员事务，原读也不以新办就绪为前提。
      if (submissionAvailable && executor?.assertSubmissionAvailable) {
        try { await executor.assertSubmissionAvailable(); } catch { submissionAvailable = false; }
      }
      const { operation, candidate, result } = await readObserved(query, undefined, identity, before);
      const binding: CorePackageDeploymentState["binding"] = operation
        ? { status: "recorded", operation, result: result ?? unknown({ sha256: operation.sha256, dispatchId: operation.dispatchId }) }
        : { status: input.store?.readDeployment && input.store.readDeploymentById ? "not_observed" : "unknown" };
      return CorePackageDeploymentStateSchema.parse({ status: "observed", sha256: query.sha256, candidate, binding,
        submissionAvailable, executionGranted: false });
    }
  };
}
