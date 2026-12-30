/** 只对照原读口已经核权的订单和交办选择。不按客户、标题、相近日期或待办状态推定续租。 */
import { CrmRenewalBasisSchema, CrmRenewalReviewSchema, type CrmCustomer, type CrmRenewalTaskRecord } from "@rental-os/crm-core/contracts";

export type RenewalOrder = { workspaceId: string; orderId: string };
/** 仅在当前客户会话内保留原号，隐藏及断线恢复后重新请求，不保留业务正文或读取许可。 */
export type RenewalCreationLocator = { sourceTaskId: string;
  receipt: Extract<CrmRenewalTaskRecord["business"], { state: "recorded" }>["receipt"] };
export type RenewalReviewSelection = { order?: RenewalOrder; taskId?: string; creation?: RenewalCreationLocator };
export type RetainedRenewalSelection = { value: RenewalReviewSelection };
export function sameRenewalOrder(left: RenewalOrder, right: RenewalOrder) {
  return left.workspaceId === right.workspaceId && left.orderId === right.orderId;
}
const sameReturn = (left: { state: string; at?: string } | undefined, right: { state: string; at?: string } | undefined) =>
  left?.state === right?.state && left?.at === right?.at;
export function matchesRenewalOrderBasis(value: unknown, currentValue: unknown, selected: RenewalOrder, customer: Pick<CrmCustomer, "id" | "revision">, taskId: string) {
  const parsed = CrmRenewalBasisSchema.safeParse(value), current = CrmRenewalReviewSchema.safeParse(currentValue);
  if (!parsed.success || !current.success) return false;
  const basis = parsed.data, live = current.data;
  if (basis.taskId !== taskId || basis.orders.customerId !== customer.id || basis.orders.revision !== customer.revision
    || live.customerId !== customer.id || live.revision !== customer.revision || live.orders.length !== 1
    || !sameRenewalOrder(live.orders[0], selected)
    || basis.selection.locatedOrder && !sameRenewalOrder(basis.selection.locatedOrder, selected)) return false;
  const rows = basis.orders.orders.filter(order => sameRenewalOrder(order, selected));
  if (rows.length !== 1) return false;
  const row = rows[0], now = live.orders[0], { orders, timeField, from, until } = basis.selection;
  const assigned = basis.assignedReturn;
  if (assigned && (assigned.customerId !== customer.id || assigned.revision !== customer.revision
    || assigned.orders.length !== basis.orders.orders.length || assigned.orders.some(saved => {
      const matching = basis.orders.orders.filter(order => sameRenewalOrder(order, saved));
      const current = matching[0];
      return matching.length !== 1 || saved.hash !== current.hash || saved.revision !== current.revision
        || saved.mappingRevision !== current.mappingRevision || !sameReturn(saved.returnDue, current.returnDue);
    }))) return false;
  // 原判断与当前判断各自来自服务端。旧交办缺证仍只核原字段，不从当前结论补成历史。
  return orders.filter(hash => hash === row.hash).length === 1 && new Set(orders).size === orders.length
    && orders.length === basis.orders.orders.length && basis.orders.orders.every(order => orders.includes(order.hash))
    && !!row[timeField] && from < until && row[timeField]! >= from && row[timeField]! < until
    && row.hash === now.hash && row.revision === now.revision && row.mappingRevision === now.mappingRevision
    && row.status === now.status && row.startAt === now.startAt && row.actualRentalStartAt === now.actualRentalStartAt
    && row.endAt === now.endAt && row.effectiveEndAt === now.effectiveEndAt && row.carrierRentalDueAt === now.carrierRentalDueAt
    && row.completedAt === now.completedAt && (!row.returnDue || sameReturn(row.returnDue, now.returnDue));
}

export function renewalReadDeadline(checkedAt: string, visibleUntil: string, startedAt: number) {
  return startedAt + Date.parse(visibleUntil) - Date.parse(checkedAt);
}
