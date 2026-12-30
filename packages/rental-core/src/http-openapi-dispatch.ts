/** 运输来源、核定人员与运力沿原 Guard 路径生成接口。原服务发生项和原运单各自保留身份。 */
import { arrayOf, objectOf, ref, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { dispatchPermission } from "./http-dispatch-policy";
import { DISPATCH_STATES, dispatchCommand } from "./transport-dispatch";

const obj = (fields: Record<string, SchemaObject>, required = Object.keys(fields)) => objectOf(fields, required, false);
const text = { type: "string" }, bool = { type: "boolean" }, id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN }, time = { ...text, format: "date-time" };
const hash = { ...text, pattern: "^[a-f0-9]{64}$" };
const number = { type: "integer", minimum: 0, maximum: 2147483647 }, positive = { ...number, minimum: 1 };
const bounded = (maxLength: number) => ({ ...text, minLength: 1, maxLength, pattern: "\\S" });
const values = (...items: string[]) => ({ ...text, enum: items });
const nullable = (schema: SchemaObject) => ({ ...schema, nullable: true });
const list = (item: SchemaObject, maxItems: number, minItems = 0) => ({ ...arrayOf(item), minItems, maxItems });
const direction = values("outbound", "collection"), kind = values("driver", "capacity");
const local = obj({ kind: values("local"), orderId: id, direction, occurrenceId: nullable(bounded(640)) });
const source = { oneOf: [local, obj({ kind: values("carrier"), orderId: id }), obj({ kind: values("transfer"), assetId: id, transferId: id })] };
const item = { allocationId: id, orderLineId: id, itemGroupId: id, assetId: nullable(id), quantity: positive };
const check = obj({ allocationId: id, quantity: positive });
const origin = { source: ref("DispatchSource"), sourceHash: hash, locationIds: arrayOf(id), status: text,
  windowStart: nullable(time), windowEnd: nullable(time), gaps: arrayOf(text),
  items: arrayOf(obj(item)),
  events: arrayOf(obj({ id, type: text, occurredAt: time, verified: bool })),
  occurrences: arrayOf(obj({ occurrenceId: text, serviceId: id, name: text, quantity: positive, executionStatus: text,
    startAt: time, endAt: time, locationId: id })) };
const limits = obj({ pieces: positive, grams: positive, cubicCentimeters: positive });
const area = obj({ province: bounded(80), city: bounded(80), district: bounded(80) }, ["province", "city"]);
const common = { id, name: bounded(120), locationId: id, enabled: bool, authorityRef: bounded(191),
  shifts: list(obj({ startAt: time, endAt: time }), 366, 1), categories: list(id, 64, 1), areas: list(area, 100, 1) };
const resource = { oneOf: [
  obj({ ...common, kind: values("driver"), qualifications: list(obj({ code: bounded(120), reference: bounded(191),
    validFrom: time, validUntil: time }), 32, 1) }),
  obj({ ...common, kind: values("capacity"), limits, handling: list(bounded(120), 32),
    position: obj({ locationId: id, observedAt: time, evidenceRef: bounded(191) }) })
] };
const receipt = { operationId, action: values("resource", "assign", "accept", "decline", "cancel", "depart", "arrive", "handover", "warehouse") };
const routeId = { ...text, format: "uuid" }, state = values(...DISPATCH_STATES);
const command = { operationId, expectedRevision: number, confirmed: { ...bool, enum: [true] }, reason: bounded(500) };
const event = { ...command, expectedRevision: positive, routeId, occurredAt: time };
const routeFields = { routeId, revision: positive, state, stop: positive, recordedAt: time };
const routeActions = dispatchCommand.options.map(option => option.shape.action.value).filter(action => action !== "resource");
const stop = obj({ source: local, sourceHash: hash, arrivalAt: time, travelMinutes: positive, handlingMinutes: positive,
  goods: list(check, 1000, 1), load: limits, loadReference: bounded(191),
  siteConditions: bounded(500), requiredQualifications: list(bounded(120), 32, 1), requiredHandling: list(bounded(120), 32) });
const legLoad = obj({ pieces: number, grams: number, cubicCentimeters: number });
const warehouse = { ...event, action: values("warehouse"), reference: { ...bounded(191), description: "回仓依据，单笔回收可直接填原归还操作号" } };
const routeDetail = { ...routeFields, planRevision: positive, occurredAt: time, plan: ref("DispatchPlan"),
  preview: ref("DispatchPreview"), originReceipts: arrayOf(text), action: values(...routeActions) };
