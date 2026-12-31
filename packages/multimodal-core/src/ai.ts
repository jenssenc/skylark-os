/** 只由选装公共 AI 的宿主加载。原任务执行、工具发布与成员工作台共用同一组参加者。 */
import type { CoreManifest } from "@rental-os/core-contracts";
import { CORE_AI_CONTRIBUTION_VERSION, parseCoreAiContribution } from "@rental-os/core-contracts/ai";
import { composeKnowledgeServices, KnowledgeError, type KnowledgeModulePorts } from "@rental-os/ai-native-server/knowledge-persistence";
import type { BindingKnowledgePersistence } from "./knowledge-bindings/ports";
import { MULTIMODAL_CORE_ID, MULTIMODAL_CORE_VERSION } from "./contracts";
import { freightDirectory, freightCapability, freightPreset, freightTool, FreightComparison, FreightRequest } from "./ai/transport/workbench-contracts";
import { watchPreset, watchCapability, watchPermissions, watchCeiling, freightTarget, freightCheck } from "./ai/transport/watch-contracts";

export { freightDirectory, freightCapability, freightPreset, FreightConfiguration } from "./ai/transport/workbench-contracts";
export { createFreightWorkbench } from "./ai/transport/workbench";
export { watchPreset, watchCapability } from "./ai/transport/watch-contracts";
export { createFreightWatch } from "./ai/transport/watch";
export * from "./ai/transport/carrier-publication";
export * from "./ai/transport/carrier-requests";

/** 只有接入原 C06 的宿主才调用。读文档与复核 ACL 必须使用同一组服务端口。 */
export function bindKnowledgePersistence(ports: KnowledgeModulePorts): BindingKnowledgePersistence {
  const { documents } = composeKnowledgeServices(ports);
  return Object.freeze({ ports, documents, authorization: ports.documents.authorization,
    isKnowledgeError: (error: unknown) => error instanceof KnowledgeError });
}

export function createFreightContribution(manifest: CoreManifest) {
  const permissions = ["multimodal:enterprise:read", "multimodal:orders:read", "multimodal:optimization:read", "multimodal:waybills:read"];
  const resourceTypes = ["transport-contract", "route"], projectionPolicy = "carrier-contract-routes";
  return parseCoreAiContribution(manifest, {
    contractVersion: CORE_AI_CONTRIBUTION_VERSION, coreId: MULTIMODAL_CORE_ID, implementationVersion: MULTIMODAL_CORE_VERSION,
    agentDirectory: freightDirectory, capabilities: [{ ...freightCapability, tool: freightTool, effectLevel: "read",
      inputSchema: FreightRequest, outputSchema: FreightComparison, permissions, scopeKinds: ["tenant"], resourceTypes,
      purposes: ["compare-routes"], projectionPolicy, preconditions: [], approvalPolicy: "none" },
      { ...watchCapability, tool: { code: watchCapability.id, version: watchCapability.version }, effectLevel: "read",
        inputSchema: freightTarget, outputSchema: freightCheck, permissions: watchPermissions, scopeKinds: ["tenant"],
        resourceTypes: ["transport-contract"], purposes: ["check-fulfillment"], projectionPolicy: "carrier-contract-exceptions",
        preconditions: [], approvalPolicy: "none" }],
    presets: [{ id: freightPreset.presetId, version: freightPreset.templateVersion, title: { default: "运输安排", translations: { "en-US": "Route planning" } },
      description: { default: "按合同交期、运力和已知费用比较直达或中转方案。" }, goal: "核对合同的交货时间、可用线路与中转风险。",
      requiredPages: ["route-searches", "orders-detail"], permissions, resourceTypes, capabilities: [freightCapability],
      modelPolicies: [], resourceLimits: { orders: 1, candidates: 20 }, requiredScopePolicies: [projectionPolicy], optionalScopePolicies: [],
      requireApprovalFor: [], configurable: [] },
      { id: watchPreset.presetId, version: watchPreset.templateVersion,
        title: { default: "运输异常巡检", translations: { "en-US": "Transport exception watch" } },
        description: { default: "每天核对已确认合同的签收、未决异常与待处置事项。变更、签收和处置由本人确认。" },
        goal: "每天核对所选合同的异常与签收进度。", requiredPages: ["exceptions-order"], permissions: watchPermissions,
        resourceTypes: ["transport-contract"], capabilities: [watchCapability], modelPolicies: [], resourceLimits: watchCeiling,
        requiredScopePolicies: ["carrier-contract-exceptions"], optionalScopePolicies: [], requireApprovalFor: [],
        configurable: ["resourceLimits"] }], checkpoints: [], artifactRenderers: [], proposalTargets: [],
  });
}
