/** 从清单固定的原SQL推导结构；沿公共物理检查器观察，不执行迁移或复制迁移账。 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { postgresStructureFromMigrations } from "@rental-os/platform-core-host/postgres-structure";
import { readPostgresPhysicalData } from "@rental-os/platform-core-host/postgres-physical";
import type { CoreHostSqlTransaction } from "@rental-os/core-host/postgres";
import { DATA_VERSION } from "./contracts";
import { MIGRATIONS } from "./manifest";

// 每次仍核实原件。只有迁移摘要及顺序相同才共用结构预期，实际目录由原事务重新读取。
let parsed: { key: string; tables: ReturnType<typeof postgresStructureFromMigrations> } | undefined;
export function readPhysicalData(database: Pick<CoreHostSqlTransaction, "$queryRaw">) {
  const migrations = MIGRATIONS.map(migration => {
    const bytes = readFileSync(resolve(__dirname, "..", migration.file));
    if (createHash("sha256").update(bytes).digest("hex") !== migration.sha256) throw new Error("Core迁移与当前清单不同");
    return bytes.toString("utf8");
  });
  const key = MIGRATIONS.map(migration => migration.sha256).join(":");
  if (parsed?.key !== key) parsed = { key, tables: postgresStructureFromMigrations(migrations) };
  return readPostgresPhysicalData(database, parsed.tables, DATA_VERSION);
}
