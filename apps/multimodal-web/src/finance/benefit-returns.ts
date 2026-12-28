/** 原客户页面展示获权合同的历史优惠及取消返还，不提供资金或权益写动作。 */
import { z } from "zod";
import { ClientError, type ClientContribution, type ClientItem, type ClientRoute } from "@rental-os/platform-client-contracts";
import { createCustomerBenefitReturnClientPort, CUSTOMER_BENEFIT_RETURN_ROUTE } from "@rental-os/multimodal-core/client-benefit-returns";
import type { FinanceClientRequest } from "@rental-os/multimodal-core/client-settlements";
import { financeRoute, financeText } from "./shared";

const id = z.string().uuid();
const origin = z.object({ enterpriseId: id, customerId: id, reservationId: id,
  reservation: z.object({ quoteId: id, orderId: id.nullable(), orderKind: z.enum(["transport", "service"]).nullable(),
    state: z.enum(["reserved", "consumed", "released"]), sourceUpdatedAt: z.string().datetime() }),
  rows: z.array(z.object({ id, lines: z.array(z.object({ lineId: z.string() })) })) });

// 原返还按费用行保存。名称可以相同，不能用名称配对，也不能把退费基数当成退款到账金额。
export function benefitReturnPage(http: FinanceClientRequest): ClientRoute["load"] {
  return async (request, scope, life) => {
    let raw: unknown;
    const page = await createCustomerBenefitReturnClientPort({ async request(path, input, active) {
      raw = await http.request(path, input, active);
      active.assertCurrent(); return raw;
    } }).benefitReturns(request, scope, life);
    life.assertCurrent();
    const { reservationId, enterpriseId, customerId, rows, reservation } = origin.parse(raw);
    const { orderId, orderKind, quoteId, state } = reservation;
    if (reservationId !== request.params.reservationId || enterpriseId !== request.params.enterpriseId || customerId !== request.params.customerId
      || new Set(rows.map(row => row.id)).size !== rows.length || Boolean(orderId) !== Boolean(orderKind)
      || (state === "consumed") !== Boolean(orderId) || rows.length && !orderId) throw new ClientError("unavailable");
    const labels = new Map<string, string>();
    for (const row of rows) row.lines.forEach((line, index) => labels.set(row.id + ":line:" + index, line.lineId));
    const items = page.items.map(item => {
      const lineId = labels.get(item.id);
      return lineId ? { ...item, title: item.title + " · 原费用行 " + lineId } : item;
    });
    const links: ClientItem[] = [{ id: "source-quote", title: "核对原报价和逐行抵扣", detail: "报价号 " + quoteId,
      destination: { routeId: "transport-quote", params: { id: quoteId } } }];
    if (orderId && orderKind) links.push({ id: "source-contract", title: "查看原合同", detail: "合同号 " + orderId,
      destination: { routeId: "transport-order", params: { id: orderId } } },
      { id: "source-refunds", title: "核对原收款、退款申请与实际结果", destination: { routeId: "finance-business",
        params: { enterpriseId, customerId, businessKind: orderKind, businessId: orderId } } });
    return { ...page, items: [{ id: "source-reservation", title: "原占用 " + reservationId,
      status: { consumed: "成交已核销", released: "占用已释放", reserved: "报价占用中" }[state], detail: "状态更新 " + reservation.sourceUpdatedAt },
      ...items, ...links] };
  };
}

export function benefitReturnClientRoutes(load: ClientRoute["load"]): ClientContribution["routes"] {
  return [financeRoute(CUSTOMER_BENEFIT_RETURN_ROUTE, financeText("原优惠与取消返还", "Original benefits and cancellation returns"), load)];
}
