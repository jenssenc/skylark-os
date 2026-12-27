/** 权益页沿原客户读取和所选规则核对。券号只用于在已获权的当前页定位，不用收据补当前余额或有效性。 */
import { z } from "zod";
import type { ClientPageData, ClientPageRequest, ClientRoute } from "@rental-os/platform-client-contracts";
import { BENEFITS_CLIENT_ROUTE } from "@rental-os/multimodal-core/client-benefits";
import { CUSTOMER_COMMUNICATION_ROUTES } from "@rental-os/multimodal-core/client-communications";

const id = z.string().uuid();
const offerBasis = z.object({ enterpriseId: id, customerId: id, offer: z.object({
  kind: z.enum(["claim", "exchange"]), ruleId: id, version: z.number().int().positive(), pointsRuleId: id.nullable(),
  requiredPoints: z.string().regex(/^[0-9]{1,18}$/u).nullable(), validFrom: z.string().datetime(), validUntil: z.string().datetime(),
  cancellationReturn: z.enum(["never", "full_unconsumed"]).nullable()
}) });

export function offerReview(action: string, page: ClientPageData, { params }: ClientPageRequest) {
  const exchange = action === "exchange-points", kind = exchange ? "exchange" : "claim";
  const confirm = exchange ? "已核对本次扣除的积分、券规则与使用条件，确认兑换。" : "已核对发券方、券规则与使用条件，确认领取。";
  const missing = { confirm, problem: "所选规则或原客户范围无法核对，请返回本企业的优惠与积分重新选择。" };
  let raw: unknown;
  try { raw = JSON.parse(page.actionBasis ?? "null"); } catch { return missing; }
  const basis = offerBasis.safeParse(raw).data;
  if (!basis || basis.enterpriseId !== params.enterpriseId || basis.customerId !== params.customerId
    || page.availableActionIds?.includes(action) === false) return missing;
  const { offer } = basis;
  if (offer.kind !== kind || offer.kind !== params.offerKind || offer.ruleId !== params.ruleId
    || offer.pointsRuleId !== (params.pointsRuleId ?? null) || Boolean(offer.pointsRuleId) !== exchange
    || (offer.requiredPoints !== null) !== exchange) return missing;
  const choices = page.items.filter(item => {
    const dest = item.destination, target = dest?.params;
    return dest && target && [BENEFITS_CLIENT_ROUTE, "multimodal." + BENEFITS_CLIENT_ROUTE].includes(dest.routeId)
      && target.enterpriseId === basis.enterpriseId && target.customerId === basis.customerId && target.ruleId === offer.ruleId
      && target.offerKind === kind && (target.pointsRuleId ?? null) === offer.pointsRuleId;
  });
  const points = page.items.filter(item => item.id === "points");
  if (choices.length !== 1 || !choices[0].detail || (exchange && (points.length !== 1 || !points[0].detail))) return missing;
  const cancellation = offer.cancellationReturn === "never" ? "按本版规则取消不返券。"
    : offer.cancellationReturn === "full_unconsumed" ? "仅在符合整笔未消费返还条件时办理，以原返还记录为准。" : "取消返还条件未记录，请向发券企业核实。";
  return { confirm, expiresAt: Date.parse(offer.validUntil), lines: ["发券企业标识 " + basis.enterpriseId, "可用起始时间 " + offer.validFrom,
    choices[0].title + " · 券规则第 " + offer.version + " 版", choices[0].detail, cancellation,
    ...(exchange ? [points[0].detail!, "本次兑换使用 " + offer.requiredPoints + " 分，实际扣减以原收据为准。"] : [])] };
}

export function couponPage(load: ClientRoute["load"]): ClientRoute["load"] {
  return async (request, scope, life) => {
    const page = await load(request, scope, life);
    life.assertCurrent();
    const focus = id.safeParse(request.params.couponId).data;
    const items = page.items.map(item => {
      if (id.safeParse(item.id).success && !item.destination) return { ...item,
        title: (focus === item.id ? "所查券 · " : "") + item.title, detail: [item.detail, "券号 " + item.id].filter(Boolean).join(" · ") };
      const dest = item.destination;
      if (focus && (item.id === "previous-coupons" || item.id === "next-coupons") && dest?.routeId === BENEFITS_CLIENT_ROUTE)
        return { ...item, destination: { ...dest, params: { ...dest.params, couponId: focus } } };
      return item;
    });
    if (focus && !items.some(item => item.id === focus && !item.destination)) items.unshift({ id: "coupon-location",
      title: "当前页未找到所查券", detail: "请核对券号 " + focus + " 及其他分页。领取、核销和撤回结果仍须核对原记录。" });
    const target = { enterpriseId: id.parse(request.params.enterpriseId), customerId: id.parse(request.params.customerId) };
    return { ...page, items: items.map(item => item.status === "可用" && !item.destination && id.safeParse(item.id).success
      ? { ...item, title: item.title + " · 选择报价试算", destination: { routeId: "transport-quotes", params: { ...target, couponId: item.id } } } : item) };
  };
}

export function suggestionPage(load: ClientRoute["load"]): ClientRoute["load"] {
  return async (request, scope, life) => {
    // 原读取器已核建议、企业、客户和本人。打开工单时由客服读口单独复核当前读权。
    const page = await load(request, scope, life);
    life.assertCurrent();
    const suggestion = id.parse(request.params.suggestionId);
    return { ...page, items: [...page.items, { id: "original-suggestion", title: "返回原建议与客服答复",
      destination: { routeId: CUSTOMER_COMMUNICATION_ROUTES.detail, params: { id: suggestion } } }] };
  };
}
