/** 仅供原 CRM 发送事务在核定身份、用途、主关联及绑定后读取。无写入、不发消息、不代替联系许可。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { CoreHostSqlTransaction } from "@rental-os/core-host/postgres";
import { isCoreVersionSupported } from "@rental-os/core-contracts";
import { CRM_DATA_READABLE, CRM_MATTER_DATA_VERSION, CrmError, CrmIdSchema, CrmMemberIdSchema } from "./contracts";
import { CrmMatterMarketingPauseSchema, CrmMatterScopeSchema, type CrmMatterScope } from "./customer-matter-contracts";
import { crmPlatformData } from "./platform-data-port";

/** 与频控分开处理。人工解除之前不会轮询重试营销，解除后已暂停的排期也需明确恢复。 */
export class CrmMarketingPaused extends CrmError {
  constructor() { super("state_conflict", "该关系有未解除的营销暂停，请先核实原事项。不会自动重发。"); }
}

export async function assertCrmMarketingAllowed(tx: CoreHostSqlTransaction, tenantId: string, ownerId: string,
  scope: CrmMatterScope, purpose: "marketing" | "service" | "sales_follow_up") {
  if (purpose !== "marketing") return;
  const bindings = await crmPlatformData(tx).readCrmBindingVersion<Array<{ dataVersion: string }>>([tenantId]);
  if (bindings.length !== 1) throw new CrmError("denied", "无法核实 CRM 营销限制所需的数据版本");
  const status = await readCrmMatterMarketingPause(tx, { tenantId, ownerId, scope, dataVersion: bindings[0].dataVersion });
  if (status.paused) throw new CrmMarketingPaused();
}

export async function readCrmMatterMarketingPause(tx: CoreHostSqlTransaction, input: {
  tenantId: string; ownerId: string; scope: CrmMatterScope; dataVersion: string;
}): Promise<{ paused: boolean }> {
  const tenantId = CrmIdSchema.parse(input.tenantId), ownerId = CrmMemberIdSchema.parse(input.ownerId);
  const { objectType, objectId } = CrmMatterScopeSchema.parse(input.scope);
  if (!isCoreVersionSupported(input.dataVersion, { ...CRM_DATA_READABLE, minInclusive: CRM_MATTER_DATA_VERSION }))
    throw new CrmError("denied", "当前数据版本不能核实事项的营销暂停状态");
  const customer = objectType === "customer";
  // 与事项登记、改约、解除、转交共用父锁。独立的第二条语句在等待父锁结束后读取已提交变化。
  const [parent] = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM ${customer ? sql`"crm_customers"` : sql`"crm_leads"`}
    WHERE "tenant_id"=${tenantId} AND id=${objectId} AND "owner_id"=${ownerId} AND archived=FALSE
      AND value->>'tenantId'="tenant_id" AND value->>'id'=id AND value->>'ownerId'="owner_id" AND value->>'archived'='false'
      AND ${customer ? sql`value->'mergedIntoId' IS NULL` : sql`state IN ('new','following') AND value->>'state'=state`}
    FOR UPDATE`);
  if (!parent) throw new CrmError("denied", "营销主关联不可用或负责人已变化");
  const rows = await tx.$queryRaw<Array<{ pause: unknown; owner: string; matches: boolean }>>(sql`SELECT value->'marketingPause' AS pause,
      "owner_id" AS owner, (value->>'id'=id AND value->>'ownerId'="owner_id" AND value->>'revision'=revision::text
        AND value#>>'{scope,objectType}'=${objectType} AND value#>>'{scope,objectId}'=${objectId}) AS matches
    FROM "crm_customer_matters"
    WHERE "tenant_id"=${tenantId} AND ${customer ? sql`"customer_id"` : sql`"lead_id"`}=${objectId}
      AND value->'marketingPause' IS NOT NULL`);
  // 关闭事项不会隐式放行。即使只剩另一条事项暂停，也不恢复该关系的营销。
  for (const row of rows) {
    const pause = CrmMatterMarketingPauseSchema.parse(typeof row.pause === "string" ? JSON.parse(row.pause) : row.pause);
    if (!row.matches || (pause.released ? pause.released.at < pause.at : row.owner !== ownerId))
      throw new CrmError("state_conflict", "营销暂停的原事项、归属或解除依据有待核对");
    if (!pause.released) return { paused: true };
  }
  return { paused: false };
}
