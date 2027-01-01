/** 静态受管 Node IPC 的封闭部署通道。Web 只等持久受理，独立进程等待原发布与善后。
 * 不创建进程、加载命令、存储派发或重试；断线只核原号，连接本身不授部署或观察权。 */
import { randomUUID } from "node:crypto";
import type { Serializable } from "node:child_process";
import type { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CoreAccessError } from "@rental-os/core-host";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CorePackageDeploymentOperationSchema } from "./deployment-ports";
import { CorePackageDeploymentIntentPayloadSchema, CorePackageDeploymentTargetAcceptanceSchema, CorePackageSignedDeploymentIntentSchema,
  CorePackageSignedDeploymentObservationSchema, type CorePackageTrustedDeploymentPorts } from "./trusted-deployment";
import type { CorePackageDeploymentTarget } from "./deployment-target";

/** 仅由受管启动器交入已连接的 ChildProcess 或进程自身；不从请求、环境或模块名构造。 */
export type CorePackageDeploymentIpcChannel = Pick<EventEmitter, "on" | "off"> & {
  readonly connected?: boolean;
  send?: (message: Serializable, callback: (error: Error | null) => void) => boolean;
};
type Target = CorePackageTrustedDeploymentPorts["target"];
type Options = { timeoutMs?: number; maxInFlight?: number };
const format = "core-deployment-ipc-1";
const address = { format: z.literal(format), requestId: z.string().uuid(),
  targetId: CorePackageDeploymentOperationSchema.shape.executorId };
const requestSchema = z.discriminatedUnion("kind", [
  z.object({ ...address, kind: z.literal("issue_available") }).strict(),
  z.object({ ...address, kind: z.literal("issue"), payload: CorePackageDeploymentIntentPayloadSchema }).strict(),
  z.object({ ...address, kind: z.literal("submission_available") }).strict(),
  z.object({ ...address, kind: z.literal("submit"), intent: CorePackageSignedDeploymentIntentSchema }).strict(),
  z.object({ ...address, kind: z.literal("read_original"), operation: CorePackageDeploymentOperationSchema }).strict()
]);
const errorCode = z.enum(["denied", "revision_conflict", "operation_conflict", "core_unavailable"]);
const responseSchema = z.discriminatedUnion("kind", [
  z.object({ ...address, kind: z.literal("available") }).strict(),
  z.object({ ...address, kind: z.literal("issued"), intent: CorePackageSignedDeploymentIntentSchema }).strict(),
  z.object({ ...address, kind: z.literal("accepted"), acceptance: CorePackageDeploymentTargetAcceptanceSchema }).strict(),
  z.object({ ...address, kind: z.literal("observation"), observation: CorePackageSignedDeploymentObservationSchema }).strict(),
  z.object({ ...address, kind: z.literal("rejected"), code: errorCode }).strict()
]);
type Request = z.infer<typeof requestSchema>;
type Response = z.infer<typeof responseSchema>;
const unavailable = () => new CoreAccessError("core_unavailable", "受管部署通道不可核实，请仅按原号核对");
const conflict = () => new CoreAccessError("revision_conflict", "受管部署应答与原目标或操作不一致，请仅核对原号");
function limits(options: Options) {
  const timeoutMs = options.timeoutMs ?? 5_000, maxInFlight = options.maxInFlight ?? 32;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
    || !Number.isSafeInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 128) throw unavailable();
  return { timeoutMs, maxInFlight };
}
function send(channel: CorePackageDeploymentIpcChannel, message: Request | Response, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(unavailable()), timeoutMs);
    let settled = false;
    function done(error?: Error | null) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(unavailable()); else resolve();
    }
    try {
      if (channel.connected !== true || typeof channel.send !== "function") return done(unavailable());
      // false 只表示背压；不能因此重发。成功回调也只证明本地写入，受理另等严格应答。
      channel.send(message, done);
    } catch { done(unavailable()); }
  });
}

