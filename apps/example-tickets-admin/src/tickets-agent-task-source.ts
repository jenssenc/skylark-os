/** Shared Agent adapter for the selected Tickets host's original tasks, work items and deliveries.
 * Its transport does not prepare tasks or guess a conversation from a ticket. */
import { CORE_AI_TASK_WORKSPACE_REFERENCE_VERSION } from "@rental-os/core-contracts/ai";
import { TICKETS_AI_TASK_ATTENTION, TICKETS_AI_TASK_HTTP, TICKETS_START_TOOL, matchesTicketsOriginalReceipt,
  createTicketsReadCollaborationContract, type TicketsReadCollaborationDescriptor, type TicketsReadCollaborationTaskResponses } from "@rental-os/example-tickets-core/ai-http";
import { bindAiTaskMetadataWindow, isAiTaskAttentionPage, isAiTaskDeliveryPage, isAiTaskMetadataPage, isAiTaskMetadataQuery,
  type AiTaskAttentionQuery, type AiTaskAttentionSource, type AiTaskDeliverySource, type AiTaskMetadataQueryDraft } from "@rental-os/platform-contracts";
import type { PlatformAgentTaskSource } from "@rental-os/platform-admin/application";
import { ORIGINAL_TASK_METADATA_READ_WINDOW_MS } from "@rental-os/platform-admin/core";
import type { AdminRuntime } from "@rental-os/platform-admin/runtime";
import { watchTicketsTaskChanges } from "./tickets-task-changes";
import { readTicketsReadCollaborationStatus } from "./tickets-read-collaboration";
import type { TicketsReadCollaborationSelection } from "./tickets-collaboration-metadata";
import { readTicketsHistoryState, readTicketsReceiptQuery, ticketsHistoryRecordQuery, ticketsHistoryScope, ticketsHistoryState, ticketsTaskAttentionRecordQuery,
  ticketsTaskReceiptQuery } from "./tickets-task-history-location";

export const ticketsAgentTaskSource = { coreId: "example-tickets", id: "original-agent-tasks", pageId: "ai-tasks" } as const;
const ticketsTaskSceneLabel = { default: "开始处理工单", translations: { "en-US": "Start handling a ticket" } } as const;
export const ticketsReadCollaborationSceneLabel = { default: "工单与本人原操作双角色核对", translations: { "en-US": "Ticket and original operation verification" } } as const;

export function ticketsTaskSearchScenes(query: string, descriptor?: TicketsReadCollaborationDescriptor) {
  const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
  const term = normalize(query);
  const scenes = [[TICKETS_START_TOOL.scene, ticketsTaskSceneLabel], ...(descriptor ? [[descriptor.sceneCode, ticketsReadCollaborationSceneLabel] as const] : [])] as const;
  return term ? scenes.filter(([, label]) => [label.default, ...Object.values(label.translations)].some(name => normalize(name).includes(term))).map(([scene]) => scene) : [];
}

type ReadAction = "taskList" | "taskAttention" | "taskDeliveries" | "taskDeliveryPreview" | "result";

