/** 只由选装公共 AI 的宿主加载。原任务执行、工具发布与成员工作台共用同一组参加者。 */
import type { CoreManifest } from "@rental-os/core-contracts";
import { CORE_AI_CONTRIBUTION_VERSION, parseCoreAiContribution } from "@rental-os/core-contracts/ai";
import { MULTIMODAL_CORE_ID, MULTIMODAL_CORE_VERSION } from "./contracts";
import { freightDirectory, freightCapability, freightPreset, freightTool, FreightComparison, FreightRequest } from "./ai/transport/workbench-contracts";

export { freightDirectory, freightCapability, freightPreset, FreightConfiguration } from "./ai/transport/workbench-contracts";
export { createFreightWorkbench } from "./ai/transport/workbench";
export * from "./ai/transport/carrier-publication";
export * from "./ai/transport/carrier-requests";

export function createFreightContribution(manifest: CoreManifest) {
  const permissions = ["multimodal:enterprise:read", "multimodal:orders:read", "multimodal:optimization:read", "multimodal:waybills:read"];
  const resourceTypes = ["transport-contract", "route"], projectionPolicy = "carrier-contract-routes";
  return parseCoreAiContribution(manifest, {
    contractVersion: CORE_AI_CONTRIBUTION_VERSION, coreId: MULTIMODAL_CORE_ID, implementationVersion: MULTIMODAL_CORE_VERSION,
    agentDirectory: freightDirectory, capabilities: [{ ...freightCapability, tool: freightTool, effectLevel: "read",
      inputSchema: FreightRequest, outputSchema: FreightComparison, permissions, scopeKinds: ["tenant"], resourceTypes,
      purposes: ["compare-routes"], projectionPolicy, preconditions: [], approvalPolicy: "none" }],
    presets: [{ id: freightPreset.presetId, version: freightPreset.templateVersion, title: { default: "运输安排", translations: { "en-US": "Route planning" } },
      description: { default: "按合同交期、运力和已知费用比较直达或中转方案。" }, goal: "核对合同的交货时间、可用线路与中转风险。",
      requiredPages: ["route-searches", "orders-detail"], permissions, resourceTypes, capabilities: [freightCapability],
      modelPolicies: [], resourceLimits: { orders: 1, candidates: 20 }, requiredScopePolicies: [projectionPolicy], optionalScopePolicies: [],
      requireApprovalFor: [], configurable: [] }], checkpoints: [], artifactRenderers: [], proposalTargets: [],
  });
}
