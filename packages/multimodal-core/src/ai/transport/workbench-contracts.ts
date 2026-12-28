/** 运输助手只比较一份已确认合同的线路。正式采用、拆单与签收沿原业务办理。 */
import { z } from "zod";
import { defineCoreAgentDirectory } from "@rental-os/core-contracts/ai";
import { isAiTaskMetadataPage, isAiTaskMetadataQuery, type AiTaskMetadataPageDraft, type AiTaskMetadataQueryDraft } from "@rental-os/platform-contracts";
import { AI_TASK_STATUSES_DRAFT } from "@rental-os/platform-contracts/ai-task";
import { Id, Revision } from "../../enterprise-contracts";
import { PreviewRouteSearch, RouteCandidate, RouteLegObservation, RouteSearchPreview } from "../../optimization/route-contracts";
import { DemandCargo } from "../../orders/contracts";
import { TransportReference } from "../../transport-resources/contracts";
import { watchPreset, type FreightWatchSource } from "./watch-contracts";

export const freightScene = { code: "multimodal.carrier", version: "1" } as const;
export const freightTool = { code: "multimodal.route.compare", version: "1" } as const;
export const freightCapability = { id: freightTool.code, version: "1.0.0" } as const;
export const freightPreset = { presetId: "freight-plan", templateVersion: "1.0.0" } as const;
export const freightDirectory = defineCoreAgentDirectory({ version: 1, coreId: "multimodal", assistants: [{
  id: "freight-preparation", name: { default: "运输助手", translations: { "en-US": "Transport assistant" } },
  description: { default: "按原合同和运力比较线路，跟踪计划与运输进度。", translations: { "en-US": "Compare routes and check shipment progress." } },
  skills: [freightPreset.presetId, watchPreset.presetId]
}] });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const FreightConfiguration = z.object({ templateVersion: z.literal(freightPreset.templateVersion),
  templateDigest: digest, configurationRevision: Revision }).strict();
export const FreightRequest = z.object({ enterpriseId: Id, query: PreviewRouteSearch }).strict();
const operation = z.object({ operationId: Id }).strict();
const task = z.object({ taskId: Id }).strict();
const originalRun = task.extend({ runId: Id, taskRevision: Revision, runRevision: Revision });
const execution = originalRun.extend({ intent: z.enum(["start", "continue", "recover"]) });
export type FreightRun = z.infer<typeof originalRun>;
export type FreightExecution = z.infer<typeof execution>;
const create = operation.extend({ configuration: FreightConfiguration, request: FreightRequest }).strict();
const receipt = operation.extend({ state: z.enum(["not_observed", "prepared", "invalidated", "created", "closed", "unknown"]),
  taskId: Id.nullable(), request: FreightRequest.nullable(), expiresAt: z.string().datetime().nullable() }).strict();
const observation = RouteSearchPreview.pick({ orderId: true, orderRevision: true, orderNumber: true, enterpriseId: true,
  projectId: true, readyFrom: true, requestedArrivalAt: true, promisedArrivalAt: true, originalSalesAmount: true,
  coverage: true, issues: true, evaluatedAt: true, basisHash: true });
// 只返回当时释放的候选和时间，线路引用留在服务端逐项复权。
const leg = RouteLegObservation.pick({ route: true, legIndex: true, mode: true, from: true, to: true,
  fromTitle: true, toTitle: true, departureAt: true, arrivalAt: true, readyAt: true, schedule: true, trip: true, state: true });
const candidate = RouteCandidate.pick({ key: true, state: true, rank: true, arrivalAt: true, transfers: true,
  cost: true, score: true }).extend({ legs: z.array(leg).min(1).max(12), issues: RouteCandidate.shape.issues.max(1300) });
export const FreightComparison = observation.extend({ page: z.object({ total: z.number().int().min(0).max(100), hasMore: z.boolean(),
  rows: z.array(candidate).max(20) }).strict() });
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usage = z.array(z.object({ resource: z.enum(["steps", "calls", "active_ms", "output_bytes"]),
  limit: counter.positive(), consumed: counter, reserved: counter, pending: counter, remaining: counter }).strict()).length(4);
export const FreightRecord = task.extend({ request: FreightRequest, runId: Id, taskRevision: Revision, runRevision: Revision,
  resourceUsage: usage.nullable(), accounting: z.enum(["uninitialized", "pending", "reserved", "recorded", "unavailable"]),
  canCancel: z.boolean(),
  next: z.enum(["start", "continue", "recover", "active", "closed", "manual", "terminal"]),
  status: z.enum(AI_TASK_STATUSES_DRAFT), checkedAt: z.string().datetime(), visibleUntil: z.string().datetime(),
  stepId: Id.nullable(), resultId: Id.nullable(), observedAt: z.string().datetime().nullable(), comparison: FreightComparison.nullable(),
  routeWindow: z.object({ from: TransportReference, to: TransportReference, readyFrom: z.string().datetime(),
    until: z.string().datetime() }).strict().nullable(), currentBasis: z.boolean(),
  cargo: z.array(DemandCargo.pick({ lineId: true, title: true, quantity: true, unit: true })).max(100).nullable() }).strict();
