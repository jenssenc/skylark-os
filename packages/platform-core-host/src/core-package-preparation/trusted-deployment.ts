/** 原包派发的签名适配。Web 只核权、请求签发、提交意图和读原结果；不持私钥、主机权限或运行目录。
 * 当前部署权与许可、独立签发服务和目标持久受理均由受信宿主注入，缺件停新，原读不借执行权。 */
import { createPublicKey, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CoreArtifactHashSchema, CoreDeploymentLockSchema } from "@rental-os/core-contracts";
import { CoreAccessError } from "@rental-os/core-host";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { PlatformCoreTransaction } from "../ports";
import { CorePackagePreparationRecordSchema, type CorePackagePreparationRecord } from "./ports";
import { CorePackageDeploymentOperationSchema, CorePackageDeploymentObservationSchema,
  type CorePackageDeploymentAuthorization, type CorePackageDeploymentExecutor, type CorePackageDeploymentOperation,
  type CorePackageDeploymentReview } from "./deployment-ports";

const reference = CorePackageDeploymentOperationSchema.shape.executorId;
const instant = z.string().datetime();
const binding = { targetId: reference, operation: CorePackageDeploymentOperationSchema,
  /** 原文件摘要与解析后的组合分别绑定，不从 JSON 重排后的字节冒充原文件摘要。 */
  baseLockSha256: CoreArtifactHashSchema, candidateLockSha256: CoreArtifactHashSchema,
  /** 原受信构建的 payload 指纹；旧原件可缺省，不能用源码锁或 releaseId 补齐。 */
  baseBuildSha256: CoreArtifactHashSchema.optional(), candidateBuildSha256: CoreArtifactHashSchema.optional(),
  baseLock: CoreDeploymentLockSchema, candidateLock: CoreDeploymentLockSchema };

/** 该决定须由原当前部署权、许可和维护批准权威在传入事务内取得；它不是浏览器输入。 */
export const CorePackageDeploymentDecisionSchema = z.object({ ...binding,
  format: z.literal("core-deployment-decision-1"), authorityReference: reference,
  checkedAt: instant, validUntil: instant
}).strict();
export type CorePackageDeploymentDecision = z.infer<typeof CorePackageDeploymentDecisionSchema>;
export const CorePackageDeploymentIntentPayloadSchema = CorePackageDeploymentDecisionSchema.extend({
  format: z.literal("core-deployment-intent-1"), issuedAt: instant
}).strict();
const signed = <T extends z.ZodTypeAny>(payload: T) => z.object({ payload,
  signature: z.string().length(128).regex(/^[a-f0-9]+$/) }).strict();
export const CorePackageSignedDeploymentIntentSchema = signed(CorePackageDeploymentIntentPayloadSchema);
export type CorePackageSignedDeploymentIntent = z.infer<typeof CorePackageSignedDeploymentIntentSchema>;
const recoveryEvidence = z.object({ targetId: reference, operation: CorePackageDeploymentOperationSchema,
  acceptedIntentSha256: CoreArtifactHashSchema, observationId: reference, receipt: reference,
  observedAt: instant, validUntil: instant }).strict();
const recoveredBuild = { lockSha256: CoreArtifactHashSchema, buildSha256: CoreArtifactHashSchema };
/** 只投影受管方已核的原恢复事实，不授恢复权。数据摘要来自实际原观察，迁移和未结业务各有原凭证；
 * 不能用提交前 recoveryReceipt、当前基线或读权生成。observedAt/validUntil 是本次重读窗口，
 * 原批准/兼容判定的产生和生效时间须另核在执行开始前，不能用事后重读时间替代。 */
