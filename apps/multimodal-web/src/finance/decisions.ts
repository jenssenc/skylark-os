/** 官网仅按本次正式客户读口已核实的对象收窄办理入口。账单和申请的版本、授权及执行仍由原服务核定。 */
import { z } from "zod";
import { ClientError, type ClientPageData, type ClientPageRequest, type ClientRoute } from "@rental-os/platform-client-contracts";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { createSettlementsClientPort } from "@rental-os/multimodal-core/client-settlements";

const Id = z.string().uuid(), revision = z.number().int().positive();
const parties = z.object({ enterpriseId: Id, customerId: Id });
const statement = parties.extend({ id: Id, revision, state: z.string(), customerConfirmation: z.object({ at: z.string() }).nullable() });
const invoice = parties.extend({ request: z.object({ id: Id, revision, state: z.string(),
  lines: z.array(z.object({ chargeId: Id, originalAllocationId: Id.nullable().default(null) })).min(1) }) });
const refund = parties.extend({ id: Id, state: z.string(), revision });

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

export function refundPage(load: ClientRoute["load"], detail: boolean): ClientRoute["load"] {
  return async (request, scope, life) => {
    const page = await load(request, scope, life);
    life.assertCurrent();
    if (!detail) return narrow(page, request.params.mode === "submit" && page.actionBasis ? ["submit-refund-application"] : []);
    const value = refund.safeParse(basis(page)).data;
    return narrow(page, value && same(value, request) && value.id === request.params.id && ["submitted", "returned"].includes(value.state)
      ? ["withdraw-refund-application"] : []);
  };
}
