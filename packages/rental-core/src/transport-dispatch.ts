/** 配送、承运、调拨分别引用原发生项。人工路线只组织自营任务，不能据此签收、计费或释放实物。 */
import { z } from "zod";
import { assetProfileId as id, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";

export const DISPATCH_VIEW = "rental-core:dispatch:view";
export const DISPATCH_RESOURCE = "rental-core:dispatch:resource";
// 原调度管理已映射到 rental:dispatch:manage，沿用已发布角色码。
export const DISPATCH_MANAGE = "rental-os:dispatch:manage";
export const DISPATCH_EXECUTE = "rental-core:dispatch:execute";
export const dispatchOperation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
const text = (max: number) => z.string().trim().min(1).max(max);
const time = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const revision = z.number().int().min(0).max(2147483647);
const positive = revision.min(1);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const direction = z.enum(["outbound", "collection"]);
export const dispatchSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local"), orderId: id, direction, occurrenceId: text(640).nullable() }).strict(),
  z.object({ kind: z.literal("carrier"), orderId: id }).strict(),
  z.object({ kind: z.literal("transfer"), assetId: id, transferId: id }).strict()
]);
export type DispatchSource = z.infer<typeof dispatchSource>;
export type DispatchLocal = Extract<DispatchSource, { kind: "local" }>;
export interface DispatchItem {
  allocationId: string; orderLineId: string; itemGroupId: string; assetId: string | null; quantity: number;
}
export type DispatchManifestItem = DispatchItem & { sourceQuantity: number };
export interface DispatchOrigin {
  source: DispatchSource; sourceHash: string; locationIds: string[]; status: string;
  windowStart: string | null; windowEnd: string | null; items: DispatchItem[];
  events: { id: string; type: string; occurredAt: string; verified: boolean }[];
  occurrences: { occurrenceId: string; serviceId: string; name: string; quantity: number; executionStatus: string;
    startAt: string; endAt: string; locationId: string }[];
  local?: { locationId: string; mode: string; categoryCode: string; appointmentAt: string; hasDestination: boolean };
  transfer?: { assetId: string; itemGroupId: string; fromLocationId: string; toLocationId: string; revision: number };
  // 只列原运单确有的方向与凭证关联，去程和回程同号仍分开。包裹内的数量不能从订单总量推算。
  carrier?: { orderStatus: string; parcels: { direction: DispatchLocal["direction"]; carrierName: string;
    trackingNumber: string; eventIds: string[] }[] };
  gaps: string[];
}

const window = z.object({ startAt: time, endAt: time }).strict();
const tags = z.array(text(120)).max(32);
const common = { id, name: text(120), locationId: id, enabled: z.boolean(), authorityRef: text(191),
  shifts: z.array(window).min(1).max(366), categories: z.array(id).min(1).max(64),
  areas: z.array(z.object({ province: text(80), city: text(80), district: text(80).optional() }).strict()).min(1).max(100) };
// 运力用核定资源编号，不能把一辆在租商品直接登记为可派车辆。重量、容积和件数均独立核定。
export const transportLimits = z.object({ pieces: positive, grams: positive, cubicCentimeters: positive }).strict();
export type TransportLoad = z.infer<typeof transportLimits>;
export const dispatchResource = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("driver"), qualifications: z.array(z.object({ code: text(120), reference: text(191),
    validFrom: time, validUntil: time }).strict()).min(1).max(32) }).strict(),
  z.object({ ...common, kind: z.literal("capacity"), limits: transportLimits, handling: tags,
    position: z.object({ locationId: id, observedAt: time, evidenceRef: text(191) }).strict() }).strict()
]);
export type DispatchResource = z.infer<typeof dispatchResource>;
export const dispatchResourceRecord = z.object({ resource: dispatchResource, revision: positive, recordedBy: id,
  recordedAt: time, operationId: dispatchOperation, reason: text(500) }).strict();
export type DispatchResourceVersion = z.infer<typeof dispatchResourceRecord>;
const source = dispatchSource.options[0];
const check = z.object({ allocationId: id, quantity: positive }).strict();
const stop = z.object({ source, sourceHash: hash, arrivalAt: time, travelMinutes: positive, handlingMinutes: positive,
  goods: z.array(check).min(1).max(1000), load: transportLimits, loadReference: text(191),
  siteConditions: text(500), requiredQualifications: tags.min(1), requiredHandling: tags }).strict();
export const dispatchPlan = z.object({ routeId: z.string().uuid(), locationId: id, driverId: id, driverRevision: positive,
  capacityId: id, capacityRevision: positive, startsAt: time, loadingMinutes: positive,
  stops: z.array(stop).min(1).max(100), returnMinutes: positive, unloadingMinutes: positive,
  manualTravelBasis: text(500), manualTravelConfirmed: z.literal(true) }).strict();
export type DispatchPlan = z.infer<typeof dispatchPlan>;
export interface DispatchPreview {
  planHash: string; timeZone: string; startsAt: string; endsAt: string; peak: TransportLoad;
  legs: { fromStop: number; departAt: string; earliestArrivalAt: string; load: TransportLoad }[];
  /** 与站序一一对应，按本次实际安排的份额冻结原行和实物。旧修订没有清单时不能用今天的分配补写。 */
  manifest?: { orderId: string; orderStatus: string; appointmentHash: string; windowStart: string; windowEnd: string;
    items: DispatchManifestItem[] }[];
}

