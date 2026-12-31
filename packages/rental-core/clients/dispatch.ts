/** 本人订单的运输进度只读接点。当前会话和来源范围由原服务端复核。 */
import type { DispatchPersonalProgress } from "../src/transport-dispatch";
import type { RentalMiniProgramClientPorts } from "./miniprogram/ports";

const path = (orderId: string) => "/orders/" + encodeURIComponent(orderId) + "/dispatch";

export function createRentalMiniProgramDispatchApi({ request }: RentalMiniProgramClientPorts) {
  return { progress: (orderId: string) => request<DispatchPersonalProgress>(path(orderId), { replayAfterRefresh: false }) };
}

export function createRentalWebsiteDispatchClient(authedJson: <T>(path: string, init?: RequestInit) => Promise<T>) {
  return { progress: (orderId: string) => authedJson<DispatchPersonalProgress>(path(orderId), { cache: "no-store" }) };
}
