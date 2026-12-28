/** 客户索赔提交后的原号回查与方案续办；不裁定责任、不把金额方案当作实际赔付。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientLifetime, type ClientOperationReference, type ClientPageRequest,
  type ClientRoute, type ClientScope } from "@rental-os/platform-client-contracts";
import type { createExceptionsClientPort, EXCEPTIONS_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-exceptions";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { claimReviewItems } from "./claim-origins";

export type ClaimClientFactory = typeof createExceptionsClientPort;
export const claimRoutes = { record: "transport-exception", workspace: "transport-exceptions", claimSubmit: "transport-claim-submit",
  claimDecide: "transport-claim-decide", claimWithdraw: "transport-claim-withdraw" } satisfies
  Pick<typeof EXCEPTIONS_CLIENT_ROUTES, "record" | "workspace" | "claimSubmit" | "claimDecide" | "claimWithdraw">;
export const claimSubmitAction = "submit-transport-claim";
const routes = claimRoutes, Id = z.string().uuid(), Revision = z.number().int().positive();
const orderRoute: typeof import("./index").TRANSPORT_CLIENT_ROUTES.order = "transport-order";
const local = (route: string) => route.startsWith("multimodal.") ? route.slice("multimodal.".length) : route;
const ReceiptLocation = z.object({ status: z.literal("recorded"), receipt: z.object({ operationId: Id, tenantId: z.string(), enterpriseId: Id,
  actorEnterpriseId: z.null(), orderId: Id, requesterUserId: z.string(), incidentId: Id, action: z.literal("submit_claim"),
  records: z.tuple([z.object({ kind: z.literal("claim"), id: Id, revision: z.literal(1), state: z.literal("submitted") })]) }) });
const ClaimLocation = z.object({ kind: z.literal("claim"), value: z.object({ id: Id, tenantId: z.string(), enterpriseId: Id,
  operatorEnterpriseId: Id, orderId: Id, customerUserId: z.string(), createdBy: z.string(), requesterEnterpriseId: z.null(),
  revision: Revision, state: z.enum(["submitted", "offered", "confirmed", "rejected", "withdrawn"]), direction: z.literal("customer_compensation"), incidentId: Id }) });
const FormSource = z.object({ id: Id, orderId: Id, kind: z.literal("claim"), revision: Revision, state: z.enum(["submitted", "offered"]) });

const claimRow = ClaimLocation.extend({ value: ClaimLocation.shape.value.extend({ requesterEnterpriseId: Id.nullable(),
  incidentRevision: Revision, incidentOccurredAt: z.string().datetime(), projectId: Id.optional() }) });
const claimList = z.object({ rows: z.array(claimRow), total: z.number().int().nonnegative() });
const states = { submitted: "待企业核定", offered: "赔付方案待确认", confirmed: "方案已确认", rejected: "已拒绝", withdrawn: "已撤回" };

// 本人准备口不含企业申请页的 existing。按原合同的客户索赔分页核对，不能把首页无匹配当成可以重提。
export async function incidentClaims(http: OrdersClientRequest, factory: ClaimClientFactory, incident: {
  id: string; orderId: string; enterpriseId: string; projectId?: string; revision: number; occurredAt: string;
}, scope: ClientScope, life: ClientLifetime) {
  const { orderId } = incident, seen = new Set<string>(), history: ClientItem[] = [];
  let total: number | undefined;
  do {
    let raw: unknown;
    const offset = seen.size;
    const page = await factory({ async request(path, input, live) {
      life.assertCurrent();
      if (live !== life || input.method !== "get" || path !== "/my/transport/exceptions" || input.query?.orderId !== orderId
        || input.query.kind !== "claim" || input.query.offset !== offset) throw new ClientError("denied");
      raw = await http.request(path, input, live);
      life.assertCurrent();
      return raw;
    } }).workspace({ params: { id: orderId, kind: "claim", offset: String(offset) }, search: "" }, scope, life);
    life.assertCurrent();
    const data = claimList.parse(raw);
    total ??= data.total;
    if (data.total !== total || offset + data.rows.length > total || !data.rows.length && offset < total) throw new ClientError("unavailable");
    for (const { value } of data.rows) {
      if (seen.has(value.id) || value.orderId !== orderId || value.enterpriseId !== incident.enterpriseId || value.projectId !== incident.projectId
        || value.operatorEnterpriseId !== incident.enterpriseId || value.customerUserId !== scope.principal.subjectId
        || value.tenantId !== scope.principal.tenantId) throw new ClientError("unavailable");
      seen.add(value.id);
      if (value.incidentId !== incident.id) continue;
      const item = page.items.find(row => row.id === value.id);
      if (value.incidentRevision > incident.revision || value.incidentOccurredAt !== incident.occurredAt
        || item?.destination?.routeId !== routes.record || item.destination.params?.kind !== "claim" || item.destination.params.id !== value.id)
        throw new ClientError("unavailable");
      const entry = { ...item, title: "查看原索赔与赔付费用", status: states[value.state], detail: "索赔号 " + value.id + " · 修订 " + value.revision,
        destination: { ...item.destination, params: { ...item.destination.params, orderId } } };
      if (value.state !== "withdrawn" && value.state !== "rejected") return { active: true, items: [entry, ...history] };
      history.push(entry);
    }
    if (seen.size < total && page.items.find(row => row.id === "next")?.destination?.params?.offset !== String(seen.size))
      throw new ClientError("unavailable");
  } while (seen.size < total);
  return { active: false, items: history };
}

export async function readSavedClaimResult(http: OrdersClientRequest, factory: ClaimClientFactory,
  request: ClientPageRequest, reference: ClientOperationReference, scope: ClientScope, lifetime: ClientLifetime) {
  lifetime.assertCurrent();
  if (scope.principal.audience !== "client" || reference.coreId !== "multimodal" || local(reference.routeId) !== routes.claimSubmit
    || reference.actionId !== claimSubmitAction) throw new ClientError("denied");
  const incidentId = Id.parse(request.params.id), operationId = Id.parse(reference.operationKey);
  if (reference.targetId !== incidentId) throw new ClientError("denied");
  async function original<T>(expectedPath: string, read: (port: ReturnType<ClaimClientFactory>) => Promise<T>, financePath?: string) {
    let raw: unknown;
    const pending = new Set([expectedPath, ...(financePath ? [financePath] : [])]);
    const value = await read(factory({ async request(path, input, life) {
      lifetime.assertCurrent();
      if (life !== lifetime || input.method !== "get" || !pending.delete(path)) throw new ClientError("denied");
      const result = await http.request(path, input, life); lifetime.assertCurrent();
      if (path === expectedPath) raw = result;
      return result;
    } }));
    lifetime.assertCurrent();
    if (pending.size) throw new ClientError("unavailable");
    return { value, raw };
  }
  const lookup = await original(`/my/transport/exception-operations/${operationId}`,
    port => port.readReceipt({ ...reference, routeId: routes.claimSubmit }, scope, lifetime));
  if (lookup.value.status === "unknown") return { status: "unknown" } as const;
  if (lookup.value.status !== "recorded") throw new ClientError("unavailable");
  const { receipt } = ReceiptLocation.parse(lookup.raw), saved = receipt.records[0];
  if (receipt.operationId !== operationId || receipt.incidentId !== incidentId || receipt.tenantId !== scope.principal.tenantId
    || receipt.requesterUserId !== scope.principal.subjectId) throw new ClientError("unavailable");
  const params = { id: saved.id, kind: "claim" }, current = await original(`/my/transport/exceptions/claim/${saved.id}`,
    port => port.record({ params, search: "" }, scope, lifetime), `/my/transport/claims/${saved.id}/finance`);
  const { value } = ClaimLocation.parse(current.raw);
  if (value.id !== saved.id || value.incidentId !== incidentId || value.orderId !== receipt.orderId || value.tenantId !== receipt.tenantId
    || value.enterpriseId !== receipt.enterpriseId || value.operatorEnterpriseId !== receipt.enterpriseId
    || value.customerUserId !== scope.principal.subjectId || value.createdBy !== scope.principal.subjectId
    || value.revision < saved.revision || value.revision === saved.revision && value.state !== saved.state) throw new ClientError("unavailable");
  lifetime.assertCurrent();
  return { status: "recorded", destination: { routeId: routes.record, params } } as const;
}

export function withCustomerClaimContinuation(factory: ClaimClientFactory): ClaimClientFactory {
  return (http, navigation) => {
    const port = factory(http, navigation);
    const form = (kind: "claimDecide" | "claimWithdraw"): ClientRoute["load"] => async (request, scope, lifetime) => {
      lifetime.assertCurrent();
      if (scope.principal.audience !== "client") throw new ClientError("denied");
      const id = Id.parse(request.params.id), record = await port.record({ params: { id, kind: "claim" }, search: "" }, scope, lifetime);
      lifetime.assertCurrent();
      const returns = record.items.filter(item => item.id === "back" && item.destination?.routeId === routes.workspace);
      if (returns.length !== 1) throw new ClientError("unavailable");
      const orderId = Id.parse(returns[0].destination?.params?.id), links: ClientItem[] = [
        { id: "claim-current-record", title: "查看本次索赔与赔付费用状态", destination: { routeId: routes.record, params: { id, kind: "claim", orderId } } },
        { id: "claim-current-order", title: "返回本运输合同", destination: { routeId: orderRoute, params: { id: orderId } } }
      ];
      if (!record.items.some(item => item.destination?.routeId === routes[kind] && item.destination.params?.id === id)) {
        return { ...record, description: "当前索赔已不适用此办理入口。请查看原索赔记录；方案确认不代表实际赔付，结果不明时只查询原操作。",
          actionBasis: undefined, availableActionIds: [], items: [...record.items, links[0]] };
      }
      const page = await port[kind](request, scope, lifetime);
      lifetime.assertCurrent();
      let raw: unknown;
      try { raw = JSON.parse(page.actionBasis ?? "null"); } catch { throw new ClientError("unavailable"); }
      const basis = FormSource.safeParse(raw);
      if (!basis.success || basis.data.id !== id || basis.data.orderId !== orderId
        || kind === "claimDecide" && basis.data.state !== "offered") throw new ClientError("unavailable");
      return { ...page, items: [...page.items, ...claimReviewItems(record, basis.data), ...links] };
    };
    return { ...port, claimDecide: form("claimDecide"), claimWithdraw: form("claimWithdraw") };
  };
}
