/** 显式可选的工单AI请求端口；普通Core入口不加载AI或提供默认发布/权限。 */
export { createTicketsAiRequests, TICKETS_AI_INPUTS, type TicketsAiAction, type TicketsAiRequest,
  type TicketsAiRequests } from "./tickets-application.mjs";
export { TicketsAiHttpModule, TICKETS_AI_HTTP, createTicketsAiHttpContribution, createTicketsAiOpenApi,
  withTicketsAiRequest, type TicketsAiHttpRequest, type TicketsAiResponses } from "./tickets-http.mjs";
export { TICKETS_AI_DIAGNOSTIC_OPERATIONS } from './tickets-diagnostics.mjs';
export { createTicketsAiContribution, TICKETS_READ_INPUTS, TICKETS_READ_RESPONSES, TICKETS_READ_TOOLS, readTicketsCapability,
  ticketsReadCollaborationContract, type TicketsReadAction, type TicketsAiReadRequests } from './tickets-collaboration.mjs';
export { createTicketsCollaborationBasisReader, createTicketsReadCollaborationSources, TicketsCollaborationBasisSchema,
  type TicketsCollaborationBasis, type TicketsCollaborationOriginalSources } from './tickets-collaboration-sources.mjs';
export type { TicketsTransactionHost } from './tickets-start.mjs';
export type { TicketsCollaborationWakeup } from './tickets-collaboration-task.mjs';
export { createTicketsCollaborationRunner } from './tickets-collaboration-runner.mjs';
export { createTicketsCollaborationBackend, type TicketsCollaborationBackendInput,
  type TicketsCollaborationBackendOutcome } from './tickets-collaboration-backend.mjs';
