/** 单 CRM 只依赖公共合同。由启动入口显式选择，锁内出现别的包不能自行装载代码。 */
import type { DynamicModule, FactoryProvider, ModuleMetadata } from "@nestjs/common";
import type { CoreDeploymentLock, CoreManifest, CoreHttpContribution, CoreOpenApiSource, CoreServerContribution } from "@rental-os/core-contracts";
import type { CollaborationObjectParticipant } from "@rental-os/core-contracts/collaboration";
import type { CoreDeploymentAvailability } from "@rental-os/core-host";
import type { CorePostgresDataPlan } from "@rental-os/core-host/postgres-deployment";
import type { PublicDatabaseTransaction as Tx } from "@rental-os/platform-api/database";
import type { createPublicCoreDependencies } from "@rental-os/platform-api/core-dependencies";
import type { AutomationEventHandoff, AutomationCoreParticipants, AutomationEventRetention,
  AutomationExecutionRetention, AutomationOutboundHandoff } from "@rental-os/platform-server/automation";
import type { CollaborationMemberProjection } from "@rental-os/platform-server/collaboration";
import type { CustomerTransportForOrder } from "./multimodal-customer-link";
import { selectCrmDeployment, type CrmDeploymentMode } from "./configuration";

export interface CrmCompanionBinding {
  server: CoreServerContribution;
  customerObject: CollaborationObjectParticipant<Tx>;
  customerTransportForOrder?: CustomerTransportForOrder<Tx>;
  communications: { cores: AutomationCoreParticipants<Tx>; outbound: AutomationOutboundHandoff<Tx>; retention: AutomationEventRetention<Tx> };
  carrierResultRetention: { event: AutomationEventRetention<Tx>; execution: AutomationExecutionRetention<Tx> };
}
export interface CrmCompanion {
  manifest: CoreManifest;
  http: CoreHttpContribution;
  openapi: CoreOpenApiSource;
  dataPlan: CorePostgresDataPlan;
  projection: CollaborationMemberProjection;
  bind(input: ReturnType<typeof createPublicCoreDependencies<Tx>> & {
    deployment: CoreDeploymentAvailability; deploymentForTransaction(tx: Tx): CoreDeploymentAvailability;
    handoff(): Pick<AutomationEventHandoff<Tx>, "append">;
  }): CrmCompanionBinding;
  registerHttp(options: Pick<ModuleMetadata, "imports"> & Pick<FactoryProvider, "inject"> & {
    useFactory(assembly: { companion?: CrmCompanionBinding }): CrmCompanionBinding | undefined;
  }): DynamicModule;
}

export function prepareCrmCompanion(lock: CoreDeploymentLock, mode: CrmDeploymentMode): CrmCompanion | undefined {
  selectCrmDeployment(lock, mode);
  if (mode === "crm") return undefined;
  const { prepareCrmMultimodal }: { prepareCrmMultimodal(lock: CoreDeploymentLock): CrmCompanion } = require("./multimodal-package");
  return prepareCrmMultimodal(lock);
}
