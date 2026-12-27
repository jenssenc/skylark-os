/** 官网与客户宿主共用的报价选券出口。只传对象定位和版本，不接收金额或发布、占用指令。 */
import { ClientError, type ClientLifetime, type ClientScope } from "@rental-os/platform-client-contracts";
import { currentFinance, customerPath, sameFinanceScope, type FinanceClientRequest } from "../../settlements/client-shared";
import { CustomerQuoteBenefitPage, CustomerQuoteBenefitRequest, CustomerQuoteBenefitScope } from "./quote-contracts";
export type { CustomerQuoteBenefitPage } from "./quote-contracts";

export function createCustomerQuoteBenefitClient(http: FinanceClientRequest) {
  return async (location: unknown, input: unknown, scope: ClientScope, lifetime: ClientLifetime) => {
    currentFinance(scope, lifetime);
    const target = CustomerQuoteBenefitScope.parse(location), command = CustomerQuoteBenefitRequest.parse(input);
    if (new Set(command.couponIds).size !== command.couponIds.length) throw new ClientError("unavailable");
    const path = customerPath(target) + "/benefits/quotes/" + target.quoteId + "/preview";
    const raw = await http.request(path, { method: "post", body: command, retryAuthentication: false }, lifetime);
    currentFinance(scope, lifetime);
    const page = CustomerQuoteBenefitPage.parse(raw);
    sameFinanceScope(page, target);
    const sameSelection = (coupons: typeof page.selected) => coupons.length === command.couponIds.length
      && coupons.every((value, index) => value.id === command.couponIds[index]);
    if (page.tenantId !== scope.principal.tenantId || page.userId !== scope.principal.subjectId || page.quoteId !== target.quoteId
      || page.version !== command.expectedVersion || page.revision !== command.expectedRevision || page.shareRevision !== command.expectedShareRevision
      || !sameSelection(page.selected) || page.offset !== command.offset || page.limit !== command.limit
      || page.rows.length !== Math.min(page.limit, Math.max(0, page.total - page.offset)) || new Set(page.rows.map(row => row.id)).size !== page.rows.length
      || Boolean(page.preview) !== Boolean(command.couponIds.length && !page.unavailable && !page.selectionIssue)
      || page.preview && (!sameSelection(page.preview.coupons) || page.state !== "approved" || Date.parse(page.validUntil) <= Date.parse(page.checkedAt))
      || page.reservation && ((page.reservation.state === "consumed") !== (page.state === "accepted")
        || (page.reservation.state === "consumed") !== Boolean(page.reservation.orderId))) throw new ClientError("unavailable");
    return page;
  };
}
