/** 员工和后台均由宿主提供当前授权，请求失去结果时只能核对原操作号。 */
import type { PreventiveAssetQuery, PreventiveAssetSchedule, PreventiveCommand, PreventiveDue, PreventiveList, PreventiveListInput, PreventiveOptions, PreventivePreview,
  PreventivePreviewInput, PreventiveReceipt, PreventiveView } from "../src/preventive-maintenance";
import type { RentalStaffClientPorts } from "./staff/ports";
import type { PreventiveExecution, PreventiveExecutionReceipt, PreventiveWorkView } from "../src/preventive-execution";

const base = "/rental/v1/preventive";
export function createRentalStaffPreventiveApi({ request }: RentalStaffClientPorts) {
  const executionOriginal = (id: string) => request<PreventiveExecutionReceipt>(base + "/executions/" + encodeURIComponent(id), { replayAfterRefresh: false });
  return {
    options: (locationId: string) => request<PreventiveOptions>(base + "/options/" + encodeURIComponent(locationId)),
    list: (data: PreventiveListInput) => request<PreventiveList>(base + "/list", { method: "POST", data }),
    assetSchedule: (data: PreventiveAssetQuery) => request<PreventiveAssetSchedule>(base + "/asset-schedule", { method: "POST", data }),
    detail: (id: string, revision?: number) => request<PreventiveView>(base + "/plans/" + encodeURIComponent(id)
      + (revision === undefined ? "" : "/versions/" + revision)),
    preview: (data: PreventivePreviewInput) => request<PreventivePreview>(base + "/preview", { method: "POST", data }),
    command: (data: PreventiveCommand) => request<PreventiveReceipt>(base + "/" + encodeURIComponent(data.action),
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    original: (id: string) => request<PreventiveReceipt>(base + "/operations/" + encodeURIComponent(id), { replayAfterRefresh: false }),
    work: (id: string) => request<PreventiveWorkView>(base + "/work/" + encodeURIComponent(id)),
    execute: (data: PreventiveExecution) => request<PreventiveExecutionReceipt>(base + "/" + encodeURIComponent(data.action),
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    executionOriginal,
    // 自动安排只认该周期的第一次单件安排。取消后人工重排的工单不能替代原收据。
    async automaticOriginal(row: PreventiveDue): Promise<PreventiveExecutionReceipt> {
      const { automaticOperationId, cycleId } = row;
      if (row.target.kind !== "asset" || !row.pendingRevision || !/^[0-9a-f]{64}$/.test(cycleId)
        || automaticOperationId !== "pm_auto_" + cycleId) return { status: "unknown" };
      const result = await executionOriginal(automaticOperationId);
      if (result.status === "unknown" || result.operationId !== automaticOperationId || result.action !== "arrange") return { status: "unknown" };
      if (result.status === "rejected") return result;
      if (result.status !== "committed" || !result.workOrderId || result.controlId !== null || result.cycles?.length !== 1
        || result.cycles[0]?.cycleId !== cycleId || result.cycles[0].revision !== 1) return { status: "unknown" };
      return result;
    }
  };
}
