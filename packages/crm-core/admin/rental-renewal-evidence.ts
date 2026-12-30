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
  // returnDue由Rental另行投影，旧交办快照未携带时不由CRM重算。原订单修订、映射和全部时间须一致。
  return orders.filter(hash => hash === row.hash).length === 1 && new Set(orders).size === orders.length
    && orders.length === basis.orders.orders.length && basis.orders.orders.every(order => orders.includes(order.hash))
    && !!row[timeField] && from < until && row[timeField]! >= from && row[timeField]! < until
    && row.hash === now.hash && row.revision === now.revision && row.mappingRevision === now.mappingRevision
    && row.status === now.status && row.startAt === now.startAt && row.actualRentalStartAt === now.actualRentalStartAt
    && row.endAt === now.endAt && row.effectiveEndAt === now.effectiveEndAt && row.carrierRentalDueAt === now.carrierRentalDueAt
    && row.completedAt === now.completedAt;
}

export function renewalReadDeadline(checkedAt: string, visibleUntil: string, startedAt: number) {
  return startedAt + Date.parse(visibleUntil) - Date.parse(checkedAt);
}
