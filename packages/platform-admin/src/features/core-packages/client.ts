/** Core 包管理复用宿主唯一认证客户端和会话代次，当前 SaaS 管理权在请求前后核对。
 * 发行保存与候选准备只派发一次，失应答由页面沿原引用或摘要读取结果。 */
import { CORE_PACKAGE_HTTP, CORE_PACKAGE_HTTP_BASE } from "@rental-os/platform-core-host/core-package-ports";
import type {
  CorePackageCatalogue, CorePackageDiscoveryRequest, CorePackageRepositoryRead, CorePackageRepositoryRequest
} from "@rental-os/platform-core-host/core-package-ports";
import { GitHubCoreDiscoveryQuerySchema, type GitHubCoreDiscoveryResult } from "@rental-os/core-contracts/github-discovery";
import {
  CORE_PACKAGE_SELECTION_HTTP, type CorePackageReleasePreviewRequest, type CorePackageReleasePreview,
  type CorePackageReleaseSelectRequest, type CorePackageReleaseSelectResult,
  type CorePackageReleaseReceiptRequest, type CorePackageReleaseReferenceRead
} from "@rental-os/platform-core-host/core-package-selection/protocol";
import {
  CORE_PACKAGE_PREPARATION_HTTP, type CorePackagePreparationRequest, type CorePackagePreparationPreview,
  type CorePackagePrepareRequest, type CorePackagePreparationResult,
  type CorePackagePreparationQuery, type CorePackagePreparationRead
} from "@rental-os/platform-core-host/core-package-preparation/protocol";
import { CORE_PACKAGE_DEPLOYMENT_HTTP, corePackageDeploymentFailureMessage, CorePackageDeploymentRequestSchema, CorePackageDeploymentStateQuerySchema,
  CorePackageDeploymentStateSchema, CorePackageDeploymentResultSchema, CorePackageDeploymentReviewResultSchema,
  type CorePackageDeploymentRequest, type CorePackageDeploymentStateQuery
} from "@rental-os/platform-core-host/core-package-preparation/deployment-protocol";
import { canManagePublicResource } from "../../application-access";
import { CORE_PACKAGE_SOURCE_HTTP, type CorePackageSourceSettings, type CorePackageSourceSettingsRequest
} from "@rental-os/platform-core-host/core-package-source-protocol";
import type { AdminRequestOptions, AdminRuntime } from "../../runtime";

export type CorePackagesApi = ReturnType<typeof createCorePackagesApi>;

