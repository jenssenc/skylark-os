/** 授权和撤销共用同一种原收据。只从当次原项目和来源份额提供回链，不能据待核动作推断当前协调方。 */
import { z } from "zod";
import { ClientError, type ClientAction, type ClientOperationResult } from "@rental-os/platform-client-contracts";
import type { createOrdersClientPort, OrdersClientOptions, OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";

type Factory = typeof createOrdersClientPort;
const route = "transport-project-coordinator", id = z.string().uuid(), revision = z.number().int().positive();
const saved = z.object({ operationId: id, action: z.literal("authorize_project_coordinator"), enterpriseId: z.null(),
  projects: z.array(z.object({ id, revision })).length(1), records: z.array(z.object({ kind: z.literal("share"), id })).length(1) });
const target = Symbol("coordination-result");
interface Target { projectId: string; revision: number; shareId: string }
export const coordinationAction = (action: string) => action === "authorize-project-coordinator" || action === "revoke-project-coordinator";
export function coordinationResult(result: ClientOperationResult): Target | undefined {
  if (result.status !== "recorded" || result.reference.coreId !== "multimodal" || !coordinationAction(result.reference.actionId)) return;
  return (result as ClientOperationResult & { [target]?: Target })[target];
}

export function withCoordinationResults(port: ReturnType<Factory>, factory: Factory, http: OrdersClientRequest, options?: OrdersClientOptions): ReturnType<Factory> {
  // 每次操作单独取回已交正式客户端核过的响应。旧操作可能额外读取子份额，不能把后读到的项目当成原收据。
  function observe() {
    let receipt: unknown;
    const original = factory({ async request(path, input, life) {
      const value = await http.request(path, input, life);
      life.assertCurrent();
      if (input.method === "post" && path === "/my/transport/project-coordinator") receipt = value;
      if (input.method === "get" && path.startsWith("/my/transport/operations/")) receipt = (value as { receipt?: unknown } | null)?.receipt;
      return value;
    } }, options);
    function checked(result: ClientOperationResult, expected?: Target): ClientOperationResult {
      if (result.status !== "recorded") return result;
      const source = saved.safeParse(receipt);
      if (!source.success || source.data.operationId !== result.reference.operationKey) throw new ClientError("unavailable");
      const project = source.data.projects[0], shareId = source.data.records[0].id;
      if (expected && (project.id !== expected.projectId || project.revision !== expected.revision || shareId !== expected.shareId))
        throw new ClientError("unavailable");
      const verified = { ...result, [target]: { projectId: project.id, revision: project.revision, shareId } satisfies Target,
        message: "已查到原项目协调操作记录。当前授权、企业答复和有效期请回到该项目核对。" };
      return verified;
    }
    return { original, checked };
  }
  const prepare = (key: "prepareProjectCoordinator" | "prepareRevokeProjectCoordinator"): ClientAction["prepare"] =>
    async (request, fields, scope, life) => {
      life.assertCurrent();
      if (scope.principal.audience !== "client") throw new ClientError("denied");
      const shareId = id.parse(request.params.id), orderId = id.parse(request.params.orderId);
      const basis = z.object({ id, revision, orderId: id }).parse(JSON.parse(request.actionBasis ?? "null"));
      if (basis.orderId !== orderId) throw new ClientError("unavailable");
      const { original, checked } = observe(), prepared = await original[key](request, fields, scope, life);
      life.assertCurrent();
      if (prepared.reference.targetId !== basis.id) throw new ClientError("unavailable");
      return { reference: prepared.reference, async execute(active) {
        const result = await prepared.execute(active);
        active.assertCurrent();
        return checked(result, { projectId: basis.id, revision: basis.revision + 1, shareId });
      } };
    };
  return { ...port, prepareProjectCoordinator: prepare("prepareProjectCoordinator"), prepareRevokeProjectCoordinator: prepare("prepareRevokeProjectCoordinator"),
    async readReceipt(reference, scope, life) {
      if (reference.routeId !== route && !coordinationAction(reference.actionId)) return port.readReceipt(reference, scope, life);
      life.assertCurrent();
      if (scope.principal.audience !== "client" || reference.coreId !== "multimodal" || reference.routeId !== route
        || !coordinationAction(reference.actionId) || !id.safeParse(reference.targetId).success || !id.safeParse(reference.operationKey).success)
        throw new ClientError("denied");
      const { original, checked } = observe();
      const result = await original.readReceipt(reference, scope, life);
      life.assertCurrent();
      return checked(result);
    } };
}
