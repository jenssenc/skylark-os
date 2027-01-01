/** 显式工单+公共AI宿主：同一数据库、原Guard/ALS与生命周期，装配已选只读协作与原单项工具。
 * 不创建模型、权益、发布或角色；真实数据账/物理结构在每个原事务内复验。
 */
import "reflect-metadata";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncResource } from 'node:async_hooks';
import { Logger, Module } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { CoreDeploymentLockSchema, checkPlatformDataCapabilities, type CoreDeploymentLock } from "@rental-os/core-contracts";
import { readPlatformDataCapabilityPackage } from "@rental-os/core-contracts/platform-data-package";
import { readPublicAiDataPackage } from "@rental-os/ai-native-data/public-data-package";
import { composePublicAiPrismaSchema } from "@rental-os/ai-native-data/public-data";
import { createPublicAiPostgresDataPlan } from "@rental-os/ai-native-data/public-postgres-data";
import { PlatformDatabaseClient, PlatformDatabaseModule } from "@rental-os/platform-api/database";
import { PlatformAuthService, SecretBox, SubscriptionService, PLATFORM_AUTH_DATA_STORE } from "@rental-os/platform-server";
import { PlatformAuthenticationRepository } from '@rental-os/platform-server/authentication';
import type { PlatformDiagnosticRecorder } from "@rental-os/platform-server/diagnostics";
import { TicketsHttpModule } from "@rental-os/example-tickets-core/nest";
import { createTicketsAiStatus, TicketAiRouteStateSchema } from "@rental-os/example-tickets-core";
import { createTicketsAiRequests, TICKETS_AI_DIAGNOSTIC_OPERATIONS, TicketsAiHttpModule, createTicketsAiHttpContribution, createTicketsAiOpenApi,
  withTicketsAiRequest, createTicketsAiContribution, ticketsReadCollaborationContract, createTicketsCollaborationBackend,
  type TicketsCollaborationWakeup, type TicketsAiHttpRequest, type TicketsAiRequests } from "@rental-os/example-tickets-core/ai";
import { createTicketsAiCollaborationHost } from './ai-collaboration.mjs';
import { bootstrapTickets } from "./main.js";
import { ticketsApplicationModule, type TicketsAssembly } from "./app.module.js";
import { createTicketsAiCostObserver, observeTicketsAiQuery, ticketsAiCostCheckpoint, withTicketsAiTransactionCosts } from "./physical-observation.js";

