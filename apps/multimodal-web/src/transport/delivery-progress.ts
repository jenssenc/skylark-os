/** 官网交付入口沿原合同及原签收读取，复用正式明细、办理和收据；不把运单到达当作实收。 */
import { z } from "zod";
import { batchFacts, deliverySource, uncollectedStatus } from "./delivery-source";
import { batchReturnAmounts } from "./delivery-follow-up";
import { withMessageReturn } from "../messages/origins";
import { affectedLabel, affectedPositions, groupAffected } from "./claim-quantity";
import { cargoUnit } from "./delivery-review";
import { ClientError, type ClientItem, type ClientRoute } from "@rental-os/platform-client-contracts";
import type { createExceptionsClientPort, EXCEPTIONS_CLIENT_ROUTES, ExceptionsClientPort } from "@rental-os/multimodal-core/client-exceptions";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";

type OrderRoute = typeof import("./index").TRANSPORT_CLIENT_ROUTES.order;
type ExceptionsFactory = typeof createExceptionsClientPort;
const routes = { workspace: "transport-exceptions", record: "transport-exception", fulfillment: "transport-fulfillment",
  authority: "transport-receipt-authority" } satisfies
  Pick<typeof EXCEPTIONS_CLIENT_ROUTES, "workspace" | "record" | "fulfillment" | "authority">;
const Id = z.string().uuid();
const pendingEntry = (id: string): ClientItem => ({ id: "delivery-pending-" + id, title: "核对待签批次、履约数量与未决事项",
  detail: "查放行、本人签收、纸签核验，以及待处理的异常、索赔和退回处置。", destination: { routeId: routes.fulfillment, params: { id } } });
const deliveryEntry = (orderId: string): ClientItem => ({ id: "original-delivery-batches", title: "查看本合同分批交付与签收",
  destination: { routeId: routes.workspace, params: { id: orderId, kind: "delivery" } } });

export function orderWithDeliveryEntry(load: ClientRoute["load"]): ClientRoute["load"] {
  return async (request, scope, lifetime) => {
    const page = await load(request, scope, lifetime); lifetime.assertCurrent();
    // 原订单仅在同次本人运输投影中提供该入口；独立服务不引入运输签收。
    const orderId = request.params.id;
    if (!page.items.some(item => item.destination?.routeId === routes.workspace && item.destination.params?.id === orderId)) return page;
    const pending = page.items.find(item => item.destination?.routeId === routes.fulfillment && item.destination.params?.id === orderId);
    return { ...page, items: [...(pending ? [{ ...pendingEntry(orderId), id: pending.id }] : []), deliveryEntry(Id.parse(orderId)), ...page.items.filter(item => item !== pending)] };
  };
}

export function trackingWithDeliveryEntry(load: ClientRoute["load"], orderRoute: OrderRoute): ClientRoute["load"] {
  return async (request, scope, lifetime) => {
    const page = await load(request, scope, lifetime); lifetime.assertCurrent();
    const orderId = Id.parse(request.params.orderId);
    return { ...page, items: [
      ...(!page.items.some(item => item.id !== "previous" && item.id !== "next") ? [{ id: "tracking-empty", title: page.emptyText }] : []),
      ...page.items, deliveryEntry(orderId),
      { id: "original-tracking-order", title: "返回本运输合同", destination: { routeId: orderRoute, params: { id: orderId } } }
    ] };
  };
}