export type FreightRecord = z.infer<typeof FreightRecord>;
export const FreightObservation = FreightRecord.pick({ taskId: true, status: true, taskRevision: true, checkedAt: true,
  runId: true, runRevision: true, next: true, accounting: true,
  visibleUntil: true, resultId: true, observedAt: true });
export type FreightReceipt = z.infer<typeof receipt>;
export type FreightRequest = z.infer<typeof FreightRequest>;
export type FreightConfiguration = z.infer<typeof FreightConfiguration>;
export const FreightQuery = z.custom<AiTaskMetadataQueryDraft>(isAiTaskMetadataQuery);
export const FreightPage = z.custom<AiTaskMetadataPageDraft>(value => isAiTaskMetadataPage(value, { limit: 50 }));
const read = { method: "POST", permission: "optimization:read", purpose: "business", startsNewBusiness: false } as const;
const manage = { ...read, permission: "enterprise:read" } as const;
const policy = z.object({ revision: Revision.nullable(), enabled: z.boolean(), expiresAt: z.string().datetime().nullable(),
  active: z.boolean(), maxSteps: Revision.nullable(), maxOutputBytes: Revision.nullable(), tools: z.array(z.string().min(1).max(64)) }).strict();
const policyReceipt = operation.extend({ policy }).strict();
const policyOutcome = z.discriminatedUnion("state", [
  policyReceipt.extend({ state: z.literal("published") }),
  operation.extend({ state: z.literal("closed") }),
  operation.extend({ state: z.literal("not_observed") }),
]);
export type FreightPolicyOutcome = z.infer<typeof policyOutcome>;
export type FreightPolicy = z.infer<typeof policy>;
export const freightHttp = {
  freightQuery: { ...read, purpose: "original_receipt", path: "agent/transport/query", summary: "查询本人承运任务", body: FreightQuery, response: FreightPage },
  freightLocator: { ...read, purpose: "original_receipt", path: "agent/transport/locator", summary: "按本人原交办号定位已创建的运输任务",
    body: operation, response: operation.extend({ taskId: Id.nullable() }) },
  freightPrepare: { ...read, startsNewBusiness: true, path: "agent/transport/prepare", summary: "登记本次运输目标", body: create, response: receipt },
  freightReceipt: { ...read, path: "agent/transport/receipt", summary: "按原交办号查回运输任务", body: operation, response: receipt },
  freightCreate: { ...read, startsNewBusiness: true, path: "agent/transport/create", summary: "按原请求创建运输任务", body: operation, response: receipt },
  freightClose: { ...read, path: "agent/transport/close", summary: "关闭本人尚未创建任务的运输目标",
    body: operation.extend({ unobserved: z.boolean().optional() }), response: receipt },
  freightCancel: { ...read, path: "agent/transport/cancel", summary: "取消本人尚未派发的线路比较", body: originalRun, response: FreightRecord },
  freightExecute: { ...read, startsNewBusiness: true, path: "agent/transport/execute", summary: "运行原运输任务", body: execution, response: FreightRecord },
  freightRecover: { ...read, path: "agent/transport/recover", summary: "核对中断的原运行", body: execution, response: FreightRecord },
  freightResult: { ...read, path: "agent/transport/result", summary: "按当前原始权限核对运输方案", body: task, response: FreightRecord },
  freightObservation: { ...read, path: "agent/transport/observation", summary: "核对原运输方案的可读版本", body: task, response: FreightObservation },
  freightPolicy: { ...manage, path: "agent/transport/policy", summary: "核对承运任务发布范围", body: z.object({}).strict(), response: policy },
  freightPolicyChange: { ...manage, path: "agent/transport/policy/change", summary: "按原发布版本启停线路比较", body: operation.extend({
    expectedRevision: Revision.nullable(), enabled: z.boolean(), expiresAt: z.string().datetime() }).strict(), response: policyReceipt },
  freightPolicyReceipt: { ...manage, path: "agent/transport/policy/receipt", summary: "核对原发布结果", body: operation, response: policyOutcome },
  freightPolicyClose: { ...manage, path: "agent/transport/policy/close", summary: "关闭尚无收据的原发布号", body: operation, response: policyOutcome },
} as const;
export type FreightAction = keyof typeof freightHttp;
export type FreightHttpSource = { watch?: FreightWatchSource; consume(action: FreightAction, request: { headers: { authorization?: unknown } },
  value: unknown, signal: AbortSignal): Promise<unknown> };