export function selectTicketsAiApplication(value: CoreDeploymentLock, directory: string) {
  const lock = CoreDeploymentLockSchema.parse(value), selected = lock.dataCapabilities?.[0];
  if (!isAbsolute(directory) || lock.cores.length !== 1 || lock.cores[0].manifest.id !== "example-tickets"
    || lock.cores[0].manifest.entries.ai !== "dist-ai/index.mjs" || lock.dataCapabilities?.length !== 1
    || selected?.id !== "ai-native" || checkPlatformDataCapabilities(lock).length)
    throw new Error("可选工单AI需要同一完整AI工单包、单公共AI数据包和兼容部署锁");
  const { files } = readPlatformDataCapabilityPackage(directory, selected);
  const { contribution } = readPublicAiDataPackage(files, selected);
  const plan = { ...createPublicAiPostgresDataPlan(contribution), capabilityId: selected.id };
  // 这些模型名来自已逐字节核定的正式schema；不以三个存在的delegate冒充完整所选Client。
  const delegates = [...contribution.schema.matchAll(/^model\s+([A-Za-z][A-Za-z0-9_]*)\s*\{/gmu)]
    .map(match => match[1][0].toLowerCase() + match[1].slice(1));
  if (!delegates.length) throw new Error("公共AI固定schema缺少模型声明");
  // 只保留本次静态组合真实 configure 的端口，不能用清单或浏览器验包代替装配。
  let collaborationHost: ReturnType<typeof createTicketsAiCollaborationHost> | undefined;
  return ticketsApplicationModule(lock, {
    diagnosticOperations: TICKETS_AI_DIAGNOSTIC_OPERATIONS,
    capabilities: { http: createTicketsAiHttpContribution(), data: [plan], files: new Map([[selected.id, files]]),
      ai: { contribution: createTicketsAiContribution(lock.cores[0].manifest), configure: source => {
        const host = createTicketsAiCollaborationHost({ ...source, principals: source.tickets.principals });
        collaborationHost = host; return host;
      } },
      composeRuntimeSchema: platformSchema => composePublicAiPrismaSchema(platformSchema, contribution) },
    openapi: createTicketsAiOpenApi(),
    openapiFromAssembly() {
      if (!collaborationHost) throw new Error('工单协作处理器须经实际目录装配');
      return createTicketsAiOpenApi(collaborationHost.readCollaboration
        ? ticketsReadCollaborationContract(collaborationHost.readCollaboration.binding) : undefined);
    },
    business({ platformServer, dependencies, assembledToken, diagnostics }) {
      if (!diagnostics) throw new Error("工单AI诊断须显式共用原宿主runtime");
      const requestsToken = Symbol("tickets.ai.selected-requests");
      @Module({ imports: [platformServer, dependencies, PlatformDatabaseModule, diagnostics.runtime], providers: [{ provide: requestsToken,
        inject: [assembledToken, PlatformDatabaseClient, PLATFORM_AUTH_DATA_STORE, PlatformAuthService, SecretBox, SubscriptionService, diagnostics.recorderToken, PlatformAuthenticationRepository],
        useFactory: (assembly: TicketsAssembly, database: PlatformDatabaseClient, originalDatabase: object,
          auth: PlatformAuthService, secrets: SecretBox, subscriptions: SubscriptionService, recorder: PlatformDiagnosticRecorder,
          identity: PlatformAuthenticationRepository) => {
          if (database !== originalDatabase || delegates.some(name => !Object.hasOwn(database, name)
            || typeof Reflect.get(database, name)?.findFirst !== "function"))
            throw new Error("工单AI须与原Auth共用已选公共AI Client，不能使用另一连接池或普通平台Client");
          const logger = new Logger("TicketsAi");
          if (!collaborationHost) throw new Error('工单协作后台须来自本次原目录装配');
          const backend = collaborationHost.readCollaboration && createTicketsCollaborationBackend({ database, identity, secrets, subscriptions,
            tickets: assembly.tickets, installation: collaborationHost.readCollaboration,
            readCollaborationMemberOn: (tx, reference) => assembly.application.aiConfiguration.readCollaborationMemberOn(tx, reference),
            assertDataAvailable: tx => assembly.requireDataCapabilityAvailable('ai-native', tx) });
          // 启动期创建上下文；转交时不保留 HTTP 身份、AbortSignal 或旧 Native。
          // 只转交本次登记的原唤醒；后继由 Core 决定，不做队列、重试或恢复调度。
          const background = new AsyncResource('tickets-collaboration-wakeup');
          const controllers = new Set<AbortController>(), pending = new Set<Promise<void>>();
          let stopping = false;
          const onCollaborationWakeup = backend ? (first: TicketsCollaborationWakeup): void => {
            if (stopping) throw new Error('工单后台正在关闭，仅保留原号查回');
            const controller = new AbortController(); controllers.add(controller);
            const work = background.runInAsyncScope(() => backend.consume(first, controller.signal)).catch(() => {
              // 未知/未闭账停在原号；不从异常正文泄露任务、对象或重新派发。
              logger.warn(JSON.stringify({ event: 'tickets-collaboration-background-stopped', retryable: false }));
            }).finally(() => { controllers.delete(controller); pending.delete(work); });
            pending.add(work);
          } : undefined;
          const costEnabled = process.env.TICKETS_AI_COST_DIAGNOSTICS === "1";
          const observe = createTicketsAiCostObserver(costEnabled, value => logger.log(JSON.stringify(value)));
          database.$use(async (parameters, next) => {
            const started = performance.now();
            try { return await observeTicketsAiQuery(parameters, () => next(parameters)); }
            catch (error) {
              // 公共仓储会将驱动失败折叠为unavailable；只保留有限码，不能输出SQL/参数/完整错误。
              const code = error instanceof Error && "code" in error ? error.code : undefined;
              if (typeof code === "string" && ["P2024", "P2028", "P2034"].includes(code)) {
                const detail = error instanceof Error && "meta" in error && error.meta && typeof error.meta === "object" && "error" in error.meta ? error.meta.error : undefined;
                const expired = typeof detail === "string" && /timeout for this transaction was (\d+) ms, however (\d+) ms passed/u.exec(detail);
                const query = parameters.args?.query;
                logger.warn(JSON.stringify({ event: "tickets-ai-storage-failure", cause: code,
                  operation: parameters.action, model: parameters.model ?? null, inTransaction: parameters.runInTransaction,
                  queryKind: typeof query === "string" && (query.includes("pg_catalog.") || query.includes("information_schema.")) ? "physical_schema" : "other",
                  elapsedMs: Math.ceil(performance.now() - started),
                  ...(expired ? { transactionTimeoutMs: Number(expired[1]), transactionElapsedMs: Number(expired[2]) } : {}) }));
              }
              throw error;
            }
          });
          const requests = createTicketsAiRequests({ database: costEnabled ? withTicketsAiTransactionCosts(database) : database,
            readCollaboration: collaborationHost?.readCollaboration,
            onCollaborationWakeup,
            readCapabilities: assembly.aiReads, readCollaborationMemberOn: (tx, reference) =>
              assembly.application.aiConfiguration.readCollaborationMemberOn(tx, reference),
            auth, secrets, subscriptions, recorder, tickets: assembly.tickets,
            ...(costEnabled ? { runnerDiagnostic: (value: unknown) => logger.log(JSON.stringify({
              ...(value && typeof value === "object" ? value : {}), diagnosticAtMs: performance.now(), costs: ticketsAiCostCheckpoint()
            })) } : {}),
            principals: assembly.tickets.principals, assertDataAvailable: (tx: Pick<Prisma.TransactionClient, "$queryRaw">) =>
              assembly.requireDataCapabilityAvailable("ai-native", tx) });
          return Object.freeze({ ...requests, async onModuleDestroy() {
            stopping = true; for (const controller of controllers) controller.abort();
            await Promise.allSettled(pending); background.emitDestroy();
          }, consume: (action, request, value, signal) =>
            observe(action, () => requests.consume(action, request, value, signal)) } satisfies TicketsAiRequests & { onModuleDestroy(): Promise<void> });
        } }], exports: [requestsToken] })
      class TicketsAiRequestsModule {}
      return {
        business: TicketsHttpModule.registerFactory({ imports: [dependencies, TicketsAiRequestsModule], inject: [assembledToken, requestsToken],
          useFactory: (assembly: TicketsAssembly, requests: TicketsAiRequests) => ({ ...assembly.tickets, aiStatus: {
            read: (principal, ticketId, query, raw) => withTicketsAiRequest(raw as TicketsAiHttpRequest, signal =>
              createTicketsAiStatus({ service: assembly.tickets.service, builtin: { async read({ ticketId, taskId }) {
                return TicketAiRouteStateSchema.parse(await requests.consume("status", raw as TicketsAiHttpRequest,
                  { ticketId, ...(taskId ? { taskId } : {}) }, signal));
              } } }).read(principal, ticketId, query))
          } }) }),
        additional: [TicketsAiHttpModule.register({ imports: [TicketsAiRequestsModule], inject: [requestsToken],
          useFactory: (requests: TicketsAiRequests) => requests })]
      };
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void bootstrapTickets(lock => selectTicketsAiApplication(lock, process.env.PLATFORM_AI_DATA_PACKAGE_DIR ?? ""));