export const CorePackageDeploymentRecoveryEvidenceSchema = z.object({
  approval: recoveryEvidence.extend({ status: z.literal("approved"), failureReceipt: reference,
    approvedAt: instant, effectiveAt: instant, expiresAt: instant, ...recoveredBuild }).strict(),
  execution: recoveryEvidence.extend({ status: z.literal("restored"), approvalReceipt: reference, failureReceipt: reference,
    compatibilityReceipt: reference, dataReceipt: reference, migrationReceipt: reference, dataSha256: CoreArtifactHashSchema,
    switchReceipt: reference, startedAt: instant, completedAt: instant, releaseId: reference, ...recoveredBuild }).strict(),
  compatibility: recoveryEvidence.extend({ status: z.enum(["compatible", "incompatible", "unknown"]),
    decidedAt: instant, effectiveAt: instant, expiresAt: instant,
    dataReceipt: reference, migrationReceipt: reference, dataSha256: CoreArtifactHashSchema, ...recoveredBuild }).strict(),
  business: recoveryEvidence.extend({ status: z.enum(["verified", "unknown"]), executionReceipt: reference,
    compatibilityReceipt: reference, dataSha256: CoreArtifactHashSchema, unsettledChange: z.boolean() }).strict()
}).strict().superRefine((proof, context) => {
  const { approval, execution, compatibility, business } = proof;
  if (Object.values(proof).some(item => item.targetId !== approval.targetId || !isDeepStrictEqual(item.operation, approval.operation)
    || item.acceptedIntentSha256 !== approval.acceptedIntentSha256 || item.observationId !== approval.observationId)
    || execution.approvalReceipt !== approval.receipt || execution.failureReceipt !== approval.failureReceipt
    || execution.compatibilityReceipt !== compatibility.receipt || business.executionReceipt !== execution.receipt
    || execution.dataReceipt !== compatibility.dataReceipt || execution.migrationReceipt !== compatibility.migrationReceipt
    || execution.dataSha256 !== compatibility.dataSha256
    || business.compatibilityReceipt !== compatibility.receipt || business.dataSha256 !== compatibility.dataSha256
    || [execution, compatibility].some(item => item.lockSha256 !== approval.lockSha256 || item.buildSha256 !== approval.buildSha256)
    || Object.values(proof).some(item => Date.parse(item.observedAt) >= Date.parse(item.validUntil))
    || Date.parse(approval.observedAt) < Date.parse(approval.approvedAt)
    || Date.parse(approval.approvedAt) > Date.parse(approval.effectiveAt)
    || Date.parse(compatibility.decidedAt) > Date.parse(compatibility.effectiveAt)
    || [approval, compatibility].some(item => Date.parse(item.effectiveAt) > Date.parse(execution.startedAt)
      || Date.parse(item.expiresAt) <= Date.parse(execution.startedAt))
    || Date.parse(execution.startedAt) < Date.parse(execution.operation.requestedAt)
    || Date.parse(execution.startedAt) > Date.parse(execution.completedAt)
    || [execution, compatibility, business].some(item => Date.parse(item.observedAt) < Date.parse(execution.completedAt)))
    context.addIssue({ code: "custom", message: "原恢复批准、执行、兼容或未结业务凭证无法核同" });
});
export const CorePackageSignedDeploymentObservationSchema = signed(z.object({ ...binding,
  format: z.literal("core-deployment-receipt-1"), observedAt: instant, validUntil: instant,
  observation: CorePackageDeploymentObservationSchema,
  /** 两条失败依据互斥：unchangedReceipt 只证从未切换；recovery 须核原批准恢复及恢复后的检查。 */
  verification: z.union([
    z.object({ status: z.literal("succeeded"), healthReceipt: reference, smokeReceipt: reference, buildSha256: CoreArtifactHashSchema.optional() }).strict(),
    z.object({ status: z.literal("failed"), unchangedReceipt: reference, unsettledChange: z.literal(false), buildSha256: CoreArtifactHashSchema.optional() }).strict(),
    z.object({ status: z.literal("failed"), recovery: CorePackageDeploymentRecoveryEvidenceSchema, healthReceipt: reference,
      smokeReceipt: reference, unsettledChange: z.literal(false), buildSha256: CoreArtifactHashSchema }).strict(),
    z.object({ status: z.literal("pending") }).strict(), z.object({ status: z.literal("unknown") }).strict()
  ])
}).strict().superRefine((payload, context) => {
  const verification = payload.verification;
  if (verification.status !== "failed" || !("recovery" in verification)) return;
  const { approval, execution, compatibility, business } = verification.recovery;
  if (payload.observation.status !== "failed" || payload.observation.receipt !== execution.failureReceipt
    || !isDeepStrictEqual(payload.observation.current, payload.baseLock) || !payload.baseBuildSha256 || !payload.candidateBuildSha256
    || approval.targetId !== payload.targetId || !isDeepStrictEqual(approval.operation, payload.operation)
    || approval.lockSha256 !== payload.baseLockSha256 || approval.buildSha256 !== payload.baseBuildSha256
    || verification.buildSha256 !== payload.baseBuildSha256 || compatibility.status !== "compatible"
    || business.status !== "verified" || business.unsettledChange !== false
    || Date.parse(payload.observedAt) < Date.parse(execution.completedAt)
    || Object.values(verification.recovery).some(item => Date.parse(item.observedAt) > Date.parse(payload.observedAt)
      || Date.parse(item.validUntil) < Date.parse(payload.validUntil)))
    context.addIssue({ code: "custom", message: "恢复后的原失败收据缺少同号基线、兼容或未结业务依据" });
}));
export type CorePackageSignedDeploymentObservation = z.infer<typeof CorePackageSignedDeploymentObservationSchema>;