export const DISPATCH_STATES = ["assigned", "accepted", "en_route", "in_review", "returning", "completed", "cancelled", "declined", "incident"] as const;
export const DISPATCH_EXCEPTIONS = ["refused", "absent", "address", "window", "vehicle", "driver", "missing", "damage", "lost"] as const;
const command = z.object({ operationId: dispatchOperation, expectedRevision: revision, confirmed: z.literal(true), reason: text(500) }).strict();
export const dispatchResourceCommand = command.extend({ action: z.literal("resource"), resource: dispatchResource });
export type DispatchResourceCommand = z.infer<typeof dispatchResourceCommand>;
export const dispatchAssessment = z.object({ expectedRevision: revision, plan: dispatchPlan }).strict();
export type DispatchAssessment = z.infer<typeof dispatchAssessment>;
export const dispatchAssignment = command.extend({ action: z.literal("assign"), plan: dispatchPlan, planHash: hash });
export type DispatchAssignment = z.infer<typeof dispatchAssignment>;
const event = command.extend({ expectedRevision: positive, routeId: z.string().uuid(), occurredAt: time });
export const dispatchDecision = z.discriminatedUnion("action", [
  event.extend({ action: z.literal("accept") }), event.extend({ action: z.literal("decline") })
]);
export type DispatchDecision = z.infer<typeof dispatchDecision>;
export const dispatchCancellation = event.extend({ action: z.literal("cancel") });
export type DispatchCancellation = z.infer<typeof dispatchCancellation>;
export const dispatchExecution = z.discriminatedUnion("action", [
  event.extend({ action: z.literal("depart"), loaded: z.array(check).max(1000) }),
  event.extend({ action: z.literal("arrive"), stop: positive }),
  event.extend({ action: z.literal("handover"), stop: positive, goods: z.array(check).min(1).max(1000), reference: text(191) }),
  event.extend({ action: z.literal("warehouse"), reference: text(191),
    returns: z.array(z.object({ stop: positive, reference: text(191) }).strict()).max(100).optional() })
]);
export type DispatchExecution = z.infer<typeof dispatchExecution>;
export const dispatchCommand = z.discriminatedUnion("action", [
  dispatchResourceCommand, dispatchAssignment, ...dispatchDecision.options, dispatchCancellation, ...dispatchExecution.options,
  event.extend({ action: z.literal("incident"), kind: z.enum(DISPATCH_EXCEPTIONS), reference: text(191),
    custody: text(500), contactAttempt: text(500).nullable() })
]);
export type DispatchCommand = z.infer<typeof dispatchCommand>;
export type DispatchProgress = Exclude<DispatchCommand, { action: "resource" | "assign" }>;
export interface DispatchRoute {
  routeId: string; revision: number; plan: DispatchPlan; preview: DispatchPreview; state: typeof DISPATCH_STATES[number];
  stop: number; createdBy: string; recordedBy: string; recordedAt: string; operationId: string;
  command: DispatchCommand; occurredAt: string; originReceipts: string[];
}
export type DispatchReceipt = { status: "unknown" } | {
  status: "committed"; operationId: string; action: DispatchCommand["action"]; id: string; revision: number;
} | { status: "rejected"; operationId: string; action: DispatchCommand["action"]; message: string };
export const dispatchResourceKey = z.object({ kind: z.enum(["driver", "capacity"]), id, revision: positive.optional() }).strict();
export type DispatchResourceKey = z.infer<typeof dispatchResourceKey>;
export const dispatchResourceList = dispatchResourceKey.pick({ kind: true }).extend({ locationId: id, after: id.optional() });
export type DispatchResourceList = z.infer<typeof dispatchResourceList>;
export interface DispatchResourcePage {
  rows: { id: string; name: string; enabled: boolean; revision: number; recordedAt: string }[];
  nextAfter: string | null;
}
export interface DispatchPersonalProgress {
  orderId: string; stops: { direction: DispatchLocal["direction"]; plannedAt: string; status: "scheduled" | "travelling" | "arrived" | "in_transit" | "completed" | "follow_up" }[];
}
export const dispatchRouteKey = z.object({ routeId: z.string().uuid(), revision: positive.optional() }).strict();
export type DispatchRouteKey = z.infer<typeof dispatchRouteKey>;
export type DispatchRouteDetail = Pick<DispatchRoute, "routeId" | "revision" | "state" | "stop" | "recordedAt" | "occurredAt" | "plan" | "preview"> & {
  planRevision: number; action: Exclude<DispatchCommand["action"], "resource">; reason?: string; originReceipts: string[];
};
export const dispatchList = z.object({ locationId: id, orderId: id.optional(), after: z.string().uuid().optional(), state: z.enum(DISPATCH_STATES).optional() }).strict();
export type DispatchList = z.infer<typeof dispatchList>;
export interface DispatchPage {
  rows: Pick<DispatchRoute, "routeId" | "revision" | "state" | "stop" | "recordedAt">[]; nextAfter: string | null;
}
