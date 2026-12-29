/** CRM 与显式选装的多式联运共用 Guard/ALS、数据库、事件运行时和权限目录。 */
import { composeCrmServiceAuthority } from "./service-participants";
import { Module, type ExecutionContext } from "@nestjs/common";
import { isObservable, lastValueFrom } from "rxjs";
import { APP_INTERCEPTOR, ModuleRef } from "@nestjs/core";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { CoreDeploymentLockSchema, type CoreDeploymentLock } from "@rental-os/core-contracts";
import { PlatformAuthGuard, PlatformServerModule, PlatformAuthenticationRepository, createPlatformOpenApi } from "@rental-os/platform-server";
import { PLATFORM_COMMERCE, type PlatformCommerceRuntime } from "@rental-os/platform-server/commerce";
import { PlatformServiceIdentitiesModule, createPlatformServiceIdentities, createServiceIdentitiesOpenApi,
  serviceIdentityCommerceAuthority, withServiceIdentityGuard, withServiceIdentityHttpAccess,
  type ServiceIdentityHttpApplication } from "@rental-os/platform-server/service-identities";
import { TenantIntegrationService } from "@rental-os/platform-server/tenant-integration";
import {
  CORE_HOST_APPLICATION, CORE_PACKAGE_ASSEMBLY, CoreHostModule, CorePackageAssemblyModule, CoreHostPermissionStartup,
  createPlatformCoreHttpAccess, createPlatformCoreOpenApi, createPlatformCorePackageAssemblyHttpAccess,
  createPlatformCorePackageOpenApi, type CoreHostHttpApplication, type CorePackageAssembly
} from "@rental-os/platform-core-host";
import { PlatformDatabaseClient, PlatformDatabaseModule, type PublicDatabaseTransaction } from "@rental-os/platform-api/database";
import { CrmHttpModule } from "@rental-os/crm-core/nest";
import { createCrmOpenApi } from "@rental-os/crm-core";
import { composeCrmApplication } from "./assembly";
import { selectCrmDeployment, type CrmDeploymentMode } from "./configuration";
import { prepareCrmCompanion } from "./companion";
import { PlatformClientAuthModule, PlatformClientAuthService, createPlatformClientAuthOpenApi, withPlatformClientGuard } from "@rental-os/platform-server/client-auth";
import { PlatformCollaborationModule, createPlatformCollaborationOpenApi, withPlatformCollaborationHttpAccess } from "@rental-os/platform-server/collaboration";
import { CrmApplicationLifecycle } from "./lifecycle";
import { CrmTaskReminderWorker } from "./task-reminder-worker";
import { CrmImportWorker } from "./import-worker";
import { createCrmServiceFeedbackOpenApi } from "./service-feedback-openapi";
import type { CrmAcquisitionDiscoverySource } from "@rental-os/crm-core/platform-host";

