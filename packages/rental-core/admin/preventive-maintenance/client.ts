/**
 * Rental 预防性养护（REX-PM-01～PM-06）HTTP 客户端适配，复用宿主唯一认证请求通道。
 * 所有写命令均禁用自动重试认证（retryAuthentication: false）并携带稳定 operationId，失应答按原键只读核对。
 */
import type {
  AcceptPmObligationRequest,
  AdoptLegacyPmPlanRequest,
  DeferPmObligationRequest,
  PmObligationEvent,
  PmOperationReceipt,
  PmPlanActivationPreview,
  PmPlanEvent,
  PmPlanStateCommand,
  PmWorkspaceOverview,
  RecordPmExecutionRequest,
  RecordPmReadingAdjustmentRequest,
  ResolvePmReadingReviewRequest,
  SavePmContractorRequest,
  SavePmPlanDraftRequest,
  ScanPmObligationsRequest,
  SchedulePmObligationRequest,
  VerifyPmBaselineRequest,
} from "@rental-os/rental-core";
import type { AdminRequestOptions, AdminRuntime } from "@rental-os/platform-admin/runtime";

type ReadOptions = Pick<AdminRequestOptions, "signal">;
const BASE = "/rental/v1/preventive-maintenance";

export function createRentalPreventiveMaintenanceApi(request: AdminRuntime["request"]) {
  return {
    overview: (options?: ReadOptions) =>
      request<PmWorkspaceOverview>(`${BASE}/overview`, options),
    activationPreview: (planId: string, options?: ReadOptions) =>
      request<PmPlanActivationPreview>(`${BASE}/plans/${encodeURIComponent(planId)}/activation-preview`, options),
    planHistory: (planId: string, options?: ReadOptions) =>
      request<PmPlanEvent[]>(`${BASE}/plans/${encodeURIComponent(planId)}/history`, options),
    obligationHistory: (obligationId: string, options?: ReadOptions) =>
      request<PmObligationEvent[]>(`${BASE}/obligations/${encodeURIComponent(obligationId)}/history`, options),
    readReceipt: (operationId: string, action: string, targetId: string, options?: ReadOptions) =>
      request<PmOperationReceipt>(`${BASE}/operations/${encodeURIComponent(operationId)}`, {
        ...options,
        params: { action, targetId },
        retryAuthentication: false,
      }),
    createPlanDraft: (data: SavePmPlanDraftRequest) =>
      request<PmOperationReceipt>(`${BASE}/plans`, { method: "post", data, retryAuthentication: false }),
    updatePlanDraft: (planId: string, data: SavePmPlanDraftRequest) =>
      request<PmOperationReceipt>(`${BASE}/plans/${encodeURIComponent(planId)}/draft`, {
        method: "put",
        data,
        retryAuthentication: false,
      }),
    adoptLegacyPlan: (data: AdoptLegacyPmPlanRequest) =>
      request<PmOperationReceipt>(`${BASE}/plans/adopt-legacy`, { method: "post", data, retryAuthentication: false }),
    changePlanState: (planId: string, action: "publish" | "pause" | "resume" | "retire", data: PmPlanStateCommand) =>
      request<PmOperationReceipt>(`${BASE}/plans/${encodeURIComponent(planId)}/${action}`, {
        method: "post",
        data,
        retryAuthentication: false,
      }),
    verifyBaseline: (data: VerifyPmBaselineRequest) =>
      request<PmOperationReceipt>(`${BASE}/baselines/verify`, { method: "post", data, retryAuthentication: false }),
    scanObligations: (data: ScanPmObligationsRequest) =>
      request<PmOperationReceipt>(`${BASE}/obligations/scan`, { method: "post", data, retryAuthentication: false }),
    scheduleObligation: (obligationId: string, data: SchedulePmObligationRequest) =>
      request<PmOperationReceipt>(`${BASE}/obligations/${encodeURIComponent(obligationId)}/schedule`, {
        method: "post",
        data,
        retryAuthentication: false,
      }),
    deferObligation: (obligationId: string, data: DeferPmObligationRequest) =>
      request<PmOperationReceipt>(`${BASE}/obligations/${encodeURIComponent(obligationId)}/defer`, {
        method: "post",
        data,
        retryAuthentication: false,
      }),
    recordExecution: (obligationId: string, data: RecordPmExecutionRequest) =>
      request<PmOperationReceipt>(`${BASE}/obligations/${encodeURIComponent(obligationId)}/execution`, {
        method: "post",
        data,
        retryAuthentication: false,
      }),
    acceptObligation: (obligationId: string, data: AcceptPmObligationRequest) =>
      request<PmOperationReceipt>(`${BASE}/obligations/${encodeURIComponent(obligationId)}/accept`, {
        method: "post",
        data,
        retryAuthentication: false,
      }),
    cancelObligation: (obligationId: string, data: PmPlanStateCommand) =>
      request<PmOperationReceipt>(`${BASE}/obligations/${encodeURIComponent(obligationId)}/cancel`, {
        method: "post",
        data,
        retryAuthentication: false,
      }),
    recordReadingAdjustment: (data: RecordPmReadingAdjustmentRequest) =>
      request<PmOperationReceipt>(`${BASE}/reading-adjustments`, { method: "post", data, retryAuthentication: false }),
    resolveReadingReview: (adjustmentId: string, data: ResolvePmReadingReviewRequest) =>
      request<PmOperationReceipt>(`${BASE}/reading-adjustments/${encodeURIComponent(adjustmentId)}/resolve`, {
        method: "post",
        data,
        retryAuthentication: false,
      }),
    createContractor: (data: SavePmContractorRequest) =>
      request<PmOperationReceipt>(`${BASE}/contractors`, { method: "post", data, retryAuthentication: false }),
    updateContractor: (contractorId: string, data: SavePmContractorRequest) =>
      request<PmOperationReceipt>(`${BASE}/contractors/${encodeURIComponent(contractorId)}`, {
        method: "put",
        data,
        retryAuthentication: false,
      }),
  };
}

export type RentalPreventiveMaintenanceApi = ReturnType<typeof createRentalPreventiveMaintenanceApi>;
