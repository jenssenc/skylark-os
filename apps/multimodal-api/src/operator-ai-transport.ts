/** 选装宿主沿用同版 Core 入口，与多 Core 组合共用同一套运输任务和发布政策。 */
export { OPERATOR_TRANSPORT_SUPPORTED_FEATURES, OPERATOR_TRANSPORT_TASK_PATHS, OperatorTransportTaskAction,
  OperatorTransportTaskPrepare, OperatorTransportTaskPreparationReceipt, OperatorTransportTaskCreation, OperatorTransportTaskReference,
  OperatorTransportTaskPrepared, OperatorTransportTaskCreated, OperatorTransportStepObservation, OperatorTransportTaskRunObservation,
  assertCarrierTaskActor, createOperatorTransportTaskRequests, type SelectedOperatorTransportTaskDatabase } from "@rental-os/multimodal-core/ai";
