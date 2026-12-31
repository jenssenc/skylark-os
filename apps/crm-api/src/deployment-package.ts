/** 运行前核定同一已准备CRM包。只读包/元数据，不下载或执行包内安装脚本。 */
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CoreDeploymentLock, CoreHostVersions } from "@rental-os/core-contracts";
import { corePrismaMigrationName, CoreSharedDataTargetSchema } from "@rental-os/core-contracts/deployment";
import { requireCorePackagePin } from "@rental-os/core-contracts/install";
import { createPublicPlatformDataPlan } from "@rental-os/platform-api/data-plan";
import { CRM_TASK_TENANT_POLICY, readCrmPhysicalData, readCrmTaskPolicyPhysicalData } from "@rental-os/crm-core/postgres";
import { selectCrmDeployment } from "./configuration";

export function requireCrmDeploymentPackage(pin: CoreDeploymentLock["cores"][number], host: CoreHostVersions) {
  const root = resolve(dirname(require.resolve("@rental-os/crm-core")), "..");
  return requireCorePackagePin(root, pin, host);
}

/** 首次放置与普通事务必须观察相同的发布材料、原账及物理结构。 */
export function crmDeploymentPlans(lock: CoreDeploymentLock, target: unknown) {
  const pin = selectCrmDeployment(lock);
  const platform = createPublicPlatformDataPlan();
  if (!isDeepStrictEqual(lock.platform.data, platform.data))
    throw new Error("CRM 部署锁的公共数据基线与当前宿主不一致");
  const { manifest } = requireCrmDeploymentPackage(pin, lock.platform.versions);
  const placements = CoreSharedDataTargetSchema.parse(target).placements;
  const pilot = placements.some(row => row.tenantPolicyId !== undefined);
  if (pilot && placements.some(row => row.tenantPolicyId !== CRM_TASK_TENANT_POLICY.id))
    throw new Error("CRM 同库试点必须使用统一的已登记策略");
  return { manifest, platform, cores: [{ coreId: manifest.id, data: manifest.data,
    migrationNames: manifest.data.migrations.map(migration => corePrismaMigrationName(manifest.id, migration.id)),
    ...(pilot ? { tenantPolicy: CRM_TASK_TENANT_POLICY, readPhysical: readCrmTaskPolicyPhysicalData }
      : { readPhysical: readCrmPhysicalData }) }] };
}
