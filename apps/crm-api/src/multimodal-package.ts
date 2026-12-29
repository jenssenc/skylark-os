/** 已选 MM 的唯一包入口。双 Core 与三 Core 共用固定包、物理核验、客户投影和原成员检查。 */
import { ForbiddenException } from "@nestjs/common";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { coreDeploymentHostVersions, MemberCoreAssignmentSchema, type CoreDeploymentLock } from "@rental-os/core-contracts";
import { corePrismaMigrationName } from "@rental-os/core-contracts/deployment";
import { requireCorePackagePin } from "@rental-os/core-contracts/install";
import type { PlatformCoreTransaction } from "@rental-os/platform-core-host";
import type { PublicDatabaseTransaction as Tx } from "@rental-os/platform-api/database";
import type { CrmCompanion, CrmCompanionBinding } from "./companion";

export function requireMultimodalPackage(lock: CoreDeploymentLock) {
  const pin = lock.cores.find(value => value.manifest.id === "multimodal");
  if (!pin || pin.manifest.scope.kind !== "tenant") throw new Error("须选择租户范围的多式联运固定包");
  const entry = require.resolve("@rental-os/multimodal-core");
  const root = resolve(dirname(entry), "..");
  const { manifest } = requireCorePackagePin(root, pin, coreDeploymentHostVersions(lock));
  if (!isDeepStrictEqual(manifest, pin.manifest) || entry !== resolve(root, manifest.entries.server))
    throw new Error("多式联运完整清单或服务入口与部署锁不一致");
  const core: typeof import("@rental-os/multimodal-core") = require("@rental-os/multimodal-core");
  const data: typeof import("@rental-os/multimodal-core/data") = require("@rental-os/multimodal-core/data");
  const adapter: typeof import("@rental-os/multimodal-core/platform-host") = require("@rental-os/multimodal-core/platform-host");
  const dataPlan = { data: manifest.data, migrationNames: manifest.data.migrations.map(m => corePrismaMigrationName("multimodal", m.id)),
    readPhysical: data.readMultimodalPhysicalData };
  return { entry, manifest, adapter, dataPlan, http: core.createMultimodalHttpContribution(),
    openapi: { manifest, contribution: core.createMultimodalOpenApi() } };
}

/** 停新不等于撤销原结果读取资格。必须仍持有原账号的分配，行锁由调用方原事务释放。 */
export async function requireOriginalCustomerMember(tx: PlatformCoreTransaction, tenantId: string, userId: string) {
  const rows = await tx.$queryRaw<Array<{ state: string; revision: bigint | number; operationId: string }>>`
    SELECT state, revision, operation_id AS "operationId" FROM platform_member_core_assignments
    WHERE tenant_id = ${tenantId} AND core_id = 'multimodal' AND user_id = ${userId} FOR SHARE`;
  const row = rows[0];
  if (rows.length !== 1 || MemberCoreAssignmentSchema.parse({ tenantId, userId, coreId: "multimodal", ...row,
    revision: Number(row.revision) }).state !== "assigned") throw new ForbiddenException("多式联运成员分配不可用");
}

/** 未装 Rental 时，沿公共账号、原业务事务及 CRM 宿主唯一的事件交接绑定 MM。 */
export function prepareCrmMultimodal(lock: CoreDeploymentLock): CrmCompanion {
  const fixed = requireMultimodalPackage(lock);
  const { adapter, manifest } = fixed;
  let bound: (ReturnType<typeof adapter.composeMultimodalPlatformHost<Tx>> & CrmCompanionBinding) | undefined;
  return { manifest, http: fixed.http, dataPlan: fixed.dataPlan, openapi: fixed.openapi,
    projection: adapter.MULTIMODAL_CUSTOMER_PROJECTION_V1,
    bind({ handoff, ...context }) {
      if (bound) throw new Error("同一多式联运固定包不能重复绑定");
      const host = adapter.composeMultimodalPlatformHost<Tx>({ ...context, requireOriginalCustomerMember,
        communications: { manifest, handoff } });
      if (!host.communications || !host.customerObject) throw new Error("多式联运原事件或企业客户参加者未装配");
      return bound = { ...host, communications: host.communications };
    },
    registerHttp(options) {
      const { MultimodalHttpModule }: typeof import("@rental-os/multimodal-core/nest") = require("@rental-os/multimodal-core/nest");
      return MultimodalHttpModule.registerFactory({ ...options, useFactory: assembly => {
        if (!bound || options.useFactory(assembly) !== bound) throw new Error("多式联运 HTTP 缺少原部署绑定");
        return bound;
      } });
    }
  };
}
