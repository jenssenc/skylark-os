/** 可信宿主静态注入的有界部署接点。候选文件与一次派发意图由原存储保留，
 * 执行、许可批准、实际运行观察及恢复由目标宿主负责，不接受路径或终端命令。 */
import { z } from "zod";
import { CoreArtifactHashSchema, CoreDeploymentLockSchema } from "@rental-os/core-contracts";
import type { PlatformCoreTransaction } from "../ports";
import type { CorePackageArtifact } from "../core-package-preflight/ports";
import { CorePackagePreparationRecordSchema, type CorePackagePreparationRecord, type CorePackagePreparationUnavailable } from "./ports";

const reference = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$(?![\s\S])/);
/** 文档复用原输入约束；运行时在该约束之后统一派发身份。 */
export const CorePackageDeploymentDispatchIdInputSchema = z.string().length(36).uuid();
export const CorePackageDeploymentRequestSchema = z.object({
  // UUID 大小写是同一身份，不能在区分大小写的存储中保留两份派发绑定。
  sha256: CoreArtifactHashSchema, dispatchId: CorePackageDeploymentDispatchIdInputSchema.toLowerCase(), approvalReference: reference
}).strict();
export const CorePackageDeploymentQuerySchema = CorePackageDeploymentRequestSchema.pick({ sha256: true, dispatchId: true });
export const CorePackageDeploymentOperationSchema = CorePackageDeploymentRequestSchema.extend({
  format: z.literal("core-deployment-dispatch-1"), executorId: reference,
  actor: z.object({ tenantId: reference, userId: reference }).strict(), requestedAt: z.string().datetime()
}).strict();
export type CorePackageDeploymentRequest = z.infer<typeof CorePackageDeploymentRequestSchema>;
export type CorePackageDeploymentOperation = z.infer<typeof CorePackageDeploymentOperationSchema>;

export const CorePackageDeploymentObservationSchema = z.discriminatedUnion("status", [
  CorePackageDeploymentQuerySchema.extend({ status: z.literal("pending") }).strict(),
  CorePackageDeploymentQuerySchema.extend({ status: z.literal("unknown") }).strict(),
  CorePackageDeploymentQuerySchema.extend({ status: z.literal("succeeded"), receipt: reference, current: CoreDeploymentLockSchema }).strict(),
  CorePackageDeploymentQuerySchema.extend({ status: z.literal("failed"), receipt: reference, current: CoreDeploymentLockSchema }).strict()
]);
export type CorePackageDeploymentObservation = z.infer<typeof CorePackageDeploymentObservationSchema>;
export type CorePackageDeploymentResult = CorePackagePreparationUnavailable | CorePackageDeploymentObservation;
const unavailable = z.object({ status: z.literal("unavailable"), error: z.object({
  code: z.string(), message: z.string(), retryAfterSeconds: z.number().optional()
}).strict() }).strict();
export const CorePackageDeploymentResultSchema = z.union([unavailable, CorePackageDeploymentObservationSchema]);

/** 未观察到绑定不证明从未提交；状态读取不产生 ID、许可或重发依据。 */
export const CorePackageDeploymentStateQuerySchema = CorePackageDeploymentQuerySchema.partial({ dispatchId: true });
export const CorePackageDeploymentStateSchema = z.object({
  status: z.literal("observed"), sha256: CoreArtifactHashSchema,
  candidate: z.discriminatedUnion("status", [
    z.object({ status: z.literal("prepared"), record: CorePackagePreparationRecordSchema }).strict(),
    z.object({ status: z.literal("unknown") }).strict()
  ]),
  binding: z.discriminatedUnion("status", [
    z.object({ status: z.literal("recorded"), operation: CorePackageDeploymentOperationSchema,
      result: CorePackageDeploymentObservationSchema }).strict(),
    z.object({ status: z.literal("not_observed") }).strict(),
    z.object({ status: z.literal("unknown") }).strict()
  ]),
  /** 仅表示本宿主提交接点未发现缺配；当次许可、批准、来源及目标仍由原派发服务核验。 */
  submissionAvailable: z.boolean(), executionGranted: z.literal(false)
}).strict();
export type CorePackageDeploymentStateQuery = z.infer<typeof CorePackageDeploymentStateQuerySchema>;
export type CorePackageDeploymentState = z.infer<typeof CorePackageDeploymentStateSchema>;

