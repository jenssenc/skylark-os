/** 选券入口只携带报价、客户、版本与券号。每次改选都由原客户接口重新判断；议价只带回经核对的诉求。 */
import { z } from "zod";
import { ClientError, type ClientDestination, type ClientItem, type ClientPageRequest, type ClientScope, type ClientLifetime } from "@rental-os/platform-client-contracts";
import { BENEFITS_CLIENT_ROUTE, createCustomerQuoteBenefitClient, type CustomerQuoteBenefitPage } from "@rental-os/multimodal-core/client-benefits";
import { customerBenefitReturnDestination } from "@rental-os/multimodal-core/client-benefit-returns";
import { QUOTE_NEGOTIATION_ROUTE } from "@rental-os/multimodal-core/client-quote-negotiation";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { route, text } from "../transport";

export const quoteBenefitsId = "transport-quote-benefits";
const id = z.string().uuid();
const revision = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().positive().safe());
const pageOffset = z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number).pipe(z.number().int().max(1000000));
const scopeIds = z.object({ enterpriseId: id, customerId: id });
const couponIds = z.array(id).min(1).max(20);
type Coupon = CustomerQuoteBenefitPage["selected"][number];
type Amounts = NonNullable<CustomerQuoteBenefitPage["preview"]>;
type Location = Pick<CustomerQuoteBenefitPage, "enterpriseId" | "customerId" | "version" | "revision" | "shareRevision" | "shareId"> & { id: string };

export function couponFromWallet({ params }: ClientPageRequest) {
  if (params.couponId === undefined) return;
  if (params.demandId !== undefined || params.demandRevision !== undefined) throw new ClientError("unavailable");
  return { ...scopeIds.parse(params), couponId: id.parse(params.couponId) };
}
export function quoteBenefitDestination(quote: Location, selected: string[] = [], offset = 0): ClientDestination {
  return { routeId: quoteBenefitsId, params: { id: quote.id, ...scopeIds.parse(quote), version: String(quote.version),
    revision: String(quote.revision), shareId: quote.shareId, shareRevision: String(quote.shareRevision),
    ...(selected.length ? { coupons: selected.join(",") } : {}), ...(offset ? { offset: String(offset) } : {}) } };
}
export async function readQuoteBenefits(http: OrdersClientRequest, { params }: ClientPageRequest, scope: ClientScope, life: ClientLifetime) {
  life.assertCurrent();
  const shareId = id.parse(params.shareId);
  const selected = params.coupons === undefined ? [] : couponIds.parse(params.coupons.split(","));
  const result = await createCustomerQuoteBenefitClient(http)({ ...scopeIds.parse(params), quoteId: id.parse(params.id) }, {
    expectedVersion: revision.parse(params.version), expectedRevision: revision.parse(params.revision),
    expectedShareRevision: revision.parse(params.shareRevision), couponIds: selected, offset: pageOffset.parse(params.offset ?? "0")
  }, scope, life);
  life.assertCurrent();
  if (shareId !== result.shareId) throw new ClientError("unavailable");
  return result;
}

export function quoteBenefitChanged(error: unknown) {
  const response = (error as { response?: { status?: number; data?: { code?: string } } } | null)?.response;
  return response?.status === 409 && response.data?.code === "revision_conflict";
}

function condition(coupon: Coupon) {
  const discount = coupon.discount.kind === "fixed" ? "减 " + coupon.discount.amount + " 元"
    : "优惠比例 " + coupon.discount.rate + "，最高减 " + coupon.discount.maximumAmount + " 元";
  const cancellation = coupon.cancellationReturn === "full_unconsumed" ? "符合整笔未消费条件时可返券"
    : coupon.cancellationReturn === "never" ? "取消不返券" : "未约定返券";
  return [discount, "适用费用满 " + coupon.minimumEligibleGross + " 元", coupon.stacking === "exclusive" ? "不可叠加" : "可按规则叠加",
    cancellation, "有效期 " + coupon.validFrom + " 至 " + coupon.validUntil, "券号 " + coupon.id].join(" · ");
}
const label = (coupon: Coupon) => coupon.name + " · 规则第 " + coupon.ruleVersion + " 版";
function breakdown(prefix: string, amounts: Amounts): ClientItem[] {
  const { original, discountGross, discounted } = amounts;
  return [{ id: prefix + "-total", title: "折后含税 " + discounted.gross + " 元",
    detail: "原含税 " + original.gross + " 元，抵扣 " + discountGross + " 元。折后未税 " + discounted.net + " 元，税额 " + discounted.tax + " 元。" },
    ...amounts.lines.map((line, index) => {
      const parts = amounts.allocations.filter(row => row.lineId === line.lineId).map(row => {
        const coupon = amounts.coupons.find(c => c.id === row.couponId);
        if (!coupon) throw new ClientError("unavailable");
        return label(coupon) + "（尾号 " + row.couponId.slice(-6) + "）抵扣 " + row.gross + " 元";
      });
      return { id: prefix + "-line-" + index, title: line.title + " · " + line.lineId,
        detail: ["原含税 " + line.original.gross + " 元", ...parts, "共减 " + line.discountGross + " 元，折后含税 " + line.discounted.gross + " 元"].join(" · ") };
    })];
}

