/** 当前本人与空间的原操作引用独立于短期草稿。只保留动作与原键，断线重进走原收据。 */
import { createRentalMiniProgramWaitlistApi, type WaitlistAction, type WaitlistReceipt } from "@rental-os/rental-core/clients/miniprogram";
import { currentSession, contextVersion, principalVersion } from "../core/session";
import { ApiError, request } from "../core/http";
import { newKey } from "../core/keys";
import { STORAGE_KEYS, readRequiredStorage, removeStorage, writeRequiredStorage } from "../core/storage";

export const waitlist = createRentalMiniProgramWaitlistApi({ request });
const actions: WaitlistAction[] = ["register", "revise", "pause", "resume", "cancel", "delegate", "revoke", "open", "quote", "order"];
export type Operation = { action: WaitlistAction; send(key: string): Promise<WaitlistReceipt> };
type Pending = { action: WaitlistAction; operationId: string };
function scope() {
  const session = currentSession();
  if (!session || session.customer.customerType !== "personal" || !session.tenantCode || !session.serviceCode || !session.customer.customerId) return "";
  return JSON.stringify([session.tenantCode, session.serviceCode, session.customer.customerId]);
}
export function captureWaitlist() {
  const identity = scope(), version = contextVersion(), principal = principalVersion();
  if (!identity) throw new Error("请以本人身份进入当前服务");
  const key = STORAGE_KEYS.waitlist + ":" + identity;
  const current = () => identity === scope() && version === contextVersion() && principal === principalVersion();
  const pending = () => {
    const saved = readRequiredStorage(key) as Pending | undefined;
    if (saved === undefined) return;
    if (!saved || Object.keys(saved).length !== 2 || !actions.includes(saved.action) || typeof saved.operationId !== "string"
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(saved.operationId)) throw new Error("候补原操作引用暂时无法读取");
    return saved;
  };
  const run = async (visible: () => boolean, expected: string, operation?: Operation) => {
    const check = () => { if (!current() || !visible()) throw new Error("页面或身份已变化"); };
    check();
    const saved = pending();
    if (operation && saved || !operation && (!saved || saved.operationId !== expected)) throw new Error("请先核对原候补操作");
    const ref = operation ? { operationId: newKey("wait"), action: operation.action } : saved;
    if (!ref || !actions.includes(ref.action)) throw new Error("请重新核对候补");
    if (operation) writeRequiredStorage(key, ref);
    const clear = () => {
      check();
      const original = pending();
      if (original?.operationId !== ref.operationId || original.action !== ref.action) throw new Error("原操作已变化");
      removeStorage(key);
      if (pending()) throw new Error("请继续核对原操作");
    };
    const response = operation ? operation.send(ref.operationId) : waitlist.original(ref.operationId);
    const value = await response.catch(error => {
      check();
      if (!operation || !(error instanceof ApiError)) throw error;
      if (ref.action === "quote" || ref.action === "order") {
        if (error.status === 422 || error.status === 409) return waitlist.original(ref.operationId);
      } else if ([400, 403, 404, 409, 422].includes(error.status)) clear();
      throw error;
    });
    check();
    if (value.state === "unknown" || value.operationId !== ref.operationId || value.action !== ref.action) throw new Error("办理结果待核，请继续查询原操作");
    if (value.state === "rejected" && value.retryable === false
      && (value.action === "quote" && value.reason === "selection_changed" || value.action === "order" && value.reason === "order_not_accepted")) {
      clear();
      return value;
    }
    if (value.state !== "committed") throw new Error("办理结果待核，请继续查询原操作");
    const valid = value.action === "order" ? value.orderId : value.action === "quote" ? value.quote?.quoteId
      : value.action === "delegate" || value.action === "revoke" ? value.delegationId : value.intentId;
    if (!valid || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/.test(valid)) throw new Error("原收据缺少业务编号");
    if (value.associationPending) {
      if (value.action !== "order" || value.status || value.revision != null) throw new Error("请继续核对原操作");
      // 原订单已成立，待补齐关联时仍沿同一原键回读。
      const original = pending();
      if (original?.operationId !== ref.operationId || original.action !== ref.action) throw new Error("原操作已变化");
      return value;
    }
    clear();
    return value;
  };
  return { current, pending, run, serviceCode: currentSession()!.serviceCode };
}
