/** 只在宿主原授权事务中调用 Core 的领域实现。无路由发现、通用数据库或独立操作账。 */
import { createHash } from "node:crypto";
import type { z } from "zod";
import { CoreScopeReferenceSchema, type CoreScopeReference } from "./lifecycle";
import { matchesCoreScope } from "./manifest";
import type { CorePrincipal, CoreServerContribution, CoreTransaction } from "./server";
import type { CoreActionDefinitions, CoreActionDefinition, TypedCoreClientDescriptor, CoreResource } from "./resource";
import { composeCoreResources } from "./resource";

export type { CoreActionContext, CoreActionHost, CoreOperationStore };
type Descriptor = TypedCoreClientDescriptor<CoreActionDefinition>;
interface CoreActionContext<Tx = CoreTransaction> extends CoreScopeReference {
  readonly actorId: string;
  readonly audience: CorePrincipal["audience"];
  /** 原会话代次的不可逆标记，不可代替当前准入。 */
  readonly sessionEpoch: string;
  readonly workspaceId?: string;
  readonly dataScope: "all" | "organization" | "store" | "own";
  readonly organizationId?: string;
  readonly locationScope?: { readonly mode: "all" | "selected"; readonly locationIds: readonly string[] };
  /** 本次授权事务的受限仓储或原句柄，不允许另开事务。 */
  readonly transaction: Tx;
}

export class CoreActionError extends Error {
  constructor(readonly code: "denied" | "OPERATION_PAYLOAD_MISMATCH" | "action_unavailable" | "input_invalid", message: string) {
    super(message); this.name = "CoreActionError";
  }
}
function unavailable(): never { throw new CoreActionError("action_unavailable", "当前操作缺少原事务或核验依据"); }
function denied(): never { throw new CoreActionError("denied", "当前成员无权办理或读取此操作"); }

/** principal 仅为预期定位；宿主须锁定原请求主体、绑定及当前权限，业务回调结束时再复验。 */
interface CoreActionHost<Tx> {
  run<T>(principal: CorePrincipal, action: Descriptor,
    work: (context: CoreActionContext<Tx>) => Promise<T>): Promise<T>;
}

interface CoreOperationStore<Fact, Output> {
  /** 在原键范围已串行化的同一事务中读取，缺失时返回 undefined。 */
  read(operationId: string): Promise<Fact | undefined>;
  /** 先核原主体、当前对象和字段读权。拒绝时抛错，不能先报告摘要冲突。 */
  project(fact: Fact): Promise<{ operationId: string; fingerprint: string; result: Output }>;
  /** 首次办理的业务状态、修订、提案和审批沿原对象在此复核。 */
  authorizeNew?(): Promise<void>;
  record(operation: { operationId: string; fingerprint: string }): Promise<Fact>;
  handoff?(fact: Fact, events: Descriptor["policy"]["events"]): Promise<void>;
}

/** 明确核回只有 read/project 两个接点；没有记录和读不到都不提供再写入口。 */
export async function readCoreOperationReceipt<Fact, Output>(operationId: string,
  store: Pick<CoreOperationStore<Fact, Output>, "read" | "project">) {
  const fact = await store.read(operationId);
  if (fact === undefined) return undefined;
  const view = await store.project(fact);
  if (view.operationId !== operationId) return unavailable();
  return view;
}

/** 规范化由原输入合同完成。旧账须提供原编码；新账保留动作、目标、修订和精度后的全部业务输入。 */
export async function withCoreOperationReceipt<Fact, Output>(action: Descriptor, input: { operationId: string },
  intent: string, store: CoreOperationStore<Fact, Output>): Promise<Output> {
  const { operationId } = input, { policy } = action;
  if (!policy.idempotencyPolicy || !policy.receiptReaderActionId || !["draft", "commit"].includes(policy.sideEffect)
    || !operationId || typeof intent !== "string" || !intent) return unavailable();
  const fingerprint = createHash("sha256").update(intent).digest("hex");
  const original = await readCoreOperationReceipt(operationId, store);
  if (original) {
    if (original.fingerprint !== fingerprint)
      throw new CoreActionError("OPERATION_PAYLOAD_MISMATCH", "原操作键对应不同请求，请核对原操作");
    return original.result;
  }
  if (policy.events.length && !store.handoff || policy.approvalPolicy !== "none" && !store.authorizeNew) return unavailable();
  await store.authorizeNew?.();
  const fact = await store.record({ operationId, fingerprint });
  if (policy.events.length) await store.handoff!(fact, policy.events);
  const saved = await store.project(fact);
  if (saved.operationId !== operationId || saved.fingerprint !== fingerprint) return unavailable();
  return saved.result;
}