export function deliveryRecordWithBatchReturn(load: ClientRoute["load"]): ClientRoute["load"] {
  return async (request, scope, lifetime) => {
    const page = await load(request, scope, lifetime).catch(error => {
      // 原引用换版也会返回 stale。页面仍存活时须显示重查入口，不能当作已离开的会话静默丢弃。
      lifetime.assertCurrent();
      if (error instanceof ClientError && error.code === "stale") throw new ClientError("unavailable");
      throw error;
    });
    lifetime.assertCurrent();
    if (request.params.orderId !== undefined) {
      const orderId = Id.parse(request.params.orderId), returns = page.items.filter(item => item.id === "back" && item.destination?.routeId === routes.workspace);
      if (returns.length !== 1 || returns[0].destination?.params?.id !== orderId) throw new ClientError("unavailable");
    }
    if (request.params.kind !== "delivery") return page;
    const missingAuthority = page.items.filter(item => item.id === "no-authority"),
      originalOrder = page.items.filter(item => item.id === "back" && item.destination?.routeId === routes.workspace);
    const source = deliverySource(page);
    if (!source || originalOrder.length !== 1 || originalOrder[0].destination?.params?.id !== source.delivery.orderId
      || source.delivery.id !== request.params.id || missingAuthority.length > 1) throw new ClientError("unavailable");
    const { id, orderId } = source.delivery;
    // 缺授权标记和合同定位均来自原批次读取；不从请求参数推测合同，也不在此授予签收权。
    const authorityEntry: ClientItem | undefined = missingAuthority.length ? { id: "delivery-authority", title: "办理本合同收货授权",
      destination: { routeId: routes.authority, params: { id: orderId, deliveryId: id } } } : undefined;
    const items = page.items.filter(item => item !== originalOrder[0]).map(item => {
      if (!item.destination || !["transport-delivery-confirm", "transport-delivery-proxy-verify"].includes(item.destination.routeId)) return item;
      if (item.destination.params?.id !== id) throw new ClientError("unavailable");
      return { ...item, destination: { ...item.destination, params: { ...item.destination.params, orderId } } };
    });
    return { ...page, items: [...batchFacts(source), ...items, ...(authorityEntry ? [authorityEntry] : []), pendingEntry(orderId),
      { ...deliveryEntry(orderId), id: "back", title: "返回本合同分批交付与签收" },
      { id: "delivery-order", title: "返回原运输订单", destination: { routeId: "transport-order", params: { id: orderId } } }] };
  };
}

// 原 workspace 已完整解码并复权。列表只按本次返回的原记录区分同批差异和申请。
const BatchState = z.object({ id: Id, state: z.string(), nonCollectionIncidentId: Id.optional() });
const BatchPresentation = z.object({ rows: z.array(z.object({ kind: z.literal("delivery"),
  value: BatchState.extend({ waybillId: Id, occurredAt: z.string().datetime() }) })).max(20), total: z.number().int().nonnegative() });
const WorkspaceRows = z.object({ rows: z.array(z.object({ kind: z.string(), value: z.object({ id: Id }).passthrough() })).max(20) });
const Incident = z.object({ category: z.enum(["refusal", "shortage", "damage", "delay", "loss", "return", "other"]),
  deliveryId: Id.nullable(), affected: affectedPositions, nonCollection: z.object({}).optional() });
const Claim = z.object({ direction: z.literal("customer_compensation"), incidentId: Id, requestedAmount: z.string(), currency: z.literal("CNY"),
  cargo: z.array(z.object({ quantity: z.string(), unit: z.string() })).min(1) });
const categories = { refusal: "拒收", shortage: "短少", damage: "破损", delay: "延误", loss: "损失待核", return: "退回", other: "其他" };
const PendingDeliveryPresentation = z.object({ pendingDeliveryIds: z.array(Id) });

