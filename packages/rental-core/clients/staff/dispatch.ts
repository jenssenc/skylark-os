/** 调度查询只读原对象。核定丢失响应后只按原操作号查回，身份更新不重放写入。 */
import type { DispatchAssessment, DispatchAssignment, DispatchCancellation, DispatchDecision, DispatchExecution, DispatchPreview,
  DispatchIntake, DispatchOrigin, DispatchReceipt, DispatchResourceCommand, DispatchResourceKey, DispatchResourceList,
  DispatchList, DispatchPage, DispatchPendingList, DispatchPendingPage, DispatchResourcePage, DispatchResourceVersion, DispatchRouteKey, DispatchRouteDetail,
  DispatchSource, DispatchCapabilities, DispatchCarrierQuery, DispatchCarrierQueryResult,
  DispatchRoutingQuery, DispatchRoutingQueryResult, DispatchCarrierCallbackLookup, DispatchCarrierCallbackResult } from "../../src/transport-dispatch";
import type { RentalStaffClientPorts } from "./ports";
import type { DispatchCostBasis, DispatchCostCommand, DispatchCostList, DispatchCostOriginal,
  DispatchCostPage, DispatchCostReceipt, DispatchCostTask, DispatchCostView } from "../../src/transport-dispatch-costs";
import type { DispatchReliefAssessment, DispatchReliefAssignment, DispatchReliefAcceptance, DispatchReliefCancellation,
  DispatchReliefCommand, DispatchReliefDecline, DispatchReliefPreview } from "../../src/transport-dispatch-relief";

const base = "/rental/v1/dispatch";

export function createRentalStaffDispatchApi({ request }: RentalStaffClientPorts) {
  const write = (suffix: string, data: DispatchResourceCommand | DispatchAssignment | DispatchDecision | DispatchCancellation | DispatchExecution | DispatchIntake | DispatchReliefCommand) =>
    request<DispatchReceipt>(base + suffix, { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false });
  return {
    costBasis: (data: DispatchCostTask) => request<DispatchCostBasis>(base + "/costs/basis", { method: "POST", data }),
    costs: (data: DispatchCostList) => request<DispatchCostPage>(base + "/costs/list", { method: "POST", data }),
    cost: (id: string) => request<DispatchCostView>(base + "/costs/" + encodeURIComponent(id)),
    costCommand: (data: DispatchCostCommand) => request<DispatchCostReceipt>(base + "/costs/commands",
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    costOriginal: (data: DispatchCostOriginal) => request<DispatchCostReceipt>(base + "/costs/original",
      { method: "POST", data, replayAfterRefresh: false }),
    reliefPreview: (data: DispatchReliefAssessment) => request<DispatchReliefPreview>(base + "/relief/preview", { method: "POST", data }),
    assignRelief: (data: DispatchReliefAssignment) => write("/relief/assign", data),
    acceptRelief: (data: DispatchReliefAcceptance) => write("/relief/accept", data),
    cancelRelief: (data: DispatchReliefCancellation) => write("/relief/cancel", data),
    declineRelief: (data: DispatchReliefDecline) => write("/relief/decline", data),
    capabilities: (id: string) => request<DispatchCapabilities>(base + "/capabilities/" + encodeURIComponent(id)),
    carrierQuery: (data: DispatchCarrierQuery) => request<DispatchCarrierQueryResult>(base + "/carrier/query",
      { method: "POST", data, replayAfterRefresh: false }),
    carrierCallbackOriginal: (data: DispatchCarrierCallbackLookup) => request<DispatchCarrierCallbackResult>(base + "/carrier/callbacks/original",
      { method: "POST", data, replayAfterRefresh: false }),
    routingQuery: (data: DispatchRoutingQuery) => request<DispatchRoutingQueryResult>(base + "/routing/query",
      { method: "POST", data, replayAfterRefresh: false }),
    pending: (data: DispatchPendingList) => request<DispatchPendingPage>(base + "/pending", { method: "POST", data }),
    origin: (data: DispatchSource) => request<DispatchOrigin>(base + "/origin", { method: "POST", data }),
    routes: (data: DispatchList) => request<DispatchPage>(base + "/routes", { method: "POST", data }),
    route: (data: DispatchRouteKey) => request<DispatchRouteDetail>(base + "/route", { method: "POST", data }),
    resources: (data: DispatchResourceList) => request<DispatchResourcePage>(base + "/resources", { method: "POST", data }),
    resource: (data: DispatchResourceKey) => request<DispatchResourceVersion>(base + "/resource", { method: "POST", data }),
    recordResource: (data: DispatchResourceCommand) => write("/resources/record", data),
    preview: (data: DispatchAssessment) => request<DispatchPreview>(base + "/preview", { method: "POST", data }),
    assign: (data: DispatchAssignment) => write("/assign", data),
    decide: (data: DispatchDecision) => write("/decide", data),
    execute: (data: DispatchExecution) => write("/execute", data),
    receiveReturn: (data: DispatchIntake) => write("/receive-return", data),
    cancel: (data: DispatchCancellation) => write("/cancel", data),
    original: (id: string) => request<DispatchReceipt>(base + "/operations/" + encodeURIComponent(id), { replayAfterRefresh: false })
  };
}