/** 可信通道只据此确认同一意图已持久受理，不能据此推导发布或切换结果。 */
export const CorePackageDeploymentTargetAcceptanceSchema = z.object({
  format: z.literal("core-deployment-accepted-1"), targetId: reference,
  operation: CorePackageDeploymentOperationSchema, intentSha256: CoreArtifactHashSchema
}).strict();
export type CorePackageDeploymentTargetAcceptance = z.infer<typeof CorePackageDeploymentTargetAcceptanceSchema>;

export interface CorePackageTrustedDeploymentPorts {
  readonly targetId: string;
  /** 运维固定的 Ed25519 SPKI DER 公钥，签发与目标观察使用不同信任根。 */
  readonly intentPublicKey: string;
  readonly observationPublicKey: string;
  readonly authority: {
    authorizeIn(transaction: PlatformCoreTransaction, operation: CorePackageDeploymentOperation,
      record: CorePackagePreparationRecord, review: CorePackageDeploymentReview): Promise<CorePackageDeploymentDecision>;
    /** 同一事务、同一决定，持久派发前及签发前后核当前权利；不消费批准，不以旧决定代替。 */
    revalidateIn(transaction: PlatformCoreTransaction, decision: CorePackageDeploymentDecision): Promise<void>;
  };
  readonly signer: {
    /** 可选隔离签发客户端只核处理器可用，不能代替签发方独立复权。 */
    assertIssueAvailable?(): Promise<void>;
    /** 独立签发方先核原批准、权限与目标，不接受任意摘要签名；私钥不得进入 Web。 */
    issue(payload: z.infer<typeof CorePackageDeploymentIntentPayloadSchema>): Promise<CorePackageSignedDeploymentIntent>;
  };
  readonly target: {
    /** 隔离通道可在签发前核配置及处理器可用；就绪不是许可，也不影响独立原读。 */
    assertSubmissionAvailable?(): Promise<void>;
    /** Web 只等配置内目标同号持久受理应答，发布、互斥及切换前复权由独立进程完整等待。 */
    accept(intent: CorePackageSignedDeploymentIntent): Promise<void>;
    /** 当前获权管理人只查该原操作；不得借查询重发或续签意图。 */
    readOriginal(operation: CorePackageDeploymentOperation): Promise<CorePackageSignedDeploymentObservation>;
  };
}

function trustedKey(value: string) {
  const key = createPublicKey({ key: Buffer.from(value, "base64"), type: "spki", format: "der" });
  if (key.asymmetricKeyType !== "ed25519" || key.export({ type: "spki", format: "der" }).toString("base64") !== value)
    throw new CoreAccessError("core_unavailable", "部署信任根须为固定的 Ed25519 公钥");
  return key;
}

