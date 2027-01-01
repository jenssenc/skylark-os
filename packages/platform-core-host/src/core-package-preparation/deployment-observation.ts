/** 独立受管目标的原号取证与观察签发。复用目标原读交来的已受理意图，不另读受理文件、
 * 建账或执行发布；实际发布、运行锁、健康和冒烟只取受管方原观察权威，私钥不进入本模块。 */
import { createPublicKey, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CoreAccessError } from "@rental-os/core-host";
import { CoreArtifactHashSchema, CoreDeploymentLockSchema } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CorePackageDeploymentOperationSchema, type CorePackageDeploymentOperation } from "./deployment-ports";
import type { CorePackageDeploymentTargetObservation } from "./deployment-target";
import { CorePackageDeploymentRecoveryEvidenceSchema, CorePackageSignedDeploymentIntentSchema, CorePackageSignedDeploymentObservationSchema,
  type CorePackageSignedDeploymentObservation } from "./trusted-deployment";

const reference = CorePackageDeploymentOperationSchema.shape.executorId;
const evidence = z.object({ targetId: reference, operation: CorePackageDeploymentOperationSchema,
  acceptedIntentSha256: CoreArtifactHashSchema, observationId: reference,
  observedAt: z.string().datetime(), validUntil: z.string().datetime() }).strict();
const publication = z.discriminatedUnion("status", [
  evidence.extend({ status: z.literal("published"), receipt: reference, releaseId: reference, lockSha256: CoreArtifactHashSchema, buildSha256: CoreArtifactHashSchema.optional() }).strict(),
  evidence.extend({ status: z.literal("failed"), receipt: reference }).strict(),
  evidence.extend({ status: z.literal("pending") }).strict(), evidence.extend({ status: z.literal("unknown") }).strict()
]);
const runtime = evidence.extend({ releaseId: reference, lock: CoreDeploymentLockSchema,
  lockSha256: CoreArtifactHashSchema, buildSha256: CoreArtifactHashSchema.optional(), unsettledChange: z.boolean() }).strict();
const check = evidence.extend({ releaseId: reference, lockSha256: CoreArtifactHashSchema,
  buildSha256: CoreArtifactHashSchema.optional(), receipt: reference, status: z.enum(["passed", "failed", "unknown"]) }).strict();
const unchanged = evidence.extend({ lockSha256: CoreArtifactHashSchema, buildSha256: CoreArtifactHashSchema.optional(), receipt: reference, unsettledChange: z.literal(false) }).strict();
const factsSchema = evidence.extend({ publication: publication.nullable(), runtime: runtime.nullable(),
  health: check.nullable(), smoke: check.nullable(), unchanged: unchanged.nullable(),
  recovery: CorePackageDeploymentRecoveryEvidenceSchema.nullable().optional() }).strict();

/** 受管方对同一原发布的一致观察；每份凭证须带原号、原受理指纹、观察组和独立有效期。
 * null 是缺来源，不能填候选预检或把缺失当通过。lockSha256 是实际原文件摘要，非 JSON 重算值。
 * buildSha256 是实际构建原凭证的 payload 指纹（含 API/Web），不从意图、源码锁或 releaseId 回填；缺失不确认终态。
 * unchanged 只接原发布权威对本次从未切换的证明，不是当前又回到基线的快照；
 * 已切换或无法证明未切换时须为 null。recovery 仅接同号原批准及已执行恢复的独立原件投影，
 * 与 unchanged 互斥；缺实际批准、执行、数据/迁移或未结业务来源时为 null 或省略，不生成恢复事实。 */
export type CorePackageDeploymentObservationFacts = z.infer<typeof factsSchema>;
export interface CorePackageDeploymentObservationAuthority {
  readonly targetId: string;
  /** 由目标现行身份和原观察读权进入，持有原观察的一致性围栏，不取得新部署权。
   * read 只取原发布及实际运行凭证；revalidate 复核当前身份/读权及该观察组。
   * 不能接受 Web 提交的结果、回显候选或以本地没有记录推断原操作未执行。 */
  withOriginal<T>(operation: CorePackageDeploymentOperation, work: (source: {
    readonly targetId: string; read(): Promise<CorePackageDeploymentObservationFacts>; revalidate(): Promise<void>;
  }) => Promise<T>): Promise<T>;
}
export interface CorePackageDeploymentObservationSigner {
  readonly targetId: string;
  /** 受管进程静态接入的独立观察签名设施，只签本模块核过的原收据。
   * 使用与原消费者相同的 Ed25519 / requestFingerprint ASCII 摘要，不能复用意图签发私钥。 */
  signObservation(payload: CorePackageSignedDeploymentObservation["payload"]): Promise<CorePackageSignedDeploymentObservation>;
}