function recordLabel(item: ClientItem, { kind, value }: z.infer<typeof WorkspaceRows>["rows"][number]) {
  const title = item.title + " · " + item.id.slice(-8);
  if (kind === "incident") {
    const incident = Incident.parse(value), groups = groupAffected(incident.affected);
    // 同一批次可能分别生成拒收和多条短少异常。不同异常或货物行不能并成一个可索赔量。
    const quantity = groups?.size === 1 ? affectedLabel([...groups.values()][0])
      : groups?.size ? groups.size + " 个货物行，逐行核对" : undefined;
    return { title: [incident.nonCollection ? "未提货" : categories[incident.category], quantity, item.id.slice(-8)].filter(Boolean).join(" · "),
      detail: [incident.deliveryId && "交付批次 " + incident.deliveryId.slice(-8), item.detail].filter(Boolean).join(" · ") };
  }
  if (kind === "claim") {
    const claim = Claim.parse(value);
    const amount = claim.cargo.length === 1 ? claim.cargo[0].quantity + cargoUnit(claim.cargo[0].unit) : claim.cargo.length + " 个货物行";
    return { title, detail: ["原异常 " + claim.incidentId.slice(-8), "申请 " + amount + "，" + claim.requestedAmount + " 元", item.detail].filter(Boolean).join(" · ") };
  }
  if (kind === "delivery") {
    const batch = BatchState.parse(value);
    if (batch.state === "cancelled" && batch.nonCollectionIncidentId)
      return { title, status: uncollectedStatus };
  }
  return { title };
}

