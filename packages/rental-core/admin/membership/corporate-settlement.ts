/** 企业原账只在完整财务范围内读取。页面仅定位服务端流水，逐单分配与历史核销归原企业账。 */
import type {
  CustomerCorporateCreditLedgerEntry as Entry,
  CustomerCorporateCreditMaturityReceipt as Maturity,
  RecordCustomerCorporateCreditPaymentRequest,
} from "@rental-os/rental-core";
import { roundMoney } from "@rental-os/rental-core/money";
import { businessInstantValid } from "../business-date";
import type { RentalMembershipSession } from "./page-context";

export function canReadCorporateLedger(session: RentalMembershipSession) {
  const { user, tenant, currentWorkspaceId, hasTenantMembershipPermission, hasPermission } = session;
  return !!(session.authenticated && session.sessionVerified && currentWorkspaceId && tenant?.tenantId
    && user?.id && !user.isSaasAdmin && !user.mustChangePassword && user.tenantId === tenant.tenantId
    && user.dataScope === "all" && user.locationScope?.mode === "all"
    && (hasTenantMembershipPermission("rental-os:corporate:view") || hasTenantMembershipPermission("rental-os:corporate:manage"))
    && (hasPermission("rental-os:corporate:view") || hasPermission("rental-os:corporate:manage"))
    && (hasPermission("rental-os:finance:view") || hasPermission("rental-os:finance:reconcile")));
}

export function canRecordCorporateCredit(session: RentalMembershipSession) {
  return canReadCorporateLedger(session) && session.hasTenantMembershipPermission("rental-os:corporate:manage")
    && session.hasPermission("rental-os:corporate:manage") && session.hasPermission("rental-os:finance:manage");
}

export const ledgerIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u;
export function validLedger(rows: Entry[], tenantId: string, customerId: string) {
  return !!tenantId && !!customerId && Array.isArray(rows) && rows.every(row => row?.tenantId === tenantId
    && row.customerId === customerId && ledgerIdentifier.test(row.id) && !!row.idempotencyKey?.trim()
    && !!row.currency && Number.isFinite(row.amount) && Number.isFinite(row.receivableDelta) && Number.isFinite(row.reservedDelta))
    && new Set(rows.map(row => row.id)).size === rows.length
    && new Set(rows.map(row => row.idempotencyKey)).size === rows.length;
}

export const isDebt = (row: Entry) => (row.entryType === "settle" || row.entryType === "adjust")
  && row.receivableDelta > 0 && !!row.orderId && !!row.workspaceId && row.currency === "CNY";

export function matchesMaturity(value: Maturity, debt: Entry) {
  return isDebt(debt) && value?.ledgerId === debt.id && value.orderId === debt.orderId && value.currency === debt.currency
    && !!value.recordedBy && !!value.idempotencyKey && !!value.reason?.trim() && !!value.basisRef
    && !!value.recordedAt && businessInstantValid(value.recordedAt) && !!value.dueAt && businessInstantValid(value.dueAt);
}

export function validPaymentAmount(amount: number, receivable: number) {
  return Number.isFinite(amount) && amount > 0 && amount === roundMoney(amount) && amount <= receivable;
}

export function originalPayment(rows: Entry[], key: string, input?: RecordCustomerCorporateCreditPaymentRequest) {
  const payment = rows.find(row => row.idempotencyKey === key);
  if (payment?.entryType !== "payment" || payment.workspaceId || payment.orderId || payment.currency !== "CNY"
    || payment.amount <= 0 || !payment.reason?.trim() || payment.receivableDelta !== 0 || payment.reservedDelta !== 0
    || !Number.isFinite(Date.parse(payment.occurredAt))
    || input && (payment.amount !== input.amount || payment.reason !== input.reason || payment.currency !== input.currency)) return;
  return payment;
}
