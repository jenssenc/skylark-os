/** 选装宿主沿用同版 Core 入口，与多 Core 组合共用同一套运输任务和发布政策。 */
import type { CarrierTaskPlatform } from "@rental-os/multimodal-core/ai";

// 发布和交办使用调用者已持有的平台事务，不另开连接读取收据或订阅目录。
export const carrierTaskPlatform: CarrierTaskPlatform = {
  supportsReceiptsIn: tx => typeof tx.operationLog?.findUnique === "function" && typeof tx.operationLog.create === "function",
  readReceiptIn: (tx, id) => tx.operationLog.findUnique({ where: { id },
    select: { id: true, tenantId: true, userId: true, workspaceId: true, action: true, detail: true } }),
  appendReceiptIn: (tx, data) => tx.operationLog.create({ data, select: { id: true } }),
  async hasTaskFeatureIn(tx, code) {
    const row = await tx.subscriptionFeatureCatalog.findUnique({ where: { code }, select: { code: true } });
    return row?.code === code;
  }
};

export { CarrierTaskPublicationTools, CarrierTaskPublicationSave, CarrierTaskPublicationOperation, CarrierTaskPublicationReceipt,
  CarrierTaskPublicationView, assertCarrierTaskPublicationManager, createCarrierTaskPublication } from "@rental-os/multimodal-core/ai";
