/** 由固定包的公共 AI 组合装配。复用原账号、任务密文、商业准入和同事务运输服务。 */
import { ForbiddenException } from "@nestjs/common";
import { CoreAccessError } from "@rental-os/core-host";
import type { PrepareMultimodalHost } from "./multimodal-host-selection";
import { prepareMultimodalHost } from "./multimodal-core";

export const prepareMultimodalAiHost: PrepareMultimodalHost = (lock, handoff) => prepareMultimodalHost(lock, handoff,
  (context, host, manifest) => {
    const agent: typeof import("@rental-os/multimodal-core/ai") = require("@rental-os/multimodal-core/ai");
    const history = context.agentHistory, read = history?.readWatchConfiguration;
    if (!history || !read) throw new Error("运输助手缺少当前成员技能配置来源");
    const { database } = context;
    return { contribution: agent.createFreightContribution(manifest), connect(secrets, subscriptions) {
      return agent.createFreightWorkbench({ database, core: host, auth: history.auth, secrets, subscriptions,
        platform: {
          supportsReceiptsIn: tx => typeof tx.operationLog?.findUnique === "function" && typeof tx.operationLog.create === "function",
          readReceiptIn: (tx, id) => tx.operationLog.findUnique({ where: { id },
            select: { id: true, tenantId: true, userId: true, workspaceId: true, action: true, detail: true } }),
          appendReceiptIn: (tx, data) => tx.operationLog.create({ data, select: { id: true } }),
          async hasTaskFeatureIn(tx, code) {
            const row = await tx.subscriptionFeatureCatalog.findUnique({ where: { code }, select: { code: true } });
            return row?.code === code;
          }
        },
        clientAiData: { assertAvailableIn: history.assertDataAvailable },
        publication: { database, principals: host.principals, assertAvailableIn: history.assertDataAvailable },
        workbench: { async configuration(tx) {
          try {
            return agent.FreightConfiguration.parse(await read(tx, agent.freightPreset, agent.freightCapability));
          } catch (error) {
            // 撤回成员技能会关闭新执行，原合同及交办收据仍按各自读权核对。
            if (error instanceof ForbiddenException || error instanceof CoreAccessError && error.code === "denied") return null;
            throw error;
          }
        } } });
    } };
  });
