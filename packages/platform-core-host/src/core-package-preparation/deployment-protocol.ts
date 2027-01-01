/** 浏览器仅传固定候选、原批准引用及派发 ID；没有命令、目标路径或凭据字段。 */
export type { CorePackageDeploymentRequest, CorePackageDeploymentResult, CorePackageDeploymentReview,
  CorePackageDeploymentStateQuery, CorePackageDeploymentState } from "./deployment-ports";
export { CorePackageDeploymentRequestSchema, CorePackageDeploymentStateQuerySchema, CorePackageDeploymentStateSchema,
  CorePackageDeploymentResultSchema, CorePackageDeploymentReviewResultSchema } from "./deployment-ports";
export const CORE_PACKAGE_DEPLOYMENT_HTTP = {
  dispatch: { method: "POST", path: "dispatch-deployment" },
  receipt: { method: "POST", path: "deployment-receipt" },
  review: { method: "POST", path: "review-deployment" },
  state: { method: "POST", path: "deployment-state" }
} as const;

/** 仅公开错误类别与下一核对责任；不转发目标端异常、凭据或主机信息。 */
export const CORE_PACKAGE_DEPLOYMENT_FAILURE_MESSAGES = Object.freeze({
  input_invalid: "部署请求输入不符合当前操作合同，请核对原候选、批准引用及原派发号",
  denied: "本次部署权限或批准核验未通过，由权限及批准负责人核对；原结果仍须当前本人读权",
  revision_conflict: "部署候选、批准或运行版本已变化，由维护批准负责人核对；保留原号，不换号重办",
  operation_conflict: "原候选、主体或派发绑定存在冲突或证据缺口，由部署运维核对原号及原件，不换号重办",
  core_unavailable: "本次必需的部署依赖不可用，由宿主运维核对；保留原号，只读原结果",
  deployment_state_unavailable: "宿主未提供部署状态读取，仍可按原派发号读取原回执",
  deployment_executor_unavailable: "可信部署执行器或持久派发存储未就绪，由宿主运维补齐；保留原号核对",
  deployment_materials_unavailable: "可信目标及交付材料尚不齐备，由部署材料负责人补证，不能据此提交",
  deployment_unavailable: "部署结果尚不可核定，原因待部署运维按原候选及原派发号核对，不换号重办"
});
export function corePackageDeploymentFailureMessage(code: unknown): string {
  return typeof code === "string" && Object.hasOwn(CORE_PACKAGE_DEPLOYMENT_FAILURE_MESSAGES, code)
    ? CORE_PACKAGE_DEPLOYMENT_FAILURE_MESSAGES[code as keyof typeof CORE_PACKAGE_DEPLOYMENT_FAILURE_MESSAGES]
    : CORE_PACKAGE_DEPLOYMENT_FAILURE_MESSAGES.deployment_unavailable;
}
