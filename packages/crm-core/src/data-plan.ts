/** 校验 CRM 固定 PG17 迁移摘要并读取当前 Schema 的真实结构；不执行 DDL、不自动迁移。 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { postgresStructureFromMigrations } from "@rental-os/platform-core-host/postgres-structure";
import { readPostgresPhysicalData } from "@rental-os/platform-core-host/postgres-physical";
import type { CorePhysicalDataObservation } from "@rental-os/core-contracts";
import type { CoreHostSqlTransaction } from "@rental-os/core-host/postgres";
import { CRM_DATA_VERSION } from "./contracts";
import { CRM_MIGRATIONS } from "./manifest";

function crmStructure() {
  const migrations = CRM_MIGRATIONS.map(migration => {
    const bytes = readFileSync(resolve(__dirname, "..", migration.file));
    if (createHash("sha256").update(bytes).digest("hex") !== migration.sha256)
      throw new Error("CRM 迁移与固定清单不一致");
    return bytes.toString("utf8");
  });
  const tables = postgresStructureFromMigrations(migrations);
  if (!tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_reply_confirmations_shape")
    || !tables.find(table => table.name === "crm_customer_matter_versions")?.checks.some(check => check.name === "crm_matter_version_reply_confirmations_shape")
    || !tables.find(table => table.name === "crm_customer_matter_operations")?.checks.some(check => check.name === "crm_matter_operation_reply_confirmation_shape"))
    throw new Error("CRM 固定迁移缺少历次答复确认及同次收据约束");
  if (!tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_waiting_dispositions_shape")
    || !tables.find(table => table.name === "crm_customer_matter_versions")?.checks.some(check => check.name === "crm_matter_version_waiting_dispositions_shape")
    || ["crm_matter_operation_waiting_disposition_shape", "crm_matter_operation_request_followup_shape", "crm_matter_operation_outstanding_shape"]
      .some(name => !tables.find(table => table.name === "crm_customer_matter_operations")?.checks.some(check => check.name === name)))
    throw new Error("CRM 固定迁移缺少逐项等待依据及分项收据约束");
  if (!tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_task_reviews_shape")
    || !tables.find(table => table.name === "crm_customer_matter_versions")?.checks.some(check => check.name === "crm_matter_version_task_reviews_shape")
    || !tables.find(table => table.name === "crm_customer_matter_operations")?.checks.some(check => check.name === "crm_matter_operation_closure_shape"))
    throw new Error("CRM 固定迁移缺少逐条待办核实和原结案收据约束");
  if (!tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_fulfillment_shape")
    || !tables.find(table => table.name === "crm_customer_matter_versions")?.checks.some(check => check.name === "crm_matter_version_fulfillment_shape"))
    throw new Error("CRM 固定迁移缺少承诺履约和原版依据约束");
  if (!tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_continuations_shape")
    || !tables.find(table => table.name === "crm_customer_matter_versions")?.checks.some(check => check.name === "crm_matter_version_continuations_shape"))
    throw new Error("CRM 固定迁移缺少另案接收及双边留版约束");
  if (!tables.some(table => table.name === "crm_matter_business_links")
    || !tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_business_links_shape"))
    throw new Error("CRM 固定迁移缺少事项项目关联的原件与版本约束");
  if (!tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_reply_shape"))
    throw new Error("CRM 固定迁移缺少实际答复的数据版本约束");
  if (!tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_requests_shape"))
    throw new Error("CRM 固定迁移缺少岗位请求的数据版本约束");
  if (!tables.some(table => table.name === "crm_customer_handoff_requests")
    || !tables.find(table => table.name === "crm_customer_matters")?.checks.some(check => check.name === "crm_matter_handoff_shape"))
    throw new Error("CRM 固定迁移缺少候选接手及责任留版约束");
  // 设置三表只证明设置可用，不能据此授予事项写入或推断旧库已经升级。
  for (const name of ["crm_customer_matters", "crm_customer_matter_versions", "crm_customer_matter_operations"])
    if (!tables.some(table => table.name === name)) throw new Error("CRM 固定迁移缺少事项、修订或原操作表");
  return tables;
}

export function readCrmCurrentPhysicalData(reader: Pick<CoreHostSqlTransaction, "$queryRaw">) {
  return readPostgresPhysicalData(reader, crmStructure(), CRM_DATA_VERSION);
}

/** 保留原设置专属观察的三表范围与版本；结构仍由固定 PG 基线和当前 Schema 的实际元数据核定。 */
export async function readCrmSettingsPhysicalData(reader: Pick<CoreHostSqlTransaction, "$queryRaw">,
  clock: () => Date = () => new Date()): Promise<CorePhysicalDataObservation | undefined> {
  const names = new Set(["crm_pipeline_versions", "crm_settings", "crm_setting_operations"]);
  const observation = await readPostgresPhysicalData(reader, crmStructure().filter(table => names.has(table.name)), "0.1.0");
  return observation && { ...observation, observedAt: clock().toISOString() };
}