type Inputs<A extends CoreActionDefinition> = z.output<A["inputSchema"]>;
type Result<A extends CoreActionDefinition> = z.output<A["outputSchema"]>;
type Handler<Tx, A extends CoreActionDefinition, Fact> = {
  /** 只读或试算。 */
  handler(ctx: CoreActionContext<Tx>, input: Inputs<A>): Promise<Result<A>>;
} | {
  /** 只组装原账参加者，业务变更只能放在 record 内。 */
  operation(ctx: CoreActionContext<Tx>, input: Inputs<A>): CoreOperationStore<Fact, Result<A>>;
  encodeIntent(ctx: CoreActionContext<Tx>, input: Inputs<A>): string;
};

/** 绑定原服务端贡献的生命周期，不替 Core 生成就绪结论、授权或初始化。 */
export function coreResourceServer(resource: CoreResource<CoreActionDefinitions>,
  lifecycle: Omit<CoreServerContribution, "coreId" | "implementationVersion">): CoreServerContribution {
  const { blueprint } = composeCoreResources(resource);
  return { ...lifecycle, coreId: blueprint.coreId, implementationVersion: blueprint.version };
}

/** 只接受宿主交付的原事务上下文。显式恢复动作永远经只读处理器，不能落入首次写入。 */
export function bindCoreResource<Tx, Fact, A extends CoreActionDefinitions>(resource: CoreResource<A>, host: CoreActionHost<Tx>,
  handlers: { [K in keyof A]: Handler<Tx, A[K], Fact> }) {
  const { blueprint, actions } = composeCoreResources(resource);
  for (const [id, action] of Object.entries(actions)) {
    const binding = handlers[id], write = ["draft", "commit"].includes(action.policy.sideEffect);
    if (!binding || write !== ("operation" in binding) || write === ("handler" in binding)) return unavailable();
  }
  return async function run<K extends keyof A & string>(principal: CorePrincipal, actionId: K, raw: unknown): Promise<Result<A[K]>> {
    if (!Object.hasOwn(actions, actionId)) return unavailable();
    const action = actions[actionId], binding = handlers[actionId];
    const parsed = action.definition.inputSchema.safeParse(raw);
    if (!parsed.success) throw new CoreActionError("input_invalid", "输入不符合接口要求");
    const input = parsed.data as Inputs<A[K]>;
    return host.run(principal, action, async ctx => {
      const scope = CoreScopeReferenceSchema.parse({ tenantId: ctx.tenantId, coreId: ctx.coreId, container: ctx.container });
      if (scope.coreId !== blueprint.coreId || scope.tenantId !== principal.tenantId || !ctx.actorId || ctx.actorId !== principal.subjectId
        || ctx.audience !== principal.audience || !action.route.audiences.includes(ctx.audience)
        || !matchesCoreScope(blueprint.scope, scope.container) || !action.policy.scopeKinds.includes(scope.container ? "container" : "tenant")
        || !ctx.sessionEpoch || !ctx.transaction || !["own", "store", "organization", "all"].includes(ctx.dataScope)) return denied();
      const result = "handler" in binding ? await binding.handler(ctx, input)
        : await withCoreOperationReceipt(action, { operationId: input.operationId }, binding.encodeIntent(ctx, input), binding.operation(ctx, input));
      // 输出错误必须在原事务退出前暴露，不能被 Controller 当成可修改输入重做的 400。
      const output = action.definition.outputSchema.safeParse(result);
      return output.success ? output.data : unavailable();
    });
  };
}
