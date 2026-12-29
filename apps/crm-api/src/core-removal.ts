/** 单 CRM 和 CRM＋物流共用原公共库。仅核对平台依赖，业务历史由各 Core 的 assessRemoval 汇总。
 * 读失败或缺少原运行参加者不能推定已排空。只返回阻断种类，不释放跨租户身份或原始内容。 */
import { sqltag as sql, type Sql } from "@prisma/client/runtime/library";
import { CoreRemovalAssessmentSchema, CoreRemovalQuerySchema, type CorePlatformRemovalObservation,
  type CoreRemovalAssessment } from "@rental-os/core-contracts";
import type { CorePlatformRemovalSource } from "@rental-os/core-host";
import type { CoreHostSqlClient } from "@rental-os/core-host/postgres";
import { createPostgresCoreDeploymentAdmission } from "@rental-os/core-host/postgres-deployment-admission";
import type { PublicDatabaseTransaction } from "@rental-os/platform-api/database";
import type { PlatformCollaborationRuntime } from "@rental-os/platform-server/collaboration";

type Blocker = CoreRemovalAssessment["blockers"][number];
export type CrmAgentRemovalReader = (coreId: string) => Promise<CoreRemovalAssessment & { complete: boolean }>;

export function createCrmCoreRemovalSource(input: {
  database: CoreHostSqlClient<PublicDatabaseTransaction>;
  collaboration?: Pick<PlatformCollaborationRuntime<PublicDatabaseTransaction>, "dependencies">;
  agent?: CrmAgentRemovalReader;
  externalFiles: boolean;
}): CorePlatformRemovalSource {
  return { async read(value) {
    const { coreId } = CoreRemovalQuerySchema.parse({ coreId: value });
    const blockers: Blocker[] = [];
    const unknown = (code: string, message: string) => blockers.push({ kind: "unknown", code, message });
    const read = <T>(work: (tx: PublicDatabaseTransaction) => Promise<T>) =>
      input.database.$transaction(work, { isolationLevel: "ReadCommitted" });
    // 各组独立读取，某一组缺表或事务失败时保留其他组已经查明的事实。
    const observe = async (name: string, label: string, query: Sql, facts: Record<string, Blocker>) => {
      try {
        const rows = await read(tx => tx.$queryRaw<Record<string, unknown>[]>(query));
        if (rows.length !== 1 || Object.keys(facts).some(key => typeof rows[0][key] !== "boolean")) throw Error();
        for (const [key, blocker] of Object.entries(facts)) if (rows[0][key]) blockers.push(blocker);
      } catch { unknown(name + "_unavailable", label + "依赖读取不完整，须核对原记录"); }
    };
    await observe("platform_bindings", "绑定及原收据", sql`SELECT
      EXISTS(SELECT 1 FROM platform_core_bindings WHERE core_id=${coreId}) OR
        EXISTS(SELECT 1 FROM platform_core_binding_operations WHERE core_id=${coreId}) AS bindings`, {
      bindings: { kind: "history", code: "platform_core_bindings_retained", message: "仍有业务绑定或原绑定收据，须保留原范围读取" }
    });
    try {
      // 一条原关系即足以阻断。不分页遍历全部租户，也不因当前为单装而遗漏旧组合留下的关系。
      await read(async tx => {
        const [row] = await tx.$queryRaw<{ tenantId: string }[]>`SELECT "tenantId" FROM collaboration_mappings
          WHERE "sourceCoreId"=${coreId} OR "targetCoreId"=${coreId}
          UNION ALL SELECT "tenantId" FROM collaboration_runs WHERE "sourceCoreId"=${coreId} OR "targetCoreId"=${coreId} LIMIT 1`;
        if (!row) return;
        blockers.push({ kind: "history", code: "collaboration_references_retained", message: "存在显式映射或协作原执行，须保留双方原结果读取" });
        const counts = await input.collaboration?.dependencies(tx, row.tenantId, coreId);
        if (!counts || !(counts.mappings > 0 || counts.runs > 0))
          unknown("collaboration_source_missing", "协作原引用已变化或当前组合无法继续核对");
      });
    } catch { unknown("collaboration_read_unavailable", "协作关系及原执行无法核定"); }
    await observe("platform_files", "文件及上传", sql`SELECT
      EXISTS(SELECT 1 FROM "FileAsset" WHERE "businessModule"=${coreId}) AS retained,
      EXISTS(SELECT 1 FROM "FileAsset" f LEFT JOIN file_upload_sessions u ON u."tenantId"=f."tenantId" AND u."fileAssetId"=f.id
        WHERE f."businessModule"=${coreId} AND (f.status IN ('pending_upload','delete_queued','delete_pending','delete_in_progress')
          OR u.status NOT IN ('completed','failed') OR u."cleanupError" IS NOT NULL)) AS pending,
      EXISTS(SELECT 1 FROM file_upload_sessions u WHERE NOT EXISTS(SELECT 1 FROM "FileAsset" f
        WHERE f."tenantId"=u."tenantId" AND f.id=u."fileAssetId")) AS orphan`, {
      retained: { kind: "history", code: "platform_files_retained", message: "存在原业务文件，须保留当前获权的文件读取" },
      pending: { kind: "job", code: "platform_files_unfinished", message: "原上传或清理尚未结束，过期不能证明完成" },
      orphan: { kind: "unknown", code: "platform_upload_owner_missing", message: "存在无法核定同租户原文件的上传会话" }
    });
    if (input.externalFiles && coreId === "crm") unknown("crm_file_source_missing", "独立文件来源的历史引用与未结束上传须另核");

    const rule = sql`(v.definition #>> '{trigger,coreId}'=${coreId} OR v.definition #>> '{action,coreId}'=${coreId})`;
    await observe("platform_automation", "原事件和自动化", sql`SELECT
      EXISTS(SELECT 1 FROM automation_events WHERE "coreId"=${coreId}) OR
        EXISTS(SELECT 1 FROM automation_receipt_cursors WHERE "coreId"=${coreId}) OR
        EXISTS(SELECT 1 FROM automation_rules WHERE draft #>> '{trigger,coreId}'=${coreId} OR draft #>> '{action,coreId}'=${coreId}) OR
        EXISTS(SELECT 1 FROM automation_rule_versions v WHERE ${rule}) AS retained,
      EXISTS(SELECT 1 FROM automation_executions e JOIN automation_rule_versions v ON v."tenantId"=e."tenantId"
          AND v."ruleId"=e."ruleId" AND v.version=e."ruleVersion"
        LEFT JOIN "AsyncJob" j ON j."tenantId"=e."tenantId" AND j.id=e.id AND j."jobType"='automation.execute'
        WHERE ${rule} AND (j.id IS NULL OR j.status NOT IN ('success','failed','denied','cancelled','skipped'))) AS pending,
      EXISTS(SELECT 1 FROM "AsyncJob" j WHERE NOT EXISTS(SELECT 1 FROM automation_executions e
        WHERE e."tenantId"=j."tenantId" AND e.id=j.id AND j."jobType"='automation.execute')) AS unowned`, {
      retained: { kind: "history", code: "platform_automation_retained", message: "存在原事件、收据游标或规则，须保留原来源与版本" },
      pending: { kind: "job", code: "platform_automation_unfinished", message: "原执行仍待核对，不能因租约到期判定完成" },
      unowned: { kind: "unknown", code: "platform_job_owner_missing", message: "公共作业缺可核定的原执行归属" }
    });
    const scope = JSON.stringify([{ coreId }]);
    await observe("platform_callbacks", "服务及回调", sql`SELECT
      EXISTS(SELECT 1 FROM service_identities WHERE scopes @> CAST(${scope} AS jsonb)) OR
        EXISTS(SELECT 1 FROM webhook_connection_versions WHERE (definition -> 'subscriptions') @> CAST(${scope} AS jsonb)) OR
        EXISTS(SELECT 1 FROM webhook_deliveries d JOIN automation_events e ON e."tenantId"=d."tenantId" AND e.id=d."eventId"
          WHERE e."coreId"=${coreId}) AS retained,
      EXISTS(SELECT 1 FROM "NotificationSendLog" n WHERE NOT EXISTS(SELECT 1 FROM automation_executions e
        WHERE n."templateCode"='automation-in-app-1' AND e."tenantId"=n."tenantId" AND e.id=n."businessId")) OR
        EXISTS(SELECT 1 FROM "ExternalAdapterLog") OR
        EXISTS(SELECT 1 FROM webhook_receipts) AS unowned`, {
      retained: { kind: "callback", code: "platform_callback_retained", message: "服务范围、连接版本或原投递仍依赖该 Core" },
      unowned: { kind: "unknown", code: "platform_callback_owner_missing", message: "历史通知、适配或入站收据缺可核定的 Core 归属" }
    });
    try {
      // 未选装 AI 不能排除旧组合的运行、等待、审批和原调用仍依赖该 Core。
      const agent = await input.agent?.(coreId);
      if (!agent) throw Error();
      const result = CoreRemovalAssessmentSchema.parse({ blockers: agent.blockers });
      if (result.blockers.some(item => item.operation && item.operation.coreId !== coreId)) throw Error();
      blockers.push(...result.blockers);
      if (agent.complete !== true) throw Error();
    } catch { unknown("agent_history_unavailable", "尚未核全原 Agent 运行、等待、审批和未决调用，须保留原结果读取"); }
    let admission: CorePlatformRemovalObservation["admission"] = "unknown";
    try { admission = await read(async tx => (await createPostgresCoreDeploymentAdmission(tx).readCurrent(coreId)).state); }
    catch { /* 最后重读当前部署准入，读不到时由公共检查器阻断。 */ }
    return { admission, complete: !blockers.some(item => item.kind === "unknown"), blockers };
  } };
}
