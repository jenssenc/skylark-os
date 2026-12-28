/** 读取失败时只提供回查入口。定位不能证明归属，进入目标页仍按原客户会话重新授权。 */
import { z } from "zod";
import type { ClientDestination, ClientRoute } from "@rental-os/platform-client-contracts";
import { EXCEPTIONS_CLIENT_ROUTES as routes } from "@rental-os/multimodal-core/client-exceptions";
import { CUSTOMER_COMMUNICATION_ROUTES } from "@rental-os/multimodal-core/client-communications";
import { TRANSPORT_CLIENT_ROUTES } from "../transport";

const id = z.string().uuid();
const parent = {
  delivery: { targets: ["incident", "disposition"], label: "重新核对原交付批次" },
  incident: { targets: ["delivery", "disposition", "emergency"], label: "重新核对原异常与处置" },
  disposition: { targets: ["incident", "delivery", "disposition"], label: "重新核对原处置方案" },
  emergency: { targets: ["incident"], label: "重新核对原保全与后补决定" }
};
const forms = new Map<string, [string, string]>([
  [routes.claimSubmit, ["incident", "核对原异常"]],
  [routes.insuranceSupplement, ["incident", "从原异常核对保险进度与本人补件"]],
  [routes.insuranceWithdraw, ["policy", "重新核对原保单登记与核验状态"]],
  [routes.claimDecide, ["claim", "查原索赔与赔付费用"]],
  [routes.claimWithdraw, ["claim", "查原索赔与赔付费用"]],
  [routes.confirm, ["delivery", "核对原交付批次"]],
  [routes.proxyVerify, ["delivery", "核对原交付批次"]],
  [routes.emergencyDecide, ["emergency", "查看原保全记录"]],
  [routes.decide, ["disposition", "核对原处置方案"]],
  [routes.originReturn, ["disposition", "核对原退回处置"]],
  [routes.reverseReturn, ["disposition", "核对原退回处置"]],
]);

export function aftercareRecovery(source: ClientDestination | undefined, registered: readonly ClientRoute[]) {
  if (!source) return;
  const route = source.routeId.replace(/^multimodal[.]/u, "");
  if (!Object.values<string>(routes).includes(route)) return;
  const params = source.params ?? {}, links: { title: string; destination: ClientDestination }[] = [];
  const offer = (title: string, short: string, values?: Record<string, string>) => {
    const target = registered.find(item => item.id === short || item.id === "multimodal." + short);
    if (target) links.push({ title, destination: { routeId: target.id, params: values } });
  };
  const form = forms.get(route);
  if (form && id.safeParse(params.id).success) offer(form[1], routes.record, { id: params.id, kind: form[0] });
  if (route === routes.workspace && params.kind === "disposition" && id.safeParse(params.id).success && id.safeParse(params.returnDeliveryId).success)
    offer("重新核对原交付批次", routes.record, { kind: "delivery", id: params.returnDeliveryId, orderId: params.id });
  if (route === routes.record) {
    if (params.messageOriginId !== undefined) offer("返回消息中心核对收件记录", CUSTOMER_COMMUNICATION_ROUTES.inbox);
    // 关联页引用的是进入时的修订。换版后只返回来源重读，不能去掉修订直接打开下游记录。
    const kind = params.followUpKind;
    if (Object.hasOwn(parent, kind) && id.safeParse(params.followUpId).success && id.safeParse(params.orderId).success) {
      const from = parent[kind as keyof typeof parent];
      if (from.targets.includes(params.kind)) offer(from.label, routes.record, { kind, id: params.followUpId, orderId: params.orderId });
    }
    const claim = params.kind === "incident" ? params.claimOriginId : params.kind === "policy" ? params.policyClaimId : undefined;
    if (claim && id.safeParse(claim).success) offer("重新核对原索赔", routes.record, { kind: "claim", id: claim });
    if (params.kind === "policy" && id.safeParse(params.insuranceOriginOrderId).success)
      offer("重新核对所查合同的逐段保险覆盖", routes.insuranceCoverage, { id: params.insuranceOriginOrderId });
  }
  const order = route === routes.workspace || route === routes.fulfillment || route === routes.insuranceCoverage
    ? params.id : route === routes.record ? params.orderId : undefined;
  if (order && id.safeParse(order).success) {
    if (route !== routes.fulfillment) offer("查本合同待签与未决事项", routes.fulfillment, { id: order });
    offer("核对运输合同", TRANSPORT_CLIENT_ROUTES.order, { id: order });
  }
  if (route !== routes.home) offer("从合同查签收与售后", routes.home);
  const description = route === routes.claimSubmit ? "暂时无法核对原异常和已有索赔，未开放新申请。提交过的申请请先按原操作号查结果。"
    : route === routes.record && params.messageOriginId !== undefined ? "暂时无法核对这条消息和原业务的关联。请重新读取，或从消息中心和本人合同分别核对。"
    : route === routes.workspace ? "未能读取签收与售后列表。可单独查询待签批次和未决事项，已办结的记录请在列表恢复后核对。"
    : "暂时无法核对本记录，来源可能已更新。请重新读取原记录，办理结果不明时只查原操作号。";
  return { description, links };
}
