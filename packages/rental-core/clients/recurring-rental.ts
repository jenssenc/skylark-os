/** 客户确认沿原报价建单。无响应时只以 original 查询已保存的操作号，绝不刷新后自动重投。 */
import type { RentalCycleAgreement, RentalCycleAllocateInput, RentalCycleConfirmInput, RentalCycleDraftInput, RentalCycleIssueInput,
  RentalCycleListQuery, RentalCycleOriginal, RentalCyclePage, RentalCyclePlan, RentalCycleReceipt,
  RentalCycleTerms, RentalCycleWithdrawInput, RentalCycleRenewalQuery, RentalCycleRenewalInput, RentalCycleRenewalPreview } from "../src/recurring-rental";
import type { RentalMiniProgramClientPorts } from "./miniprogram/ports";
import type { RentalStaffClientPorts } from "./staff/ports";
import type { RentalCycleBillPage, RentalCycleBillQuery, RentalStaffCycleBillQuery, RentalCycleContactInput } from "../src/recurring-rental";

type Call = <T>(path: string, body?: object, operationId?: string) => Promise<T>;
function common(call: Call) {
  return {
    list: (query: RentalCycleListQuery = {}) => call<RentalCyclePage>("/list", query),
    detail: (agreementId: string) => call<RentalCycleAgreement>("/agreements/" + encodeURIComponent(agreementId)),
    original: (operationId: string) => call<RentalCycleOriginal>("/operations/" + encodeURIComponent(operationId))
  };
}
function personal(call: Call) {
  return { ...common(call), bills: (input: RentalCycleBillQuery={})=>call<RentalCycleBillPage>("/bills",input),
    confirm: (input: RentalCycleConfirmInput) => call<RentalCycleReceipt>("/confirm", input, input.operationId),
    renewal: (query: RentalCycleRenewalQuery) => call<RentalCycleRenewalPreview>("/renewal", query),
    renew: (input: RentalCycleRenewalInput) => call<RentalCycleReceipt>("/renew", input, input.operationId) };
}
export function createRentalMiniProgramCycleApi({ request }: RentalMiniProgramClientPorts) {
  return personal((path, data, idempotencyKey) => request("/cycles" + path,
    { method: data ? "POST" : "GET", data, idempotencyKey, replayAfterRefresh: false }));
}
export function createRentalWebsiteCycleClient(authedJson: <T>(path: string, init?: RequestInit) => Promise<T>) {
  return personal((path, body, key) => authedJson("/cycles" + path, { method: body ? "POST" : "GET", cache: "no-store",
    body: body && JSON.stringify(body), headers: key ? { "Idempotency-Key": key } : undefined }));
}
export function createRentalStaffCycleApi({ request }: RentalStaffClientPorts) {
  const call: Call = (path, data, idempotencyKey) => request("/rental/v1/cycles" + path,
    { method: data ? "POST" : "GET", data, idempotencyKey, replayAfterRefresh: false });
  return {
    ...common(call),
    bills: (input: RentalStaffCycleBillQuery={})=>call<RentalCycleBillPage>("/bills",input),
    preview: (terms: RentalCycleTerms) => call<RentalCyclePlan>("/preview", terms),
    draft: (input: RentalCycleDraftInput) => call<RentalCycleReceipt>("/draft", input, input.operationId),
    withdraw: (input: RentalCycleWithdrawInput) => call<RentalCycleReceipt>("/withdraw", input, input.operationId),
    issue: (input: RentalCycleIssueInput) => call<RentalCycleReceipt>("/issue", input, input.operationId),
    contact: (input: RentalCycleContactInput) => call<RentalCycleReceipt>("/contact", input, input.operationId),
    allocate: (input: RentalCycleAllocateInput) => call<RentalCycleReceipt>("/allocate", input, input.operationId)
  };
}
