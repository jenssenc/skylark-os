/** 同库放置只认宿主原池和平台登记。普通办理只读并持有行共享锁至提交；
 * 首次登记只供部署者命令调用，不补授权、不改现有映射、不切换 Schema。 */
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CoreDeploymentLock } from "@rental-os/core-contracts";
import { CoreDataPlacementSchema, CoreSharedDataTargetSchema, resolveCoreDataTargets } from "@rental-os/core-contracts/deployment";
import { CoreAccessError } from "./access";
import type { CoreHostSqlTransaction } from "./postgres";
import { requirePostgresRole } from "./postgres-role";
import { bindPostgresTenantPolicy, type PostgresTenantPolicy } from "./postgres-tenant-policy";

type Reader = Pick<CoreHostSqlTransaction, "$queryRaw">;
type Placement = ReturnType<typeof CoreDataPlacementSchema.parse>;
export type SharedPostgresPool = Readonly<{ databaseName: string; schemaName: string;
  connectionLimit: number; poolTimeoutSeconds: number; connectTimeoutSeconds: number }>;
const unavailable = () => new CoreAccessError("core_unavailable", "当前租户的 Core 数据目标或连接预算未核定");
const platform = "tenant_platform";
const action = "core.data-placement.initialized";
const key = (coreId: string, tenantId: string) => JSON.stringify([coreId, tenantId]);
const moduleFor = (row: Placement) => "core-data-placement:" + row.coreId + ":" + createHash("sha256").update(row.tenantId).digest("hex");

export function prepareSharedPostgresTarget(lock: CoreDeploymentLock, selection: unknown, pool: SharedPostgresPool | undefined,
  plans: readonly { coreId: string; tenantPolicy?: PostgresTenantPolicy }[]) {
  const parsed = CoreSharedDataTargetSchema.safeParse(selection);
  if (!parsed.success || !pool) throw unavailable();
  const { placements, ...target } = parsed.data;
  if (!isDeepStrictEqual(pool, { databaseName: target.databaseName, schemaName: target.schemaName, ...target.pool })) throw unavailable();
  const coreTargets = resolveCoreDataTargets(lock, new Map(placements.map(row => [row.coreId, target.dataTargetId])));
  const versions = new Map(lock.cores.map(({ manifest }) => [manifest.id, manifest.data.version]));
  const pins = new Map<string, Placement>();
  const policies = new Map(plans.map(plan => [plan.coreId, plan.tenantPolicy && structuredClone(plan.tenantPolicy)]));
  if (policies.size !== plans.length) throw unavailable();
  for (const pin of placements) {
    const scope = key(pin.coreId, pin.tenantId);
    if (!policies.has(pin.coreId) || policies.get(pin.coreId)?.id !== pin.tenantPolicyId) throw unavailable();
    if (pin.tenantId === platform || pins.has(scope) || pin.dataVersion !== versions.get(pin.coreId)) throw unavailable();
    pins.set(scope, { ...target, ...pin, migrationState: "ready", status: "active" });
  }
  function expected(coreId: string, tenantId: string) {
    const pin = pins.get(key(coreId, tenantId));
    if (!pin || pin.tenantId !== tenantId || pin.coreId !== coreId) throw unavailable();
    return pin;
  }
  async function bindScope(tx: Reader, pin: Placement) {
    const policy = policies.get(pin.coreId);
    if (policy) await bindPostgresTenantPolicy(tx, policy, pin.tenantId);
  }
  return { coreTargets, expected, bindScope, async requireDataTarget(tx: Reader, coreId: string, tenantId: string): Promise<void> {
    try {
      const pin = expected(coreId, tenantId);
      await requirePostgresRole(tx, "runtime");
      if (!await recorded(tx, pin)) throw unavailable();
      await bindScope(tx, pin);
    } catch { throw unavailable(); }
  } };
}

/** 即使查无登记也须单独获得真实库名与 Schema。原模块只保留一条当前配置；
 * 停用、历史孤行和重复记录都不能被重新解释为可初始化。搜索路径的同名后备表不能作证。 */
