/** 已获权案件对接原保单。报案和逐笔核款使用独立原号，查询只读取同一申请。 */
import type { ClaimPaymentCheck, ClaimSubmission, InsuranceClaimDetail, InsuranceClaimOriginal } from "../src/insurance-claim";
import type { RentalStaffClientPorts } from "./staff/ports";

export function createRentalStaffInsuranceClaimsApi({ request }: RentalStaffClientPorts) {
  const segment = encodeURIComponent;
  const root = (orderId: string, caseId: string, insuranceId: string) =>
    "/rental/v1/orders/" + segment(orderId) + "/insurance/" + segment(insuranceId) + "/claims/" + segment(caseId);
  function commit(url: string, data: ClaimSubmission | ClaimPaymentCheck) {
    return request<InsuranceClaimOriginal>(url, { method: "POST", data, replayAfterRefresh: false, idempotencyKey: data.operationId });
  }
  return {
    detail: (orderId: string, caseId: string, insuranceId: string) =>
      request<InsuranceClaimDetail>(root(orderId, caseId, insuranceId), { replayAfterRefresh: false }),
    submit: (orderId: string, caseId: string, insuranceId: string, data: ClaimSubmission) =>
      commit(root(orderId, caseId, insuranceId) + "/submit", data),
    verifyPayment: (orderId: string, caseId: string, insuranceId: string, data: ClaimPaymentCheck) =>
      commit(root(orderId, caseId, insuranceId) + "/verify-payment", data),
    original: (orderId: string, caseId: string, insuranceId: string, operationId: string) =>
      request<InsuranceClaimOriginal>(root(orderId, caseId, insuranceId) + "/operations/" + segment(operationId), { replayAfterRefresh: false }),
    query: (orderId: string, caseId: string, insuranceId: string, requestId: string) =>
      request<InsuranceClaimDetail>(root(orderId, caseId, insuranceId) + "/requests/" + segment(requestId) + "/query",
        { method: "POST", replayAfterRefresh: false })
  };
}
