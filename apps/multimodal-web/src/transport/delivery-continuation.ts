/** 签收表单按原批次当前可办入口续接；状态变化后展示原详情，不推定本次操作结果。 */
import { z } from "zod";
import { batchFacts, deliverySource, retainDeliverySource } from "./delivery-source";
import { ClientError, type ClientItem, type ClientRoute } from "@rental-os/platform-client-contracts";
import type { EXCEPTIONS_CLIENT_ROUTES, ExceptionsClientPort } from "@rental-os/multimodal-core/client-exceptions";
import { deliveryActualInputBasis } from "./delivery-actual-input";

const routes = { record: "transport-exception", workspace: "transport-exceptions", confirm: "transport-delivery-confirm",
  proxyVerify: "transport-delivery-proxy-verify" } satisfies Pick<typeof EXCEPTIONS_CLIENT_ROUTES, "record" | "workspace" | "confirm" | "proxyVerify">;
const orderRoute: typeof import("./index").TRANSPORT_CLIENT_ROUTES.order = "transport-order";
const Id = z.string().uuid();
// 只核原表单已解码的页面定位；货物、授权和状态仍由原客户端口读取。
const FormSource = z.object({ id: Id, orderId: Id, kind: z.literal("delivery"), revision: z.number().int().positive(), state: z.string() });
type DeliveryReads = Pick<ExceptionsClientPort, "record" | "confirm" | "proxyVerify">;

const orderLink = (id: string): ClientItem => ({ id: "delivery-current-order", title: "返回原运输订单", destination: { routeId: orderRoute, params: { id } } });
const batchLink = (orderId: string, id: string): ClientItem => ({ id: "delivery-current-record", title: "返回本批交付与签收详情",
  destination: { routeId: routes.record, params: { id, orderId, kind: "delivery" } } });

export function authorityContinuation(port: Pick<ExceptionsClientPort, "record" | "authority">): ClientRoute["load"] {
  return async (request, scope, life) => {
    const orderId = Id.parse(request.params.id);
    const page = await port.authority(request, scope, life);
    life.assertCurrent();
    const links: ClientItem[] = [orderLink(orderId)];
    if (request.params.deliveryId !== undefined) {
      const id = Id.parse(request.params.deliveryId);
      const record = await port.record({ params: { id, orderId, kind: "delivery" }, search: "" }, scope, life);
      life.assertCurrent();
      const source = deliverySource(record);
      if (!source || source.delivery.orderId !== orderId || source.delivery.id !== id) throw new ClientError("unavailable");
      links.unshift(batchLink(orderId, id));
      // 已有覆盖本批的本人授权或批次状态已变时，不让旧入口引导重复授权。
      if (!record.items.some(row => row.id === "no-authority")) return { ...page, availableActionIds: [], actionBasis: undefined,
        description: "本批状态或授权已变化，请返回原批次核对可办事项。授权记录不代表已经签收。", items: [...links, ...record.items] };
      const wanted = new Set(source.lines.map(row => row.lineId));
      const included = page.items.filter(row => wanted.has(row.id));
      if (included.length !== wanted.size) throw new ClientError("unavailable");
      links.unshift({ id: "authority-batch", title: "本批交付号", detail: id + "。本批涉及 " + included.map(row => row.title).join("、") + "。请按原授权范围勾选合同货物。" });
      return retainDeliverySource({ ...page, items: [...links, ...page.items] }, source);
    }
    return { ...page, items: [...links, ...page.items] };
  };
}

export function deliveryContinuation(port: DeliveryReads, kind: "confirm" | "proxyVerify"): ClientRoute["load"] {
  return async (request, scope, lifetime) => {
    lifetime.assertCurrent();
    if (scope.principal.audience !== "client") throw new ClientError("denied");
    const id = Id.parse(request.params.id);
    const record = await port.record({ params: { id, kind: "delivery" }, search: "" }, scope, lifetime);
    lifetime.assertCurrent();
    const returns = record.items.filter(item => item.id === "back" && item.destination?.routeId === routes.workspace);
    if (returns.length !== 1) throw new ClientError("unavailable");
    const orderId = Id.parse(returns[0].destination?.params?.id);
    const observed = deliverySource(record);
    if (!observed || observed.delivery.id !== id || observed.delivery.orderId !== orderId
      || request.params.orderId !== undefined && request.params.orderId !== orderId) throw new ClientError("unavailable");
    const continuation = record.items.find(item => item.destination?.routeId === routes[kind]
      && item.destination.params?.id === id && (kind !== "confirm" || item.destination.params.authorityId === request.params.authorityId));
    const links = [batchLink(orderId, id), orderLink(orderId)];
    if (!continuation) {
      // 公共页面在记录原结果后会重读。同批已签、已撤回或原授权不再可用时，仍沿原读权展示当前结果。
      // 没有可办入口不证明刚才的操作成功；unknown 的核对继续由原 readReceipt 处理。
      return { ...record, description: "当前批次已不适用此办理入口。请核对下方原记录；本次操作结果不明时，只查询原操作。",
        actionBasis: undefined, availableActionIds: [], items: [...batchFacts(observed), ...record.items, ...links] };
    }
    const form = await port[kind](request, scope, lifetime);
    lifetime.assertCurrent();
    let source: unknown;
    try { source = JSON.parse(form.actionBasis ?? "null"); } catch { throw new ClientError("unavailable"); }
    const basis = FormSource.safeParse(source);
    if (!basis.success || basis.data.id !== id || basis.data.orderId !== orderId || basis.data.revision !== observed.delivery.revision
      || basis.data.state !== observed.delivery.state) throw new ClientError("unavailable");
    const facts = batchFacts(observed);
    if (kind === "confirm") {
      const actual = deliveryActualInputBasis(request, form);
      const authority = observed.authorities.find(row => row.id === actual?.authorityId && row.revision === actual.authorityRevision);
      if (!actual || !authority || actual.lines.length !== observed.lines.length || actual.lines.some((line, i) => {
        const original = observed.lines[i];
        return line.positionId !== original.positionId || line.lineId !== original.lineId || line.unit !== original.unit
          || line.title !== original.title || line.quantity !== original.quantity;
      })) throw new ClientError("unavailable");
      facts.push({ id: "delivery-authority-window", title: "本次本人授权有效期", detail: authority.validFrom + " 至 " + authority.validUntil },
        ...record.items.filter(row => row.id === "delivery-release" || row.id === "pickup-checked"));
      return retainDeliverySource({ ...form, items: [...facts, ...form.items, ...links] }, observed);
    }
    const canVerify = form.items.some(row => row.id === "proxy-original" && row.destination)
      && form.items.some(row => row.id.startsWith("authority-") && row.id !== "authority-missing");
    const availableActionIds = ["dispute-transport-delivery-proxy", ...(canVerify ? ["verify-transport-delivery-proxy"] : [])]
      .filter(action => form.availableActionIds?.includes(action) !== false);
    return { ...form, availableActionIds, items: [...facts, ...form.items, ...links],
      description: canVerify ? form.description : "缺少可核对的纸签原件或对应授权。可提出争议，请原录入方补证。" };
  };
}
