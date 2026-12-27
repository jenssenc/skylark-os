/** 只随原客户端已确认的当次结果携带回链。纸签两种决定共用同一服务动作，必须再核原批次的结果方向。 */
import { z } from "zod";
import { ClientError, type ClientAction, type ClientOperationResult } from "@rental-os/platform-client-contracts";
import { createExceptionsClientPort, type ExceptionsClientPort } from "@rental-os/multimodal-core/client-exceptions";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";

const target = Symbol("delivery-result");
const Id = z.string().uuid();
const receipt = z.object({ orderId: Id, records: z.array(z.object({ kind: z.string(), id: Id, state: z.string(), revision: z.number().int().positive() })) });
const decisions = new Map([
  ["confirm-transport-delivery", "confirmed"], ["verify-transport-delivery-proxy", "confirmed"],
  ["dispute-transport-delivery-proxy", "proxy_disputed"], ["grant-receipt-authority", "active"], ["revoke-receipt-authority", "revoked"]
]);
export const receiptAction = (id: string) => decisions.has(id);
interface Target { kind: "authority" | "delivery"; id: string; orderId: string; revision: number }
export function resultTarget(result: ClientOperationResult): Target | undefined {
  if (result.status !== "recorded" || result.reference.coreId !== "multimodal" || !receiptAction(result.reference.actionId)) return;
  return (result as ClientOperationResult & { [target]?: Target })[target];
}

// 每次准备或回读独占观察器，不缓存客户快照，不增加请求。正式端口先核对原号、主体、动作与目标。
function observe(http: OrdersClientRequest) {
  let source: unknown;
  const port = createExceptionsClientPort({ async request(path, input, life) {
    const value = await http.request(path, input, life);
    life.assertCurrent();
    source = input.method === "post" ? value : (value as { receipt?: unknown } | null)?.receipt;
    return value;
  } });
  function checked(result: ClientOperationResult, orderId?: string): ClientOperationResult {
    if (result.status !== "recorded") return result;
    const { actionId, targetId } = result.reference, state = decisions.get(actionId);
    const granting = actionId === "grant-receipt-authority";
    const kind = granting || actionId === "revoke-receipt-authority" ? "authority" : "delivery";
    const saved = receipt.safeParse(source);
    if (!saved.success || !state || orderId && saved.data.orderId !== orderId) throw new ClientError("unavailable");
    const matches = saved.data.records.filter(row => row.kind === kind);
    if (matches.length !== 1 || matches[0].state !== state || (granting ? saved.data.orderId : matches[0].id) !== targetId)
      throw new ClientError("unavailable");
    const { id, revision } = matches[0];
    const message = granting ? "收货授权已记录。请回到原批次核对放行条件，再办理签收。"
      : kind === "authority" ? "原收货授权已撤销，已发生的签收仍保留。"
      : state === "proxy_disputed" ? "纸签争议已记录，待原录入方补证。"
      : "本批签收结果已记录。请核对逐行实收与差异，整单履约进度以原合同为准。";
    const verified = { ...result, message, [target]: { kind, id, revision, orderId: saved.data.orderId } satisfies Target };
    return verified;
  }
  return { port, checked };
}

export function withDeliveryResults(http: OrdersClientRequest, port: ExceptionsClientPort): ExceptionsClientPort {
  const prepare = (key: "prepareConfirm" | "prepareProxyVerify" | "prepareProxyDispute" | "prepareAuthority" | "prepareRevoke"): ClientAction["prepare"] =>
    async (request, values, scope, life) => {
      const original = observe(http);
      const prepared = await original.port[key](request, values, scope, life);
      life.assertCurrent();
      const { orderId } = z.object({ orderId: Id }).parse(JSON.parse(request.actionBasis ?? "null"));
      return { reference: prepared.reference, async execute(active) {
        const result = await prepared.execute(active);
        active.assertCurrent();
        return original.checked(result, orderId);
      } };
    };
  return { ...port, prepareConfirm: prepare("prepareConfirm"), prepareProxyVerify: prepare("prepareProxyVerify"),
    prepareProxyDispute: prepare("prepareProxyDispute"), prepareAuthority: prepare("prepareAuthority"), prepareRevoke: prepare("prepareRevoke"),
    async readReceipt(reference, scope, life) {
      if (!receiptAction(reference.actionId)) return port.readReceipt(reference, scope, life);
      const original = observe(http);
      const result = await original.port.readReceipt(reference, scope, life);
      life.assertCurrent();
      return original.checked(result);
    } };
}
