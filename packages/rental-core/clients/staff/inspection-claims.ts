/** 原订单的普通争议。登记不改原责任、费用和客户回应。丢失结果只按本人原号查回。 */
import type { InspectionClaimFundsView, InspectionClaimInput, InspectionClaimReceipt, InspectionClaimsView } from "../../src/inspection-claims";
import type { RentalStaffClientPorts } from "./ports";

function base(orderId: string) {
  return "/rental/v1/inspection-claims/" + encodeURIComponent(orderId);
}

export function createRentalStaffClaimsApi({ request }: RentalStaffClientPorts) {
  return {
    detail: (orderId: string) => request<InspectionClaimsView>(base(orderId), { replayAfterRefresh: false }),
    funds: (orderId: string, caseId: string) => request<InspectionClaimFundsView>(
      base(orderId) + "/cases/" + encodeURIComponent(caseId) + "/funds", { replayAfterRefresh: false }),
    record: (orderId: string, data: InspectionClaimInput) => request<InspectionClaimReceipt>(base(orderId) + "/commands", {
      method: "POST", data, idempotencyKey: data.command.operationId, replayAfterRefresh: false
    }),
    original: (orderId: string, operationId: string) => request<InspectionClaimReceipt>(
      base(orderId) + "/operations/" + encodeURIComponent(operationId), { replayAfterRefresh: false })
  };
}
