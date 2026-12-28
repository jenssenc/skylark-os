/** 工作台只登记本人原承运任务。列表仅含元数据，打开方案前再次核对原成果定位。 */
import { CORE_AI_TASK_WORKSPACE_REFERENCE_VERSION } from "@rental-os/core-contracts/ai";
import { AI_TASK_ATTENTION_PAGE_SIZE, AI_TASK_DELIVERY_WINDOW, isAiTaskMetadataPage, isAiTaskMetadataQuery, projectAiTaskPreviewMetadata,
  type AiTaskAttentionSource, type AiTaskDeliverySource, type AiTaskMetadataQueryDraft } from "@rental-os/platform-contracts";
import type { PlatformAgentContribution, PlatformAgentTaskSource } from "@rental-os/platform-admin/application";
import type { AdminRuntime } from "@rental-os/platform-admin/runtime";
import { freightJournal } from "./freight-journal";
import { MULTIMODAL_CORE_ID as coreId } from "@rental-os/multimodal-core/contracts";
import { freightCapability, freightDirectory, freightHttp, freightPreset, freightScene as scene, FreightObservation } from "../src/ai/transport/workbench-contracts";
import { FreightPreparation } from "./freight-preparation";
import { watchPreset, watchCapability } from "../src/ai/transport/watch-contracts";
import { createFreightMandates, FreightWatchPreparation } from "./freight-watch";
import { z } from "zod";
import { RouteCandidate } from "../src/optimization/route-contracts";

export function createFreightPreparation(): PlatformAgentContribution {
  return { version: 1, coreId, agentDirectory: freightDirectory,
    preparations: [{ ...freightPreset, capability: freightCapability, Panel: FreightPreparation },
      { ...watchPreset, capability: watchCapability, Panel: FreightWatchPreparation }],
    references: ["orders-detail", "transport-plans-order", "route-search-create"].map(pageId => ({
      pageId, kind: "record", resourceType: "transport-contract", skills: [freightPreset.presetId] })),
    presentation: en => ({ "freight-preparation": { icon: "vehicle", manualPages: [
      { coreId, pageId: "orders", label: en ? "Contracts" : "运输合同", icon: "orders" },
      { coreId, pageId: "route-searches", label: en ? "Route comparison" : "线路组合", icon: "vehicle" },
      { coreId, pageId: "waybills", label: en ? "Waybills" : "运单", icon: "vehicle" },
    ] } }),
  };
}

const root = "/cores/multimodal/";
export const freightPageSize = 10;
const progressPosition = z.object({
  section: z.enum(["fulfillment", "plan", "commission", "waybills", "tracking", "eta", "delivery"]),
  offset: z.number().int().min(0).max(1000000).multipleOf(freightPageSize),
}).strict().refine(value => value.section !== "fulfillment" || value.offset === 0);
export type FreightProgressPosition = z.infer<typeof progressPosition>;
const returnTo = z.union([z.literal("routes"), progressPosition]);

/** 只恢复页签和列表位置，记录与办理资格须沿原合同重新读取。 */
export function freightReturnPosition(search: URLSearchParams) {
  const sections = search.getAll("freightSection"), offsets = search.getAll("offset");
  if (!sections.length && !offsets.length) return;
  if (sections.length !== 1 || !search.has("resultId")) throw Error("AI_INVALID_INPUT");
  if (sections[0] === "routes" && !offsets.length) return "routes" as const;
  if (offsets.length !== 1 || !/^(0|[1-9][0-9]{0,6})$/.test(offsets[0])) throw Error("AI_INVALID_INPUT");
  return progressPosition.parse({ section: sections[0], offset: Number(offsets[0]) });
}

const returnSelection = z.object({ freightResult: z.object({ taskId: FreightObservation.shape.taskId,
  taskRevision: FreightObservation.shape.taskRevision, resultId: FreightObservation.shape.resultId.unwrap(),
  candidateKey: RouteCandidate.shape.key.optional(), returnTo: returnTo.optional() }).strict() }).strip();
function selectionForTask(state: unknown, taskId: string) {
  const parsed = returnSelection.safeParse(state);
  if (parsed.success && parsed.data.freightResult.taskId === taskId) return parsed.data;
}
type Source = PlatformAgentTaskSource & AiTaskDeliverySource & AiTaskAttentionSource;
type Navigation = NonNullable<Source["deliveryNavigation"]>;
export function freightAttention(row: z.infer<typeof FreightObservation>) {
  const recovery = row.next === "recover" || row.next === "terminal" && row.accounting !== "recorded" && row.accounting !== "uninitialized";
  if (!recovery && !["continue", "manual", "closed"].includes(row.next)
    && row.status !== "failed" && row.status !== "partially_succeeded") return;
  return { kind: recovery ? "exception" as const : "handoff" as const,
    id: row.runId, revision: row.runRevision, expiresAt: null };
}

