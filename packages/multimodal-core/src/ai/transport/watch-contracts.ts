/** 运输异常巡检只读一份责任企业合同。后台派发与日常查阅沿同一委托和原运行。 */
import { z } from "zod";
import { CoreCreateReadMandateSchema, CoreCreateReadMandateReceiptSchema, CoreReadMandateCreationLookupSchema,
  CoreReadMandateOutcomeSchema, CoreReadMandatePageSchema, CoreReadMandateQuerySchema, CoreReadMandateTransitionSchema,
  CoreReadWakeupPageSchema, CoreReadWakeupQuerySchema, CoreReadWakeupReceiptSchema } from "@rental-os/core-contracts/ai";
import { Id } from "../../enterprise-contracts";
import { FulfillmentStatusSchema } from "../../exceptions/contracts";

export const watchPreset = { coreId: "multimodal", presetId: "freight-exceptions", templateVersion: "1.0.0" } as const;
export const watchCapability = { id: "multimodal.fulfillment.read", version: "1.0.0" } as const;
export const watchTrigger = { kind: "schedule", scheduleId: "daily-09-00" } as const;
export const watchPurpose = ["核对本合同的签收、未决异常、应急和待处置事项，交由本人处理。",
  "Check this contract for pending deliveries, incidents, emergencies and decisions for me to handle."] as const;
export const watchPermissions = ["multimodal:enterprise:read", "multimodal:orders:read", "multimodal:exceptions:read"];
export const watchCeiling = { hourly: 0, daily: 1, weekly: 7, monthly: 31 } as const;
export const watchLimits = z.object({ hourly: z.literal(0), daily: z.number().int().min(0).max(watchCeiling.daily),
  weekly: z.number().int().min(0).max(watchCeiling.weekly), monthly: z.number().int().min(0).max(watchCeiling.monthly) }).strict();
// 委托的对象键同时固定责任企业和合同。合同修订可演进，委托不得随合同改派至另一家企业。
export const freightTarget = z.object({ enterpriseId: Id, orderId: Id }).strict();
export function parseFreightTarget(key: string) {
  const [enterpriseId, orderId, extra] = key.split(":");
  if (extra !== undefined) throw Error("AI_INVALID_INPUT");
  return freightTarget.parse({ enterpriseId, orderId });
}
const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const target = CoreCreateReadMandateSchema.shape.target.extend({ objectId: z.string().regex(new RegExp("^" + uuid + ":" + uuid + "$")) });
const count = z.number().int().nonnegative();
export const freightCheck = FulfillmentStatusSchema.pick({ projectReleaseStatus: true, deliveryTerminationStatus: true })
  .extend({ open: count, deliveries: count, dispositions: count, originReturns: count, uncollectedReturns: count,
    changes: count, claims: count, emergencies: count, complete: z.boolean() });

export function fulfillmentLabel(status: Pick<z.infer<typeof FulfillmentStatusSchema>,
  "fulfillmentComplete" | "projectReleaseStatus" | "deliveryTerminationStatus">) {
  if (status.projectReleaseStatus === "pending_transport") return "项目合同解除后仍有运输事项待核";
  if (status.deliveryTerminationStatus === "pending_transport") return "交付终止后仍有运输事项待核";
  if (status.projectReleaseStatus === "cleared") return "项目合同解除后的运输事项已核清";
  if (status.deliveryTerminationStatus === "transport_cleared") return "交付终止后的运输事项已核清";
  return status.fulfillmentComplete ? "本合同货物履约已核齐" : "本合同货物履约仍待核齐";
}
const original = z.object({ mandateId: CoreReadWakeupPageSchema.shape.mandateId }).strict();
const operation = CoreCreateReadMandateSchema.pick({ operationId: true });
const read = { method: "POST", permission: "enterprise:read", purpose: "original_receipt", startsNewBusiness: false } as const;
const business = { ...read, permission: "exceptions:read", purpose: "business", startsNewBusiness: true } as const;
const base = "agent/transport/mandates";
export const freightWatchHttp = {
  watchTargets: { ...business, path: base + "/targets", summary: "查找责任企业已确认的运输合同",
    body: z.object({ search: z.string().trim().max(160), offset: count.max(1000000) }).strict(),
    response: z.object({ items: z.array(target.extend({ label: z.string().min(1).max(243) })).max(20), nextOffset: count.nullable() }).strict() },
  watchQuery: { ...read, path: base + "/query", summary: "读取本人的运输巡检委托与本期用量", body: CoreReadMandateQuerySchema,
    response: CoreReadMandatePageSchema.extend({ periodCalls: watchLimits.optional() }) },
  watchCreate: { ...business, path: base, summary: "委托每天核对一份运输合同的签收与异常",
    body: CoreCreateReadMandateSchema.extend({ target, purpose: z.enum(watchPurpose),
      trigger: z.object({ kind: z.literal(watchTrigger.kind), scheduleId: z.literal(watchTrigger.scheduleId) }).strict(),
      maxTotalPendingTasks: z.literal(1), coalesceWindowMs: z.literal(0), maxCoalescedEventsPerBatch: z.literal(1) }),
    response: CoreCreateReadMandateReceiptSchema },
  watchCreation: { ...read, path: base + "/creation", summary: "按原操作查回运输巡检委托", body: operation, response: CoreReadMandateCreationLookupSchema },
  watchTransition: { ...read, path: base + "/transition", summary: "按原修订暂停、恢复或撤销运输巡检",
    body: original.merge(CoreReadMandateTransitionSchema), response: CoreReadMandateOutcomeSchema },
  watchOperation: { ...read, path: base + "/operation", summary: "核对原委托控制收据", body: original.merge(operation), response: CoreReadMandateOutcomeSchema },
  watchHistory: { ...read, path: base + "/history", summary: "查询原委托的巡检历史", body: original.merge(CoreReadWakeupQuerySchema), response: CoreReadWakeupPageSchema },
  watchReceipt: { ...read, path: base + "/receipt", summary: "核对运输巡检原任务与结果",
    body: original.extend({ eventKey: CoreReadWakeupPageSchema.shape.mandateId }), response: CoreReadWakeupReceiptSchema },
} as const;
export type FreightWatchAction = keyof typeof freightWatchHttp;
export interface FreightWatchSource {
  consume(action: FreightWatchAction, value: unknown, signal: AbortSignal): Promise<unknown>;
  onApplicationBootstrap(): void;
  onModuleDestroy(): Promise<void>;
}