export function quoteBenefitRoute(http: OrdersClientRequest) {
  return route(quoteBenefitsId, text("报价用券", "Quote coupons"), async (request, scope, life) => {
    let data: CustomerQuoteBenefitPage;
    try { data = await readQuoteBenefits(http, request, scope, life); }
    catch (error) {
      life.assertCurrent();
      if (!quoteBenefitChanged(error)) throw error;
      return { title: "请重新核对报价", items: [
        { id: "stopped", title: "报价、份额或优惠券已变化", detail: "请重新查看正式报价，核对当前有效版本后再选择优惠券。" },
        { id: "original", title: "重读原报价", destination: { routeId: "transport-quote", params: { id: id.parse(request.params.id) } } }
      ], emptyText: "请从原报价重新核对。" };
    }
    const location = { ...data, id: data.quoteId }, { reservation, selected, preview, unavailable, offset, limit } = data;
    const current = selected.map(row => row.id), go = (ids: string[], start = offset) => quoteBenefitDestination(location, ids, start);
    const owner = scopeIds.parse(data), original = { routeId: "transport-quote", params: { id: data.quoteId } };
    const items: ClientItem[] = [
      { id: "published", title: data.seller + " · 第 " + data.version + " 版", detail: "客户 " + data.buyer + " · 份额 " + data.shareId
        + " · 正式报价含税 " + data.publishedTotals.gross + " 元 · 有效至 " + data.validUntil },
      { id: "original", title: unavailable ? "查看原报价" : "返回正式报价核对与确认", destination: original },
      { id: "wallet", title: "我的优惠与积分", destination: { routeId: BENEFITS_CLIENT_ROUTE, params: owner } }
    ];
    if (reservation) {
      const state = { reserved: "报价占用中", consumed: "成交已核销", released: "占用已释放" }[reservation.state];
      items.push({ id: "held", title: state, detail: "占用号 " + reservation.id + " · 占用截止 " + reservation.validUntil + " · 状态更新 " + reservation.updatedAt },
        ...reservation.amounts.coupons.map(row => ({ id: "held-coupon-" + row.id, title: label(row), detail: condition(row),
          destination: { routeId: BENEFITS_CLIENT_ROUTE, params: { ...owner, couponId: row.id } } })), ...breakdown("held", reservation.amounts));
      if (reservation.orderId) items.push({ id: "held-order", title: "查看核销对应的原合同", destination: { routeId: "transport-order", params: { id: reservation.orderId } } },
        { id: "held-returns", title: "查看原合同减量、取消与返券记录", destination: customerBenefitReturnDestination({ ...owner, reservationId: reservation.id }) });
    } else items.push({ id: "held", title: "本版报价未占用优惠券", detail: unavailable ? undefined : "如需用券，请先试算并向销售提出议价诉求。" });
    if (unavailable) items.push({ id: "stopped", title: "当前不能试算", detail: unavailable });
    else {
      if (data.selectionIssue) items.push({ id: "trial-issue", title: "所选组合暂不可用", detail: data.selectionIssue });
      if (preview) items.push(...breakdown("trial", preview), { id: "trial-negotiate", title: "带入议价诉求，请销售重报",
        detail: "核对诉求后再提交。新报价须由企业重新审核、占券并发布。", destination: { ...go(current, 0), routeId: QUOTE_NEGOTIATION_ROUTE } });
      for (const row of selected) items.push({ id: "selected-" + row.id, title: label(row), detail: condition(row),
        destination: go(current.filter(value => value !== row.id)) });
      if (current.length) items.push({ id: "selected-clear", title: "清空试算选择", destination: go([]) });
      const status = { available: "可用", reserved: "占用中", consumed: "已核销", expired: "已过期", revoked: "已撤回" };
      for (const row of data.rows) if (!current.includes(row.id)) items.push({ id: "option-" + row.id,
        title: label(row), status: row.issue && row.state === "available" ? "不适用" : status[row.state],
        detail: [row.issue, condition(row)].filter(Boolean).join(" · "), ...(!row.issue && row.state === "available" && current.length < 20 && { destination: go([...current, row.id]) }) });
      if (!data.total) items.push({ id: "option-empty", title: "当前客户在本企业暂无券", detail: "可在我的优惠与积分查看领取或兑换条件。" });
      if (offset) items.push({ id: "option-prev", title: "上一页优惠券", destination: go(current, Math.max(0, offset - limit)) });
      if (offset + limit < data.total) items.push({ id: "option-next", title: "下一页优惠券", destination: go(current, offset + limit) });
      items.push({ id: "refresh", title: "重新核对本版与券状态", destination: go(current) });
    }
    return { title: "报价用券", description: "核对时间 " + data.checkedAt + "。试算从原销售费用开始，独立于本版已占用的券，不能直接改变成交价。",
      items, emptyText: "请从原报价重新核对。" };
  });
}

export function negotiationRequest(data: CustomerQuoteBenefitPage) {
  if (!data.preview || data.selectionIssue || data.unavailable || !data.selected.length) throw new ClientError("unavailable");
  return "请按本次第 " + data.version + " 版报价的原服务范围重新核价，改用以下优惠券（以重新审核发布的报价为准）。\n"
    + data.selected.map(value => "券号 " + value.id + " · 规则第 " + value.ruleVersion + " 版").join("\n");
}