async function recorded(tx: Reader, pin: Placement): Promise<string | undefined> {
  type Row = { databaseName: string; schemaName: string; id: string | null; status: string; versionNo: number; content: unknown };
  const module = moduleFor(pin);
  const rows = await tx.$queryRaw<Row[]>
    `SELECT pg_catalog.current_database()::text AS "databaseName", pg_catalog.current_schema()::text AS "schemaName",
        current_row.* FROM (SELECT 1) AS scope LEFT JOIN (
          SELECT "id", "status"::text, "versionNo", "content" FROM "SystemParameterSet"
          WHERE "tenantId" = ${platform} AND "module" = ${module} LIMIT 2 FOR SHARE
        ) AS current_row ON true
      WHERE 3 = (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = pg_catalog.current_schema() AND c.relkind = 'r' AND c.relpersistence = 'p'
          AND c.oid IN ('"SystemParameterSet"'::pg_catalog.regclass, '"OperationLog"'::pg_catalog.regclass,
            '"Tenant"'::pg_catalog.regclass))`;
  const row = rows[0];
  if (rows.length !== 1 || row?.databaseName !== pin.databaseName || row.schemaName !== pin.schemaName) throw unavailable();
  if (row.id === null) return;
  if (!row.id || row.versionNo !== 1 || row.status !== "effective"
    || !isDeepStrictEqual(CoreDataPlacementSchema.parse(row.content), pin)) throw unavailable();
  return row.id;
}

/** 部署命令已核固定包、实际原账和物理结构。父行锁串行首次缺行写入；
 * 复用原 OperationLog 核对登记结果，不使用启动配置修复缺行或损坏的审计。 */
export async function registerInitialPlacement(tx: CoreHostSqlTransaction, pin: Placement, mode: "initialize" | "verify") {
  if (pin.tenantId === platform || (mode !== "initialize" && mode !== "verify")) throw unavailable();
  const tenants = await tx.$queryRaw<{ id: string }[]>
    `SELECT "id" FROM "Tenant" WHERE "id" IN (${platform}, ${pin.tenantId}) AND "status" = 'active' ORDER BY "id" FOR UPDATE`;
  if (tenants.length !== 2 || !tenants.some(row => row.id === pin.tenantId) || !tenants.some(row => row.id === platform)) throw unavailable();
  const module = moduleFor(pin);
  const current = await recorded(tx, pin);
  const receipt = (placementId: string) => ({ targetType: "core-data-placement", targetId: module, placementId,
    coreId: pin.coreId, dataVersion: pin.dataVersion, routingRevision: pin.routingRevision, writeEpoch: pin.writeEpoch,
    ...(pin.tenantPolicyId ? { tenantPolicyId: pin.tenantPolicyId } : {}) });
  const audit = await tx.$queryRaw<{ detail: unknown }[]>
    `SELECT "detail" FROM "OperationLog"
      WHERE "tenantId" = ${platform} AND "action" = ${action} AND "detail"->>'targetId' = ${module} LIMIT 2 FOR SHARE`;
  if (current) {
    if (audit.length !== 1 || !isDeepStrictEqual(audit[0].detail, receipt(current))) throw unavailable();
    return "verified";
  }
  if (audit.length || mode !== "initialize" || pin.writeEpoch !== 1 || pin.routingRevision !== 1) throw unavailable();
  const placementId = randomUUID();
  const inserted = await tx.$executeRaw`INSERT INTO "SystemParameterSet"
    ("id", "tenantId", "module", "versionNo", "status", "content", "operator", "effectiveAt", "updatedAt")
    VALUES (${placementId}, ${platform}, ${module}, 1, 'effective', CAST(${JSON.stringify(pin)} AS JSONB),
      'deployment', CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC', CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC')`;
  const detail = JSON.stringify(receipt(placementId));
  if (inserted !== 1 || await tx.$executeRaw`INSERT INTO "OperationLog" ("id", "tenantId", "action", "detail")
    VALUES (${randomUUID()}, ${platform}, ${action}, CAST(${detail} AS JSONB))` !== 1
    || await recorded(tx, pin) !== placementId) throw unavailable();
  return "initialized";
}
