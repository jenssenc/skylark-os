/** 调度查询只读原对象。核定丢失响应后只按原操作号查回，身份更新不重放写入。 */
import type { DispatchAssessment, DispatchAssignment, DispatchCancellation, DispatchDecision, DispatchExecution, DispatchPreview,
  DispatchIntake, DispatchOrigin, DispatchReceipt, DispatchResourceCommand, DispatchResourceKey, DispatchResourceList,
  DispatchList, DispatchPage, DispatchPendingList, DispatchPendingPage, DispatchResourcePage, DispatchResourceVersion, DispatchRouteKey, DispatchRouteDetail,
  DispatchSource } from "../../src/transport-dispatch";
import type { RentalStaffClientPorts } from "./ports";

const base = "/rental/v1/dispatch";

export function createRentalStaffDispatchApi({ request }: RentalStaffClientPorts) {
  const write = (suffix: string, data: DispatchResourceCommand | DispatchAssignment | DispatchDecision | DispatchCancellation | DispatchExecution | DispatchIntake) =>
    request<DispatchReceipt>(base + suffix, { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false });
  return {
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