function client(input: Options & {
  targetId: string; channel: CorePackageDeploymentIpcChannel;
}) {
  const targetId = address.targetId.parse(input.targetId), channel = input.channel, { timeoutMs, maxInFlight } = limits(input);
  if (!channel || typeof channel.on !== "function" || typeof channel.off !== "function") throw unavailable();
  const pending = new Map<string, { resolve(value: Response): void; reject(error: Error): void }>();
  let closed = false;
  const onMessage = (value: unknown) => {
    if (!value || typeof value !== "object" || !("format" in value) || value.format !== format
      || !("requestId" in value) || typeof value.requestId !== "string") return;
    const waiter = pending.get(value.requestId);
    if (!waiter) return; // 超时/已关闭请求的迟到应答不改变任何原结果。
    const parsed = responseSchema.safeParse(value);
    if (!parsed.success || parsed.data.targetId !== targetId) return waiter.reject(conflict());
    const response = parsed.data;
    if (response.kind === "rejected") return waiter.reject(new CoreAccessError(response.code,
      response.code === "denied" ? "当前主体不能办理或读取该原部署" : "受管部署未能核实，请仅按原号核对"));
    waiter.resolve(response);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    channel.off("message", onMessage); channel.off("disconnect", close); channel.off("error", close);
    for (const waiter of pending.values()) waiter.reject(unavailable());
  };
  channel.on("message", onMessage); channel.on("disconnect", close); channel.on("error", close);
  const request = (make: (requestId: string) => Request): Promise<Response> => new Promise((resolve, reject) => {
    if (closed || channel.connected !== true || pending.size >= maxInFlight) return reject(unavailable());
    // 仅本次传输关联，不持久化、不替代 operation，也不能取得第二次提交权。
    const requestId = randomUUID(), value = make(requestId);
    const finish = (error?: Error, response?: Response) => {
      if (!pending.delete(requestId)) return;
      clearTimeout(timer);
      if (error) reject(error); else resolve(response!);
    };
    const timer = setTimeout(() => finish(unavailable()), timeoutMs);
    pending.set(requestId, { resolve: response => finish(undefined, response), reject: error => finish(error) });
    void send(channel, value, timeoutMs).catch(() => finish(unavailable()));
  });
  return { targetId, request, close };
}

/** 原 ports.target 的 Web 代理。只持 IPC，不持受管目标、签名私钥或主机控制能力。
 * close 只释放本代理监听和等待，不断开/终止受管进程，也不取消已受理办理。 */
export function createCorePackageDeploymentIpcTarget(input: Options & {
  targetId: string; channel: CorePackageDeploymentIpcChannel;
}): Target & { close(): void } {
  const { targetId, request, close } = client(input);
  return { close,
    async assertSubmissionAvailable() {
      const response = await request(requestId => ({ format, targetId, requestId, kind: "submission_available" }));
      if (response.kind !== "available") throw conflict();
    },
    async accept(value) {
      const intent = CorePackageSignedDeploymentIntentSchema.parse(value);
      if (intent.payload.targetId !== targetId || intent.payload.operation.executorId !== targetId) throw conflict();
      const response = await request(requestId => ({ format, targetId, requestId, kind: "submit", intent }));
      if (response.kind !== "accepted" || response.acceptance.targetId !== targetId
        || !isDeepStrictEqual(response.acceptance.operation, intent.payload.operation)
        || response.acceptance.intentSha256 !== requestFingerprint(intent)) throw conflict();
    },
    async readOriginal(value) {
      const operation = CorePackageDeploymentOperationSchema.parse(value);
      if (operation.executorId !== targetId) throw conflict();
      const response = await request(requestId => ({ format, targetId, requestId, kind: "read_original", operation }));
      if (response.kind !== "observation" || response.observation.payload.targetId !== targetId
        || !isDeepStrictEqual(response.observation.payload.operation, operation)) throw conflict();
      // 独立观察签名、有效期、实际锁和终态事实仍由原 trusted executor 核验。
      return response.observation;
    }
  };
}