const conflict = () => new CoreAccessError("operation_conflict", "原发布、运行锁或观察凭证无法核同，只能核原派发号");
const unavailable = () => new CoreAccessError("core_unavailable", "受管目标缺少原观察权威或独立观察签名设施");
function publicKey(value: string) {
  try {
    const key = createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519" || key.export({ type: "spki", format: "der" }).toString("base64") !== value) throw unavailable();
    return key;
  } catch { throw unavailable(); }
}

/** 注入 createCorePackageDeploymentTarget({ observation })，不注入 Web。原受理及同存储
 * 双向绑定由该目标入口核对；本提供方验原签名并核受管事实。旧意图到期或停新不妨碍独立原读。
 * 本模块没有密钥加载、发布命令、恢复、自动重试或收据状态存储；缺真实提供方须保持缺配。 */
export function createCorePackageDeploymentObservation(input: {
  targetId: string; intentPublicKey: string; observationPublicKey: string;
  authority: CorePackageDeploymentObservationAuthority; signer: CorePackageDeploymentObservationSigner; now?: () => number;
}): CorePackageDeploymentTargetObservation {
  const targetId = reference.parse(input.targetId), now = input.now ?? Date.now;
  if (input.intentPublicKey === input.observationPublicKey || input.authority?.targetId !== targetId || input.signer?.targetId !== targetId)
    throw unavailable();
  const intentKey = publicKey(input.intentPublicKey), observationKey = publicKey(input.observationPublicKey);
  const access = input.authority?.withOriginal?.bind(input.authority), sign = input.signer?.signObservation?.bind(input.signer);
  if (!access || !sign) throw unavailable();
  function signature(key: ReturnType<typeof publicKey>, value: { payload: unknown; signature: string }) {
    if (!verify(null, Buffer.from(requestFingerprint(value.payload), "ascii"), key, Buffer.from(value.signature, "hex")))
      throw new CoreAccessError("denied", "目标无法核实原受理或观察签名");
  }
  function time(from: number, until: number) {
    const at = now();
    if (!Number.isSafeInteger(at) || !Number.isFinite(from) || !Number.isFinite(until) || from >= until || at < from || at >= until)
      throw new CoreAccessError("denied", "原观察凭证不在有效期内");
  }
  return {
    async readOriginal(value, acceptedIntent) {
      const operation = CorePackageDeploymentOperationSchema.parse(value), accepted = CorePackageSignedDeploymentIntentSchema.parse(acceptedIntent);
      const original = accepted.payload, intentSha256 = requestFingerprint(accepted);
      if (operation.executorId !== targetId || original.targetId !== targetId || !isDeepStrictEqual(original.operation, operation)
        || Date.parse(operation.requestedAt) > Date.parse(original.checkedAt) || Date.parse(original.checkedAt) > Date.parse(original.issuedAt)
        || Date.parse(original.issuedAt) >= Date.parse(original.validUntil)) throw conflict();
      signature(intentKey, accepted); // 原意图只验身份和绑定，不借用其已结束的新办时限。
      let active = true, entered = false, completed: CorePackageSignedDeploymentObservation | undefined;
      try {
        const returned = await access(structuredClone(operation), async source => {
          if (!active || entered) throw conflict();
          entered = true;
          if (source?.targetId !== targetId || typeof source.read !== "function" || typeof source.revalidate !== "function") throw unavailable();
          const read = source.read.bind(source), revalidate = source.revalidate.bind(source);
          const current = async () => {
            if (!active) throw conflict();
            await revalidate();
            if (!active) throw conflict();
          };
          await current();
          const facts = factsSchema.parse(await read()), items = [facts, facts.publication, facts.runtime, facts.health, facts.smoke, facts.unchanged,
            ...Object.values(facts.recovery ?? {})].filter((item): item is NonNullable<typeof item> => item !== null);
          if (facts.recovery && facts.unchanged) throw conflict();
          let from = Date.parse(original.issuedAt), until = Infinity;
          for (const item of items) {
            if (item.targetId !== targetId || !isDeepStrictEqual(item.operation, operation) || item.acceptedIntentSha256 !== intentSha256
              || item.observationId !== facts.observationId || Date.parse(item.observedAt) < Date.parse(original.issuedAt)) throw conflict();
            from = Math.max(from, Date.parse(item.observedAt));
            until = Math.min(until, Date.parse(item.validUntil));
          }
          time(from, until);
          const running = facts.runtime, published = facts.publication;
          for (const proof of [facts.health, facts.smoke]) {
            if (proof && running && (proof.releaseId !== running.releaseId || proof.lockSha256 !== running.lockSha256
              || proof.buildSha256 && running.buildSha256 && proof.buildSha256 !== running.buildSha256)) throw conflict();
          }
          if (facts.unchanged && running && (facts.unchanged.lockSha256 !== running.lockSha256
            || facts.unchanged.buildSha256 && running.buildSha256 && facts.unchanged.buildSha256 !== running.buildSha256)) throw conflict();
          const recovery = facts.recovery;
          if (recovery && (published?.status !== "failed" || recovery.execution.failureReceipt !== published.receipt
            || recovery.approval.lockSha256 !== original.baseLockSha256 || recovery.approval.buildSha256 !== original.baseBuildSha256
            || Date.parse(recovery.execution.startedAt) < Date.parse(original.issuedAt)
            || running && (recovery.execution.releaseId !== running.releaseId || recovery.execution.lockSha256 !== running.lockSha256
              || recovery.execution.buildSha256 !== running.buildSha256)
            || [running, facts.health, facts.smoke].some(item => item && Date.parse(item.observedAt) < Date.parse(recovery.execution.completedAt))))
            throw conflict();
          const query = { sha256: operation.sha256, dispatchId: operation.dispatchId };
          let observation: CorePackageSignedDeploymentObservation["payload"]["observation"] = { ...query, status: "unknown" };
          let verification: CorePackageSignedDeploymentObservation["payload"]["verification"] = { status: "unknown" };
          if (published?.status === "pending") {
            observation = { ...query, status: "pending" }; verification = { status: "pending" };
          } else if (published?.status === "published" && running && running.unsettledChange === false
            && original.baseBuildSha256 && original.candidateBuildSha256
            && published.releaseId === running.releaseId && published.lockSha256 === original.candidateLockSha256
            && running.lockSha256 === original.candidateLockSha256 && isDeepStrictEqual(running.lock, original.candidateLock)
            && published.buildSha256 === original.candidateBuildSha256 && running.buildSha256 === original.candidateBuildSha256
            && facts.health?.buildSha256 === original.candidateBuildSha256 && facts.smoke?.buildSha256 === original.candidateBuildSha256
            && facts.health?.status === "passed" && facts.smoke?.status === "passed") {
            observation = { ...query, status: "succeeded", receipt: published.receipt, current: running.lock };
            verification = { status: "succeeded", healthReceipt: facts.health.receipt, smokeReceipt: facts.smoke.receipt, buildSha256: running.buildSha256 };
          } else if (published?.status === "failed" && running && running.unsettledChange === false
            && original.baseBuildSha256 && original.candidateBuildSha256
            && running.lockSha256 === original.baseLockSha256 && isDeepStrictEqual(running.lock, original.baseLock)
            && running.buildSha256 === original.baseBuildSha256 && facts.unchanged?.buildSha256 === original.baseBuildSha256
            && facts.unchanged.lockSha256 === original.baseLockSha256) {
            observation = { ...query, status: "failed", receipt: published.receipt, current: running.lock };
            verification = { status: "failed", unchangedReceipt: facts.unchanged.receipt, unsettledChange: false, buildSha256: running.buildSha256 };
          } else if (published?.status === "failed" && running && running.unsettledChange === false
            && original.baseBuildSha256 && original.candidateBuildSha256
            && running.lockSha256 === original.baseLockSha256 && isDeepStrictEqual(running.lock, original.baseLock)
            && running.buildSha256 === original.baseBuildSha256 && recovery?.compatibility.status === "compatible"
            && recovery.business.status === "verified" && recovery.business.unsettledChange === false
            && facts.health?.status === "passed" && facts.smoke?.status === "passed"
            && facts.health.buildSha256 === original.baseBuildSha256 && facts.smoke.buildSha256 === original.baseBuildSha256) {
            observation = { ...query, status: "failed", receipt: published.receipt, current: running.lock };
            verification = { status: "failed", recovery, healthReceipt: facts.health.receipt, smokeReceipt: facts.smoke.receipt,
              unsettledChange: false, buildSha256: running.buildSha256 };
          }
          const payload = CorePackageSignedDeploymentObservationSchema.shape.payload.parse({
            format: "core-deployment-receipt-1", targetId, operation, baseLockSha256: original.baseLockSha256,
            candidateLockSha256: original.candidateLockSha256, baseLock: original.baseLock, candidateLock: original.candidateLock,
            ...(original.baseBuildSha256 ? { baseBuildSha256: original.baseBuildSha256 } : {}),
            ...(original.candidateBuildSha256 ? { candidateBuildSha256: original.candidateBuildSha256 } : {}),
            observedAt: new Date(from).toISOString(), validUntil: new Date(until).toISOString(), observation, verification
          });
          await current(); time(from, until);
          const receipt = CorePackageSignedDeploymentObservationSchema.parse(await sign(structuredClone(payload)));
          if (!isDeepStrictEqual(receipt.payload, payload)) throw conflict();
          signature(observationKey, receipt);
          // 签名设施是异步边界；原事实或读权改变时，不把已取得的正文交出。
          if (!isDeepStrictEqual(factsSchema.parse(await read()), facts)) throw conflict();
          await current(); time(from, until);
          completed = receipt;
          return structuredClone(receipt);
        });
        if (!completed || !isDeepStrictEqual(returned, completed)) throw conflict();
        time(Date.parse(completed.payload.observedAt), Date.parse(completed.payload.validUntil));
        return structuredClone(completed);
      } finally { active = false; }
    }
  };
}
