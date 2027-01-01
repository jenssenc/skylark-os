/** 独立 Supervisor 的原号受理及单次交接。沿原派发存储留存签名意图并持有目标锁，
 * 受管进程完整等待原发布，提交通道可先取得已落盘的受理应答；实际切换、批准和观察仍归原目标。 */
import { createPublicKey, verify } from "node:crypto";
import { closeSync, fsyncSync, fstatSync, linkSync, lstatSync, openSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CoreAccessError } from "@rental-os/core-host";
import { CoreArtifactHashSchema, CoreDeploymentLockSchema, type CoreDeploymentLock } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { readCorePackageOrdinaryFile } from "../core-package-preflight/archive-source";
import { CorePackageDeploymentOperationSchema, type CorePackageDeploymentOperation } from "./deployment-ports";
import { createCorePackagePreparationFileStore } from "./file-store";
import { CorePackageSignedDeploymentIntentSchema, CorePackageSignedDeploymentObservationSchema, CorePackageDeploymentTargetAcceptanceSchema,
  type CorePackageDeploymentTargetAcceptance, type CorePackageSignedDeploymentIntent, type CorePackageTrustedDeploymentPorts } from "./trusted-deployment";

export { CorePackageDeploymentTargetAcceptanceSchema, type CorePackageDeploymentTargetAcceptance } from "./trusted-deployment";

type Target = CorePackageTrustedDeploymentPorts["target"];
/** 由受管进程静态接入的可信单次提交通道，不从 Web 参数构造，也不随 Web 断线取消办理。
 * acknowledge 只做有界的本地应答写入，不等待远端确认、发布或健康观察；丢应答后只读原号。
 * 受管进程须 await receive，通道须保持该次 work 的生命周期，不扫描原件或重试投递。 */
export interface CorePackageDeploymentTargetSubmission {
  readonly targetId: string;
  withRequest<T>(work: (request: {
    readonly intent: CorePackageSignedDeploymentIntent;
    acknowledge(acceptance: CorePackageDeploymentTargetAcceptance): Promise<void>;
  }) => Promise<T>): Promise<T>;
}

export interface CorePackageDeploymentTargetAuthority {
  /** 目标沿原身份、软件许可、维护批准及部署状态核权并持有原围栏。
   * accept 须核原批准/候选/目标、当前许可与制品；read_original 仅核独立当前读权。
   * revalidate 在原围栏内复权，不消费批准、不执行切换，不能以签名代替该检查。 */
  withAccess<T>(operation: CorePackageDeploymentOperation, purpose: "accept" | "read_original",
    work: (revalidate: () => Promise<void>) => Promise<T>): Promise<T>;
  /** 显式的目标恢复权，不从原读或新办权推导。缺此方法保留原锁，不自动解锁。 */
  withRecoveryAccess?<T>(operation: CorePackageDeploymentOperation,
    work: (revalidate: () => Promise<void>) => Promise<T>): Promise<T>;
}
export type CorePackageDeploymentTarget = Target & {
  /** 独立受管端的单次请求处理；应答后仍 await 原发布、末次复权与善后，不交回 Web 执行。 */
  receive(submission: CorePackageDeploymentTargetSubmission): Promise<void>;
  /** 只供受管目标显式核原号并善后，不执行或重发发布。读端与重放 accept 不调用。 */
  finalizeOriginal(operation: CorePackageDeploymentOperation): Promise<Awaited<ReturnType<Target["readOriginal"]>>>;
};
export interface CorePackageDeploymentTargetObservation {
  /** 只在目标原读围栏内取得已核受理的独立深冻结副本，不授新办权，也不重核旧意图的新办时限。
   * 原单参数提供方仍兼容；新提供方直接核同这份原签名、两版锁与原字节摘要，不另读或猜受理。 */
  readOriginal(operation: CorePackageDeploymentOperation, acceptedIntent: CorePackageSignedDeploymentIntent):
    Promise<Awaited<ReturnType<Target["readOriginal"]>>>;
}

/** 只能由独立受管目标静态提供，不能从候选、Web 或环境模块路径加载。
 * withExclusive 须持有原发布生命周期的目标级围栏，覆盖人工发布等其他入口；不能用 JS 内存锁替代。 */
