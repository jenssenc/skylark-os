/** 独立受管签发方的单次原号签发。重读原双向绑定和候选，复用原材料及当前权威；
 * 私钥仅由签发进程注入，不加载密钥、提供 Web 路由、签任意摘要或执行部署。 */
import { createHash, createPublicKey, KeyObject, sign } from "node:crypto";
import { closeSync, fsyncSync, fstatSync, lstatSync, openSync, writeFileSync, type Stats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CoreAccessError } from "@rental-os/core-host";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CorePackageArtifactSchema, type CorePackageArtifactSource } from "../core-package-preflight/ports";
import { CorePackagePreparationRecordSchema, type CorePackagePreparationRecord } from "./ports";
import { CorePackageDeploymentOperationSchema, CorePackageDeploymentReviewResultSchema,
  type CorePackageDeploymentMaterialsSource, type CorePackageDeploymentReview } from "./deployment-ports";
import { createCorePackagePreparationFileStore } from "./file-store";
import { CorePackageDeploymentDecisionSchema, CorePackageDeploymentIntentPayloadSchema, CorePackageSignedDeploymentIntentSchema,
  type CorePackageDeploymentDecision, type CorePackageSignedDeploymentIntent, type CorePackageTrustedDeploymentPorts } from "./trusted-deployment";

/** 独立来源按 authorityReference 取原决定，核当前调用方确为原主体、目标部署权、软件许可、
 * 批准及维护时限。仅原权威确认当前首次提交回调和未开始签发仍可核验时进入；unknown 或
 * 重启不可因本地没有尝试文件而补签。原围栏覆盖整个回调，复权不消费批准，不回显请求充当依据。 */
export interface CorePackageDeploymentIssuerAuthority {
  withFirstIssue<T>(requested: CorePackageDeploymentDecision, record: CorePackagePreparationRecord, review: CorePackageDeploymentReview,
    work: (current: CorePackageDeploymentDecision, revalidate: () => Promise<void>) => Promise<T>): Promise<T>;
}

const conflict = () => new CoreAccessError("operation_conflict", "原签发依据或签发尝试不可核同，只能核原派发号");
const unavailable = () => new CoreAccessError("core_unavailable", "独立签发方缺少当前权威、原材料或受管签名设施");
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;

/** 仅独立签发进程使用此服务端子路径。directory 是原 FileStore 根，须已具备完整双向
 * 原件和候选；原号未知不创建绑定。签发尝试只阻止重复，不是新部署账、许可或恢复票据。 */
