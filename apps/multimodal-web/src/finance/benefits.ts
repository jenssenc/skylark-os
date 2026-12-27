/** 权益页沿原客户读取和所选规则核对。券号只用于在已获权的当前页定位，不用收据补当前余额或有效性。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientPageData, type ClientPageRequest, type ClientRoute } from "@rental-os/platform-client-contracts";
import { BENEFITS_CLIENT_ROUTE, createBenefitsClientPort, suggestionRewardDestination } from "@rental-os/multimodal-core/client-benefits";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { benefitOwners } from "../profile/benefit-owners";
import { CUSTOMER_COMMUNICATION_ROUTES } from "@rental-os/multimodal-core/client-communications";

const id = z.string().uuid();
const owner = z.object({ enterpriseId: id, customerId: id });
const changeOwner: ClientItem = { id: "change-owner", title: "选择其他货主或服务企业", destination: { routeId: benefitOwners } };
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
    const focus = id.optional().parse(request.params.couponId);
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
    const target = owner.parse(request.params);
    items.push(changeOwner);
    return { ...page, items: items.map(item => item.status === "可用" && !item.destination && id.safeParse(item.id).success
      ? { ...item, title: item.title + " · 选择报价试算", destination: { routeId: "transport-quotes", params: { ...target, couponId: item.id } } } : item) };
  };
}

const ledger = "finance-points-ledger";
const entry = z.object({ id, grantId: id, source: z.object({ kind: z.enum(["suggestion", "coupon", "grant", "reward"]), id }) });
const asset = z.object({ asset: z.object({ id }).nullable(), reward: z.object({ id }).nullable() });

// 从同一次已核本人、企业和客户的读取中取来源编号，不拆解页面说明，也不拿采纳状态推断实发。
export function benefitSourcePage(http: OrdersClientRequest, key: "pointsLedger" | "suggestionRewards"): ClientRoute["load"] {
  return async (request, scope, life) => {
    const target = owner.parse(request.params);
    const suggestion = key === "suggestionRewards" ? id.parse(request.params.suggestionId) : undefined;
    const focus = id.optional().parse(request.params.grantId);
    const base = "/enterprises/" + target.enterpriseId + "/customers/" + target.customerId + "/benefits/";
    const path = base + (suggestion ? "suggestions/" + suggestion + "/rewards" : "points-ledger");
    let raw: unknown;
    const port = createBenefitsClientPort({ async request(url, options, current) {
      life.assertCurrent();
      if (current !== life || url !== path || options.method !== "get" || raw !== undefined) throw new ClientError("denied");
      raw = await http.request(url, options, current);
      life.assertCurrent(); return raw;
    } });
    const page = await port[key](request, scope, life); life.assertCurrent();
    if (suggestion) {
      const { coupon, points } = z.object({ coupon: asset, points: asset }).parse(raw);
      const items: ClientItem[] = [...page.items];
      if (coupon.reward && coupon.asset) items.push({ id: "original-coupon", title: "核对原奖励券", detail: "券号 " + coupon.asset.id,
        destination: { routeId: BENEFITS_CLIENT_ROUTE, params: { ...target, couponId: coupon.asset.id } } });
      if (points.reward && points.asset) items.push({ id: "original-points", title: "核对本次奖励的积分流水", detail: "批次 " + points.asset.id,
        destination: { routeId: ledger, params: { ...target, grantId: points.asset.id } } });
      items.push({ id: "original-suggestion", title: "返回原建议与客服答复",
        destination: { routeId: CUSTOMER_COMMUNICATION_ROUTES.detail, params: { id: suggestion } } });
      return { ...page, items };
    }
    const { rows } = z.object({ rows: z.array(entry) }).parse(raw);
    const byId = new Map(rows.map(row => [row.id, row]));
    if (byId.size !== rows.length) throw new ClientError("unavailable");
    const items: ClientItem[] = page.items.map(item => {
      if (focus && item.destination?.routeId === ledger) return { ...item,
        destination: { routeId: ledger, params: { ...item.destination.params, grantId: focus } } };
      const row = byId.get(item.id);
      if (!row) return item;
      byId.delete(item.id);
      const title = (row.grantId === focus ? "所查批次 · " : "") + item.title;
      const detail = [item.detail, "积分批次 " + row.grantId].filter(Boolean).join(" · ");
      const { source } = row;
      if (source.kind === "suggestion") return { ...item, title: title + " · 核对建议奖励", detail,
        destination: suggestionRewardDestination({ ...target, suggestionId: source.id }) };
      if (source.kind === "coupon") return { ...item, title: title + " · 核对兑换券", detail,
        destination: { routeId: BENEFITS_CLIENT_ROUTE, params: { ...target, couponId: source.id } } };
      // 撤回记录持有奖励号，到期记录持有批次号。二者均不能当作建议号或券号。
      return { ...item, title, detail };
    });
    if (byId.size) throw new ClientError("unavailable");
    if (focus && !rows.some(row => row.grantId === focus)) items.unshift({ id: "grant-location", title: "本页未找到所查批次",
      detail: "请核对批次 " + focus + " 和其他分页。是否已发放请查原建议奖励。" });
    else if (!rows.length) items.unshift({ id: "empty", title: page.emptyText });
    return { ...page, items: [...items, changeOwner] };
  };
}
