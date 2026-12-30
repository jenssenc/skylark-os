/** 普通宿主在原事务内消费的运输端口。实际 Task、计量和审批实现只由选装入口提供。 */
import type { AiExecutionContext } from "@rental-os/platform-contracts/ai-gateway";
import type { AiFactReference, AiStepStateDraft, AiTaskStateDraft } from "@rental-os/platform-contracts/ai-task";
import type { z } from "zod";
import type { TransportDraftResult } from "./contracts";
import type { MultimodalOrdersService } from "../../orders/service";
import type { MultimodalTransportPlansService } from "../../transport-plans/service";
import type { MultimodalWaybillsService } from "../../waybills/service";
import type { MultimodalContainersService } from "../../handovers/containers/service";
import type { MultimodalExceptionsService } from "../../exceptions/service";
import type { MultimodalResourceSafetyService } from "../../resource-safety/service";
import type { MultimodalCarrierPolicyService } from "../../optimization/policy-service";
import type { MultimodalRouteSearchService } from "../../optimization/route-service";
import type { MultimodalPlanEtaService } from "../../optimization/eta-service";
import type { MultimodalCapacityObservationService } from "../../optimization/capacity-service";
import type { MultimodalTransportEventDraftService } from "../../waybills/event-drafts/service";
import type { CustomerOrderTransportService } from "../../orders/customer-transport/service";
import type { MultimodalBillingService } from "../../billing/service";
import type { MultimodalBenefitsService } from "../../benefits/service";

/** 只消费当前签名 Task 的两种复核，事务类型由宿主传入。 */
export interface OperatorTransportAuthority<Native> {
  readonly audience: "operator";
  assertCurrent(): void;
  actionOn(tx: Native, taskId: string, action: "transition_task" | "read_step_terminal"): Promise<AiExecutionContext>;
}
export type OperatorTransportTaskLocation = Pick<AiTaskStateDraft, "taskId"> & Pick<AiStepStateDraft, "stepId" | "runId" | "actionId"> & {
  inputRef: string; fingerprint: string;
  sceneCode: string; sceneVersion: string; registrationRef: string; policyRevision: number;
};

export interface TransportToolServices {
  orders: MultimodalOrdersService; plans: MultimodalTransportPlansService; waybills: MultimodalWaybillsService; containers: MultimodalContainersService;
  exceptions: MultimodalExceptionsService; safety: MultimodalResourceSafetyService;
  /** 仅带入实际已接的原政策服务；缺失不表示停用，也不能补空成功。 */
  policies?: MultimodalCarrierPolicyService;
  routes?: Pick<MultimodalRouteSearchService, "preview">;
  etas?: Pick<MultimodalPlanEtaService, "get">;
  capacities?: Pick<MultimodalCapacityObservationService, "observe">;
  eventDrafts?: Pick<MultimodalTransportEventDraftService, "save">;
  customerTransport?: Pick<CustomerOrderTransportService, "read">;
  /** 原企业计价与权益预览；两者须由当前 Task 的同一 Native 服务装配，不新建 HTTP 客户端。 */
  billing?: Pick<MultimodalBillingService, "calculate">;
  benefits?: Pick<MultimodalBenefitsService, "preview">;
}
/** 原executionAuthority在同Native供给的Core范围定位；只用于核对Task投影，不授业务读写权。 */
export interface TransportCoreScope {
  tenantId: string; userId: string; dataScope: "all" | "organization" | "own"; organizationId: string | null;
}

export type TransportDraftStep = { id: string; scopeId: string; taskId: string; runId: string; actionId: string; inputRef: string | null; requestFingerprint: string; toolCode: string; toolVersion: string };
export interface TransportDraftEvidenceRequest extends TransportDraftStep { input: unknown; operationId: string; enterpriseId: string; expectedRevision: number; recordId?: string }
export type TransportDraftObservation = { status: "recorded"; result: z.infer<typeof TransportDraftResult>; fact: AiFactReference }
  | { status: "unavailable" }
  | { status: "not_dispatched"; operationId: string; fingerprint: string; witnessRef: string; witnessHash: string };
export interface TransportDraftReader<Native> {
  /** 必须核当前Core企业／对象／字段权限与原命令、收据及不可变对象。not_dispatched只接受原持久未派发证据，缺收据不能产生它。 */
  readDraftObservationIn(tx: Native, context: AiExecutionContext, request: TransportDraftEvidenceRequest): Promise<TransportDraftObservation>;
}