export function freightFocus({ taskRevision, original }: Pick<Parameters<NonNullable<Source["taskAttentionManagementQuery"]>>[0], "taskRevision" | "original">) {
  if (original.kind !== "exception" && original.kind !== "handoff") return;
  return ["freightRun", JSON.stringify([taskRevision, original.kind, original.id, original.revision])] as const;
}

export function freightMetadata(response: unknown, filter: AiTaskMetadataQueryDraft) {
  if (!isAiTaskMetadataPage(response, filter) || !response.readValidity || response.items.some(task =>
    task.sceneCode !== scene.code || task.sceneVersion !== scene.version)) throw Error("AI_RESOURCE_UNAVAILABLE");
  return response;
}

export function createFreightTaskSources(runtime: AdminRuntime): readonly Source[] {
  const journal = freightJournal(runtime);
  const list: Source["list"] = async (filter, request, current) => {
    const signal = AbortSignal.any([request, runtime.currentSessionSignal()]);
    if (!current() || signal.aborted || filter.relation || !isAiTaskMetadataQuery(filter)) throw Error("AI_SCOPE_CHANGED");
    const response = await runtime.request(root + freightHttp.freightQuery.path, { method: "post", data: filter, signal });
    if (signal.aborted || !current()) throw Error("AI_SCOPE_CHANGED");
    return freightMetadata(response, filter);
  };
  const observe = async (query: AiTaskMetadataQueryDraft, request: AbortSignal, current: () => boolean) => {
    const signal = AbortSignal.any([request, runtime.currentSessionSignal()]);
    const page = await list(query, signal, current);
    if (page.nextCursor === query.cursor || query.taskIds && page.nextCursor) throw Error("AI_REVISION_CONFLICT");
    const results = await Promise.allSettled(page.items.map(async task => {
      const row = FreightObservation.parse(await runtime.request(root + freightHttp.freightObservation.path,
        { method: "post", data: { taskId: task.taskId }, signal }));
      if (row.taskId !== task.taskId || row.taskRevision !== task.revision || row.status !== task.status
        || (row.resultId === null) !== (row.observedAt === null)
        || Date.parse(row.visibleUntil) <= Date.parse(row.checkedAt)) throw Error("AI_REVISION_CONFLICT");
      return { task, row };
    }));
    if (!current() || signal.aborted) throw Error("AI_SCOPE_CHANGED");
    const fresh = page.items.length ? await list(query, signal, current) : page;
    if (!fresh.readValidity) throw Error("AI_RESOURCE_UNAVAILABLE");
    const candidates = results.flatMap(item => item.status === "fulfilled" ? [item.value] : []);
    const bounds = new Map(candidates.map(({ row }) => [row.taskId, row.visibleUntil]));
    const verified = projectAiTaskPreviewMetadata(candidates, page, { ...fresh, readValidity: { ...fresh.readValidity,
      items: fresh.readValidity.items.map(item => {
        const until = bounds.get(item.taskId);
        return until && Date.parse(until) < Date.parse(item.metadataUntil) ? { ...item, metadataUntil: until } : item;
      }) } });
    return { ...verified, incomplete: verified.incomplete || candidates.length !== results.length };
  };
  const kind = "original_saved_output" as const;
  const pending = async (query: Parameters<NonNullable<Source["readFilteredAttention"]>>[0], signal: AbortSignal,
    current: () => boolean, taskId?: string) => {
    if (taskId && query.cursor) throw Error("AI_INVALID_INPUT");
    const filter = taskId ? { taskIds: [taskId], limit: 1 } : { ...query, limit: AI_TASK_ATTENTION_PAGE_SIZE };
    const { items, readValidity, ...page } = await observe(filter, signal, current);
    // 指向本人的原运行版本。在途领取不催办，确认中断后只提供核对或人工接管入口。
    const entries = items.flatMap(({ task, row }) => {
      const original = freightAttention(row);
      return original ? [{ task, original }] : [];
    });
    const ids = new Set(entries.map(({ task }) => task.taskId));
    return { ...page, items: entries, readValidity: readValidity && { ...readValidity,
      items: readValidity.items.filter((_, index) => ids.has(items[index].task.taskId)) } };
  };
  const readPage: Required<Navigation>["readPage"] = async (query, signal, current) => {
    const { items, readValidity, nextCursor, incomplete } = await observe({ ...query, limit: AI_TASK_DELIVERY_WINDOW }, signal, current);
    const locations = items.flatMap(({ task, row }) => row.resultId ? [{ taskId: task.taskId, kind,
      query: [["resultId", row.resultId], ["revision", String(task.revision)]] as const }] : []);
    const entries = items.flatMap(({ task, row }) => row.observedAt ? [{ task, observations: [{ kind, observedAt: row.observedAt }] }] : []);
    return { locations, nextCursor, page: { items: entries, incomplete, hasMore: nextCursor !== null,
      readValidity: readValidity && { ...readValidity, items: readValidity.items.filter((_, index) => items[index].row.resultId) } } };
  };
  return [{ id: "freight", coreId, pageId: "freight-task", registeredSceneSearch: true, resultWorkspace: true,
    mandates: createFreightMandates(runtime),
    sceneLabels: { [scene.code]: { default: "运输安排", translations: { "en-US": "Route planning" } } },
    label: { default: "运输助手", translations: { "en-US": "Transport" } }, taskBinding: { ...freightPreset, scene }, list,
    attentionKinds: ["exception", "handoff"], readFilteredAttention: pending,
    taskAttentionManagementQuery: freightFocus, taskAttentionRecordQuery: freightFocus,
    readAttention: ({ cursor, taskId }, signal, current) => pending(cursor ? { cursor } : {}, signal, current, taskId),
    taskListReturnState: selectionForTask,
    taskRecordReturnQuery(state, taskId) {
      const record = selectionForTask(state, taskId)?.freightResult;
      if (!record) return;
      const pairs: [string, string][] = [["resultId", record.resultId], ["revision", String(record.taskRevision)]];
      if (record.candidateKey) pairs.push(["candidate", record.candidateKey]);
      if (record.returnTo === "routes") pairs.push(["freightSection", "routes"]);
      else if (record.returnTo) pairs.push(["freightSection", record.returnTo.section], ["offset", String(record.returnTo.offset)]);
      return pairs;
    },
    async workspace(taskId, signal, current) {
      const page = await list({ taskIds: [taskId], limit: 1 }, signal, current);
      if (page.items.length !== 1 || page.nextCursor || page.items[0].taskId !== taskId) throw Error("AI_ACCESS_DENIED");
      return { referenceVersion: CORE_AI_TASK_WORKSPACE_REFERENCE_VERSION, taskId, sceneCode: scene.code,
        sceneVersion: scene.version, conversation: null, execution: "read_only_no_start_no_dispatch" };
    },
    assignmentReceipt: { managePending: true, pending: journal.pending, subscribe: journal.subscribe, async read(operationId, request) {
      const signal = AbortSignal.any([request, runtime.currentSessionSignal()]), key = journal.key();
      const current = () => !!key && key === journal.key() && operationId === journal.pending() && !signal.aborted;
      if (!current()) throw Error("AI_SCOPE_CHANGED");
      const { path, response } = freightHttp.freightLocator;
      const receipt = response.parse(await runtime.request(root + path, { method: "post", data: { operationId }, signal }));
      if (!current() || receipt.operationId !== operationId || !receipt.taskId) throw Error("AI_RESULT_UNKNOWN");
      return { operationId, taskId: receipt.taskId };
    } },
    readDeliveries: async (signal, current) => (await readPage({}, signal, current)).page,
    deliveryNavigation: { readPage, readPreview: (signal, current) => readPage({}, signal, current),
      readScenePreview: (sceneCode, signal, current) => readPage({ sceneCode }, signal, current),
      async recheck(task, location, signal, current) {
        const { items } = await observe({ taskIds: [task.taskId], limit: 1 }, signal, current);
        const row = items[0]?.row;
        if (!row?.resultId || location.taskId !== task.taskId || row.taskId !== task.taskId || row.status !== task.status
          || location.kind !== kind || row.taskRevision !== task.revision || location.query.length !== 2
          || !location.query.some(([name, value]) => name === "resultId" && value === row.resultId)
          || !location.query.some(([name, value]) => name === "revision" && value === String(row.taskRevision)))
          throw Error("AI_REVISION_CONFLICT");
      } },
  }];
}