/** 可选参加者沿原装配接入；不含配置时由原派发服务保留 unavailable，不猜目标或授权。 */
export function createTrustedCorePackageDeploymentExecutor(ports: CorePackageTrustedDeploymentPorts,
  now: () => number = Date.now): CorePackageDeploymentExecutor {
  const targetId = reference.parse(ports.targetId), intentPublicKey = ports.intentPublicKey, observationPublicKey = ports.observationPublicKey;
  // 新办缺件不能在组装时破坏独立原读。类型合同仍要求完整端口，运行时逐用途拒绝不完整装配。
  const authorize = typeof ports.authority?.authorizeIn === "function" ? ports.authority.authorizeIn.bind(ports.authority) : undefined,
    revalidate = typeof ports.authority?.revalidateIn === "function" ? ports.authority.revalidateIn.bind(ports.authority) : undefined,
    issue = typeof ports.signer?.issue === "function" ? ports.signer.issue.bind(ports.signer) : undefined,
    issueAvailable = typeof ports.signer?.assertIssueAvailable === "function"
      ? ports.signer.assertIssueAvailable.bind(ports.signer) : undefined,
    submissionAvailable = typeof ports.target?.assertSubmissionAvailable === "function"
      ? ports.target.assertSubmissionAvailable.bind(ports.target) : undefined,
    accept = typeof ports.target?.accept === "function" ? ports.target.accept.bind(ports.target) : undefined,
    read = typeof ports.target?.readOriginal === "function" ? ports.target.readOriginal.bind(ports.target) : undefined;
  const requireKeys = () => {
    try {
      if (intentPublicKey === observationPublicKey) throw new Error("信任根须分离");
      return { intent: trustedKey(intentPublicKey), receipt: trustedKey(observationPublicKey) };
    } catch { throw new CoreAccessError("core_unavailable", "可信部署缺少分离的签发和目标观察信任根"); }
  };
  const assertSubmissionAvailable = async () => {
    if (!authorize || !revalidate || !issue || !accept || !read)
      throw new CoreAccessError("core_unavailable", "新部署缺少原权威、签发或独立结果读取");
    requireKeys();
    await issueAvailable?.();
    await submissionAvailable?.();
  };
  const grants = new WeakMap<CorePackageDeploymentAuthorization, { transaction: PlatformCoreTransaction;
    decision: CorePackageDeploymentDecision; recordSha256: string }>();
  const time = (from: string, until: string) => {
    const at = now(), start = Date.parse(from), end = Date.parse(until);
    if (!Number.isSafeInteger(at) || !Number.isFinite(start) || !Number.isFinite(end) || at < start || at >= end || start >= end)
      throw new CoreAccessError("denied", "原部署依据不在有效时间内");
  };
  const signature = (key: ReturnType<typeof trustedKey>, value: { payload: unknown; signature: string }) => {
    if (!verify(null, Buffer.from(requestFingerprint(value.payload), "ascii"), key, Buffer.from(value.signature, "hex")))
      throw new CoreAccessError("denied", "原部署签名无法核实");
  };
  return {
    id: targetId,
    assertSubmissionAvailable,
    async authorize(transaction, operation, record, review) {
      if (!authorize) throw new CoreAccessError("core_unavailable", "新部署缺少原部署权威");
      await assertSubmissionAvailable();
      const op = CorePackageDeploymentOperationSchema.parse(operation), candidate = CorePackagePreparationRecordSchema.parse(record);
      if (!transaction || "$transaction" in transaction || op.executorId !== targetId || candidate.sha256 !== op.sha256
        || candidate.sha256 !== requestFingerprint(candidate.plan) || !review || review.status !== "checked"
        || review.sha256 !== op.sha256 || review.targetId !== targetId
        || !Number.isFinite(Date.parse(review.validUntil))
        || review.candidateLockSha256 !== candidate.plan.files.find(file => file.file === "deployment/core.deployment.lock.json")?.sha256)
        throw new CoreAccessError("revision_conflict", "派发须绑定原事务、目标和同一份已核交付材料");
      if (!CoreArtifactHashSchema.safeParse(review.baseBuildSha256).success || !CoreArtifactHashSchema.safeParse(review.candidateBuildSha256).success)
        throw new CoreAccessError("core_unavailable", "新部署缺少已核的两版原构建身份");
      const decision = CorePackageDeploymentDecisionSchema.parse(await authorize(transaction, structuredClone(op), structuredClone(candidate), structuredClone(review)));
      if (decision.targetId !== targetId || !isDeepStrictEqual(decision.operation, op)
        || decision.baseLockSha256 !== review.baseLockSha256 || decision.candidateLockSha256 !== review.candidateLockSha256
        || decision.baseBuildSha256 !== review.baseBuildSha256 || decision.candidateBuildSha256 !== review.candidateBuildSha256
        || !isDeepStrictEqual(decision.baseLock, candidate.plan.base) || !isDeepStrictEqual(decision.candidateLock, candidate.plan.candidate)
        || Date.parse(decision.validUntil) > Date.parse(review.validUntil))
        throw new CoreAccessError("revision_conflict", "部署决定与原主体、批准、候选或维护窗口不一致");
      time(decision.checkedAt, decision.validUntil);
      const authorization = Object.freeze({}) as CorePackageDeploymentAuthorization;
      grants.set(authorization, { transaction, decision: structuredClone(decision), recordSha256: requestFingerprint(candidate) });
      return authorization;
    },
    async revalidateAuthorization(authorization) {
      const grant = grants.get(authorization);
      if (!grant || !revalidate) throw new CoreAccessError("denied", "持久派发前缺少原短时部署依据");
      const assertCurrent = () => {
        if (grants.get(authorization) !== grant) throw new CoreAccessError("denied", "原短时部署依据已结束");
        time(grant.decision.checkedAt, grant.decision.validUntil);
      };
      assertCurrent();
      await revalidate(grant.transaction, structuredClone(grant.decision));
      // 返回同步断言，调用方跨过此 Promise 的等待后、落盘前仍须即时核时。
      return assertCurrent;
    },
    async submit(operation, record, authorization) {
      const grant = authorization && grants.get(authorization);
      if (authorization) grants.delete(authorization);
      if (!grant || !isDeepStrictEqual(grant.decision.operation, operation) || grant.recordSha256 !== requestFingerprint(record))
        throw new CoreAccessError("denied", "新部署缺少当前首次回调的原授权依据");
      time(grant.decision.checkedAt, grant.decision.validUntil);
      if (!revalidate || !issue || !accept) throw new CoreAccessError("core_unavailable", "原部署提交端口不可用");
      await issueAvailable?.();
      await submissionAvailable?.();
      await revalidate(grant.transaction, structuredClone(grant.decision));
      const payload = CorePackageDeploymentIntentPayloadSchema.parse({ ...grant.decision, format: "core-deployment-intent-1", issuedAt: new Date(now()).toISOString() });
      // 异步复权可能跨过原窗口；必须在调用签发方前再次同步验时。
      time(grant.decision.checkedAt, grant.decision.validUntil);
      const intent = CorePackageSignedDeploymentIntentSchema.parse(await issue(structuredClone(payload)));
      if (!isDeepStrictEqual(intent.payload, payload)) throw new CoreAccessError("revision_conflict", "签发方返回了另一份部署意图");
      signature(requireKeys().intent, intent);
      await revalidate(grant.transaction, structuredClone(grant.decision));
      time(intent.payload.issuedAt, intent.payload.validUntil);
      await accept(structuredClone(intent));
    },
    releaseAuthorization(authorization) { grants.delete(authorization); },
    async observe(operation) {
      const op = CorePackageDeploymentOperationSchema.parse(operation);
      if (op.executorId !== targetId) throw new CoreAccessError("revision_conflict", "原派发属于另一受管目标");
      if (!read) throw new CoreAccessError("core_unavailable", "目标原结果读取尚未装配");
      const receipt = CorePackageSignedDeploymentObservationSchema.parse(await read(structuredClone(op)));
      signature(trustedKey(observationPublicKey), receipt);
      const { payload } = receipt, result = payload.observation;
      if (payload.targetId !== targetId || !isDeepStrictEqual(payload.operation, op) || result.sha256 !== op.sha256
        || result.dispatchId !== op.dispatchId || payload.verification.status !== result.status
        || result.status === "succeeded" && !isDeepStrictEqual(result.current, payload.candidateLock)
        || result.status === "failed" && !isDeepStrictEqual(result.current, payload.baseLock))
        throw new CoreAccessError("revision_conflict", "目标原收据、实际锁或核验依据不一致");
      time(payload.observedAt, payload.validUntil);
      if (result.status === "succeeded" || result.status === "failed") {
        const actualBuild = payload.verification.status === "succeeded" || payload.verification.status === "failed"
          ? payload.verification.buildSha256 : undefined;
        // 旧收据仍可核身份和原号，但源码锁及互相相等的 releaseId 不证明运行了哪份编译产物。
        if (!payload.baseBuildSha256 || !payload.candidateBuildSha256 || !actualBuild)
          return { status: "unknown", sha256: op.sha256, dispatchId: op.dispatchId };
        if (actualBuild !== (result.status === "succeeded" ? payload.candidateBuildSha256 : payload.baseBuildSha256))
          throw new CoreAccessError("revision_conflict", "原收据的实际运行构建与原部署决定不一致");
      }
      return result;
    }
  };
}
