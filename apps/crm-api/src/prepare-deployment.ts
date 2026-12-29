/** CRM受控部署准备命令：只在指定新目录生成锁和Prisma迁移组合，不安装/连接/执行代码。 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CorePlatformReleaseSchema } from "@rental-os/core-contracts";
import { createCoreMigrationDeployment, writeCoreMigrationDeployment } from "@rental-os/core-contracts/deployment";
import { packCoreDirectory } from "@rental-os/core-contracts/install";
import { readCorePackageFiles } from "@rental-os/core-contracts/package";
import { CORE_ARCHIVE_LIMITS } from "@rental-os/core-contracts/archive";
import { createPublicPlatformDataPlan } from "@rental-os/platform-api/data-plan";
import { selectCrmDeployment } from "./configuration";

function prepare() {
  const args = process.argv.slice(2);
  const combined = args[0] === "--multimodal";
  if (combined) args.shift();
  if (args.length !== (combined ? 4 : 3)) throw new Error("用法：prepare-deployment.js [--multimodal] <固定底座发行JSON> <已准备CRM包目录> [已准备多式联运包目录] <新部署目录>");
  const release = CorePlatformReleaseSchema.parse(JSON.parse(readFileSync(args[0], "utf8"))), plan = createPublicPlatformDataPlan();
  if (!isDeepStrictEqual(release.data, plan.data)) throw new Error("底座发行资料与当前公共数据计划不一致");
  const sources = new Map<string, ReturnType<typeof readCorePackageFiles>>();
  const cores = args.slice(1, -1).map((directory, index) => {
    const { manifest, sha256 } = packCoreDirectory(directory, release.versions);
    if (manifest.id !== (index === 0 ? "crm" : "multimodal")) throw new Error("请依次提供 CRM 包和选装的多式联运包");
    sources.set(manifest.id, readCorePackageFiles(directory, CORE_ARCHIVE_LIMITS.fileBytes, CORE_ARCHIVE_LIMITS.totalBytes));
    return { manifest, sha256 };
  });
  const lock = { lockVersion: 1 as const, platform: release, cores };
  selectCrmDeployment(lock, combined ? "crm-multimodal" : "crm");
  const platformRoot = resolve(dirname(require.resolve("@rental-os/platform-api/data-plan")), "..");
  const files = createCoreMigrationDeployment({ lock, cores: sources,
    platform: plan.migrationNames.map((name, at) => ({ name, sql: readFileSync(resolve(platformRoot, plan.data.migrations[at].file)) })) });
  const target = resolve(args[args.length - 1]);
  writeCoreMigrationDeployment(target, files);
  process.stdout.write(JSON.stringify({ status: "prepared", deployment: "pending", directory: target,
    lock: resolve(target, "core.deployment.lock.json"), coreSha256: cores[0].sha256,
    ...(cores[1] ? { multimodalSha256: cores[1].sha256 } : {}),
    lockSha256: createHash("sha256").update(files.get("core.deployment.lock.json")!).digest("hex") }) + "\n");
}

try { prepare(); }
catch (error) { process.stderr.write((error instanceof Error ? error.message : "部署准备失败") + "\n"); process.exitCode = 1; }
