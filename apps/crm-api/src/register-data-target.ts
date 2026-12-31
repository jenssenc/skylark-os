/** 仅部署者显式执行。核原锁和单个租户的首次放置；启动、权限同步与业务请求均不触发。 */
import "reflect-metadata";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CoreDeploymentLockSchema } from "@rental-os/core-contracts";
import { registerSharedPostgresPlacement } from "@rental-os/core-host/postgres-deployment";
import { PlatformDatabaseClient } from "@rental-os/platform-api/database";
import { requireCrmRuntime } from "./configuration";
import { crmDeploymentPlans } from "./deployment-package";

async function register() {
  const [mode, file, tenantId, expectedLock, ...extra] = process.argv.slice(2);
  if ((mode !== "initialize" && mode !== "verify") || !file || !tenantId || !expectedLock || extra.length
    || !process.env.DATABASE_URL || !process.env.CORE_DEPLOYMENT_LOCK) throw new Error("registration_input");
  const bytes = readFileSync(process.env.CORE_DEPLOYMENT_LOCK);
  if (createHash("sha256").update(bytes).digest("hex") !== expectedLock) throw new Error("deployment_lock_changed");
  const lock = CoreDeploymentLockSchema.parse(JSON.parse(bytes.toString("utf8")));
  requireCrmRuntime(lock);
  const target: unknown = JSON.parse(readFileSync(file, "utf8"));
  const { manifest, platform, cores } = crmDeploymentPlans(lock, target);
  const database = new PlatformDatabaseClient();
  try {
    const status = await database.$transaction(tx => registerSharedPostgresPlacement(tx,
      { lock, target, platform, cores, pool: database.configuredPool }, { mode, coreId: manifest.id, tenantId }),
      { isolationLevel: "ReadCommitted", timeout: 30_000 });
    process.stdout.write(JSON.stringify({ status }) + "\n");
  } finally { await database.$disconnect(); }
}

if (require.main === module) void register().catch(() => {
  process.stderr.write("CRM 放置未核定。核对登记材料、原锁、租户和原库；结果不明时只使用 verify。\n");
  process.exitCode = 1;
});