export const DISPATCH_SCHEMAS: Record<string, SchemaObject> = {
  DispatchSource: source,
  DispatchList: obj({ locationId: id, orderId: id, after: routeId, state }, ["locationId"]),
  DispatchPage: obj({ rows: list(obj(routeFields), 50), nextAfter: nullable(routeId) }),
  DispatchRouteKey: obj({ routeId, revision: positive }, ["routeId"]),
  DispatchAssessment: obj({ expectedRevision: number, plan: ref("DispatchPlan") }),
  DispatchAssignment: obj({ ...command, action: values("assign"), plan: ref("DispatchPlan"), planHash: hash }),
  DispatchDecision: obj({ ...event, action: values("accept", "decline") }),
  DispatchExecution: { oneOf: [
    obj({ ...event, action: values("depart"), loaded: list(check, 1000) }),
    obj({ ...event, action: values("arrive"), stop: positive }),
    obj({ ...event, action: values("handover"), stop: positive, goods: list(check, 1000, 1), reference: { ...bounded(191),
      description: "送出填原领取或检查操作号，回收填本人按本次 operationId 上传的原订单归还签字文件编号" } }),
    obj({ ...warehouse, returns: list(obj({ stop: positive, reference: bounded(191) }), 100) }, Object.keys(warehouse))
  ] },
  DispatchCancellation: obj({ ...event, action: values("cancel") }),
  DispatchPlan: obj({ routeId, locationId: id, driverId: id, driverRevision: positive, capacityId: id, capacityRevision: positive,
    startsAt: time, loadingMinutes: positive, stops: list(stop, 100, 1), returnMinutes: positive, unloadingMinutes: positive,
    manualTravelBasis: bounded(500), manualTravelConfirmed: { ...bool, enum: [true] } }),
  DispatchPreview: obj({ planHash: hash, timeZone: text, startsAt: time, endsAt: time, peak: legLoad,
    legs: list(obj({ fromStop: number, departAt: time, earliestArrivalAt: time, load: legLoad }), 101, 2),
    manifest: list(obj({ orderId: id, orderStatus: text, appointmentHash: hash, windowStart: time, windowEnd: time,
      items: list(obj({ ...item, sourceQuantity: positive }), 1000, 1) }), 100, 1)
  }, ["planHash", "timeZone", "startsAt", "endsAt", "peak", "legs"]),
  DispatchRouteDetail: obj({ ...routeDetail, reason: bounded(500) }, Object.keys(routeDetail)),
  DispatchOrigin: obj({ ...origin,
    local: obj({ locationId: id, mode: text, categoryCode: id, appointmentAt: time, hasDestination: bool }),
    transfer: obj({ assetId: id, itemGroupId: id, fromLocationId: id, toLocationId: id, revision: positive }),
    carrier: obj({ orderStatus: text, parcels: arrayOf(obj({ direction, carrierName: text, trackingNumber: text, eventIds: arrayOf(id) })) })
  }, Object.keys(origin)),
  DispatchResource: resource,
  DispatchResourceList: obj({ kind, locationId: id, after: id }, ["kind", "locationId"]),
  DispatchResourcePage: obj({ rows: list(obj({ id, name: text, enabled: bool, revision: positive, recordedAt: time }), 50), nextAfter: nullable(id) }),
  DispatchResourceKey: obj({ kind, id, revision: positive }, ["kind", "id"]),
  DispatchResourceVersion: obj({ resource: ref("DispatchResource"), revision: positive, recordedBy: id, recordedAt: time, operationId, reason: bounded(500) }),
  DispatchResourceCommand: obj({ ...command, action: values("resource"), resource: ref("DispatchResource") }),
  DispatchReceipt: { oneOf: [obj({ status: values("unknown") }),
    obj({ ...receipt, status: values("committed"), id, revision: positive }), obj({ ...receipt, status: values("rejected"), message: text })] }
};

function endpoint(suffix: string, name: string, summary: string, response: string, body?: string): ContractOperation {
  const path = "/rental/v1/dispatch/" + suffix, method = body ? "post" : "get";
  const permission = dispatchPermission(method, path);
  if (!permission) throw new Error("调度路径未登记权限");
  return { path: "/api" + path, method, tag: "RentalCore", operationId: "rentalDispatch" + name, summary,
    responseSchema: "Dispatch" + response, requestSchema: body && "Dispatch" + body, permissions: [permission],
    parameters: body && response === "Receipt" ? [{ name: "Idempotency-Key", in: "header", required: true,
      schema: operationId, description: "须与原操作号一致" }] : [] };
}
export const DISPATCH_OPERATIONS: ContractOperation[] = [
  endpoint("origin", "Origin", "按原订单、服务发生项、承运里程碑或调拨单核对交接依据", "Origin", "Source"),
  endpoint("preview", "Preview", "按原单、已核人车与人工缓冲试排逐段载荷及时间", "Preview", "Assessment"),
  endpoint("assign", "Assign", "按本次试排与当版原单派单或改派", "Receipt", "Assignment"),
  endpoint("decide", "Decide", "本人接单或说明拒单原因", "Receipt", "Decision"),
  endpoint("execute", "Execute", "按站核对装载、到场、原交付、实际回收及仓库接收", "Receipt", "Execution"),
  endpoint("cancel", "Cancel", "取消尚未出发的原排程", "Receipt", "Cancellation"),
  endpoint("routes", "Routes", "按地点、原单和当前身份查询获权路线", "Page", "List"),
  endpoint("route", "Route", "核对当前或指定修订的站序、原交接及载荷", "RouteDetail", "RouteKey"),
  endpoint("resources", "Resources", "按授权地点翻阅核定人员或运力的当前修订", "ResourcePage", "ResourceList"),
  endpoint("resource", "Resource", "核对人员资质、班次或运力原修订", "ResourceVersion", "ResourceKey"),
  endpoint("resources/record", "RecordResource", "核定或停用人员及运力排班", "Receipt", "ResourceCommand"),
  endpoint("operations/{operationId}", "Original", "只按当前经办人和原操作号核结果", "Receipt")
];