export function crmApplicationModule(input: CoreDeploymentLock,
  discoverySourceFactory?: (identities: () => ServiceIdentityHttpApplication<PublicDatabaseTransaction>["management"]) => readonly CrmAcquisitionDiscoverySource<PublicDatabaseTransaction>[],
  mode: CrmDeploymentMode = "crm") {
  const lock = CoreDeploymentLockSchema.parse(input), pin = selectCrmDeployment(lock, mode);
  const companion = prepareCrmCompanion(lock, mode);
  const reminderWorkerConfigured = process.env.CRM_TASK_REMINDERS_ENABLED === "true";
  const importWorkerConfigured = process.env.CRM_IMPORT_WORKER_ENABLED === "true";
  const automationWorkerConfigured = process.env.CRM_AUTOMATION_WORKER_ENABLED === "true";
  const outreachSmtpConfigured = process.env.CRM_OUTREACH_SMTP_ENABLED === "true";
  const outreachWorkerConfigured = process.env.CRM_OUTREACH_WORKER_ENABLED === "true";
  const outreachFeedbackConfigured = process.env.CRM_OUTREACH_FEEDBACK_ENABLED === "true";
  const acquisitionIngressConfigured = process.env.CRM_ACQUISITION_INGRESS_ENABLED === "true";
  const discoveryWorkerConfigured = process.env.CRM_ACQUISITION_DISCOVERY_WORKER_ENABLED === "true";
  let feedbackServices: ServiceIdentityHttpApplication<PublicDatabaseTransaction> | undefined;
  const requireFeedbackServices = () => {
    if (!feedbackServices) throw new Error("CRM反馈服务身份尚未完成装配"); return feedbackServices;
  };
  const discoverySources = discoverySourceFactory?.(() => requireFeedbackServices().management) ?? [];
  const serviceIdentityConfigured = outreachFeedbackConfigured || acquisitionIngressConfigured || discoverySources.length > 0;
  const assembledToken = Symbol("crm.host-assembly");
  type Assembly = ReturnType<typeof composeCrmApplication>;
  @Module({ imports: [PlatformDatabaseModule, ConfigModule], providers: [{
    provide: assembledToken, inject: [PlatformDatabaseClient, ConfigService, ModuleRef],
    useFactory: (database: PlatformDatabaseClient, config: ConfigService, modules: ModuleRef) => composeCrmApplication(database, lock, {
      storageDirectory: config.get<string>("CORE_PACKAGE_STORAGE_ROOT")
    }, () => modules.get(TenantIntegrationService, { strict: false }), reminderWorkerConfigured, importWorkerConfigured, automationWorkerConfigured, outreachSmtpConfigured, outreachWorkerConfigured, outreachFeedbackConfigured, acquisitionIngressConfigured,
      { sources: discoverySources, workerEnabled: discoveryWorkerConfigured }, undefined, companion)
  }], exports: [assembledToken] })
  class CrmDependenciesModule {}
  const coreModule = CoreHostModule.register({ imports: [CrmDependenciesModule], inject: [assembledToken],
    useFactory: (assembly: Assembly) => assembly.application,
    permissions: { inject: [assembledToken, PlatformDatabaseClient],
      useFactory: (_assembly: Assembly, database: PlatformDatabaseClient) => new CoreHostPermissionStartup({ database,
        manifests: lock.cores.map(item => item.manifest) }) } });
  @Module({ imports: [PlatformDatabaseModule, coreModule, CrmDependenciesModule], providers: [{
    provide: CrmApplicationLifecycle, inject: [PlatformDatabaseClient, CoreHostPermissionStartup, assembledToken],
    useFactory: (database: PlatformDatabaseClient, permissions: CoreHostPermissionStartup, assembly: Assembly) =>
      new CrmApplicationLifecycle(database, permissions, reminderWorkerConfigured
        ? new CrmTaskReminderWorker(assembly.crm.reminderGeneration) : undefined,
        importWorkerConfigured ? new CrmImportWorker(assembly.crm.imports) : undefined, assembly.automation.worker, assembly.outreachWorker, assembly.acquisitionDiscoveryWorker)
  }], exports: [CrmApplicationLifecycle] })
  class CrmLifecycleModule {}
  const businessModule = CrmHttpModule.registerFactory({ imports: [CrmDependenciesModule], inject: [assembledToken],
    useFactory: (assembly: Assembly) => assembly.crm });
  const packagesModule = CorePackageAssemblyModule.register({ imports: [CrmDependenciesModule], inject: [assembledToken],
    useFactory: (assembly: Assembly) => assembly.packages });
  const coreDocument = createPlatformCorePackageOpenApi(createPlatformCoreOpenApi(createPlatformOpenApi({ commerce: serviceIdentityConfigured }), [
    { manifest: pin.manifest, contribution: createCrmOpenApi() }, ...companion ? [companion.openapi] : []
  ]));
  const openApi = companion ? createPlatformCollaborationOpenApi(createPlatformClientAuthOpenApi(coreDocument)) : coreDocument;
  const platformModule = PlatformServerModule.register({
    imports: [PlatformDatabaseModule, coreModule, businessModule, packagesModule, CrmLifecycleModule, CrmDependenciesModule],
    inject: [PlatformDatabaseClient], useFactory: (database: PlatformDatabaseClient) => database,
    guardProvider: { provide: "crm.request-guard", inject: [PlatformAuthGuard, CrmApplicationLifecycle, ModuleRef, assembledToken],
      useFactory: (guard: PlatformAuthGuard, lifecycle: CrmApplicationLifecycle, modules: ModuleRef, assembly: Assembly) => ({
        canActivate: (context: ExecutionContext) => lifecycle.runRequest(async () => {
          const ordinary = assembly.clientHttp ? withPlatformClientGuard(guard,
            modules.get(PlatformClientAuthService, { strict: false }), assembly.clientHttp) : guard;
          const active = serviceIdentityConfigured ? withServiceIdentityGuard(ordinary, requireFeedbackServices()) : ordinary;
          const result = active.canActivate(context);
          return isObservable(result) ? lastValueFrom(result) : result;
        })
      }) },
    coreHttpProvider: { provide: "crm.core-http", inject: [CORE_HOST_APPLICATION, CORE_PACKAGE_ASSEMBLY],
      useFactory: (application: CoreHostHttpApplication, packages: CorePackageAssembly) => {
        const ordinary = createPlatformCorePackageAssemblyHttpAccess(packages, createPlatformCoreHttpAccess(application));
        const selected = companion ? withPlatformCollaborationHttpAccess(ordinary) : ordinary;
        return serviceIdentityConfigured ? withServiceIdentityHttpAccess(selected) : selected;
      } },
    ...(serviceIdentityConfigured ? { commerce: { allowSelfService: false, allowLocalHttp: false,
      serviceIdentityAuthorities: [serviceIdentityCommerceAuthority()] } } : {}),
    openApiDocument: serviceIdentityConfigured ? createCrmServiceFeedbackOpenApi(createServiceIdentitiesOpenApi(openApi), {
      outreachFeedback: outreachFeedbackConfigured, acquisition: acquisitionIngressConfigured
    }) : openApi
  });
  const feedbackModule = serviceIdentityConfigured ? PlatformServiceIdentitiesModule.register<PublicDatabaseTransaction>({
    imports: [CrmDependenciesModule, PlatformDatabaseModule, platformModule], provider: {
      provide: "crm.feedback-service-identities", inject: [assembledToken, PlatformDatabaseClient, PlatformAuthenticationRepository, PLATFORM_COMMERCE],
      useFactory: (assembly: Assembly, database: PlatformDatabaseClient, authentication: PlatformAuthenticationRepository, commerce: PlatformCommerceRuntime) => {
        if (feedbackServices) throw new Error("CRM反馈须使用唯一原服务身份运行时");
        const selected = [
          ...(outreachFeedbackConfigured ? [assembly.crm.outreachFeedback.services] : []),
          ...(acquisitionIngressConfigured || discoverySources.length > 0 ? [assembly.crm.acquisition.services] : [])
        ];
        return feedbackServices = createPlatformServiceIdentities({ database, authentication, commerce,
          participants: { cores: [composeCrmServiceAuthority(selected.map(source => source.authority))],
            operations: [...(outreachFeedbackConfigured ? assembly.crm.outreachFeedback.services.operations : []),
              ...(acquisitionIngressConfigured ? assembly.crm.acquisition.services.operations : [])] } });
      }
    }
  }) : undefined;
  const selectedModules = companion ? [
    companion.registerHttp({ imports: [CrmDependenciesModule], inject: [assembledToken], useFactory: assembly => assembly.companion }),
    PlatformClientAuthModule.register({ imports: [platformModule, PlatformDatabaseModule], provider: {
      inject: [PlatformAuthenticationRepository, ConfigService, PlatformDatabaseClient],
      useFactory: (authentication: PlatformAuthenticationRepository, config: ConfigService, database: PlatformDatabaseClient) =>
        new PlatformClientAuthService(authentication, config, undefined, undefined, database) } }),
    PlatformCollaborationModule.register<PublicDatabaseTransaction>({ imports: [CrmDependenciesModule], provider: {
      provide: "crm.collaboration", inject: [assembledToken], useFactory: (assembly: Assembly) => {
        if (!assembly.collaboration) throw new Error("企业客户关联未绑定原协作实例");
        return assembly.collaboration;
      } } })
  ] : [];
  @Module({ imports: [CrmLifecycleModule, platformModule, ...selectedModules, ...(feedbackModule ? [feedbackModule] : [])],
    providers: [{ provide: APP_INTERCEPTOR, useExisting: CrmApplicationLifecycle }] })
  class CrmApplicationModule {}
  return CrmApplicationModule;
}