/** 复用原合同分页和履约读取。按批次查退运时额外重读原批次，不改变原动作、准入及收据。 */
export function createCustomerDeliveryProgressPort(http: OrdersClientRequest, factory: ExceptionsFactory, orderRoute: OrderRoute,
  navigation?: Parameters<ExceptionsFactory>[1]): ExceptionsClientPort {
  const port = factory(http, navigation);
  const pageWithSource = async (kind: "workspace" | "fulfillment", orderId: string, ...args: Parameters<ClientRoute["load"]>) => {
    const expectedPath = kind === "workspace" ? "/my/transport/exceptions" : "/my/transport/fulfillment";
    let raw: unknown;
    const page = await factory({ async request(path, input, life) {
      if (path !== expectedPath || input.method !== "get" || input.query?.orderId !== orderId
        || kind === "workspace" && input.query.kind !== (args[0].params.kind || undefined))
        throw new ClientError("denied");
      raw = await http.request(path, input, life);
      return raw;
    } })[kind](...args);
    args[2].assertCurrent();
    return { page, raw };
  };
  const record = withMessageReturn(http, port.record, reader => factory(reader, navigation).record);
  return { ...port, record, async home(request, scope, lifetime) {
    const page = await port.home(request, scope, lifetime);
    lifetime.assertCurrent();
    return { ...page, items: page.items.flatMap(item => item.destination?.routeId === routes.workspace && item.destination.params?.id === item.id
      ? [{ ...pendingEntry(Id.parse(item.id)), title: item.title + " · 待签、纸签与未决事项", detail: item.detail },
        { ...item, title: item.title + " · 全部签收与售后" }] : [item]) };
  }, async workspace(request, scope, lifetime) {
    const orderId = Id.parse(request.params.id), { page, raw } = await pageWithSource("workspace", orderId, request, scope, lifetime);
    const { returnDeliveryId, returnDeliveryRevision } = request.params;
    if (returnDeliveryId !== undefined || returnDeliveryRevision !== undefined) {
      if (request.params.kind !== "disposition") throw new ClientError("unavailable");
      const id = Id.parse(returnDeliveryId), params = { kind: "delivery", id, orderId };
      const batch = deliverySource(await port.record({ params, search: "" }, scope, lifetime))?.delivery;
      lifetime.assertCurrent();
      if (!batch || batch.id !== id || batch.orderId !== orderId || String(batch.revision) !== returnDeliveryRevision
        || !(batch.state === "confirmed" && batch.deliveredPositionIds.length || batch.state === "cancelled" && batch.nonCollectionIncidentId))
        throw new ClientError("unavailable");
      const items: ClientItem[] = [], pages: ClientItem[] = [];
      const sources = WorkspaceRows.parse(raw).rows;
      const records = new Map(sources.map(row => [row.value.id, row]));
      if (records.size !== sources.length) throw new ClientError("unavailable");
      for (const item of page.items) {
        const target = item.destination;
        if (target?.routeId === routes.record) {
          const row = records.get(item.id);
          if (!row || target.params?.id !== item.id || target.params.kind !== "disposition") throw new ClientError("unavailable");
          records.delete(item.id);
          const amounts = batchReturnAmounts(batch, row);
          if (!amounts) continue;
          items.push({ ...item, title: "退运接回方案 · " + item.id.slice(-8),
            detail: "本批方案量 " + amounts.join("、") + " · " + item.detail,
            destination: { ...target, params: { ...target.params, orderId, followUpKind: "delivery", followUpId: id,
              followUpRevision: returnDeliveryRevision } } });
        } else if (target?.routeId === routes.workspace && (item.id === "previous" || item.id === "next")) {
          pages.push({ ...item, title: item.title + "合同处置", destination: { ...target,
            params: { ...target.params, returnDeliveryId: id, returnDeliveryRevision } } });
        }
      }
      if (records.size) throw new ClientError("unavailable");
      const emptyText = pages.length ? "本页没有对应的接回方案，请继续翻页核对。" : "本合同未查到引用这批货物的接回方案。";
      return { ...page, title: "本批退运接回方案", description: "交付批次号 " + id + " · 修订 " + batch.revision
        + "。按合同处置分页，只列引用本批次的接回方案。方案量不代表最终退回量。", emptyText,
        items: [...(items.length ? items : [{ id: "return-empty", title: emptyText }]), ...pages,
          { id: "return-batch", title: "返回原交付批次", destination: { routeId: routes.record, params } },
          { ...pendingEntry(orderId), title: "核对本合同净交付、退回与未决事项" },
          { id: "return-dispositions", title: "查看本合同全部数量处置", destination: { routeId: routes.workspace, params: { id: orderId, kind: "disposition" } } }] };
    }
    if (request.params.kind !== "delivery") {
      const { kind } = request.params;
      const rows = WorkspaceRows.parse(raw).rows;
      const sources = new Map(rows.map(row => [row.value.id, row]));
      if (sources.size !== rows.length) throw new ClientError("unavailable");
      const category = kind && page.items.find(item => item.id === "kind-" + kind && item.destination?.routeId === routes.workspace
        && item.destination.params?.id === orderId && item.destination.params.kind === kind);
      if (kind && !category) throw new ClientError("unavailable");
      // 原列表混合办理入口、分类与业务记录。分类下优先展示本次读到的记录，空页也保留回原合同的路径。
      const records: ClientItem[] = [], links: ClientItem[] = [], pages: ClientItem[] = [];
      for (const item of page.items) {
        const target = item.destination;
        if (target?.routeId === routes.record) {
          const row = sources.get(item.id);
          if (!row || target.params?.kind !== row.kind || target.params.id !== item.id || kind && kind !== row.kind) throw new ClientError("unavailable");
          records.push({ ...item, ...recordLabel(item, row),
            destination: { ...target, params: { ...target.params, orderId } } });
        } else if (item.id === "previous" || item.id === "next") pages.push(item);
        else if (!kind || !item.id.startsWith("kind-")) links.push(item);
      }
      const name = category ? category.title.replace(/^查看/u, "") : "签收与售后";
      const emptyText = pages.length ? "本页没有相关记录，请返回上一页核对。" : "本合同暂无" + name + "记录。";
      return { ...page, title: "本合同" + name, emptyText, description: "合同号 " + orderId,
        items: [...(records.length ? records : [{ id: "aftercare-empty", title: emptyText }]), ...pages,
          ...(kind ? [{ id: "all-aftercare", title: "查看本合同全部签收与售后", destination: { routeId: routes.workspace, params: { id: orderId } } }] : []),
          { id: "aftercare-order", title: "返回本运输合同", destination: { routeId: orderRoute, params: { id: orderId } } }, ...links] };
    }
    const batches = BatchPresentation.parse(raw), visible = new Map(page.items.map(item => [item.id, item]));
    if (batches.rows.length > batches.total) throw new ClientError("unavailable");
    const groups = new Map<string, number>(), listed = new Set<string>();
    const rows = batches.rows.map(({ value }) => {
      const item = visible.get(value.id), target = item?.destination;
      if (!item || target?.routeId !== routes.record || target.params?.id !== value.id || target.params.kind !== "delivery" || listed.has(value.id))
        throw new ClientError("unavailable");
      listed.add(value.id);
      const group = groups.get(value.waybillId) ?? groups.size + 1;
      groups.set(value.waybillId, group);
      const label = value.state === "offered" ? "待签批次" : value.state === "proxy_pending_verify" ? "纸签待核"
        : value.state === "proxy_disputed" ? "纸签争议" : "交付批次";
      return { ...item, title: label + " · " + value.id.slice(-8), detail: "本页运单组 " + group + " · " + new Date(value.occurredAt).toLocaleString("zh-CN"),
        status: value.state === "cancelled" && value.nonCollectionIncidentId ? uncollectedStatus : item.status,
        destination: { ...target, params: { ...target.params, orderId } } };
    });
    const emptyText = batches.total ? "当前页没有交付批次。" : "暂未读到本合同的交付批次。";
    return { ...page, title: "本合同分批交付与签收", emptyText,
      description: "打开具体批次可核对货物、签收结果及当前可办理事项。",
      items: [...(rows.length ? rows : [{ id: "delivery-empty", title: emptyText }]),
        ...page.items.filter(item => item.id === "previous" || item.id === "next"),
        pendingEntry(orderId),
        { id: "delivery-exceptions", title: "查看合同签收与其他异常", destination: { routeId: routes.workspace, params: { id: orderId } } },
        { id: "delivery-order", title: "返回本运输合同", destination: { routeId: orderRoute, params: { id: orderId } } }
      ] };
  }, async fulfillment(request, scope, lifetime) {
    const orderId = Id.parse(request.params.id), { page, raw } = await pageWithSource("fulfillment", orderId, request, scope, lifetime);
    const { pendingDeliveryIds } = PendingDeliveryPresentation.parse(raw);
    if (new Set(pendingDeliveryIds).size !== pendingDeliveryIds.length) throw new ClientError("unavailable");
    const pending = pendingBatches(orderId, pendingDeliveryIds, request.params);
    return { ...page, items: [...(pending.length ? pending : [{ id: "no-pending-batches", title: "当前没有待签或纸签待核批次", detail: "请按下方履约数量核对仍未交付的货物。" }]), deliveryEntry(orderId),
      { id: "delivery-order", title: "返回原运输订单", destination: { routeId: orderRoute, params: { id: orderId } } }, ...page.items] };
  } };
}

