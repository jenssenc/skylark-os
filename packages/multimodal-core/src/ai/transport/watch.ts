/** 运输助手沿公共委托服务巡检签收和异常。轮次只登记当时的摘要，重读时须用原合同复权。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import { requestFingerprint as hash } from "@rental-os/platform-contracts/request-fingerprint";
import { createReadMandates, type ReadMandateOptions, type ReadWatchFact, type ReadWatchHost } from "@rental-os/ai-native-server/delegation";
import { createAiTaskTransactionBoundary } from "@rental-os/ai-native-server/task-transactions";
import { PrismaSubscriptionBudgetReader } from "@rental-os/ai-native-server/task-persistence";
import { AiTaskRepositoryError } from "@rental-os/ai-native-server/task-errors";
import type { PlatformPrincipalAuthority, PlatformPrincipalLease } from "@rental-os/platform-server/principal";
import type { composeMultimodalPlatformHost } from "../../platform-host";
import { freightCheck, freightWatchHttp as routes, fulfillmentLabel, parseFreightTarget, watchCapability, watchLimits, watchPermissions,
  watchPreset, watchTrigger, type FreightWatchSource } from "./watch-contracts";

// 事务和数据库类型随宿主选装的公共委托服务，独立 Core 不依赖默认生成的 Client。
type MandateOptions = ReadMandateOptions<AbortSignal, ReadWatchFact>;
type Tx = Parameters<MandateOptions["assertDataAvailable"]>[0];
type Core = Pick<ReturnType<typeof composeMultimodalPlatformHost<Tx>>, "principals" | "freightWatchIn">;
type Owner = Awaited<ReturnType<Core["freightWatchIn"]>>;
type Observation = Awaited<ReturnType<Owner["observe"]>>;
type Fact = Observation & { objectId: string; eligible: boolean; partial: boolean };
type Principals = Pick<PlatformPrincipalAuthority<Tx>, "lock">;
const denied = () => new AiTaskRepositoryError("AI_ACCESS_DENIED");

function digest(fact: Fact) {
  return hash({ basis: "contract-fulfillment-1", source: fact.hash, counts: fact.counts });
}

export function freightWatchSummary(fact: Fact | undefined, resultHash: string) {
  if (!fact || digest(fact) !== resultHash) return { review: "sources_changed" as const,
    receiptSummary: "原巡检已结束，请重新核对合同范围和最新履约依据" };
  const { open, deliveries, dispositions, originReturns, uncollectedReturns, changes, claims, emergencies, complete } = fact.counts;
  const items = [["未决异常", open], ["待签收", deliveries], ["待处置", dispositions], ["首接退回待处置", originReturns],
    ["末段退回待处置", uncollectedReturns], ["待定变更", changes], ["理赔", claims], ["应急", emergencies]] as const;
  const pending = items.filter(([, count]) => count > 0).map(([label, count]) => label + " " + count + " 项");
  if (pending.length) return { review: "result" as const, receiptSummary: pending.join("，") + "。请在原合同核对办理。" };
  const receiptSummary = fulfillmentLabel({ ...fact.counts, fulfillmentComplete: complete });
  if (fact.counts.projectReleaseStatus === "pending_transport" || fact.counts.deliveryTerminationStatus === "pending_transport")
    return { review: "result" as const, receiptSummary };
  return { receiptSummary };
}

export function createFreightWatch(input: {
  db: MandateOptions["db"];
  core: Core;
  enabled: boolean;
  lock: ReadWatchHost<Fact>["lock"];
  configuration(tx: Tx, lease?: PlatformPrincipalLease): Promise<{ templateVersion: string; templateDigest: string;
    configurationRevision: number; resourceLimits: Readonly<Record<string, number>> }>;
  assertDataAvailable(tx: Tx): Promise<void>;
  subscriptions: ConstructorParameters<typeof PrismaSubscriptionBudgetReader>[1] & {
    lockCategoryCommercialContext(tenantId: string, tx: Tx, features: string[]): Promise<unknown>;
  };
  clock?: () => Date;
}): FreightWatchSource {
  const { db, core, enabled, configuration, assertDataAvailable, subscriptions } = input;
  const clock = input.clock ?? (() => new Date());
  const budget = new PrismaSubscriptionBudgetReader(db, subscriptions, clock);
  async function entitlementOn(tx: Tx, tenantId: string) {
    const feature = "ai.native.use";
    await subscriptions.lockCategoryCommercialContext(tenantId, tx, [feature]);
    const { entitlements } = await budget.readIn(tenantId, feature, tx, new AbortController().signal);
    if (entitlements.length !== 1 || entitlements[0].code !== feature || !entitlements[0].available) throw denied();
  }
  async function authorize(tx: Tx, principals: Principals, principal: CorePrincipal, purpose: "read" | "run" | "observe") {
    if (principal.audience !== "operator") throw denied();
    const lease = await principals.lock(tx, principal, principal.tenantId);
    return core.freightWatchIn(tx, lease, purpose);
  }
  const mandates = createReadMandates<AbortSignal, Fact>({
    db, clock, principals: core.principals, transactions: createAiTaskTransactionBoundary<Tx>(),
    assertDataAvailable, entitlementOn, authorize,
    definition: { coreId: watchPreset.coreId, objectType: "transport-contract", preset: watchPreset,
      scene: { code: "multimodal.fulfillment.watch", version: "1" }, capability: watchCapability,
      permissions: watchPermissions, triggers: [watchTrigger],
      roleDigest: user => hash({ tenantId: user.tenantId, userId: user.id, permissions: [...user.permissions].sort(),
        dataScope: user.dataScope, organizationId: user.organizationId ?? null }) },
    managedPreset: id => id === watchPreset.presetId,
    conflict: () => new AiTaskRepositoryError("AI_REVISION_CONFLICT"),
    async policy(tx: Tx, tenantId: string, lease?: PlatformPrincipalLease) {
      if ((lease?.principal ?? core.principals.current()).tenantId !== tenantId) throw denied();
      const { resourceLimits, configurationRevision } = await configuration(tx, lease);
      return { revision: configurationRevision, limits: { schedule: true, domainEvent: false,
        periodCalls: watchLimits.parse(resourceLimits) } };
    },
    async withMember(signal, principal, work) {
      const check = () => {
        signal.throwIfAborted();
        const current = core.principals.current();
        if (current.tenantId !== principal.tenantId || current.subjectId !== principal.subjectId || current.audience !== "operator") throw denied();
      };
      check();
      const result = await work();
      check();
      return result;
    },
    watch: { enabled, configuration, lock: input.lock,
      mapping(principals) {
        async function readOn(tx: Tx, principal: CorePrincipal, objectId: string) {
          const owner = await authorize(tx, principals, principal, "observe");
          const observation = await owner.observe(parseFreightTarget(objectId));
          return { ...observation, counts: freightCheck.parse(observation.counts), objectId, eligible: true, partial: false };
        }
        return { readOn, revalidateOn: (tx, actor, fact) => readOn(tx, actor, fact.objectId) };
      },
      resultHash: digest,
      summary: (fact, _at, resultHash) => freightWatchSummary(fact, resultHash),
    },
  });
  const lifecycle = mandates.watch;
  if (!lifecycle) throw denied();
  return { onApplicationBootstrap: lifecycle.onApplicationBootstrap, onModuleDestroy: lifecycle.onModuleDestroy,
    async consume(action, raw, signal) {
      signal.throwIfAborted();
      const principal = core.principals.current();
      switch (action) {
        case "watchTargets": {
          const { search, offset } = routes.watchTargets.body.parse(raw);
          if (!enabled) throw denied();
          return db.$transaction(async (tx: Tx) => {
            const owner = await authorize(tx, core.principals, principal, "run");
            await assertDataAvailable(tx);
            await entitlementOn(tx, principal.tenantId);
            const limits = watchLimits.parse((await configuration(tx)).resourceLimits);
            if (!Object.values(limits).some(value => value > 0)) throw denied();
            const result = await owner.targets(search, offset);
            signal.throwIfAborted();
            return result;
          }, { isolationLevel: "RepeatableRead", maxWait: 2500, timeout: 5000 });
        }
        case "watchQuery": {
          const { watchPolicy, ...page } = await mandates.listMandates(signal, principal, routes.watchQuery.body.parse(raw));
          return { ...page, periodCalls: watchPolicy?.limits.periodCalls };
        }
        case "watchCreate": return mandates.createMandate(signal, principal, routes.watchCreate.body.parse(raw));
        case "watchCreation": return mandates.mandateCreation(signal, principal, routes.watchCreation.body.parse(raw).operationId);
        case "watchTransition": {
          const { mandateId, ...command } = routes.watchTransition.body.parse(raw);
          return mandates.transitionMandate(signal, principal, mandateId, command);
        }
        case "watchOperation": {
          const { mandateId, operationId } = routes.watchOperation.body.parse(raw);
          return mandates.mandateOperation(signal, principal, mandateId, operationId);
        }
        case "watchHistory": {
          const { mandateId, ...query } = routes.watchHistory.body.parse(raw);
          return mandates.listWakeups(signal, principal, mandateId, query);
        }
        case "watchReceipt": {
          const { mandateId, eventKey } = routes.watchReceipt.body.parse(raw);
          return mandates.wakeupReceipt(signal, principal, mandateId, eventKey);
        }
      }
    },
  };
}
