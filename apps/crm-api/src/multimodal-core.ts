/** 显式可选的多式联运装配；固定包核验后使用原宿主身份、事务和准入，不创建第二实例或自动授权。 */
import { registerCoreHttpRoutes } from "@rental-os/core-contracts";
import { requireMultimodalPackage, requireOriginalCustomerMember } from "./multimodal-package";
import type { RentalHostCoreContext, RentalHostCoreSetup } from "@rental-os/rental-api/additional-cores";
import type { composeMultimodalPlatformHost } from "@rental-os/multimodal-core/platform-host";
import type { MultimodalHttpApplication } from "@rental-os/multimodal-core/nest";
import type { CoreAiContribution } from "@rental-os/core-contracts/ai";
import { PLATFORM_CLIENT_AUTH_HTTP } from "@rental-os/platform-server/client-auth";
import type { MultimodalBinding, MultimodalHttpFactory, PrepareMultimodalHost } from "./multimodal-host-selection";

type Tx = Parameters<NonNullable<RentalHostCoreContext["deploymentForTransaction"]>>[0];
type Host = ReturnType<typeof composeMultimodalPlatformHost<Tx>>;
type Freight = NonNullable<MultimodalHttpApplication["freight"]>;
type Connect = NonNullable<MultimodalBinding["connectFreight"]>;
class BoundMultimodalHost implements MultimodalBinding {
  readonly coreId = "multimodal";
  freight?: Freight;
  get freightWatch() { return this.freight?.watch; }
  constructor(readonly host: Host, private readonly factory?: (...args: Parameters<Connect>) => Freight) {}
  connectFreight(...args: Parameters<Connect>) {
    if (this.freight) throw new Error("运输助手已连接原宿主");
    this.freight = this.factory?.(...args);
  }
}

export function prepareMultimodalHost(lock: Parameters<PrepareMultimodalHost>[0], handoff: Parameters<PrepareMultimodalHost>[1],
  bindAgent?: (context: RentalHostCoreContext, host: Host, manifest: import("@rental-os/core-contracts").CoreManifest) => {
    contribution: CoreAiContribution; connect(...args: Parameters<Connect>): Freight;
  }): ReturnType<PrepareMultimodalHost> {
  const fixed = requireMultimodalPackage(lock);
  const { entry, adapter } = fixed;
  const setup: RentalHostCoreSetup<MultimodalBinding> = { coreId: "multimodal", entry,
    dataPlan: fixed.dataPlan, http: fixed.http,
    bind(context) {
      if (!context.deploymentForTransaction) throw new Error("多式联运缺少原事务内的当前部署准入");
      const host = adapter.composeMultimodalPlatformHost<Tx>({ ...context, requireOriginalCustomerMember,
        deploymentForTransaction: context.deploymentForTransaction,
        ...(handoff ? { communications: { manifest: fixed.manifest, handoff } } : {}),
        users: { findUserById(id, tx) {
          if (!tx) throw new Error("多式联运身份读取必须参加原业务事务");
          return context.users.findUserByIdInPostgresTransaction(id, tx);
        } } });
      const agent = fixed.manifest.entries.ai && context.agentHistory && context.requireAgentRead
        ? bindAgent?.(context, host, fixed.manifest) : undefined;
      return { server: host.server, ai: agent?.contribution, binding: new BoundMultimodalHost(host, agent?.connect) };
    } };
  const registered = registerCoreHttpRoutes([{ manifest: fixed.manifest, contribution: setup.http }]);
  if (!registered.ok) throw new Error("多式联运客户HTTP目录与固定包不相符");
  return { setup, combineAutomation: adapter.combineMultimodalAutomation<Tx>,
    clientRegistered: (method: string, path: string) => Boolean(registered.registry.resolve(method, path, "client")
      || PLATFORM_CLIENT_AUTH_HTTP.some(route => route.method === method && route.path === path)),
    openapi: fixed.openapi, customerProjection: adapter.MULTIMODAL_CUSTOMER_PROJECTION_V1,
    registerHttp<Host>(options: MultimodalHttpFactory<Host>) {
      const { MultimodalHttpModule }: typeof import("@rental-os/multimodal-core/nest") = require("@rental-os/multimodal-core/nest");
      return MultimodalHttpModule.registerFactory({ ...options, useFactory: (host: Host) => {
        const bound = options.useFactory(host);
        if (!(bound instanceof BoundMultimodalHost)) throw new Error("多式联运HTTP缺少由同一适配器创建的原绑定");
        return { ...bound.host, freight: bound.freight };
      } });
    } };
}
