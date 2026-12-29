/** 运行前核定同一已准备CRM包。只读包/元数据，不下载或执行包内安装脚本。 */
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CoreDeploymentLock } from "@rental-os/core-contracts";
import { requireCorePackagePin } from "@rental-os/core-contracts/install";
import type { CoreHostVersions } from "@rental-os/core-contracts";

export function requireCrmDeploymentPackage(pin: CoreDeploymentLock["cores"][number], host: CoreHostVersions) {
  const entry = require.resolve("@rental-os/crm-core"), root = resolve(dirname(entry), "..");
  const fixed = requireCorePackagePin(root, pin, host);
  if (!isDeepStrictEqual(fixed.manifest, pin.manifest) || entry !== resolve(root, fixed.manifest.entries.server))
    throw new Error("CRM 完整清单或服务入口与部署锁不一致");
  return fixed;
}