// 按最近一次读到的原批次翻页。锚点已签或移除时回到现有列表，不把旧序号套给下一批。
export function pendingBatches(orderId: string, ids: readonly string[], params: Readonly<Record<string, string>>): ClientItem[] {
  const cursor = Id.optional().parse(params.deliveryAfter), index = cursor ? ids.indexOf(cursor) : -1;
  if (!ids.length) return [];
  const changed = cursor && (index < 0 || index + 1 >= ids.length);
  const start = changed ? 0 : index + 1, size = 20;
  const pager = (offset: number, title: string): ClientItem => ({ id: "delivery-page-" + offset, title,
    destination: { routeId: routes.fulfillment, params: { id: orderId, ...(offset ? { deliveryAfter: ids[offset - 1] } : {}) } } });
  return [
    ...(changed ? [{ id: "delivery-list-changed", title: "待签批次已变化，已从当前第一批重新显示。" }] : []),
    ...ids.slice(start, start + size).map((id, offset) => ({ id: "pending-delivery-" + id, title: "待核交付 · " + id.slice(-8),
      detail: "第 " + (start + offset + 1) + " 批，共 " + ids.length + " 批。打开核对授权、放行和实收。",
      destination: { routeId: routes.record, params: { kind: "delivery", id, orderId } } })),
    ...(start ? [pager(Math.max(0, start - size), "上一页待签批次")] : []),
    ...(start + size < ids.length ? [pager(start + size, "下一页待签批次")] : [])
  ];
}