export function createCorePackagesApi(runtime: AdminRuntime) {
  function allowed() {
    const session = runtime.getSession();
    return session.sessionVerified && canManagePublicResource(session.user, "saas", "system:tenant:manage");
  }
  async function send<Output>(route: { method: "GET" | "POST"; path: string }, signal: AbortSignal,
    data?: unknown, options: Pick<AdminRequestOptions, "timeout" | "retryAuthentication"> = {}): Promise<Output> {
    const epoch = runtime.currentSessionEpoch(), active = AbortSignal.any([signal, runtime.currentSessionSignal()]);
    if (active.aborted || !allowed()) throw new DOMException("当前 Core 包管理请求已失效", "AbortError");
    const result = await runtime.request<Output>(`/${CORE_PACKAGE_HTTP_BASE}/${route.path}`, {
      method: route.method === "GET" ? "get" : "post", data, signal: active, timeout: 120_000, ...options
    });
    if (active.aborted || runtime.currentSessionEpoch() !== epoch || !allowed())
      throw new DOMException("Core 包管理响应不能写入变化后的会话", "AbortError");
    return result;
  }
  async function sendDeployment<Output>(route: { method: "POST"; path: string }, signal: AbortSignal, data: unknown,
    options: Pick<AdminRequestOptions, "timeout" | "retryAuthentication"> = {}): Promise<Output> {
    try { return await send<Output>(route, signal, data, options); }
    catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      const failure = error as { response?: { status?: number; data?: { code?: string } }; status?: number; code?: string } | null;
      const status = failure?.response?.status ?? failure?.status;
      const code = failure?.response?.data?.code ?? failure?.code
        ?? (status === 400 ? "input_invalid" : status === 403 || status === 401 ? "denied"
          : status === 409 ? "operation_conflict" : "deployment_unavailable");
      // 保留缺路由回退所需的原状态与代码，页面只接收同源的安全说明。
      throw Object.assign(new Error(corePackageDeploymentFailureMessage(code)), { status, code });
    }
  }
  return {
    privateSource: (signal: AbortSignal) => send<CorePackageSourceSettings>(CORE_PACKAGE_SOURCE_HTTP.read, signal),
    savePrivateSource: (input: CorePackageSourceSettingsRequest, signal: AbortSignal) =>
      send<CorePackageSourceSettings>(CORE_PACKAGE_SOURCE_HTTP.save, signal, input, { retryAuthentication: false }),
    catalogue: (signal: AbortSignal) => send<CorePackageCatalogue>(CORE_PACKAGE_HTTP.catalogue, signal),
    discover: (input: CorePackageDiscoveryRequest, signal: AbortSignal) => send<GitHubCoreDiscoveryResult>(CORE_PACKAGE_HTTP.discover, signal,
      { query: GitHubCoreDiscoveryQuerySchema.parse(input.query), refresh: input.refresh ?? false }),
    repository: (input: CorePackageRepositoryRequest, signal: AbortSignal) => send<CorePackageRepositoryRead>(CORE_PACKAGE_HTTP.repository, signal,
      { repository: input.repository, includeReleases: input.includeReleases ?? false }),
    previewRelease: (input: CorePackageReleasePreviewRequest, signal: AbortSignal) =>
      send<CorePackageReleasePreview>(CORE_PACKAGE_SELECTION_HTTP.preview, signal, input),
    selectRelease: (input: CorePackageReleaseSelectRequest, signal: AbortSignal) =>
      send<CorePackageReleaseSelectResult>(CORE_PACKAGE_SELECTION_HTTP.select, signal, input, { retryAuthentication: false }),
    releaseReceipt: (input: CorePackageReleaseReceiptRequest, signal: AbortSignal) =>
      send<CorePackageReleaseReferenceRead>(CORE_PACKAGE_SELECTION_HTTP.receipt, signal, input),
    previewPreparation: (input: CorePackagePreparationRequest, signal: AbortSignal) =>
      send<CorePackagePreparationPreview>(CORE_PACKAGE_PREPARATION_HTTP.preview, signal, input, { timeout: 240_000 }),
    prepare: (input: CorePackagePrepareRequest, signal: AbortSignal) =>
      send<CorePackagePreparationResult>(CORE_PACKAGE_PREPARATION_HTTP.prepare, signal, input,
        { timeout: 240_000, retryAuthentication: false }),
    preparationReceipt: (input: CorePackagePreparationQuery, signal: AbortSignal) =>
      send<CorePackagePreparationRead>(CORE_PACKAGE_PREPARATION_HTTP.receipt, signal, input),
    reviewDeployment: async (value: Pick<CorePackageDeploymentRequest, "sha256" | "approvalReference">, signal: AbortSignal) => {
      const input = CorePackageDeploymentRequestSchema.pick({ sha256: true, approvalReference: true }).parse(value);
      const result = CorePackageDeploymentReviewResultSchema.parse(await sendDeployment(CORE_PACKAGE_DEPLOYMENT_HTTP.review, signal, input));
      if (result.status !== "unavailable" && result.sha256 !== input.sha256) throw new Error("部署材料与原候选不一致");
      return result;
    },
    dispatchDeployment: async (value: CorePackageDeploymentRequest, signal: AbortSignal) => {
      const input = CorePackageDeploymentRequestSchema.parse(value);
      const result = CorePackageDeploymentResultSchema.parse(await sendDeployment(CORE_PACKAGE_DEPLOYMENT_HTTP.dispatch, signal, input,
        { retryAuthentication: false }));
      if (result.status !== "unavailable" && (result.sha256 !== input.sha256 || result.dispatchId !== input.dispatchId))
        throw new Error("部署响应与原候选或派发 ID 不一致，请保留原号核对");
      return result;
    },
    deploymentReceipt: async (value: Required<CorePackageDeploymentStateQuery>, signal: AbortSignal) => {
      const input = CorePackageDeploymentStateQuerySchema.required().parse(value);
      const result = CorePackageDeploymentResultSchema.parse(await sendDeployment(CORE_PACKAGE_DEPLOYMENT_HTTP.receipt, signal, input));
      if (result.status !== "unavailable" && (result.sha256 !== input.sha256 || result.dispatchId !== input.dispatchId))
        throw new Error("原部署回执与原候选或派发 ID 不一致");
      return result;
    },
    deploymentState: async (value: CorePackageDeploymentStateQuery, signal: AbortSignal) => {
      const input = CorePackageDeploymentStateQuerySchema.parse(value);
      const result = CorePackageDeploymentStateSchema.parse(await sendDeployment(CORE_PACKAGE_DEPLOYMENT_HTTP.state, signal, input));
      const binding = result.binding;
      if (result.sha256 !== input.sha256 || result.candidate.status === "prepared" && result.candidate.record.sha256 !== input.sha256
        || binding.status === "recorded" && (binding.operation.sha256 !== input.sha256
          || input.dispatchId !== undefined && binding.operation.dispatchId !== input.dispatchId
          || binding.result.sha256 !== input.sha256 || binding.result.dispatchId !== binding.operation.dispatchId))
        throw new Error("部署状态与原候选或派发 ID 不一致，请继续核对原号");
      return result;
    }
  };
}