/** 仅在服务端查询已准备的候选。可恢复指保有同版原构建，不表示获准切换或回退。 */
export const CorePackageDeploymentReviewSchema = CorePackageDeploymentRequestSchema.pick({ sha256: true, approvalReference: true });
export type CorePackageDeploymentReview = {
  status: "checked"; deployment: "pending"; sha256: string; targetId: string;
  baseLockSha256: string; candidateLockSha256: string;
  /** 原验签构建 payload 的指纹，含 API/Web 字节及 CI；旧材料缺失时不得推导新部署。 */
  baseBuildSha256?: string; candidateBuildSha256?: string;
  currentReceipt: string; recoveryReceipt: string; validUntil: string;
};
export const CorePackageDeploymentReviewResultSchema = z.union([unavailable, z.object({
  status: z.literal("checked"), deployment: z.literal("pending"), sha256: CoreArtifactHashSchema, targetId: reference,
  baseLockSha256: CoreArtifactHashSchema, candidateLockSha256: CoreArtifactHashSchema,
  baseBuildSha256: CoreArtifactHashSchema.optional(), candidateBuildSha256: CoreArtifactHashSchema.optional(),
  currentReceipt: reference, recoveryReceipt: reference, validUntil: z.string().datetime()
}).strict()]);
export interface CorePackageDeploymentMaterialsSource {
  /** 大文件在锁外核对。只将本次复核方法带入主体事务，不传凭据、主机路径或执行票据。 */
  read(record: CorePackagePreparationRecord, artifact: CorePackageArtifact): Promise<{
    revalidate(actor: CorePackageDeploymentOperation["actor"], approvalReference: string): Promise<CorePackageDeploymentReview>;
  }>;
}

export interface CorePackageDeploymentExecutor {
  /** 稳定目标标识，变更执行器后不能将旧意图转给新目标。 */
  readonly id: string;
  /** 只核宿主必需接点是否可用，不取执行权、不签发或受理；旧执行器可省略。 */
  assertSubmissionAvailable?(): Promise<void>;
  /** 必须核实际目标的当前部署权和许可/维护批准；持有原身份/来源事务时调用。 */
  authorize(transaction: PlatformCoreTransaction, operation: CorePackageDeploymentOperation,
    record: CorePackagePreparationRecord, review?: CorePackageDeploymentReview): Promise<void | CorePackageDeploymentAuthorization>;
  /** 来源复验后沿原事务复核同一短时依据，返回落盘前立即调用的同步断言；不消费依据。旧执行器可省略。 */
  revalidateAuthorization?(authorization: CorePackageDeploymentAuthorization): Promise<() => void>;
  /** 仅提交真实有界动作。此方法不会自动重试；长任务及失败恢复沿宿主原执行生命周期。 */
  submit(operation: CorePackageDeploymentOperation, record: CorePackagePreparationRecord,
    authorization?: CorePackageDeploymentAuthorization): Promise<void>;
  /** 原管理事务退出、拒绝或未取得首次派发时销毁短时依据；不是持久执行权。 */
  releaseAuthorization?(authorization: CorePackageDeploymentAuthorization): void;
  /** 沿同一派发 ID 只读原执行结果及真实锁。来源失权不阻止恢复原结果。 */
  observe(operation: CorePackageDeploymentOperation): Promise<CorePackageDeploymentObservation>;
}
declare const deploymentAuthorizationBrand: unique symbol;
/** 只在原派发回调内使用的不可序列化依据，签名和目标端仍须独立核权。 */
export interface CorePackageDeploymentAuthorization { readonly [deploymentAuthorizationBrand]: true }
export interface CorePackageDeploymentOperationStore {
  /** 原候选摘要与派发 ID 双向唯一绑定；崩溃后不能换 ID 或候选再次执行。 */
  claimDeployment(operation: CorePackageDeploymentOperation): { claimed: boolean; operation: CorePackageDeploymentOperation };
  readDeployment(sha256: string): CorePackageDeploymentOperation | undefined;
  /** 独立核原派发号的反向原件；缺此口的旧存储不能证明未观察到双向绑定。 */
  readDeploymentById?(dispatchId: string): CorePackageDeploymentOperation | undefined;
}
export interface CorePackageDeploymentApplication {
  /** 宿主内部只读检查；不占用派发 ID，也不授予部署权。 */
  review(value: unknown): Promise<CorePackageDeploymentReview | CorePackagePreparationUnavailable>;
  dispatch(value: unknown): Promise<CorePackageDeploymentResult>;
  receipt(value: unknown): Promise<CorePackageDeploymentResult>;
  /** 只读投影候选、原绑定及目标观察。旧宿主省略时不影响原 receipt。 */
  state?(value: unknown): Promise<CorePackageDeploymentState>;
}
