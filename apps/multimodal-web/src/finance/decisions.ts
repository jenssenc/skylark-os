/** 官网仅按本次正式客户读口已核实的对象收窄办理入口。账单和申请的版本、授权及执行仍由原服务核定。 */
import { z } from "zod";
import { ClientError, type ClientPageData, type ClientPageRequest, type ClientRoute } from "@rental-os/platform-client-contracts";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { createSettlementsClientPort } from "@rental-os/multimodal-core/client-settlements";
import { contractClaimLinks } from "../transport/claim-origins";
import { createRefundApplicationsClientPort, REFUND_APPLICATION_CLIENT_ROUTE, REFUND_APPLICATION_DETAIL_ROUTE } from "@rental-os/multimodal-core/client-refund-applications";

const Id = z.string().uuid(), revision = z.number().int().positive();
const parties = z.object({ enterpriseId: Id, customerId: Id });
const statement = parties.extend({ id: Id, revision, state: z.string(), customerConfirmation: z.object({ at: z.string() }).nullable() });
const invoice = parties.extend({ request: z.object({ id: Id, revision, state: z.string(),
  lines: z.array(z.object({ chargeId: Id, originalAllocationId: Id.nullable().default(null) })).min(1) }) });
const refundSource = parties.extend({ refundId: Id, movementId: Id });
const refund = refundSource.extend({ id: Id, state: z.string(), revision, refundRevision: revision });
const draft = refundSource.extend({ expectedRevision: revision, movementRevision: revision });
const history = z.object({ rows: z.array(refund), total: z.number().int().nonnegative() });

function narrow(page: ClientPageData, allowed: string[]): ClientPageData {
  return { ...page, availableActionIds: allowed.filter(id => page.availableActionIds?.includes(id) !== false) };
}
function same(value: z.infer<typeof parties>, request: ClientPageRequest) {
  return value.enterpriseId === request.params.enterpriseId && value.customerId === request.params.customerId;
}
function basis(page: ClientPageData): unknown {
  try { return JSON.parse(page.actionBasis ?? "null"); } catch { return null; }
}

// 原账单的 actionBasis 只有范围、编号和修订。沿同一次读取取状态，不能从客户可见的翻译文字判定。
export function statementPage(http: OrdersClientRequest): ClientRoute["load"] {
  return async (request, scope, life) => {
    let source: unknown;
    const page = await createSettlementsClientPort({ async request(path, input, active) {
      const value = await http.request(path, input, active);
      active.assertCurrent();
      source = value;
      return value;
    } }).statement(request, scope, life);
    life.assertCurrent();
    const row = statement.parse(source), displayed = parties.extend({ recordId: Id, revision }).parse(basis(page));
    if (!same(row, request) || !same(displayed, request) || row.id !== request.params.id || row.id !== displayed.recordId || row.revision !== displayed.revision)
      throw new ClientError("unavailable");
    const pending = row.state === "pending";
    const actions = pending ? [...(row.customerConfirmation ? [] : ["confirm-statement"]), "dispute-statement"] : [];
    return narrow({ ...page, items: page.items.map(item => item.id === "state" && pending
      ? { ...item, detail: row.customerConfirmation ? "本方已确认，待对方确认" : "待本方确认" } : item) }, actions);
  };
}

export function selectedInvoiceLine(page: ClientPageData, request: ClientPageRequest) {
  const value = invoice.safeParse(basis(page)).data;
  const index = request.params.line;
  if (!value || !same(value, request) || value.request.id !== request.params.id || !["draft", "returned"].includes(value.request.state)
    || index === undefined || !/^(0|[1-9]\d*)$/u.test(index)) return;
  const line = value.request.lines[Number(index)];
  if (!line) return;
  const items = page.items.filter(item => item.id === line.chargeId + ":" + (line.originalAllocationId ?? "blue")
    && item.destination?.params?.id === value.request.id && item.destination.params.line === index
    && item.destination.params.enterpriseId === value.enterpriseId && item.destination.params.customerId === value.customerId
    && ["finance-invoice-request", "multimodal.finance-invoice-request"].includes(item.destination.routeId));
  return items.length === 1 ? items[0] : undefined;
}

export function invoicePage(load: ClientRoute["load"]): ClientRoute["load"] {
  return async (request, scope, life) => {
    const page = await load(request, scope, life);
    life.assertCurrent();
    const value = invoice.safeParse(basis(page)).data;
    if (!value || !same(value, request) || value.request.id !== request.params.id) return narrow(page, []);
    const actions: string[] = [];
    if (selectedInvoiceLine(page, request)) actions.push("revise-invoice-request");
    if (value.request.state === "draft") actions.push("submit-invoice-request");
    if (["draft", "returned", "submitted", "approved"].includes(value.request.state)) actions.push("withdraw-invoice-request");
    return narrow(page, actions);
  };
}

