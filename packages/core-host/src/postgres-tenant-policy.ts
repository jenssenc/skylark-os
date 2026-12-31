/** PG17 同库试点。策略只由宿主固定表清单产生，不执行 DDL；业务身份与动作仍由原服务核定。 */
import { join, raw, sqltag as sql } from "@prisma/client/runtime/library";
import type { CoreHostSqlTransaction } from "./postgres";

type Reader = Pick<CoreHostSqlTransaction, "$queryRaw">;
export type PostgresTenantPolicy = { readonly id: string; readonly tables: readonly string[] };
const predicate = "pg_catalog.current_setting('zelo.tenant_scope', true) = (pg_catalog.pg_current_xact_id_if_assigned()::text || ':' || tenant_id::text)";
// pg_get_expr 在 PG17 对 varchar 租户键的目录输出；不折叠空白或忽略类型转换。
const stored = "(current_setting('zelo.tenant_scope'::text, true) = (((pg_current_xact_id_if_assigned())::text || ':'::text) || (tenant_id)::text))";
const mismatch = () => new Error("同库租户行策略或原事务范围未核定");

function identifiers(policy: PostgresTenantPolicy) {
  const names = [...policy.tables].sort();
  if (!policy.id || !names.length || new Set(names).size !== names.length
    || names.some(name => !/^[a-z][a-z0-9_]{0,62}$(?![\s\S])/u.test(name))) throw mismatch();
  return names.map(name => '"' + name + '"');
}

/** 只生成待核候选。部署前须由原迁移发布方锁定目标、Schema 和版本。 */
export function postgresTenantPolicyStatements(policy: PostgresTenantPolicy): string[] {
  return identifiers(policy).flatMap(table => [
    `CREATE POLICY zelo_tenant_v1 ON ${table} FOR ALL TO PUBLIC USING (${predicate}) WITH CHECK (${predicate})`,
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`
  ]);
}

/** 物理检查与绑定读取共用。根观察只读目录；实际办理先持有原表锁，阻止核对后策略被切换。 */
export async function postgresTenantPolicyMatches(db: Reader, policy: PostgresTenantPolicy): Promise<boolean> {
  identifiers(policy);
  const rows = await db.$queryRaw<{ name: string; valid: boolean }[]>(sql`
    SELECT c.relname::text AS name, c.relrowsecurity AND c.relforcerowsecurity AND c.relkind = 'r'
      AND pg_catalog.current_setting('row_security') = 'on' AND pg_catalog.row_security_active(c.oid)
      AND c.relpersistence = 'p' AND c.oid = pg_catalog.to_regclass(pg_catalog.quote_ident(c.relname))
      AND p.polname = 'zelo_tenant_v1' AND p.polcmd = '*' AND p.polpermissive AND p.polroles = ARRAY[0::oid]
      AND pg_catalog.pg_get_expr(p.polqual, c.oid) = ${stored}
      AND pg_catalog.pg_get_expr(p.polwithcheck, c.oid) = ${stored} AS valid
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_policy p ON p.polrelid = c.oid
    WHERE n.nspname = pg_catalog.current_schema() AND c.relname IN (${join([...policy.tables])})`);
  const expected = new Set(policy.tables);
  return rows.length === expected.size && rows.every(row => row.valid === true && expected.delete(row.name));
}

/** 同一事务重复核定同一租户可复用。禁止换租户；事务结束后 LOCAL 自动还原，旧事务号不能再匹配。 */
export async function bindPostgresTenantPolicy(db: Reader, policy: PostgresTenantPolicy, tenantId: string) {
  if ("$transaction" in db || !tenantId) throw mismatch();
  // 表名只来自固定清单且已逐个核过简单标识符。LIMIT 0 取得 AccessShareLock，不读取业务行。
  await db.$queryRaw(sql`SELECT 1 FROM ${join(identifiers(policy).map(name => raw(name)))} LIMIT 0`);
  if (!await postgresTenantPolicyMatches(db, policy)) throw mismatch();
  const rows = await db.$queryRaw<{ scope: string }[]>`
    WITH requested AS MATERIALIZED (
      SELECT pg_catalog.pg_current_xact_id()::text || ':' || ${tenantId}::text AS scope,
        pg_catalog.current_setting('zelo.tenant_scope', true) AS previous
    ) SELECT pg_catalog.set_config('zelo.tenant_scope', scope, true) AS scope
      FROM requested WHERE previous IS NULL OR previous = '' OR previous = scope`;
  if (rows.length !== 1 || !rows[0].scope?.endsWith(":" + tenantId)) throw mismatch();
  const verified = await db.$queryRaw<{ ok: boolean }[]>`SELECT
    pg_catalog.current_setting('zelo.tenant_scope', true) = ${rows[0].scope}
    AND pg_catalog.pg_current_xact_id_if_assigned()::text || ':' || ${tenantId}::text = ${rows[0].scope} AS ok`;
  if (verified.length !== 1 || verified[0].ok !== true) throw mismatch();
}
