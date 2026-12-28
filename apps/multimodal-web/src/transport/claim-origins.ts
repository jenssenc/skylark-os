/** 索赔与原异常的获权回链；读取当前原记录，不把当前正文当作索赔时的历史版本，不办理赔付。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientPageData, type ClientPageRequest, type ClientScope, type ClientLifetime } from "@rental-os/platform-client-contracts";
import { createExceptionsClientPort, type EXCEPTIONS_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-exceptions";
import { cargoUnit } from "./delivery-review";
import { incidentClaimProgress } from "./claim-history";

type ExceptionsFactory = typeof createExceptionsClientPort;
const routes = { record: "transport-exception", workspace: "transport-exceptions" } satisfies
  Pick<typeof EXCEPTIONS_CLIENT_ROUTES, "record" | "workspace">;
const orderRoute: typeof import("./index").TRANSPORT_CLIENT_ROUTES.order = "transport-order";
const Id = z.string().uuid(), Revision = z.number().int().positive();
const base = { id: Id, tenantId: z.string(), enterpriseId: Id, orderId: Id, customerUserId: z.string(), projectId: Id.optional(), revision: Revision };
// 原客户端先解码整份记录及同修订的费用。仅提取客户赔付及原货物行，不读取内部追偿。
const Location = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("claim"), value: z.object({ ...base, direction: z.literal("customer_compensation"),
    requestedAmount: z.string(), currency: z.literal("CNY"),
    offer: z.object({ amount: z.string(), currency: z.literal("CNY"), dueAt: z.string().datetime() }).nullable(),
    state: z.enum(["submitted", "offered", "confirmed", "rejected", "withdrawn"]), operatorEnterpriseId: Id,
    counterparty: z.object({ directoryPartyId: Id.nullable() }), closeEvidence: z.string().nullable(),
    cargo: z.array(z.object({ lineId: Id, quantity: z.string(), unit: z.string() })).min(1),
    incidentId: Id, incidentRevision: Revision, incidentOccurredAt: z.string().datetime() }) }),
  z.object({ kind: z.literal("incident"), value: z.object({ ...base, occurredAt: z.string().datetime() }) })
]);
const fees = z.object({ claimId: Id, claimRevision: Revision, status: z.enum(["not_ready", "not_connected", "available"]),
  charges: z.array(z.object({ id: Id, revision: Revision, amount: z.string(), currency: z.literal("CNY"), state: z.string() })) });
const chargeState: Readonly<Record<string, string>> = { draft: "草稿", confirmed: "费用已确认", void: "已作废" };
const original = Symbol("claim-original");
type Original = { id: string; orderId: string; revision: number; state: string };
type Amounts = Pick<Extract<z.infer<typeof Location>, { kind: "claim" }>["value"], "requestedAmount" | "currency" | "offer">;
type ClaimPage = ClientPageData & { [original]?: Original & Amounts & { enterpriseId: string; customerId: string | null } };

// 申请理由、协商证据留在原记录，金额和期限直接取同一修订的客户投影。
export function claimAmountSummary(page: ClaimPage, item: ClientItem): ClientItem[] {
  const source = page[original];
  if (!source) return [];
  const { requestedAmount, currency, offer } = source;
  const detail = item.id === "amount" ? requestedAmount + " " + currency : offer
    ? offer.amount + " " + offer.currency + " · 拟结算期限 " + offer.dueAt : "尚未提出";
  return [{ id: item.id, title: item.title, detail }];
}

// 决定页和详情分别经客户端核权。只有两次读取的是同一修订，才把原申请行带入决定前复看。
export function claimReviewItems(record: ClientPageData & { [original]?: Original }, basis: Original) {
  const source = record[original];
  if (!source || source.id !== basis.id || source.orderId !== basis.orderId) throw new ClientError("unavailable");
  if (source.revision !== basis.revision || source.state !== basis.state) throw new ClientError("unavailable");
  return record.items.filter(item => item.id.startsWith("claim-line-") || item.id === "claim-original-incident");
}

export function withCustomerClaimOrigins(factory: ExceptionsFactory): ExceptionsFactory {
  return (http, navigation) => {
    const port = factory(http, navigation);
    async function read(kind: "claim" | "incident", request: ClientPageRequest, scope: ClientScope, lifetime: ClientLifetime) {
      lifetime.assertCurrent();
      if (scope.principal.audience !== "client") throw new ClientError("denied");
      const id = Id.parse(request.params.id), recordPath = `/my/transport/exceptions/${kind}/${id}`;
      const financePath = kind === "claim" ? `/my/transport/claims/${id}/finance` : undefined;
      let raw: unknown, finance: unknown;
      const seen = new Set<string>();
      const page = await factory({ async request(path, input, life) {
        lifetime.assertCurrent();
        if (life !== lifetime || input.method !== "get" || path !== recordPath && path !== financePath || seen.has(path))
          throw new ClientError("denied");
        seen.add(path);
        const result = await http.request(path, input, life); lifetime.assertCurrent();
        if (path === recordPath) raw = result;
        if (path === financePath) finance = result;
        return result;
      } }, navigation).record(request, scope, lifetime);
      lifetime.assertCurrent();
      const source = Location.parse(raw);
      if (source.kind !== kind || source.value.id !== id || source.value.tenantId !== scope.principal.tenantId
        || request.params.orderId !== undefined && request.params.orderId !== source.value.orderId
        || source.value.customerUserId !== scope.principal.subjectId || financePath && !seen.has(financePath)) throw new ClientError("unavailable");
      const back = page.items.filter(item => item.id === "back" && item.destination?.routeId === routes.workspace);
      if (back.length !== 1 || back[0].destination?.params?.id !== source.value.orderId) throw new ClientError("unavailable");
      if (source.kind !== "claim") return { page, source };
      const claim = source.value, status = fees.parse(finance), customerId = claim.counterparty.directoryPartyId;
      if (claim.operatorEnterpriseId !== claim.enterpriseId || status.claimId !== claim.id || status.claimRevision !== claim.revision
        || (claim.state === "confirmed") !== (status.status !== "not_ready") || status.status !== "available" && status.charges.length
        || new Set(status.charges.map(row => row.id)).size !== status.charges.length
        || new Set(claim.cargo.map(row => row.lineId)).size !== claim.cargo.length) throw new ClientError("unavailable");
      const items = page.items.flatMap<ClientItem>(item => item.id === "amount" ? [item, ...claim.cargo.map(row => ({
        id: "claim-line-" + row.lineId, title: "原申请量 " + row.quantity + cargoUnit(row.unit), detail: "原货物行 " + row.lineId }))]
        : item.id === "finance" ? [item, ...status.charges.map(row => ({ id: "claim-charge-" + row.id,
          title: "赔付费用 " + row.amount + " " + row.currency, status: chargeState[row.state] ?? "状态待核",
          detail: "费用号 " + row.id + " · 修订 " + row.revision + "。实际到账请按付款凭证另行核实。" }))] : [item]);
      if (claim.closeEvidence) items.push({ id: "claim-closed", title: "原处理依据", detail: claim.closeEvidence });
      // 客户账务列出应付运费，赔付是企业应付，不能把账单余额当成赔付进度。
      if (customerId) items.push({ id: "claim-order-finance", title: "另查同合同运费与账单", detail: "赔付费用见本页原索赔记录。",
        destination: { routeId: "finance-business", params: { enterpriseId: claim.enterpriseId, customerId, businessKind: "transport", businessId: claim.orderId,
          claimOriginId: claim.id, claimOriginRevision: String(claim.revision) } } });
      return { page: { ...page, items }, source };
    }
    return { ...port, async record(request, scope, lifetime) {
      const { params } = request, hasClaimOrigin = params.claimOriginId !== undefined || params.claimOriginRevision !== undefined;
      if (hasClaimOrigin && params.kind !== "incident") throw new ClientError("denied");
      if (params.kind === "claim") {
        const { page, source } = await read("claim", request, scope, lifetime);
        if (source.kind !== "claim") throw new ClientError("unavailable");
        const claim = source.value;
        const { id, orderId, revision, state, requestedAmount, currency, offer } = claim;
        return { ...page, [original]: { id, orderId, revision, state, requestedAmount, currency, offer,
          enterpriseId: claim.enterpriseId, customerId: claim.counterparty.directoryPartyId }, items: [...page.items,
          { id: "claim-original-incident", title: "查看所关联异常的当前记录", detail: `原异常号 ${claim.incidentId} · 本索赔引用修订 ${claim.incidentRevision}。`,
            destination: { routeId: routes.record, params: { kind: "incident", id: claim.incidentId, orderId: claim.orderId,
              claimOriginId: claim.id, claimOriginRevision: String(claim.revision) } } },
          { id: "claim-original-order", title: "返回本运输合同", destination: { routeId: orderRoute, params: { id: claim.orderId } } }
        ] };
      }
      if (!hasClaimOrigin) return port.record(request, scope, lifetime);
      const claimId = Id.parse(params.claimOriginId), claimRevision = Revision.parse(Number(params.claimOriginRevision));
      const originRequest = { params: { kind: "claim", id: claimId }, search: "" };
      const before = (await read("claim", originRequest, scope, lifetime)).source;
      if (before.kind !== "claim" || before.value.incidentId !== Id.parse(params.id)) throw new ClientError("unavailable");
      if (before.value.revision !== claimRevision) throw new ClientError("stale");
      const { page, source } = await read("incident", request, scope, lifetime), claim = before.value;
      if (source.kind !== "incident") throw new ClientError("unavailable");
      const incident = source.value;
      // 索赔责任企业是原卖方，异常可由实际运输段企业记录；两者不要求operatorEnterpriseId相同。
      if (incident.id !== claim.incidentId || incident.tenantId !== claim.tenantId || incident.enterpriseId !== claim.enterpriseId
        || incident.orderId !== claim.orderId || incident.customerUserId !== claim.customerUserId || incident.projectId !== claim.projectId
        || incident.revision < claim.incidentRevision || incident.occurredAt !== claim.incidentOccurredAt) throw new ClientError("unavailable");
      // 已结束的原申请可能已有补正后的新申请。只按已核实的同一异常查找，不能用旧申请状态开放新入口。
      const closed = claim.state === "withdrawn" || claim.state === "rejected";
      const progress = closed ? await incidentClaimProgress(http, createExceptionsClientPort, incident, scope, lifetime) : undefined;
      const after = (await read("claim", originRequest, scope, lifetime)).source;
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new ClientError("stale");
      lifetime.assertCurrent();
      const originalItems = page.items.flatMap(row => {
        if (row.id !== "submit-claim") return [row];
        if (!progress || progress.active) return [];
        return progress.active === undefined ? [{ ...row, title: "重新核对本异常的索赔记录" }] : [row];
      });
      const otherClaims = progress?.items.filter(item => item.id !== claim.id) ?? [];
      return { ...page, items: [...originalItems, ...otherClaims,
        { id: "claim-origin-version", title: "本索赔的异常引用", detail: `索赔引用修订 ${claim.incidentRevision}；当前异常修订 ${incident.revision}。当前记录不替代索赔时的历史正文。` },
        { id: "claim-origin-return", title: "返回本次索赔与费用状态", detail: "原申请 " + claim.requestedAmount + " 元 · 索赔号 " + claim.id + " · 修订 " + claim.revision,
          destination: { routeId: routes.record, params: { kind: "claim", id: claim.id, orderId: claim.orderId } } }
      ] };
    } };
  };
}

// 运费与赔付分属两份客户投影。只有从索赔打开账务时才核对来处，不能从退款或账单反推赔付金额。
export async function contractClaimLinks(http: Parameters<ExceptionsFactory>[0], request: ClientPageRequest,
  source: { enterpriseId: string; customerId: string; business: { id: string; kind: string } }, scope: ClientScope, life: ClientLifetime): Promise<ClientItem[]> {
  if (source.business.kind !== "transport" || scope.principal.audience !== "client") return [];
  const orderId = source.business.id;
  const list: ClientItem = { id: "source-claims", title: "查本合同客户赔付与费用", detail: "运输索赔另行核定，请在原索赔中核对费用与核销进度。",
    destination: { routeId: routes.workspace, params: { id: orderId, kind: "claim" } } };
  const { claimOriginId, claimOriginRevision } = request.params;
  if (claimOriginId === undefined && claimOriginRevision === undefined) return [list];
  const id = Id.safeParse(claimOriginId).data, revision = Revision.safeParse(Number(claimOriginRevision)).data;
  if (id && revision && String(revision) === claimOriginRevision) {
    const params = { kind: "claim", id, orderId };
    try {
      const record: ClaimPage = await withCustomerClaimOrigins(createExceptionsClientPort)(http).record({ params, search: "" }, scope, life);
      life.assertCurrent();
      const origin = record[original];
      if (origin?.enterpriseId === source.enterpriseId && origin.customerId === source.customerId && origin.orderId === orderId
        && origin.id === id && origin.revision >= revision) {
        const current = origin.revision;
        return [{ id: "source-claim", title: "返回原索赔与赔付费用",
          detail: "索赔号 " + id + (current === revision ? " · 修订 " + current : " · 已从修订 " + revision + " 更新至 " + current + "，请重新核对。"),
          destination: { routeId: routes.record, params } }, list];
      }
    } catch (error) {
      life.assertCurrent();
      if (error instanceof ClientError && error.code === "stale" || error instanceof Error && error.name === "AbortError") throw error;
    }
  }
  return [{ ...list, detail: "暂时无法核对原索赔。可从本合同重新查询，运费收付不代表赔付结果。" }];
}