// 账务页的退款行只展示资金状态。用同次获权的退款号回到原申请，不能把一笔款项下的其他退款当成本次申请。
export function businessWithRefunds(http: OrdersClientRequest): ClientRoute["load"] {
  return async (request, scope, life) => {
    let raw: unknown;
    const page = await createSettlementsClientPort({ async request(path, input, active) {
      raw = await http.request(path, input, active);
      active.assertCurrent(); return raw;
    } }).business(request, scope, life);
    life.assertCurrent();
    const source = parties.extend({ business: z.object({ id: Id, kind: z.enum(["transport", "service"]) }),
      movements: z.array(z.object({ id: Id })), refunds: z.array(z.object({ id: Id, movementId: Id, resultAt: z.string().datetime().nullable() })) }).parse(raw);
    const originals = new Map(source.refunds.map(row => ["refund-" + row.id, row]));
    if (!same(source, request) || source.business.kind !== request.params.businessKind || source.business.id !== request.params.businessId
      || originals.size !== source.refunds.length) throw new ClientError("unavailable");
    const items = page.items.map(item => {
      const row = originals.get(item.id);
      if (!row) return item;
      return { ...item, title: "原退款与申请记录", detail: [item.detail, "原款项 " + row.movementId, row.resultAt && "结果时间 " + row.resultAt].filter(Boolean).join(" · "),
        destination: { routeId: REFUND_APPLICATION_CLIENT_ROUTE, params: { ...parties.parse(source), refundId: row.id } } };
    });
    // 收款账户和开票入口始终可能存在。没有原收款时，空列表提示本身不会显示。
    const hint = !source.movements.length && !source.refunds.length
      ? "当前未查到本合同可见的收款或退款记录。若已转账，请向收款企业核实到账。已提交凭证的，请按原操作号查询，勿重复提交。"
      : !source.refunds.length ? "当前未查到本合同的退款记录。可打开原收款，核对可申请的退款及依据。" : undefined;
    const claims = await contractClaimLinks(http, request, source, scope, life);
    life.assertCurrent();
    return { ...page, description: [page.description, hint].filter(Boolean).join(" "), items: [...claims, ...items,
      { id: "source-contract", title: "核对原合同与付款约定", detail: "合同号 " + source.business.id,
        destination: { routeId: "transport-order", params: { id: source.business.id } } }] };
  };
}

// 首次申请从原收据、账务或余款页进入时没有 mode。以同次原端口返回的草稿和该版申请为准。
export function refundDraftPage(http: OrdersClientRequest): ClientRoute["load"] {
  return async (request, scope, life) => {
    const params = parties.extend({ refundId: Id }).parse(request.params);
    const offset = Number(request.params.offset ?? 0);
    if (request.params.mode === "submit" && offset !== 0) throw new ClientError("unavailable");
    let list: z.infer<typeof history> | undefined;
    const port = createRefundApplicationsClientPort({ async request(path, input, active) {
      const raw = await http.request(path, input, active);
      active.assertCurrent();
      if (input.query?.refundId === params.refundId) list = history.parse(raw);
      return raw;
    } });
    const page = await port.load(request, scope, life).catch(error => {
      life.assertCurrent();
      // 原财务可能已转入办理。这时草稿读口会拒绝，保留已获权的申请查询入口，不猜当前资金状态。
      if (!list || error?.response?.status !== 409 || error.response.data?.code !== "state_conflict") throw error;
      return { title: "当前不能提交退款申请", emptyText: "请重新核对原款项。", availableActionIds: [], items: [
        { id: "unavailable", title: "原草稿已无法用于申请", detail: "请回到合同账务核实原退款及到账结果。" },
        ...(list.total ? [{ id: "history", title: "查询原申请", destination: { routeId: REFUND_APPLICATION_CLIENT_ROUTE, params } }] : []),
        { id: "finance", title: "返回账务中心", destination: { routeId: "customer-finance" } }
      ] } satisfies ClientPageData;
    });
    life.assertCurrent();
    if (!list || list.rows.length !== Math.min(20, Math.max(0, list.total - offset)) || new Set(list.rows.map(row => row.id)).size !== list.rows.length
      || list.rows.some(row => !same(row, request) || row.refundId !== params.refundId)) throw new ClientError("unavailable");
    const value = draft.safeParse(basis(page)).data;
    if (!value) return narrow(page, []);
    if (!same(value, request) || value.refundId !== params.refundId || offset || list.rows.some(row => row.refundRevision > value.expectedRevision))
      throw new ClientError("unavailable");
    const existing = list.rows.filter(row => row.refundRevision === value.expectedRevision);
    if (existing.length > 1 || existing.length && existing[0].movementId !== value.movementId) throw new ClientError("unavailable");
    if (existing.length) return narrow({ ...page, title: "该版退款已有申请", description: "请核对原申请及企业处理说明。退回或撤回后，须等原草稿修订再申请。",
      actionBasis: undefined, items: [{ id: "existing", title: "核对该版原申请", destination: { routeId: REFUND_APPLICATION_DETAIL_ROUTE,
        params: { ...parties.parse(value), id: existing[0].id } } }, ...page.items] }, []);
    return narrow({ ...page, items: [...page.items, { id: "original-refund", title: "原退款 " + value.refundId,
      detail: "原款项 " + value.movementId + " · 第 " + value.movementRevision + " 版" }] }, ["submit-refund-application"]);
  };
}

export function refundDetailPage(load: ClientRoute["load"]): ClientRoute["load"] {
  return async (request, scope, life) => {
    const page = await load(request, scope, life);
    life.assertCurrent();
    const value = refund.safeParse(basis(page)).data;
    return narrow(page, value && same(value, request) && value.id === request.params.id && ["submitted", "returned"].includes(value.state)
      ? ["withdraw-refund-application"] : []);
  };
}
