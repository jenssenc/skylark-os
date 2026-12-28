/** 只按货主用词排列当前页已提供的入口。编号和版本均沿用原链接，不从问题抽取或生成办理参数。 */
import type { ClientDestination, ClientItem, ClientPageData } from "@rental-os/platform-client-contracts";
import { EXCEPTIONS_CLIENT_ROUTES as routes } from "@rental-os/multimodal-core/client-exceptions";
import { claimAmountSummary } from "../transport/claim-origins";
import { deliveryLineSummary } from "../transport/delivery-source";

const topics = [
  ["claim", /索赔|理赔|赔偿|赔付|赔款/],
  ["incident", /异常|短少|少收|少了|少到|货损|破损|丢失|差异|拒收|索赔|理赔|赔偿|报案|定损|拒赔|保险.*(?:补件|回复|进度|核准|受理)/],
  ["disposition", /退运|退还|退回|收回|处置|拒收/],
  ["emergency", /应急|保全|后补确认/],
  ["policy", /保单|保险|承保|撤保/],
  ["delivery", /交付|到货|签收|实收|收到货|纸签|代签|自提|拒收|评价|少收|短少|未提货/],
  ["authority", /收货授权|签收授权|代收|代签/],
  ["change_request", /变更|改期|退运|退回/],
  ["incident_draft", /异常材料|异常草稿/]
] as const;

export function matchingAftercare(question: string) {
  return topics.filter(([, pattern]) => pattern.test(question)).map(([kind]) => kind);
}

// 仅在选中的原合同内继续核对。跨合同的项目保单、附件和所有表单保留在原业务页办理。
const local = (id: string) => id.replace(/^multimodal[.]/u, "");
export function aftercareContract(destination: ClientDestination) {
  const route = local(destination.routeId);
  if (route === routes.workspace || route === routes.fulfillment || route === routes.insuranceCoverage) return destination.params?.id;
  if (route === routes.record) return destination.params?.orderId;
}

// 签收凭证、身份证明和附件只在原业务中复核，助手仅列原状态、数量和进度。
const summary = /^(?:state|source|responsible|finance|coverage|period|follow-up-summary|delivery-payment-check|delivery-offer-time|claim-origin-version|claim-original-policy|claim-progress-unavailable|policy-claim-version|(?:affected|claim-line|claim-charge|cargo)-.+)$/u;
const insuranceCase = /^insurance-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
export function aftercareSummary(destination: ClientDestination, item: ClientItem, page: ClientPageData): ClientItem[] {
  const route = local(destination.routeId), kind = destination.params?.kind;
  const heading = { id: item.id, title: item.title, status: item.status };
  if (route === routes.insuranceCoverage) return item.id.startsWith("warning-") ? [item] : [heading];
  if (route !== routes.record || summary.test(item.id)) return [item];
  if (kind === "delivery" && /^line-[0-9]+$/u.test(item.id)) return [deliveryLineSummary(page, item)];
  if (kind === "claim" && (item.id === "amount" || item.id === "offer")) return claimAmountSummary(page, item);
  if (kind === "disposition" && /^amount-[0-9]+$/u.test(item.id)) return [item];
  if (kind === "disposition" && item.id === "proposal" || kind === "incident" && item.id === "category"
    || kind === "emergency" && ["scenario", "due", "decision", "close"].includes(item.id)) return [heading];
  // 报案详情含保单号、出险地点和货物明细，助手只列报案标题和保险人进度。
  if (kind !== "incident" || !insuranceCase.test(item.id) || !item.status) return [];
  return [heading];
}

export function aftercareLinks(destination: ClientDestination, links: ClientItem[]) {
  if (local(destination.routeId) !== routes.insuranceCoverage) return links;
  // 覆盖明细及原链接标题都含保单号。按本次读取顺序区分多份保单，保留正式目标和引用修订。
  let number = 0;
  return links.map(item => item.id.startsWith("insurance-coverage-policy-")
    ? { ...item, title: "查看原保单 " + ++number } : item);
}

export function prioritizeAftercare(rows: ClientItem[], kinds: readonly string[]) {
  if (!kinds.length) return rows;
  const rank = ({ destination }: ClientItem) => {
    if (!destination) return 3;
    const route = local(destination.routeId);
    if (route === routes.insuranceCoverage && kinds.includes("policy")) return 1;
    if (!kinds.includes(destination.params?.kind ?? "")) return 3;
    return route === routes.workspace ? 0 : route === routes.record ? 2 : 3;
  };
  return [...rows].sort((a, b) => rank(a) - rank(b));
}