export interface CorePackageDeploymentTargetLifecycle {
  readonly targetId: string;
  withExclusive<T>(operation: CorePackageDeploymentOperation, work: (target: {
    readonly targetId: string;
    /** 在上述临界区读取真实运行基线及原文件摘要。buildSha256 来自受管方实际运行构建的原凭证，
     * 不从锁、releaseId 或候选回填；旧参加者可缺省，但缺证不得新办或释放原锁。 */
    readCurrent(): Promise<{ targetId: string; lock: CoreDeploymentLock; lockSha256: string; buildSha256?: string; unsettledChange: false }>;
    /** 沿同一原号办理有界交接，真正切换前必须等待 beforeSwitch；不重试或另建执行账。 */
    publish(intent: CorePackageSignedDeploymentIntent, beforeSwitch: () => Promise<void>): Promise<void>;
  }) => Promise<T>): Promise<T>;
}

const sameFile = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino
  && left.birthtimeMs === right.birthtimeMs;
const conflict = () => new CoreAccessError("operation_conflict", "目标原受理凭证或派发绑定无法核同，只能核原号");
const unavailable = () => new CoreAccessError("core_unavailable", "独立目标缺少当前权威或原结果来源");
function freezeIntent(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  Object.values(value).forEach(freezeIntent);
  Object.freeze(value);
}

/** 本模块只供受管目标静态装配，不注入 Web 或替代目标的发布/恢复生命周期。
 * directory 须为该目标唯一的原 createCorePackagePreparationFileStore 根。缺发布参加者停新，旧受理仍只读。
 * 旧锁或失应答保留在原根，由目标原恢复生命周期核定；不按租期、PID 或查询结果自动删锁。 */