export function createTicketsAgentTaskSource(runtime: AdminRuntime, selection?: TicketsReadCollaborationSelection): PlatformAgentTaskSource & AiTaskAttentionSource & AiTaskDeliverySource {
  // 同一读取围栏复用一次状态请求；其他操作重新读取。名称缓存不包含成员事实或授权。
  const descriptions = new WeakMap<ReturnType<typeof fence>, Promise<TicketsReadCollaborationDescriptor | undefined>>();
  let knownDescriptor: TicketsReadCollaborationDescriptor | undefined;
  const describe = (lifetime: ReturnType<typeof fence>) => {
    if (!selection) return Promise.resolve(undefined);
    if (!descriptions.has(lifetime)) descriptions.set(lifetime, readTicketsReadCollaborationStatus(runtime, selection, lifetime.active, () => { lifetime.check(); return true; })
      .then(({ value }) => { lifetime.check(); knownDescriptor = value.descriptor; return value.descriptor; })
      .catch(error => {
        lifetime.check();
        if ((error as { response?: { status?: number } })?.response?.status === 404) return undefined;
        throw error;
      }));
    return descriptions.get(lifetime)!;
  };
  function fence(signal: AbortSignal, current: () => boolean) {
    const { tenant, user } = runtime.getSession(), epoch = runtime.currentSessionEpoch(), member = JSON.stringify(user);
    const active = AbortSignal.any([signal, runtime.currentSessionSignal()]);
    const check = () => {
      const now = runtime.getSession();
      if (active.aborted || !current() || epoch !== runtime.currentSessionEpoch() || !now.sessionVerified || !user?.id || !tenant?.tenantId
        || now.tenant?.tenantId !== tenant.tenantId || now.user?.id !== user.id || now.user.isSaasAdmin || now.user.mustChangePassword
        || JSON.stringify(now.user) !== member) throw Error("AI_SCOPE_CHANGED");
    };
    check();
    return { active, check, subjectId: user?.id, tenantId: tenant?.tenantId };
  }
  async function read<Action extends ReadAction>(action: Action, value: unknown,
    lifetime: ReturnType<typeof fence>): Promise<TicketsReadCollaborationTaskResponses[Action]> {
    const { active, check } = lifetime, descriptor = await describe(lifetime);
    check();
    const contract = descriptor ? createTicketsReadCollaborationContract(descriptor).task.http : TICKETS_AI_TASK_HTTP;
    const route = contract[action], data = route.body.safeParse(value);
    if (!data.success) throw Error("AI_INVALID_INPUT");
    const raw = await runtime.request<unknown>(`/cores/${ticketsAgentTaskSource.coreId}${route.path}`, {
      method: "post", data: data.data, signal: active, retryAuthentication: false,
    });
    check();
    const parsed = route.response.safeParse(raw);
    if (!parsed.success) throw Error("AI_RESOURCE_UNAVAILABLE");
    return parsed.data as TicketsReadCollaborationTaskResponses[Action];
  }
  async function list(query: AiTaskMetadataQueryDraft, signal: AbortSignal, current: () => boolean) {
    if (!isAiTaskMetadataQuery(query)) throw Error("AI_INVALID_INPUT");
    const { initiatorId, relation, sceneCode, ...request } = query;
    if (relation !== undefined) throw Error("AI_INVALID_INPUT");
    const lifetime = fence(signal, current);
    if (initiatorId !== undefined && initiatorId !== lifetime.subjectId) throw Error("AI_ACCESS_DENIED");
    const descriptor = await describe(lifetime), scenes: readonly string[] = [TICKETS_START_TOOL.scene, ...(descriptor ? [descriptor.sceneCode] : [])];
    const searchSceneCodes = [...new Set([...(request.searchSceneCodes ?? []), ...ticketsTaskSearchScenes(request.query ?? "", descriptor)])].sort();
    const selectedScene = sceneCode && scenes.includes(sceneCode) ? sceneCode : undefined;
    const page = await read("taskList", { ...request, ...(searchSceneCodes.length ? { searchSceneCodes } : {}),
      ...(descriptor && selectedScene ? { sceneCode: selectedScene } : {}) }, lifetime);
    if (!isAiTaskMetadataPage(page, { ...query, sceneCode: descriptor ? selectedScene : TICKETS_START_TOOL.scene })) throw Error("AI_RESOURCE_UNAVAILABLE");
    // 未登记场景仍先走原获权读取，不能把缺权/失败伪装成空页。
    if (sceneCode !== undefined && !scenes.includes(sceneCode)) return { items: [], nextCursor: null };
    return page;
  }
  async function readAttention(query: AiTaskAttentionQuery | Parameters<NonNullable<PlatformAgentTaskSource['readFilteredAttention']>>[0],
    signal: AbortSignal, current: () => boolean) {
    const page = await read("taskAttention", query, fence(signal, current));
    if (!isAiTaskAttentionPage(page, query, TICKETS_AI_TASK_ATTENTION.attentionKinds, TICKETS_AI_TASK_ATTENTION))
      throw Error("AI_RESOURCE_UNAVAILABLE");
    return page;
  }
  function returnView(state: unknown, taskId: string) {
    const scope = ticketsHistoryScope(runtime), view = readTicketsHistoryState(state, scope, taskId);
    if (!scope || !view) return;
    const selection = view.receipt ?? view.attention, { tenant, user } = runtime.getSession();
    if (selection && (selection.tenantId !== tenant?.tenantId || selection.subjectId !== user?.id)) return;
    return { scope, view };
  }
  return { ...ticketsAgentTaskSource, ...TICKETS_AI_TASK_ATTENTION, relations: ["initiator"], list, registeredSceneSearch: true,
    label: { default: "本人任务", translations: { "en-US": "Tasks I started" } },
    get sceneLabels() { return { [TICKETS_START_TOOL.scene]: ticketsTaskSceneLabel, ...(knownDescriptor ? { [knownDescriptor.sceneCode]: ticketsReadCollaborationSceneLabel } : {}) }; },
    subscribeAttentionChanges: listener => watchTicketsTaskChanges(runtime, listener),
    taskAttentionRecordQuery: ticketsTaskAttentionRecordQuery,
    taskListReturnState(state, taskId) {
      const restored = returnView(state, taskId);
      return restored && ticketsHistoryState(restored.scope, restored.view, taskId);
    },
    taskRecordReturnQuery(state, taskId) {
      const restored = returnView(state, taskId);
      return restored && ticketsHistoryRecordQuery(restored.view);
    },
    readAttention, readFilteredAttention: readAttention,
    async readDeliveries(signal, current) {
      const page = await read("taskDeliveries", {}, fence(signal, current));
      if (!isAiTaskDeliveryPage(page)) throw Error("AI_RESOURCE_UNAVAILABLE");
      return page;
    },
    deliveryNavigation: {
      async readPreview(signal, current) {
        const lifetime = fence(signal, current), { tenantId, subjectId } = lifetime;
        if (!tenantId || !subjectId) throw Error("AI_SCOPE_CHANGED");
        const value = await read("taskDeliveryPreview", {}, lifetime);
        if (!isAiTaskDeliveryPage(value.page)) throw Error("AI_RESOURCE_UNAVAILABLE");
        return { page: value.page, locations: value.receiptReferences.map(reference => ({ taskId: reference.taskId,
          kind: "original_core_receipt", query: [ticketsTaskReceiptQuery({ ...reference, tenantId, subjectId })] })) };
      },
      async recheck(task, location, signal, current) {
        if (location.taskId !== task.taskId || location.kind !== "original_core_receipt") throw Error("AI_INVALID_INPUT");
        const query = new URLSearchParams([["taskId", task.taskId], ...location.query.map(([key, value]) => [key, value])]);
        const reference = readTicketsReceiptQuery(query, task.taskId), lifetime = fence(signal, current);
        if (!reference || reference.tenantId !== lifetime.tenantId || reference.subjectId !== lifetime.subjectId) throw Error("AI_SCOPE_CHANGED");
        let until = Infinity;
        const readTask = async () => {
          const request = { taskIds: [task.taskId], limit: 1 }, started = performance.now();
          const page = await read("taskList", request, lifetime);
          if (!isAiTaskMetadataPage(page, request) || page.nextCursor !== null) throw Error("AI_RESOURCE_UNAVAILABLE");
          const [row] = bindAiTaskMetadataWindow(page, started, ORIGINAL_TASK_METADATA_READ_WINDOW_MS).records;
          if (!row) throw Error("AI_ACCESS_DENIED");
          until = Math.min(until, row.until);
          if (until <= performance.now() || JSON.stringify(row.task) !== JSON.stringify(task)) throw Error("AI_REVISION_CONFLICT");
        };
        await readTask();
        const result = await read("result", { taskId: task.taskId }, lifetime);
        if ("kind" in result) throw Error("AI_REVISION_CONFLICT");
        if (result.taskRevision !== task.revision || result.taskStatus !== task.status || !matchesTicketsOriginalReceipt(result, reference)
          || result.originalReceipt?.ticket.tenantId !== lifetime.tenantId) throw Error("AI_REVISION_CONFLICT");
        await readTask();
        lifetime.check();
      },
    },
    async workspace(taskId, signal, current) {
      const started = performance.now();
      const page = await list({ taskIds: [taskId], limit: 1 }, signal, current);
      if (page.nextCursor !== null) throw Error("AI_RESOURCE_UNAVAILABLE");
      const row = bindAiTaskMetadataWindow(page, started, ORIGINAL_TASK_METADATA_READ_WINDOW_MS).records[0];
      if (!row) throw Error("AI_ACCESS_DENIED");
      if (!(row.until > performance.now()) || signal.aborted || !current()) throw Error("AI_SCOPE_CHANGED");
      const { task } = row;
      return { referenceVersion: CORE_AI_TASK_WORKSPACE_REFERENCE_VERSION, taskId: task.taskId,
        sceneCode: task.sceneCode, sceneVersion: task.sceneVersion, conversation: null, execution: "read_only_no_start_no_dispatch" };
    },
  };
}