/** 独立签发方的窄客户端，只接受原意图载荷，不提供任意摘要/字节签名。
 * 必须使用与受管目标分离的静态 IPC 连接；客户端不持 KeyObject 或签发实现。 */
export function createCorePackageDeploymentIpcSigner(input: Options & {
  targetId: string; channel: CorePackageDeploymentIpcChannel;
}): CorePackageTrustedDeploymentPorts["signer"] & { close(): void } {
  const { targetId, request, close } = client(input);
  return { close,
    async assertIssueAvailable() {
      const response = await request(requestId => ({ format, targetId, requestId, kind: "issue_available" }));
      if (response.kind !== "available") throw conflict();
    },
    async issue(value) {
      const payload = CorePackageDeploymentIntentPayloadSchema.parse(value);
      if (payload.targetId !== targetId || payload.operation.executorId !== targetId) throw conflict();
      const response = await request(requestId => ({ format, targetId, requestId, kind: "issue", payload }));
      if (response.kind !== "issued" || !isDeepStrictEqual(response.intent.payload, payload)) throw conflict();
      return response.intent;
    }
  };
}

type ManagedInput = Options & { targetId: string; channel: CorePackageDeploymentIpcChannel; onFailure(error: unknown): void };
type Reply = (response: Response) => Promise<void>;
function rejected(targetId: string, request: Request, error: unknown): Response {
  return { format, targetId, requestId: request.requestId, kind: "rejected",
    code: error instanceof CoreAccessError ? error.code : "core_unavailable" };
}
async function serve(input: ManagedInput, handle: (request: Request, reply: Reply, report: (error: unknown) => void) => Promise<void>) {
  const channel = input.channel, { timeoutMs, maxInFlight } = limits(input);
  if (!channel || typeof channel.on !== "function" || typeof channel.off !== "function"
    || channel.connected !== true || typeof input.onFailure !== "function") throw unavailable();
  const onFailure = input.onFailure, active = new Map<string, Promise<void>>();
  let open = true, stop!: () => void;
  const disconnected = new Promise<void>(resolve => { stop = () => { open = false; resolve(); }; });
  const report = (error: unknown) => { try { onFailure(error); } catch { /* 记录器不能中断已受理发布。 */ } };
  const onMessage = (value: unknown) => {
    if (!open) return;
    const parsed = requestSchema.safeParse(value);
    if (!parsed.success) return;
    const request = parsed.data;
    // 有界并发直达原围栏，不排队；同一传输请求在途时绝不重复进入提供方。
    if (active.has(request.requestId) || active.size >= maxInFlight) return;
    const work = handle(request, response => send(channel, response, timeoutMs), report)
      .catch(report).finally(() => { active.delete(request.requestId); });
    active.set(request.requestId, work);
  };
  channel.on("message", onMessage); channel.on("disconnect", stop); channel.on("error", stop);
  try {
    if (channel.connected !== true) stop();
    await disconnected;
  } finally {
    open = false;
    channel.off("message", onMessage); channel.off("disconnect", stop); channel.off("error", stop);
    await Promise.allSettled(active.values());
  }
}

/** 仅由独立签发进程装配原 issuer.issue 并 await，不向目标进程交私钥。
 * 原 issuer 独立核双向原号、材料及当前首次签发依据；丢应答后不补签。 */