export function createCorePackageDeploymentTarget(input: {
  targetId: string; directory: string; intentPublicKey: string; observationPublicKey: string;
  authority: CorePackageDeploymentTargetAuthority; observation: CorePackageDeploymentTargetObservation;
  lifecycle?: CorePackageDeploymentTargetLifecycle; now?: () => number;
}): CorePackageDeploymentTarget {
  const targetId = CorePackageDeploymentOperationSchema.shape.executorId.parse(input.targetId);
  if (!isAbsolute(input.directory)) throw unavailable();
  const directory = resolve(input.directory), store = createCorePackagePreparationFileStore({ directory });
  const intentKey = input.intentPublicKey, observationKey = input.observationPublicKey, now = input.now ?? Date.now;
  const access = input.authority?.withAccess?.bind(input.authority);
  const recoveryAccess = input.authority?.withRecoveryAccess?.bind(input.authority);
  const observe = input.observation?.readOriginal?.bind(input.observation);
  const lifecycleId = input.lifecycle?.targetId;
  const exclusive = typeof input.lifecycle?.withExclusive === "function"
    ? input.lifecycle.withExclusive.bind(input.lifecycle) : undefined;
  // 仅核本工厂实际捕获的新办接点，不取得部署权、进入目标临界区或影响停新后的原读。
  function submissionLifecycle() {
    if (!access || !observe || !exclusive || lifecycleId !== targetId) throw unavailable();
    return exclusive;
  }
  // 原双向绑定继续拥有唯一身份；这一文件仅保留该原号收到的签名，不是另一份派发队列或执行账。
  const acceptedFile = (operation: CorePackageDeploymentOperation) => join(directory, `.deployment-accepted-${operation.sha256}.json`);
  const targetFile = join(directory, `.deployment-target-${requestFingerprint(targetId)}.lock`);
  function syncDirectory() {
    if (process.platform !== "win32") {
      const parent = openSync(directory, "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
  }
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
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try {
      const opened = fstatSync(descriptor), path = lstatSync(file);
      original(operation);
      if (!root.isDirectory() || root.isSymbolicLink() || !sameFile(root, lstatSync(directory))
        || !opened.isFile() || !path.isFile() || path.isSymbolicLink() || !sameFile(opened, path) || opened.size !== 0) throw conflict();
      writeFileSync(descriptor, bytes);
      fsyncSync(descriptor);
      syncDirectory();
    } finally { closeSync(descriptor); }
    // 写入中断或失应答仍保留此原号，不能删文件、按 TTL 解锁或补写后重派。
    return true;
  }
  function lockTarget(operation: CorePackageDeploymentOperation, existing = false) {
    original(operation);
    const root = lstatSync(directory), source = join(directory, `.deployment-${operation.sha256}.json`);
    const identity = lstatSync(source);
    if (!root.isDirectory() || root.isSymbolicLink() || !identity.isFile() || identity.isSymbolicLink()) throw conflict();
    // 只为原派发文件增加目标级独占硬链接，不复制状态或另建执行账。所有候选竞争同一目标路径。
    try { if (!existing) linkSync(source, targetFile); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw conflict();
      throw error;
    }
    const check = () => {
      original(operation);
      const locked = lstatSync(targetFile), currentRoot = lstatSync(directory), currentSource = lstatSync(source);
      if (!sameFile(root, currentRoot) || !currentRoot.isDirectory() || currentRoot.isSymbolicLink()
        || !locked.isFile() || locked.isSymbolicLink() || !currentSource.isFile() || currentSource.isSymbolicLink()
        || !sameFile(identity, locked) || !sameFile(identity, currentSource)) throw conflict();
    };
    check();
    if (!existing) syncDirectory();
    return { check, release() { check(); unlinkSync(targetFile); syncDirectory(); } };
  }
  function candidate(saved: CorePackageSignedDeploymentIntent) {
    const record = store.read(saved.payload.operation.sha256);
    if (record.status !== "recorded" || !isDeepStrictEqual(record.record.plan.base, saved.payload.baseLock)
      || !isDeepStrictEqual(record.record.plan.candidate, saved.payload.candidateLock)
      || record.record.plan.files.find(file => file.file === "deployment/core.deployment.lock.json")?.sha256 !== saved.payload.candidateLockSha256) throw conflict();
  }
  function buildSha256(value: unknown) {
    const parsed = CoreArtifactHashSchema.safeParse(value);
    if (!parsed.success) throw unavailable();
    return parsed.data;
  }
  function originalBuilds(saved: CorePackageSignedDeploymentIntent) {
    return { base: buildSha256(saved.payload.baseBuildSha256), candidate: buildSha256(saved.payload.candidateBuildSha256) };
  }
  function observation(value: unknown, operation: CorePackageDeploymentOperation, saved: CorePackageSignedDeploymentIntent) {
    const receipt = CorePackageSignedDeploymentObservationSchema.parse(value);
    signature(observationKey, receipt);
    const { payload } = receipt, result = payload.observation;
    if (payload.targetId !== targetId || !isDeepStrictEqual(payload.operation, operation)
      || payload.baseLockSha256 !== saved.payload.baseLockSha256 || payload.candidateLockSha256 !== saved.payload.candidateLockSha256
      || payload.baseBuildSha256 !== saved.payload.baseBuildSha256 || payload.candidateBuildSha256 !== saved.payload.candidateBuildSha256
      || !isDeepStrictEqual(payload.baseLock, saved.payload.baseLock) || !isDeepStrictEqual(payload.candidateLock, saved.payload.candidateLock)
      || result.sha256 !== operation.sha256 || result.dispatchId !== operation.dispatchId || result.status !== payload.verification.status
      || Date.parse(payload.observedAt) < Date.parse(saved.payload.issuedAt)
      || result.status === "succeeded" && !isDeepStrictEqual(result.current, saved.payload.candidateLock)
      || result.status === "failed" && !isDeepStrictEqual(result.current, saved.payload.baseLock)) throw conflict();
    current(payload.observedAt, payload.validUntil);
    if (payload.verification.status === "succeeded" || payload.verification.status === "failed") {
      const builds = originalBuilds(saved);
      // 目标不重签或补齐旧收据；缺原构建的终态须由观察提供方保留为 unknown/pending。
      if (buildSha256(payload.verification.buildSha256) !== (payload.verification.status === "succeeded" ? builds.candidate : builds.base)) throw conflict();
    }
    return receipt;
  }
  async function underAccess<T>(operation: CorePackageDeploymentOperation, purpose: "accept" | "read_original" | "recover_original",
    work: (revalidate: () => Promise<void>) => Promise<T>) {
    if (purpose === "recover_original" ? !recoveryAccess : !access) throw unavailable();
    const authorize = (callback: (revalidate: () => Promise<void>) => Promise<T>) => purpose === "recover_original"
      ? recoveryAccess!(structuredClone(operation), callback) : access!(structuredClone(operation), purpose, callback);
    let active = true, entered = false, completed = false;
    try {
      const result = await authorize(async revalidate => {
        if (!active || entered) throw conflict();
        entered = true;
        if (typeof revalidate !== "function") throw unavailable();
        const check = async () => {
          if (!active) throw conflict();
          await revalidate();
          if (!active) throw conflict();
          original(operation);
        };
        await check();
        const value = await work(check);
        await check();
        completed = true;
        return value;
      });
      if (!completed) throw unavailable();
      return result;
    } finally { active = false; }
  }
  const readOriginal: Target["readOriginal"] = async value => {
    const operation = CorePackageDeploymentOperationSchema.parse(value);
    if (!observe) throw unavailable();
    const observed = await underAccess(operation, "read_original", async () => {
      const saved = await accepted(operation);
      if (!saved) throw unavailable();
      const observedIntent = structuredClone(saved);
      freezeIntent(observedIntent);
      const receipt = observation(await observe(structuredClone(operation), observedIntent), operation, saved);
      if (!isDeepStrictEqual(await accepted(operation), saved)) throw conflict();
      return receipt;
    });
    current(observed.payload.observedAt, observed.payload.validUntil);
    return observed;
  };
  const finalizeOriginal: CorePackageDeploymentTarget["finalizeOriginal"] = async value => {
    const operation = CorePackageDeploymentOperationSchema.parse(value);
    if (!exclusive || lifecycleId !== targetId) throw unavailable();
    return underAccess(operation, "recover_original", async revalidate => {
      let active = true, entered = false, completed = false;
      try {
        const receipt = await exclusive(structuredClone(operation), async participant => {
          if (!active || entered) throw conflict();
          entered = true;
          if (participant?.targetId !== targetId || typeof participant.readCurrent !== "function") throw unavailable();
          const readCurrent = participant.readCurrent.bind(participant);
          const lock = lockTarget(operation, true), startedAt = now();
          const observed = await readOriginal(structuredClone(operation)), { payload } = observed, result = payload.observation;
          if (!Number.isSafeInteger(startedAt) || Date.parse(payload.observedAt) < startedAt) throw conflict();
          if (result.status === "succeeded" || result.status === "failed") {
            const baseline = await readCurrent();
            const expectedLock = result.status === "succeeded" ? payload.candidateLock : payload.baseLock;
            const expectedSha256 = result.status === "succeeded" ? payload.candidateLockSha256 : payload.baseLockSha256;
            const expectedBuild = buildSha256(result.status === "succeeded" ? payload.candidateBuildSha256 : payload.baseBuildSha256);
            if (baseline?.targetId !== targetId || baseline.unsettledChange !== false
              || CoreArtifactHashSchema.parse(baseline.lockSha256) !== expectedSha256
              || buildSha256(baseline.buildSha256) !== expectedBuild
              || !isDeepStrictEqual(CoreDeploymentLockSchema.parse(baseline.lock), expectedLock)) throw conflict();
            await revalidate();
            if (!active) throw conflict();
            current(payload.observedAt, payload.validUntil);
            lock.release();
          }
          completed = true;
          return observed;
        });
        if (!completed) throw unavailable();
        return receipt;
      } finally { active = false; }
    });
  };
  const accept = async (value: CorePackageSignedDeploymentIntent,
    acknowledge?: (saved: CorePackageSignedDeploymentIntent) => Promise<void>) => {
    const saved = intent(value), { operation } = saved.payload;
    const prior = await accepted(operation);
    if (prior) {
      if (!isDeepStrictEqual(prior, saved)) throw conflict();
      // 同号已受理只核原结果，不续签、不重取新办权；原意图到期不抹去原号。
      return underAccess(operation, "read_original", async () => {
        if (!isDeepStrictEqual(await accepted(operation), saved)) throw conflict();
        await acknowledge?.(saved);
      });
    }
    const withExclusive = submissionLifecycle(), builds = originalBuilds(saved);
    let lock: ReturnType<typeof lockTarget> | undefined, handedOff = false;
    try {
      await underAccess(operation, "accept", async revalidate => {
        lock = lockTarget(operation);
        let active = true, entered = false, completed = false;
        try { await withExclusive(structuredClone(operation), async participant => {
          if (!active || entered) throw conflict();
          entered = true;
          if (participant?.targetId !== targetId || typeof participant.readCurrent !== "function"
            || typeof participant.publish !== "function") throw unavailable();
          const readCurrent = participant.readCurrent.bind(participant), publish = participant.publish.bind(participant);
          let live = true, switchRequested = false, switchChecked = false;
          const check = async () => {
            if (!active || !live) throw conflict();
            lock!.check();
            await revalidate();
            const baseline = await readCurrent();
            if (baseline?.targetId !== targetId || baseline.unsettledChange !== false
              || CoreArtifactHashSchema.parse(baseline.lockSha256) !== saved.payload.baseLockSha256
              || buildSha256(baseline.buildSha256) !== builds.base
              || !isDeepStrictEqual(CoreDeploymentLockSchema.parse(baseline.lock), saved.payload.baseLock)) throw conflict();
            candidate(saved);
            await revalidate();
            if (!active || !live) throw conflict();
            lock!.check();
            current(saved.payload.checkedAt, saved.payload.validUntil);
            current(saved.payload.issuedAt, saved.payload.validUntil);
          };
          try {
            await check();
            if (!persist(saved) || !isDeepStrictEqual(await accepted(operation), saved)) throw conflict();
            await check();
            if (acknowledge) {
              // 应答可能已送达，即使通道随后失联也不能放弃原号、释放目标锁或补办。
              handedOff = true;
              await acknowledge(saved);
              // 通道写入不延长原许可或窗口；发布仍只采信目标此刻的独立复核。
              await check();
            }
            // 一旦交给原发布器，即使抛错也不能证明未切换；保留原号和目标锁，只能核原观察。
            handedOff = true;
            await publish(structuredClone(saved), async () => {
              if (switchRequested) throw conflict();
              switchRequested = true;
              await check();
              switchChecked = true;
            });
            if (!switchChecked || !active || !live) throw conflict();
            lock!.check();
            if (!isDeepStrictEqual(await accepted(operation), saved)) throw conflict();
            completed = true;
          } finally { live = false; }
        }); } finally { active = false; }
        if (!completed) throw unavailable();
      });
      // 只有显式恢复权、原目标临界区和新鲜终态能善后；缺权或未决仍保留原锁。
      if (recoveryAccess) await finalizeOriginal(structuredClone(operation));
    } finally { if (lock && !handedOff) lock.release(); }
  };
  const receive: CorePackageDeploymentTarget["receive"] = async submission => {
    if (submission?.targetId !== targetId || typeof submission.withRequest !== "function") throw unavailable();
    const withRequest = submission.withRequest.bind(submission);
    let open = true, entered = false, channelFailed = false, acknowledgementFailed = false;
    let completion: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;
    try {
      await withRequest(request => {
        if (!open || entered) throw conflict();
        entered = true;
        if (typeof request?.acknowledge !== "function") throw unavailable();
        const reply = request.acknowledge.bind(request);
        const work = accept(request.intent, async saved => {
          const receipt = CorePackageDeploymentTargetAcceptanceSchema.parse({ format: "core-deployment-accepted-1",
            targetId, operation: saved.payload.operation, intentSha256: requestFingerprint(saved) });
          freezeIntent(receipt);
          try { await reply(receipt); }
          catch { acknowledgementFailed = true; }
        });
        // 即使通道先结束，受管端仍持有并等待同一次原发布，不留下悬空办理或按原件补派。
        completion = work.then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
        return work;
      });
    } catch { channelFailed = true; }
    finally { open = false; }
    if (!completion) throw unavailable();
    const result = await completion;
    if (!result.ok) throw result.error;
    if (channelFailed || acknowledgementFailed) throw unavailable();
  };
  const target: CorePackageDeploymentTarget = {
    async assertSubmissionAvailable() { submissionLifecycle(); },
    accept: value => accept(value),
    receive,
    readOriginal,
    finalizeOriginal
  };
  return target;
}
