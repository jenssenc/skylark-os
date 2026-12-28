/** 只随原客户端已确认的当次结果携带回链。纸签两种决定共用同一服务动作，必须再核原批次的结果方向。 */
import { z } from "zod";
import { ClientError, type ClientAction, type ClientLifetime, type ClientOperationReference, type ClientOperationResult } from "@rental-os/platform-client-contracts";
import { createExceptionsClientPort, type ExceptionsClientPort } from "@rental-os/multimodal-core/client-exceptions";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { aftercare, aftercareAction, aftercareResult, aftercareTargetLabel, checkedAftercare } from "./aftercare-result";

const target = Symbol("delivery-result");
const Id = z.string().uuid();
const receipt = z.object({ orderId: Id, incidentId: Id.optional(), records: z.array(z.object({ kind: z.string(), id: Id, state: z.string(), revision: z.number().int().positive() })) });
const decisions = new Map([
  ["confirm-transport-delivery", "confirmed"], ["verify-transport-delivery-proxy", "confirmed"],
  ["dispute-transport-delivery-proxy", "proxy_disputed"], ["grant-receipt-authority", "active"], ["revoke-receipt-authority", "revoked"]
]);
export const receiptAction = (id: string) => decisions.has(id);
interface Target { kind: "authority" | "delivery"; id: string; orderId: string; revision: number; fromDeliveryId?: string }
export function pendingReceiptLabel(reference: ClientOperationReference): string | undefined {
  if (reference.coreId !== "multimodal" || !Id.safeParse(reference.targetId).success) return;
  if (aftercareAction(reference.actionId)) return aftercareTargetLabel(reference.actionId) + " " + reference.targetId;
  if (!receiptAction(reference.actionId)) return;
  const object = reference.actionId === "grant-receipt-authority" ? "运输合同"
    : reference.actionId === "revoke-receipt-authority" ? "收货授权" : "交付批次";
  return object + " " + reference.targetId;
}
export function resultTarget(result: ClientOperationResult): Target | undefined {
  if (result.status !== "recorded" || result.reference.coreId !== "multimodal" || !receiptAction(result.reference.actionId)) return;
  return (result as ClientOperationResult & { [target]?: Target })[target];
}

// 公共 withAccess 在同一寿命内先核派发、再核返回。仅标识已取得原回执的返回阶段，
// 不能拿此定位放行。返回时重新读取本人原收据，核对同一合同、对象、方向和修订。
const returning = new WeakMap<ClientLifetime, { operationKey: string; orderId: string; kind: string; id: string; revision: number }>();
export function returnedDeliveryCheck(life: ClientLifetime, reference: ClientOperationReference) {
  const sent = returning.get(life);
  if (!sent) return;
  returning.delete(life);
  if (sent.operationKey !== reference.operationKey) throw new ClientError("unavailable");
  return (result: ClientOperationResult) => {
    const saved = resultTarget(result) ?? aftercareResult(result);
    return saved && saved.orderId === sent.orderId && saved.kind === sent.kind && saved.id === sent.id && saved.revision === sent.revision;
  };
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
  function checked(result: ClientOperationResult, orderId?: string, fromDeliveryId?: string): ClientOperationResult {
    if (result.status !== "recorded") return result;
    const { actionId, targetId } = result.reference, state = decisions.get(actionId);
    const granting = actionId === "grant-receipt-authority";
    const kind = granting || actionId === "revoke-receipt-authority" ? "authority" : "delivery";
    const saved = receipt.safeParse(source);
    if (!saved.success || orderId && saved.data.orderId !== orderId) throw new ClientError("unavailable");
    if (aftercareAction(actionId)) return checkedAftercare(result, saved.data);
    if (!state) throw new ClientError("unavailable");
    const matches = saved.data.records.filter(row => row.kind === kind);
    if (matches.length !== 1 || matches[0].state !== state || (granting ? saved.data.orderId : matches[0].id) !== targetId)
      throw new ClientError("unavailable");
    const { id, revision } = matches[0];
    const message = granting ? "收货授权已记录。请在对应交付批次核对授权范围与放行条件，再办理签收。"
      : kind === "authority" ? "原收货授权已撤销，已发生的签收仍保留。"
      : state === "proxy_disputed" ? "纸签争议已记录，待原录入方补证。"
      : "本批签收结果已记录。请核对逐行实收与差异，整单履约进度以原合同为准。";
    // 授权收据只定位合同和授权。仅同次提交可沿已核对的入口返回，跨页回查不能套用当前批次。
    const verified = { ...result, message, [target]: { kind, id, revision, orderId: saved.data.orderId,
      ...(granting && fromDeliveryId ? { fromDeliveryId } : {}) } satisfies Target };
    return verified;
  }
  return { port, checked };
}

export function withDeliveryResults(http: OrdersClientRequest, port: ExceptionsClientPort): ExceptionsClientPort {
  const prepare = (key: Extract<keyof ExceptionsClientPort, `prepare${string}`>): ClientAction["prepare"] =>
    async (request, values, scope, life) => {
      const original = observe(http);
      const prepared = await original.port[key](request, values, scope, life);
      life.assertCurrent();
      const { orderId } = z.object({ orderId: Id }).parse(JSON.parse(request.actionBasis ?? "null"));
      const fromDeliveryId = key === "prepareAuthority" ? Id.optional().parse(request.params.deliveryId) : undefined;
      return { reference: prepared.reference, async execute(active) {
        const result = await prepared.execute(active);
        active.assertCurrent();
        const checked = original.checked(result, orderId, fromDeliveryId);
        const saved = resultTarget(checked) ?? aftercareResult(checked);
        if (saved) returning.set(active, { operationKey: checked.reference.operationKey, orderId, kind: saved.kind, id: saved.id, revision: saved.revision });
        return checked;
      } };
    };
  const observed = { ...port };
  for (const [key] of Object.values(aftercare)) observed[key] = prepare(key);
  return { ...observed, prepareConfirm: prepare("prepareConfirm"), prepareProxyVerify: prepare("prepareProxyVerify"),
    prepareProxyDispute: prepare("prepareProxyDispute"), prepareAuthority: prepare("prepareAuthority"), prepareRevoke: prepare("prepareRevoke"),
    async readReceipt(reference, scope, life) {
      if (!receiptAction(reference.actionId) && !aftercareAction(reference.actionId)) return port.readReceipt(reference, scope, life);
      if (!Id.safeParse(reference.targetId).success) throw new ClientError("unavailable");
      const original = observe(http);
      const result = await original.port.readReceipt(reference, scope, life);
      life.assertCurrent();
      return original.checked(result);
    } };
}
