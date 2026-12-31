/** 独立 Supervisor 的原号受理及观察边界。沿原派发存储留存不可变签名意图，
 * 不领取新任务、不切换程序或运行迁移；当前部署权和原结果必须由目标原权威提供。 */
import { createPublicKey, verify } from "node:crypto";
import { closeSync, fsyncSync, fstatSync, lstatSync, openSync, writeFileSync, type Stats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CoreAccessError } from "@rental-os/core-host";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { readCorePackageOrdinaryFile } from "../core-package-preflight/archive-source";
import { CorePackageDeploymentOperationSchema, type CorePackageDeploymentOperation } from "./deployment-ports";
import { createCorePackagePreparationFileStore } from "./file-store";
import { CorePackageSignedDeploymentIntentSchema, CorePackageSignedDeploymentObservationSchema,
  type CorePackageSignedDeploymentIntent, type CorePackageTrustedDeploymentPorts } from "./trusted-deployment";

type Target = CorePackageTrustedDeploymentPorts["target"];
export interface CorePackageDeploymentTargetAuthority {
  /** 目标沿原身份、软件许可、维护批准及部署状态核权并持有原围栏。
   * accept 须核原批准/候选/目标、当前许可与制品；read_original 仅核独立当前读权。
   * revalidate 在原围栏内复权，不消费批准、不执行切换，不能以签名代替该检查。 */
  withAccess<T>(operation: CorePackageDeploymentOperation, purpose: "accept" | "read_original",
    work: (revalidate: () => Promise<void>) => Promise<T>): Promise<T>;
}

const sameFile = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino
  && left.birthtimeMs === right.birthtimeMs;
const conflict = () => new CoreAccessError("operation_conflict", "目标原受理凭证或派发绑定无法核同，只能核原号");
const unavailable = () => new CoreAccessError("core_unavailable", "独立目标缺少当前权威或原结果来源");

/** 本模块只供受管目标静态装配，不注入 Web 或替代目标的发布/恢复生命周期。
 * directory 须为原 createCorePackagePreparationFileStore 同一根；未迁入原双向绑定的意图一律拒绝。 */
