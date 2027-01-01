/** 已核收的发行、目标观察与批准分别验签。只读取受管材料，不从候选选择信任根、
 * 访问 CI、签发授权或调用目标。实际部署仍须独立授权和观察原派发。 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CoreArtifactHashSchema as hash, CoreSourceSchema, CoreVersionRangeSchema,
  compareCoreReleaseVersions, isCoreVersionSupported, type CoreDeploymentLock } from "@rental-os/core-contracts";
import { CORE_ARCHIVE_LIMITS, readCoreArchive } from "@rental-os/core-contracts/archive";
import { CoreAccessError } from "@rental-os/core-host";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { readCorePackageOrdinaryFile } from "../core-package-preflight/archive-source";
import { CorePackageDeploymentOperationSchema, CorePackageDeploymentReviewSchema,
  type CorePackageDeploymentMaterialsSource } from "./deployment-ports";

const reference = CorePackageDeploymentOperationSchema.shape.executorId;
const positive = z.number().int().positive().safe();
const publicKey = z.string().length(60).base64(); // Ed25519 SPKI DER
const targetSchema = z.object({
  format: z.literal("platform-deployment-target-1"), targetId: reference, directory: z.string().refine(isAbsolute),
  repository: CoreSourceSchema.shape.repository, repositoryId: positive, workflowId: positive,
  workflowPath: z.string().regex(/^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/),
  versions: CoreVersionRangeSchema, releaseKey: publicKey, approvalKey: publicKey, observationKey: publicKey,
  maxObservationAgeMs: positive
}).strict();
const signed = <T extends z.ZodTypeAny>(payload: T) => z.object({
  payload, signature: z.string().length(128).regex(/^[a-f0-9]+$/)
}).strict();
const repository = z.object({ id: positive }).strict();
const buildSchema = signed(z.object({
  format: z.literal("platform-deployment-build-1"), source: CoreSourceSchema,
  platformSha256: hash, lockSha256: hash, apiSha256: hash, webSha256: hash,
  run: z.object({ id: positive, run_attempt: positive, workflow_id: positive, path: z.string(),
    repository, head_repository: repository, head_sha: CoreSourceSchema.shape.commit,
    head_branch: z.literal("main"), event: z.enum(["push", "workflow_dispatch"]),
    status: z.literal("completed"), conclusion: z.literal("success") }).strict()
}).strict());
const binding = { targetId: reference, baseBuildSha256: hash, candidateBuildSha256: hash };
const evidenceSchema = z.object({
  base: buildSchema, candidate: buildSchema,
  approval: signed(CorePackageDeploymentReviewSchema.extend({ ...binding,
    format: z.literal("core-deployment-approval-1"), actor: CorePackageDeploymentOperationSchema.shape.actor,
    decision: z.literal("approved"), startsAt: z.string().datetime(), expiresAt: z.string().datetime()
  }).strict()),
  observation: signed(z.object({ ...binding, format: z.literal("core-deployment-observation-1"),
    observedAt: z.string().datetime(), currentReceipt: reference, health: z.literal("healthy"),
    candidateCheckReceipt: reference, candidateCheck: z.literal("passed"),
    recoveryReceipt: reference, recovery: z.literal("compatible"), unsettledChange: z.literal(false)
  }).strict())
}).strict();

type Target = z.infer<typeof targetSchema>;
type Files = ReadonlyMap<string, Uint8Array>;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function requireSignature(key: string, evidence: { payload: unknown; signature: string }) {
  const publicKey = createPublicKey({ key: Buffer.from(key, "base64"), type: "spki", format: "der" });
  const identity = requestFingerprint(evidence.payload);
  if (publicKey.asymmetricKeyType !== "ed25519" || publicKey.export({ type: "spki", format: "der" }).toString("base64") !== key
    || !verify(null, Buffer.from(identity, "ascii"), publicKey, Buffer.from(evidence.signature, "hex")))
    throw new CoreAccessError("denied", "交付材料签名与当前受信来源不符");
  return identity;
}

function verifyBuild(target: Target, evidence: z.infer<typeof buildSchema>, lock: CoreDeploymentLock) {
  const identity = requireSignature(target.releaseKey, evidence);
  const { source, platformSha256, run } = evidence.payload;
  if (source.repository !== target.repository || !isDeepStrictEqual(source, lock.platform.source)
    || platformSha256 !== lock.platform.sha256 || run.head_sha !== source.commit
    || run.repository.id !== target.repositoryId || run.head_repository.id !== target.repositoryId
    || run.workflow_id !== target.workflowId || run.path !== target.workflowPath)
    throw new CoreAccessError("revision_conflict", "交付材料未绑定同一发行来源、原归档和受信 CI");
  return identity;
}

/** 原运行包作为可恢复版本。仅核无数据变化的底座前进更新；其余组合须由所属宿主提供对应读口。 */
export function createPublicDeploymentMaterials(input: {
  configuration: string; currentReceiptFile: string; now?: () => number;
  readBase(): Promise<{ lock: CoreDeploymentLock; files: Files; receiptSha256: string | undefined } | undefined>;
  checkArchive(archive: Files, source: Files, lock: CoreDeploymentLock, lockSha256: string): string;
}): CorePackageDeploymentMaterialsSource {
  const now = input.now ?? Date.now;
  return {
    async read(record, artifact) {
      try {
        const target = targetSchema.parse(JSON.parse(input.configuration));
        if (new Set([target.releaseKey, target.approvalKey, target.observationKey]).size !== 3)
          throw new CoreAccessError("denied", "发行、维护批准和目标观察须分别固定受信来源");
        const { base, candidate } = record.plan;
        if (record.sha256 !== requestFingerprint(record.plan) || artifact.kind !== "platform"
          || record.plan.artifact.kind !== "platform" || !isDeepStrictEqual(record.plan.artifact.release, artifact.release)
          || !isDeepStrictEqual(candidate.platform, artifact.release) || record.plan.request.operation !== "update"
          || record.plan.request.package.kind !== "platform" || !isDeepStrictEqual(candidate, { ...base, platform: artifact.release })
          || base.cores.length || base.dataCapabilities?.length
          || !isDeepStrictEqual(base.platform.data, candidate.platform.data)
          || compareCoreReleaseVersions(base.platform.versions.platform, candidate.platform.versions.platform) >= 0
          || ![base, candidate].every(lock => isCoreVersionSupported(lock.platform.versions.platform, target.versions)))
          throw new CoreAccessError("revision_conflict", "目标只支持指定版本范围内、原数据不变的零 Core 底座更新");
        const dir = join(target.directory, record.sha256);
        const readEvidence = () => readCorePackageOrdinaryFile(join(dir, "review.json"), 64 * 1024);
        const bytes = await readEvidence();
        const evidence = evidenceSchema.parse(JSON.parse(bytes.toString("utf8")));
        const baseBuild = verifyBuild(target, evidence.base, base), candidateBuild = verifyBuild(target, evidence.candidate, candidate);
        requireSignature(target.approvalKey, evidence.approval);
        requireSignature(target.observationKey, evidence.observation);
        const { payload: approval } = evidence.approval, { payload: observation } = evidence.observation;
        const previous = evidence.base.payload, next = evidence.candidate.payload;
        const lockFile = record.plan.files.find(item => item.file === "deployment/core.deployment.lock.json");
        if (next.lockSha256 !== lockFile?.sha256 || approval.sha256 !== record.sha256
          || [approval, observation].some(value => value.targetId !== target.targetId
            || value.baseBuildSha256 !== baseBuild || value.candidateBuildSha256 !== candidateBuild))
          throw new CoreAccessError("revision_conflict", "目标、两版构建与原候选、批准或观察记录不匹配");
        const active = await input.readBase();
        if (!active?.receiptSha256) throw new CoreAccessError("core_unavailable", "当前宿主缺少已核的在用编译收据");
        if (!isDeepStrictEqual(active.lock, base)) throw new CoreAccessError("revision_conflict", "实际运行组合与原锁不一致");
        const check = async (name: "base" | "candidate", source: Files, lock: CoreDeploymentLock) => {
          const { apiSha256, webSha256, lockSha256 } = evidence[name].payload;
          const read = (file: string, sha256: string) => readCorePackageOrdinaryFile(join(dir, name, file), CORE_ARCHIVE_LIMITS.totalBytes)
            .then(bytes => readCoreArchive(bytes, sha256).files);
          const receipt = input.checkArchive(await read("platform-host.tgz", apiSha256), source, lock, lockSha256);
          const web = await read("web.tgz", webSha256);
          if (!web.get("index.html")?.length) throw new Error("Web 缺少入口");
          return receipt;
        };
        const receipt = await check("base", active.files, base);
        if (receipt !== active.receiptSha256) throw new CoreAccessError("revision_conflict", "恢复包与在用编译收据不一致");
        await check("candidate", readCoreArchive(artifact.bytes, candidate.platform.sha256).files, candidate);
        const observedAt = Date.parse(observation.observedAt);
        const expiresAt = Math.min(Date.parse(approval.expiresAt), observedAt + target.maxObservationAgeMs);
        return {
          async revalidate(actor, approvalReference) {
            if (!isDeepStrictEqual(actor, approval.actor) || approval.approvalReference !== approvalReference)
              throw new CoreAccessError("denied", "批准引用或经办主体不匹配");
            // 大包按原签名固定；锁内只重读在用编译收据及可撤回的原批准、目标观察。
            try {
              const current = await readCorePackageOrdinaryFile(input.currentReceiptFile, 8 * 1024 * 1024);
              if (digest(current) !== receipt || !(await readEvidence()).equals(bytes)) throw new Error("材料已变化");
            } catch { throw new CoreAccessError("revision_conflict", "在用编译收据或目标材料不可核同"); }
            const at = now();
            if (!Number.isSafeInteger(at) || at < Date.parse(approval.startsAt) || at < observedAt || at >= expiresAt)
              throw new CoreAccessError("denied", "维护批准或目标观察不在有效期内");
            return { status: "checked", deployment: "pending", sha256: record.sha256, targetId: target.targetId,
              baseLockSha256: previous.lockSha256, candidateLockSha256: next.lockSha256,
              baseBuildSha256: baseBuild, candidateBuildSha256: candidateBuild,
              currentReceipt: observation.currentReceipt, recoveryReceipt: observation.recoveryReceipt,
              validUntil: new Date(expiresAt).toISOString() };
          }
        };
      } catch (error) {
        if (error instanceof CoreAccessError) throw error;
        throw new CoreAccessError("core_unavailable", "目标配置、签名、编译材料或恢复证据缺失或无效");
      }
    }
  };
}
