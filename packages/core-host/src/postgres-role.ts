/** 宿主在实际 PostgreSQL 连接上按用途核权。只读目录，不切换角色、授权或回传身份。
 * 表的可用业务范围及逐笔对象权限仍由原部署和业务授权决定。 */
import type { CoreHostSqlTransaction } from "./postgres";

export type PostgresRolePurpose = "runtime" | "migration" | "maintenance";
export type PostgresRoleObservation =
  | { state: "verified"; purpose: PostgresRolePurpose }
  | { state: "rejected"; reason: "role_identity" | "role_elevated" | "role_ownership" | "role_permissions" | "role_purpose" }
  | { state: "unavailable"; reason: "role_unverified" };

type Evidence = { identity: boolean; elevated: boolean; ownsObjects: boolean; migration: boolean;
  canCreate: boolean; runtime: boolean; maintenance: boolean };

/** 不以账号名称或外部配置推断角色。检查可直接使用或由原登录身份切换取得的权限。 */
export async function observePostgresRole(database: Pick<CoreHostSqlTransaction, "$queryRaw">,
  expected?: PostgresRolePurpose): Promise<PostgresRoleObservation> {
  const unknown = { state: "unavailable", reason: "role_unverified" } as const;
  try {
    const evidence = await database.$queryRaw<Evidence[]>`
      WITH target AS (
        SELECT n.oid AS ns, d.oid AS db, r.oid AS actor, d.datdba, n.nspowner
        FROM pg_catalog.pg_namespace n, pg_catalog.pg_database d, pg_catalog.pg_roles r
        WHERE n.nspname = pg_catalog.current_schema() AND d.datname = pg_catalog.current_database()
          AND r.rolname = current_user AND r.rolcanlogin
      ), available AS MATERIALIZED (
        SELECT r.* FROM pg_catalog.pg_roles r
        WHERE r.rolname = session_user OR pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER')
      ), objects AS MATERIALIZED (
        SELECT c.oid, c.relname, c.relowner, c.relkind FROM pg_catalog.pg_class c, target t
        WHERE c.relnamespace = t.ns AND c.relkind IN ('r','p','v','m','f','S')
      )
      SELECT current_user = session_user AND pg_catalog.has_schema_privilege(t.ns, 'USAGE')
          AND pg_catalog.current_setting('server_version_num')::int / 10000 = 17 AS "identity",
        EXISTS (SELECT FROM available r WHERE r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
          OR r.rolbypassrls OR r.oid = t.datdba OR r.rolname IN ('pg_read_server_files','pg_write_server_files',
            'pg_execute_server_program','pg_create_subscription','pg_read_all_data','pg_write_all_data','pg_maintain')
          OR EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid AND m.admin_option)) AS "elevated",
        EXISTS (SELECT FROM available r WHERE r.oid = t.nspowner
          OR EXISTS (SELECT FROM objects o WHERE o.relowner = r.oid)) AS "ownsObjects",
        EXISTS (SELECT FROM available r WHERE pg_catalog.has_database_privilege(r.oid, t.db, 'CREATE,TEMP')
          OR EXISTS (SELECT FROM pg_catalog.pg_namespace n WHERE pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE'))
        ) AS "canCreate",
        pg_catalog.has_schema_privilege(t.ns,'CREATE') AND NOT EXISTS (
          SELECT FROM objects o WHERE o.relowner <> t.actor
        ) AS "migration",
        EXISTS (SELECT FROM objects o WHERE o.relkind = 'r' AND o.relname = '_prisma_migrations'
          AND pg_catalog.has_table_privilege(o.oid, 'SELECT'))
          AND NOT EXISTS (SELECT FROM objects o, available r WHERE o.relkind IN ('r','p') AND (
            pg_catalog.has_table_privilege(r.oid, o.oid, 'TRUNCATE,TRIGGER,MAINTAIN')
            OR o.relname = '_prisma_migrations' AND (pg_catalog.has_table_privilege(r.oid,o.oid,'DELETE')
              OR pg_catalog.has_any_column_privilege(r.oid,o.oid,'INSERT,UPDATE')))) AS "runtime",
        EXISTS (SELECT FROM objects WHERE relname = '_prisma_migrations' AND relkind = 'r')
          AND NOT EXISTS (SELECT FROM objects o WHERE CASE WHEN o.relkind = 'S' THEN
              NOT pg_catalog.has_sequence_privilege(o.oid,'SELECT') ELSE
              NOT pg_catalog.has_table_privilege(o.oid,'SELECT') OR NOT pg_catalog.has_table_privilege(o.oid,'MAINTAIN') END)
          AND NOT EXISTS (SELECT FROM objects o, available r WHERE CASE WHEN o.relkind = 'S' THEN
            pg_catalog.has_sequence_privilege(r.oid,o.oid,'USAGE,UPDATE') ELSE
            pg_catalog.has_any_column_privilege(r.oid,o.oid,'INSERT,UPDATE') OR
            pg_catalog.has_table_privilege(r.oid,o.oid,'DELETE,TRUNCATE,TRIGGER') END) AS "maintenance"
      FROM target t`;
    const row = evidence[0];
    if (evidence.length !== 1 || !row || [row.identity, row.elevated, row.ownsObjects, row.migration,
      row.canCreate, row.runtime, row.maintenance].some(value => typeof value !== "boolean")) return unknown;
    if (!row.identity) return { state: "rejected", reason: "role_identity" };
    if (row.elevated) return { state: "rejected", reason: "role_elevated" };
    const purpose = row.migration ? "migration" : row.canCreate || row.ownsObjects ? undefined
      : row.maintenance ? "maintenance" : row.runtime ? "runtime" : undefined;
    if (!purpose) return { state: "rejected", reason: row.ownsObjects ? "role_ownership" : "role_permissions" };
    if (expected !== undefined && purpose !== expected) return { state: "rejected", reason: "role_purpose" };
    return { state: "verified", purpose };
  } catch { return unknown; }
}

export async function requirePostgresRole(database: Pick<CoreHostSqlTransaction, "$queryRaw">,
  purpose: PostgresRolePurpose): Promise<void> {
  const observed = await observePostgresRole(database, purpose);
  if (observed.state !== "verified") throw new Error(observed.reason);
}

/** 预连接只改变建连时机。两种路径都在原池核权，驱动错误不带出连接身份。 */
export async function verifyPostgresRuntime(database: Pick<CoreHostSqlTransaction, "$queryRaw"> & { $connect(): Promise<void> },
  preconnect: boolean): Promise<void> {
  if (preconnect) {
    try { await database.$connect(); } catch { throw new Error("role_unverified"); }
  }
  await requirePostgresRole(database, "runtime");
}