export function createCorePackageDeploymentTarget(input: {
  targetId: string; directory: string; intentPublicKey: string; observationPublicKey: string;
  authority: CorePackageDeploymentTargetAuthority; observation: Pick<Target, "readOriginal">; now?: () => number;
}): Target {
  const targetId = CorePackageDeploymentOperationSchema.shape.executorId.parse(input.targetId);
  if (!isAbsolute(input.directory)) throw unavailable();
  const directory = resolve(input.directory), store = createCorePackagePreparationFileStore({ directory });
  const intentKey = input.intentPublicKey, observationKey = input.observationPublicKey, now = input.now ?? Date.now;
  const access = input.authority?.withAccess?.bind(input.authority);
  const observe = input.observation?.readOriginal?.bind(input.observation);
  // 原双向绑定继续拥有唯一身份；这一文件仅保留该原号收到的签名，不是另一份派发队列或执行账。
  const acceptedFile = (operation: CorePackageDeploymentOperation) => join(directory, `.deployment-accepted-${operation.sha256}.json`);
  function signature(publicKey: string, value: { payload: unknown; signature: string }) {
    try {
      const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
      if (key.asymmetricKeyType !== "ed25519" || key.export({ format: "der", type: "spki" }).toString("base64") !== publicKey
        || !verify(null, Buffer.from(requestFingerprint(value.payload), "ascii"), key, Buffer.from(value.signature, "hex"))) throw unavailable();
    } catch { throw new CoreAccessError("denied", "目标无法核实原意图或原观察签名"); }
  }
  function original(operation: CorePackageDeploymentOperation) {
    if (operation.executorId !== targetId || !isDeepStrictEqual(store.readDeployment(operation.sha256), operation)) throw conflict();
  }
  function current(from: string, until: string) {
    const at = now(), start = Date.parse(from), end = Date.parse(until);
    if (!Number.isSafeInteger(at) || !Number.isFinite(start) || !Number.isFinite(end) || start >= end || at < start || at >= end)
      throw new CoreAccessError("denied", "目标原依据不在有效期内");
  }
  function intent(value: unknown, requireSignature = true) {
    const saved = CorePackageSignedDeploymentIntentSchema.parse(value);
    if (saved.payload.targetId !== targetId || saved.payload.operation.executorId !== targetId
      || Date.parse(saved.payload.checkedAt) > Date.parse(saved.payload.issuedAt)) throw conflict();
    if (requireSignature) {
      if (intentKey === observationKey) throw conflict();
      signature(intentKey, saved);
    }
    return saved;
  }
  async function accepted(operation: CorePackageDeploymentOperation) {
    original(operation);
    let bytes: Buffer;
    try { bytes = await readCorePackageOrdinaryFile(acceptedFile(operation), 8 * 1024 * 1024); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { original(operation); return undefined; }
      throw conflict();
    }
    try {
      // 只读时不借新办签发配置；最终仍须独立观察签名与这些原绑定核同。
      const saved = intent(JSON.parse(bytes.toString("utf8")), false);
      if (!isDeepStrictEqual(saved.payload.operation, operation)) throw conflict();
      original(operation);
      return saved;
    } catch { throw conflict(); }
  }
  function persist(value: CorePackageSignedDeploymentIntent) {
    const operation = value.payload.operation;
    const bytes = Buffer.from(JSON.stringify(value) + "\n");
    if (bytes.length > 8 * 1024 * 1024) throw conflict();
    original(operation); // 原存储同时复核普通父路径，不接受另一部署账中的同名记录。
    const root = lstatSync(directory), file = acceptedFile(operation);
    let descriptor: number;
    try { descriptor = openSync(file, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
      throw error;
    }
    try {
      const opened = fstatSync(descriptor), path = lstatSync(file);
      original(operation);
      if (!root.isDirectory() || root.isSymbolicLink() || !sameFile(root, lstatSync(directory))
        || !opened.isFile() || !path.isFile() || path.isSymbolicLink() || !sameFile(opened, path) || opened.size !== 0) throw conflict();
      writeFileSync(descriptor, bytes);
      fsyncSync(descriptor);
      if (process.platform !== "win32") {
        const parent = openSync(directory, "r");
        try { fsyncSync(parent); } finally { closeSync(parent); }
      }
    } finally { closeSync(descriptor); }
    // 写入中断或失应答仍保留此原号，不能删文件、按 TTL 解锁或补写后重派。
  }
  async function underAccess<T>(operation: CorePackageDeploymentOperation, purpose: "accept" | "read_original",
    work: (revalidate: () => Promise<void>) => Promise<T>) {
    if (!access) throw unavailable();
    return access(structuredClone(operation), purpose, async revalidate => {
      if (typeof revalidate !== "function") throw unavailable();
      await revalidate();
      original(operation);
      const result = await work(revalidate);
      await revalidate();
      original(operation);
      return result;
    });
  }
  return {
    async accept(value) {
      const saved = intent(value), { operation } = saved.payload;
      const prior = await accepted(operation);
      if (prior) {
        if (!isDeepStrictEqual(prior, saved)) throw conflict();
        // 同号已受理只核原结果，不续签、不重取新办权；原意图到期不抹去原号。
        return underAccess(operation, "read_original", async () => {
          if (!isDeepStrictEqual(await accepted(operation), saved)) throw conflict();
        });
      }
      if (!observe) throw unavailable();
      await underAccess(operation, "accept", async revalidate => {
        const record = store.read(operation.sha256);
        if (record.status !== "recorded" || !isDeepStrictEqual(record.record.plan.base, saved.payload.baseLock)
          || !isDeepStrictEqual(record.record.plan.candidate, saved.payload.candidateLock)
          || record.record.plan.files.find(file => file.file === "deployment/core.deployment.lock.json")?.sha256 !== saved.payload.candidateLockSha256) throw conflict();
        await revalidate();
        original(operation);
        current(saved.payload.checkedAt, saved.payload.validUntil);
        current(saved.payload.issuedAt, saved.payload.validUntil);
        persist(saved);
        if (!isDeepStrictEqual(await accepted(operation), saved)) throw conflict();
      });
      current(saved.payload.issuedAt, saved.payload.validUntil);
    },
    async readOriginal(value) {
      const operation = CorePackageDeploymentOperationSchema.parse(value);
      if (!observe) throw unavailable();
      const observed = await underAccess(operation, "read_original", async () => {
        const saved = await accepted(operation);
        if (!saved) throw unavailable();
        const receipt = CorePackageSignedDeploymentObservationSchema.parse(await observe(structuredClone(operation)));
        signature(observationKey, receipt);
        const { payload } = receipt, result = payload.observation;
        if (payload.targetId !== targetId || !isDeepStrictEqual(payload.operation, operation)
          || payload.baseLockSha256 !== saved.payload.baseLockSha256 || payload.candidateLockSha256 !== saved.payload.candidateLockSha256
          || !isDeepStrictEqual(payload.baseLock, saved.payload.baseLock) || !isDeepStrictEqual(payload.candidateLock, saved.payload.candidateLock)
          || result.sha256 !== operation.sha256 || result.dispatchId !== operation.dispatchId || result.status !== payload.verification.status
          || Date.parse(payload.observedAt) < Date.parse(saved.payload.issuedAt)
          || result.status === "succeeded" && !isDeepStrictEqual(result.current, saved.payload.candidateLock)
          || result.status === "failed" && !isDeepStrictEqual(result.current, saved.payload.baseLock)) throw conflict();
        if (!isDeepStrictEqual(await accepted(operation), saved)) throw conflict();
        current(payload.observedAt, payload.validUntil);
        return receipt;
      });
      current(observed.payload.observedAt, observed.payload.validUntil);
      return observed;
    }
  };
}
