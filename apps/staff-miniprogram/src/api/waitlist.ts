/** 当前员工与空间的原操作引用独立于短期草稿。只保留动作与原键，断线重进走原收据。 */
import { createRentalStaffWaitlistApi, type WaitlistAction, type WaitlistReceipt } from "@rental-os/rental-core/clients/staff";
import { currentSession, contextVersion, can, canTenant } from "../core/session";
import { ApiError, request } from "../core/http";
import { newKey } from "../core/keys";
import { STORAGE_KEYS, readRequiredStorage, removeStorage, writeRequiredStorage } from "../core/storage";

export const waitlist = createRentalStaffWaitlistApi({ request });
const actions: WaitlistAction[] = ["register", "revise", "pause", "resume", "cancel"];
export type Operation = { action: WaitlistAction; send(key: string): Promise<WaitlistReceipt> };
type Pending = { action: WaitlistAction; operationId: string };
function scope() {
  const session = currentSession();
  if (!session || session.user.mustChangePassword || !session.currentWorkspaceId || !session.user.id || !session.tenant.tenantId
    || !can("rental-os:member:view") || !can("rental-core:waitlist:view")) return "";
  return JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id]);
}
export function mayDelegate() {
  return !!scope() && canTenant("rental-os:member:view", "rental-os:member:manage") && can("rental-core:waitlist:manage");
}
export function captureWaitlist() {
  const identity = scope(), version = contextVersion();
  if (!identity) throw new Error("请核对客户查看、候补与代办权限");
  const key = STORAGE_KEYS.waitlist + ":" + identity;
  const current = () => identity === scope() && version === contextVersion();
  const pending = () => {
    const saved = readRequiredStorage(key) as Pending | undefined;
    if (saved === undefined) return;
    if (!saved || Object.keys(saved).length !== 2 || !actions.includes(saved.action) || typeof saved.operationId !== "string"
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(saved.operationId)) throw new Error("候补原操作引用暂时无法读取");
    return saved;
  };
  const run = async (visible: () => boolean, expected: string, operation?: Operation) => {
    const check = () => { if (!current() || !visible() || operation && !mayDelegate()) throw new Error("页面或身份已变化"); };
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
      if (operation && error instanceof ApiError && [400, 403, 404, 409, 422].includes(error.status)) clear();
      throw error;
    });
    check();
    if (value.state !== "committed" || value.operationId !== ref.operationId || value.action !== ref.action) throw new Error("办理结果待核，请继续查询原操作");
    if (!value.intentId || !value.revision) throw new Error("原收据缺少候补或修订编号");
    clear();
    return value;
  };
  return { current, pending, run };
}