export function createCorePackageDeploymentIssuer(input: {
  targetId: string; directory: string; intentPublicKey: string; signingKey: KeyObject;
  artifacts: CorePackageArtifactSource; materials: CorePackageDeploymentMaterialsSource;
  authority: CorePackageDeploymentIssuerAuthority; now?: () => number;
}): CorePackageTrustedDeploymentPorts["signer"] {
  const targetId = CorePackageDeploymentOperationSchema.shape.executorId.parse(input.targetId);
  if (!isAbsolute(input.directory)) throw unavailable();
  const directory = resolve(input.directory), store = createCorePackagePreparationFileStore({ directory }), now = input.now ?? Date.now;
  const key = input.signingKey;
  try {
    if (!(key instanceof KeyObject) || key.type !== "private" || key.asymmetricKeyType !== "ed25519"
      || createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64") !== input.intentPublicKey) throw unavailable();
  } catch { throw unavailable(); }
  const readArtifact = typeof input.artifacts?.read === "function" ? input.artifacts.read.bind(input.artifacts) : undefined,
    artifactAccess = input.artifacts?.authorize?.bind(input.artifacts);
  const readMaterials = typeof input.materials?.read === "function" ? input.materials.read.bind(input.materials) : undefined,
    access = typeof input.authority?.withFirstIssue === "function" ? input.authority.withFirstIssue.bind(input.authority) : undefined;
  // 仅核实际捕获的必需参加者，不读取候选或取得当前签发权；供原派发占号前停新。
  function issueSources() {
    if (!readArtifact || !readMaterials || !access) throw unavailable();
    return { readArtifact, readMaterials, access };
  }
  const time = (payload: CorePackageSignedDeploymentIntent["payload"]) => {
    const at = now(), checked = Date.parse(payload.checkedAt), issued = Date.parse(payload.issuedAt), until = Date.parse(payload.validUntil);
    if (!Number.isSafeInteger(at) || Date.parse(payload.operation.requestedAt) > checked || checked > issued || issued > at || at >= until)
      throw new CoreAccessError("denied", "原部署决定或维护窗口已不允许签发");
  };
  const original = (payload: CorePackageSignedDeploymentIntent["payload"]) => {
    const operation = payload.operation;
    if (payload.targetId !== targetId || operation.executorId !== targetId
      || !isDeepStrictEqual(store.readDeployment(operation.sha256), operation)
      || !store.readDeploymentById || !isDeepStrictEqual(store.readDeploymentById(operation.dispatchId), operation)) throw conflict();
  };
  const candidate = (payload: CorePackageSignedDeploymentIntent["payload"]) => {
    original(payload);
    const saved = store.read(payload.operation.sha256);
    if (saved.status !== "recorded") throw unavailable();
    const record = CorePackagePreparationRecordSchema.parse(saved.record);
    if (record.sha256 !== payload.operation.sha256 || requestFingerprint(record.plan) !== record.sha256
      || !isDeepStrictEqual(record.plan.base, payload.baseLock) || !isDeepStrictEqual(record.plan.candidate, payload.candidateLock)
      || Date.parse(record.preparedAt) > Date.parse(payload.operation.requestedAt)
      || record.plan.files.find(file => file.file === "deployment/core.deployment.lock.json")?.sha256 !== payload.candidateLockSha256) throw conflict();
    return record;
  };
  const reviewFor = (payload: CorePackageSignedDeploymentIntent["payload"], value: unknown) => {
    const review = CorePackageDeploymentReviewResultSchema.parse(value);
    if (review.status !== "checked" || review.sha256 !== payload.operation.sha256 || review.targetId !== targetId
      || review.baseLockSha256 !== payload.baseLockSha256 || review.candidateLockSha256 !== payload.candidateLockSha256
      // 同源码、同锁可有不同编译产物；新签发只认原验签材料与原决定中的完整构建指纹。
      || !payload.baseBuildSha256 || !payload.candidateBuildSha256
      || review.baseBuildSha256 !== payload.baseBuildSha256 || review.candidateBuildSha256 !== payload.candidateBuildSha256
      || Date.parse(payload.validUntil) > Date.parse(review.validUntil)) throw conflict();
    time(payload);
    return review;
  };
  function claim(payload: CorePackageSignedDeploymentIntent["payload"]) {
    original(payload);
    const root = lstatSync(directory), file = join(directory, ".deployment-issue-" + payload.operation.sha256 + ".json");
    let descriptor: number;
    try { descriptor = openSync(file, "wx", 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw conflict(); throw error; }
    try {
      const opened = fstatSync(descriptor), path = lstatSync(file);
      original(payload);
      if (!root.isDirectory() || root.isSymbolicLink() || !sameFile(root, lstatSync(directory))
        || !opened.isFile() || !path.isFile() || path.isSymbolicLink() || !sameFile(opened, path) || opened.size !== 0) throw conflict();
      writeFileSync(descriptor, JSON.stringify({ format: "core-deployment-issue-attempt-1",
        operation: payload.operation, payloadSha256: requestFingerprint(payload) }) + "\n");
      fsyncSync(descriptor);
      if (process.platform !== "win32") {
        const parent = openSync(directory, "r");
        try { fsyncSync(parent); } finally { closeSync(parent); }
      }
    } finally { closeSync(descriptor); }
    // 占用在签名前落盘。中断、空文件、签发失败或失应答均不删除、不补写、不续签。
  }
  return {
    async assertIssueAvailable() { issueSources(); },
    async issue(value) {
      const payload = CorePackageDeploymentIntentPayloadSchema.parse(value);
      time(payload);
      const { readArtifact, readMaterials, access } = issueSources();
      const record = candidate(payload), reference = record.plan.request.package.reference;
      const sourceAccess = artifactAccess ? await artifactAccess(reference) : undefined;
      if (!isDeepStrictEqual(sourceAccess?.privateRelease, record.plan.privateRelease)) throw unavailable();
      if (sourceAccess) await sourceAccess.revalidate();
      const artifact = CorePackageArtifactSchema.parse(await readArtifact(reference)), { bytes, ...summary } = artifact;
      const hash = artifact.kind === "core" ? artifact.pin.sha256 : artifact.release.sha256;
      if (!isDeepStrictEqual(summary, record.plan.artifact) || createHash("sha256").update(bytes).digest("hex") !== hash) throw conflict();
      const materials = await readMaterials(structuredClone(record), artifact);
      if (typeof materials?.revalidate !== "function") throw unavailable();
      const review = reviewFor(payload, await materials.revalidate(structuredClone(payload.operation.actor), payload.operation.approvalReference));
      const { issuedAt: _issuedAt, ...decisionFields } = payload;
      const requested = CorePackageDeploymentDecisionSchema.parse({ ...decisionFields, format: "core-deployment-decision-1" });
      let entered = 0, issued: CorePackageSignedDeploymentIntent | undefined;
      let active = true;
      try {
        const returned = await access(structuredClone(requested), structuredClone(record), structuredClone(review), async (current, revalidate) => {
          if (!active || ++entered !== 1 || typeof revalidate !== "function"
            || !isDeepStrictEqual(CorePackageDeploymentDecisionSchema.parse(current), requested)) throw conflict();
          const checkCurrent = async () => {
            if (!active) throw conflict();
            await revalidate();
            if (!active) throw conflict();
          };
          await checkCurrent();
          if (sourceAccess) await sourceAccess.revalidate();
          if (!isDeepStrictEqual(reviewFor(payload, await materials.revalidate(structuredClone(payload.operation.actor), payload.operation.approvalReference)), review)
            || !isDeepStrictEqual(candidate(payload), record)) throw conflict();
          await checkCurrent();
          // 最后一次异步复权期间候选也可能变化，签名前同步重核原字节。
          if (!isDeepStrictEqual(candidate(payload), record)) throw conflict();
          time(payload);
          claim(payload);
          original(payload); time(payload);
          // 与原平台租约相同：Ed25519 签 requestFingerprint 的 ASCII 摘要，不提供通用签名口。
          const signed = CorePackageSignedDeploymentIntentSchema.parse({ payload,
            signature: sign(null, Buffer.from(requestFingerprint(payload), "ascii"), key).toString("hex") });
          await checkCurrent();
          original(payload); time(payload);
          issued = signed;
          return structuredClone(signed);
        });
        if (entered !== 1 || !issued || !isDeepStrictEqual(returned, issued)) throw conflict();
        original(payload); time(payload);
        return structuredClone(issued);
      } finally { active = false; }
    }
  };
}
