/** 原服务切换入口。复用同一清单、当前会话与认证 API，确认界面由宿主提供。 */
import { createRentalMiniProgramServiceFlow } from "@rental-os/rental-core/clients/miniprogram";
import { membershipStatus, switchService as switchServiceApi } from "../api/auth";
import { cartLineCount, cartLocked, clearCart, getCart } from "./cart";
import { bumpContext, contextVersion, currentServiceCode, currentSession, isSignedIn, lastServiceCode, principalVersion } from "./session";
import { writeStorage, STORAGE_KEYS } from "./storage";
import { confirmDialog, toast } from "./ui";

const flow = createRentalMiniProgramServiceFlow({
  cart: { cartLineCount, cartLocked, clearCart, getCart },
  async switchServiceApi(code) {
    const owner = currentSession(), principal = principalVersion(), revision = getCart()?.revision;
    if (!owner || cartLocked()) throw new Error("请先核对本人和原租赁清单");
    const response = await switchServiceApi(code);
    const next = currentSession();
    // 原流程在换发成功后才清空清单。若确认期间身份或清单有变化，不能清掉新清单。
    if (principalVersion() !== principal || next?.tenantCode !== owner.tenantCode || next.customer.customerId !== owner.customer.customerId
      || next.customer.customerType !== owner.customer.customerType || next.serviceCode !== code
      || (response.workspace ? response.workspace.workspaceCode !== code : !response.workspaces.some(row => row.workspaceCode === code))
      || cartLocked() || getCart()?.revision !== revision) throw new Error("本人、服务或清单已变化，请重新核对");
    return response;
  },
  bumpContext, currentServiceCode, isSignedIn, lastServiceCode,
  lastServiceStorageKey: STORAGE_KEYS.lastService,
  writeStorage, toast,
  async confirmDialog(options) {
    const context = contextVersion(), revision = getCart()?.revision;
    return await confirmDialog(options) && context === contextVersion() && revision === getCart()?.revision && !cartLocked();
  },
});

export const { switchService, ensureServiceForOrder } = flow;

/** 订单、候补可指向登录后新发布的服务。列表仅用于定位，切换仍须走原清单保护和会话换发。 */
export async function resolveOrderService(code: string) {
  const owner = currentSession();
  if (!owner || !code) return;
  const known = owner.services.find(row => row.code === code);
  if (known) return { code, name: known.name || code };
  const services = await readPersonalServices();
  return services?.find(row => row.code === code);
}

export async function readPersonalServices() {
  const owner = currentSession();
  if (owner?.customer.customerType !== "personal") return;
  const principal = principalVersion(), version = contextVersion();
  const me = await membershipStatus();
  const latest = currentSession();
  if (principal !== principalVersion() || version !== contextVersion() || latest?.tenantCode !== owner.tenantCode
    || latest.customer.customerId !== owner.customer.customerId || latest.customer.customerType !== "personal" || latest.serviceCode !== owner.serviceCode
    || me.customerId !== owner.customer.customerId || me.customerType !== "personal" || me.accountStatus !== "active"
    || me.workspace?.workspaceCode !== owner.serviceCode || !Array.isArray(me.workspaces)
    || me.workspaces.some(row => !row?.workspaceCode || typeof row.workspaceName !== "string")) return;
  return me.workspaces.map(row => ({ code: row.workspaceCode, name: row.workspaceName || row.workspaceCode }));
}