export async function serveCorePackageDeploymentIssuerIpc(input: ManagedInput & {
  signer: CorePackageTrustedDeploymentPorts["signer"];
}): Promise<void> {
  const targetId = address.targetId.parse(input.targetId);
  const issue = typeof input.signer?.issue === "function" ? input.signer.issue.bind(input.signer) : undefined;
  const issueAvailable = typeof input.signer?.assertIssueAvailable === "function"
    ? input.signer.assertIssueAvailable.bind(input.signer) : undefined;
  return serve(input, async (request, reply, report) => {
    try {
      if (request.targetId !== targetId) throw conflict();
      if (!issue) throw unavailable();
      if (request.kind === "issue_available") {
        if (issueAvailable) await issueAvailable();
        await reply({ format, targetId, requestId: request.requestId, kind: "available" });
      } else if (request.kind === "issue") {
        if (request.payload.targetId !== targetId || request.payload.operation.executorId !== targetId) throw conflict();
        const intent = CorePackageSignedDeploymentIntentSchema.parse(await issue(structuredClone(request.payload)));
        if (!isDeepStrictEqual(intent.payload, request.payload)) throw conflict();
        await reply({ format, targetId, requestId: request.requestId, kind: "issued", intent });
      } else throw unavailable();
    } catch (error) {
      try { await reply(rejected(targetId, request, error)); } catch { /* 只核原号，不重签。 */ }
      report(error);
    }
  });
}

/** 仅在独立受管进程调用并 await。本函数不 spawn、不补派；断线后仍等全部原 receive 善后。
 * onFailure 只交受管进程记录，错误正文不跨 IPC；它不能触发重交或恢复。 */
export async function serveCorePackageDeploymentIpc(input: ManagedInput & {
  target: Pick<CorePackageDeploymentTarget, "receive" | "readOriginal" | "assertSubmissionAvailable">;
}): Promise<void> {
  const targetId = address.targetId.parse(input.targetId);
  const receive = typeof input.target?.receive === "function" ? input.target.receive.bind(input.target) : undefined;
  const read = typeof input.target?.readOriginal === "function" ? input.target.readOriginal.bind(input.target) : undefined;
  const submissionAvailable = typeof input.target?.assertSubmissionAvailable === "function"
    ? input.target.assertSubmissionAvailable.bind(input.target) : undefined;
  return serve(input, async (request, reply, report) => {
    const base = { format, targetId, requestId: request.requestId } as const;
    let attemptedAcknowledgement = false;
    try {
      if (request.targetId !== targetId) throw conflict();
      if (request.kind === "submission_available") {
        if (!receive || !read) throw unavailable();
        if (submissionAvailable) await submissionAvailable();
        await reply({ ...base, kind: "available" });
      } else if (request.kind === "read_original") {
        if (!read) throw unavailable();
        if (request.operation.executorId !== targetId) throw conflict();
        const observation = CorePackageSignedDeploymentObservationSchema.parse(await read(structuredClone(request.operation)));
        if (observation.payload.targetId !== targetId
          || !isDeepStrictEqual(observation.payload.operation, request.operation)) throw conflict();
        await reply({ ...base, kind: "observation", observation });
      } else if (request.kind === "submit") {
        if (!receive || !read) throw unavailable();
        if (request.intent.payload.targetId !== targetId || request.intent.payload.operation.executorId !== targetId) throw conflict();
        let entered = false, live = true;
        try {
          await receive({ targetId, withRequest: async work => {
            if (!live || entered) throw conflict();
            entered = true;
            return work({ intent: structuredClone(request.intent), acknowledge: async value => {
              if (!live || attemptedAcknowledgement) throw conflict();
              const acceptance = CorePackageDeploymentTargetAcceptanceSchema.parse(value);
              if (acceptance.targetId !== targetId || !isDeepStrictEqual(acceptance.operation, request.intent.payload.operation)
                || acceptance.intentSha256 !== requestFingerprint(request.intent)) throw conflict();
              // 先锁住本次唯一应答；写入超时/断线不再回复拒绝或尝试第二次投递。
              attemptedAcknowledgement = true;
              await reply({ ...base, kind: "accepted", acceptance });
            } });
          } });
          if (!entered || !attemptedAcknowledgement) throw unavailable();
        } finally { live = false; }
      } else throw unavailable();
    } catch (error) {
      if (!attemptedAcknowledgement) {
        try { await reply(rejected(targetId, request, error)); }
        catch { /* 通道丢失不证明原办理未发生，只保留原号。 */ }
      }
      report(error);
    }
  });
}
