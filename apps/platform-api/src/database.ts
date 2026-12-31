/** 公共宿主唯一Prisma实例，只由公共schema生成。导入不读环境文件或连接数据库。
 * 所选宿主可在初始化前显式接管生命周期；默认零Core也由唯一宿主接管，独立初始化命令沿本模块原连接/断开钩子。 */
import { Global, Injectable, Module, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { verifyPostgresRuntime } from "@rental-os/core-host/postgres-deployment";
import { integrationTestWhere, type IntegrationTestUpdate } from "@rental-os/platform-server/integration-store";
import { mapPrismaNullInputs } from "@rental-os/platform-server/prisma-runtime";
import { PrismaClient, Prisma } from "../generated/client";
import { readDiagnosticRuntimeSettings } from "./diagnostic-settings";

export type PublicDatabaseTransaction = Prisma.TransactionClient;

/** 只取原 Client 启动时的目标及预算；不保留连接串，也不把驱动默认值视为已核定。 */
function configuredPool(options: Prisma.PrismaClientOptions | undefined) {
  let raw = options?.datasourceUrl ?? process.env.DATABASE_URL;
  if (options?.datasources !== undefined) {
    const overrides = Object.entries<unknown>(options.datasources);
    if (options.datasourceUrl !== undefined || overrides.length !== 1 || overrides[0][0] !== "db") return;
    const source = overrides[0][1];
    if (!source || typeof source !== "object" || !("url" in source) || typeof source.url !== "string") return;
    raw = source.url;
  }
  const pool = readDiagnosticRuntimeSettings(raw, true).database;
  if (!raw || pool.source !== "startup_configuration" || !pool.connectionLimit
    || !pool.poolTimeoutSeconds || !pool.connectTimeoutSeconds) return;
  try {
    const url = new URL(raw), schemas = url.searchParams.getAll("schema");
    if (!url.hostname || !url.pathname.slice(1) || schemas.length > 1) return;
    return Object.freeze({ databaseName: decodeURIComponent(url.pathname.slice(1)), schemaName: schemas[0] ?? "public",
      connectionLimit: pool.connectionLimit, poolTimeoutSeconds: pool.poolTimeoutSeconds, connectTimeoutSeconds: pool.connectTimeoutSeconds });
  } catch { return; }
}

/** 接管者负责等待原初始化/请求，HTTP关闭后再断开同一连接池。 */
export interface PlatformDatabaseHostLifecycle {
  onModuleInit(): Promise<void>;
  onModuleDestroy(): Promise<void>;
}

@Injectable()
export class PlatformDatabaseClient extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  readonly configuredPool: ReturnType<typeof configuredPool>;
  private hostLifecycle?: PlatformDatabaseHostLifecycle;
  private lifecycleHooksStarted = false;
  private queryObservation?: <T>(model: string | undefined, action: string, execute: () => Promise<T>) => Promise<T>;

  constructor(options?: Prisma.PrismaClientOptions) {
    super(options);
    this.configuredPool = configuredPool(options);
    this.$use((parameters, next) => {
      parameters.args = mapPrismaNullInputs(parameters.args, Prisma);
      const execute = () => next(parameters);
      return this.queryObservation ? this.queryObservation(parameters.model, parameters.action, execute) : execute();
    });
  }

  updateTestConfiguration({ where, data }: IntegrationTestUpdate) {
    return this.tenantIntegrationConfig.updateMany({ where: integrationTestWhere(where, Prisma.JsonNull), data });
  }

  /** 启动前唯一只读采样参加者；不透出参数、不增加连接池或重复调用next。 */
  attachQueryObservation(observer: NonNullable<PlatformDatabaseClient["queryObservation"]>): void {
    if (this.queryObservation || this.lifecycleHooksStarted) throw new Error("数据库诊断参加者已确定");
    this.queryObservation = observer;
  }

  /** 只接受一个启动前确定的实际宿主；不能在已有连接钩子运行后改变断库归属。 */
  manageLifecycle(lifecycle: PlatformDatabaseHostLifecycle): void {
    if (this.hostLifecycle === lifecycle) return;
    if (this.hostLifecycle || this.lifecycleHooksStarted) throw new Error("公共数据库生命周期已经确定");
    this.hostLifecycle = lifecycle;
  }

  /** 原宿主接管启动时也必须先在同一池核权，不能用延迟连接跳过检查。 */
  verifyRuntimeRole(): Promise<void> {
    return verifyPostgresRuntime(this, process.env.DATABASE_CONNECT_ON_START === "true");
  }

  async onModuleInit() {
    this.lifecycleHooksStarted = true;
    if (this.hostLifecycle) return this.hostLifecycle.onModuleInit();
    await this.verifyRuntimeRole();
  }
  async onModuleDestroy() {
    this.lifecycleHooksStarted = true;
    if (this.hostLifecycle) return this.hostLifecycle.onModuleDestroy();
    await this.$disconnect();
  }
}

@Global()
@Module({ providers: [{ provide: PlatformDatabaseClient, useFactory: () => new PlatformDatabaseClient() }],
  exports: [PlatformDatabaseClient] })
export class PlatformDatabaseModule {}
