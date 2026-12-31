/** 运输来源、核定人员与运力沿原 Guard 路径生成接口。原服务发生项和原运单各自保留身份。 */
import { arrayOf, clientOperation, objectOf, ref, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { dispatchPermission } from "./http-dispatch-policy";
import { DISPATCH_EXTERNAL_SCHEMAS, dispatchExternalCapability } from "./http-openapi-dispatch-external";
import { DISPATCH_RELIEF_SCHEMAS } from "./http-openapi-dispatch-relief";
import { DISPATCH_COST_OPERATIONS, DISPATCH_COST_SCHEMAS } from "./http-openapi-dispatch-costs";
import { DISPATCH_EXCEPTIONS, DISPATCH_PENDING_PAGE, DISPATCH_STATES, dispatchCommand } from "./transport-dispatch";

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
const pendingCursor = obj({ appointmentAt: time, orderId: id });
const source = { oneOf: [local, obj({ kind: values("carrier"), orderId: id }), obj({ kind: values("transfer"), assetId: id, transferId: id })] };
const item = { allocationId: id, orderLineId: id, itemGroupId: id, assetId: nullable(id), quantity: positive };
const check = obj({ allocationId: id, quantity: positive });
const origin = { source: ref("DispatchSource"), sourceHash: hash, locationIds: arrayOf(id), status: text,
  windowStart: nullable(time), windowEnd: nullable(time), gaps: arrayOf(text),
  items: arrayOf(obj(item)),
  events: arrayOf(obj({ id, type: text, occurredAt: time,
    verified: { ...bool, description: "本事件及其前序原件已核实。后续缺证时整单仍为待核，库存恢复沿原验收。" } })),
  occurrences: arrayOf(obj({ occurrenceId: text, serviceId: id, name: text, quantity: positive, executionStatus: text,
    origin: values("order", "extension", "exchange"), extensionId: id, extensionSequence: positive, exchangeId: id,
    executedQuantity: { ...number, description: "按原履约段核实的服务份数，实物数量另见原分配。缺证省略。" },
    startAt: time, endAt: time, locationId: id },
    ["occurrenceId", "serviceId", "name", "quantity", "executionStatus", "startAt", "endAt", "locationId"])) };
const limits = obj({ pieces: positive, grams: positive, cubicCentimeters: positive });
const area = obj({ province: bounded(80), city: bounded(80), district: bounded(80),
  locationId: { ...id, description: "指定时仅核定该履约据点，省市区沿本次核定依据。省略时适用于客户地址。" } }, ["province", "city"]);
const common = { id, name: bounded(120), locationId: id, enabled: bool, authorityRef: bounded(191),
  shifts: list(obj({ startAt: time, endAt: time }), 366, 1), categories: list(id, 64, 1), areas: list(area, 100, 1) };
const resource = { oneOf: [
  obj({ ...common, kind: values("driver"), qualifications: list(obj({ code: bounded(120), reference: bounded(191),
    validFrom: time, validUntil: time }), 32, 1) }),
  obj({ ...common, kind: values("capacity"), limits, handling: list(bounded(120), 32),
    position: obj({ locationId: id, observedAt: time, evidenceRef: bounded(191) }) })
] };
const actions = dispatchCommand.options.map(option => option.shape.action.value);
const receipt = { operationId, action: values(...actions) };
const routeId = { ...text, format: "uuid" }, state = values(...DISPATCH_STATES);
const command = { operationId, expectedRevision: number, confirmed: { ...bool, enum: [true] }, reason: bounded(500) };
const event = { ...command, expectedRevision: positive, routeId, occurredAt: time };
const routeFields = { routeId, revision: positive, state, stop: positive, recordedAt: time };
const routeActions = actions.filter(action => action !== "resource");
const stop = obj({ source: local, sourceHash: hash, arrivalAt: time, travelMinutes: positive, handlingMinutes: positive,
  goods: list(check, 1000, 1), load: limits, loadReference: bounded(191),
  siteConditions: bounded(500), requiredQualifications: list(bounded(120), 32, 1), requiredHandling: list(bounded(120), 32) });
const legLoad = obj({ pieces: number, grams: number, cubicCentimeters: number });
const warehouse = { ...event, action: values("warehouse"), reference: { ...bounded(191), description: "回仓依据，单笔回收可直接填原归还操作号" } };
const returns = list(obj({ stop: positive, reference: bounded(191) }), 100);
const incident = { kind: values(...DISPATCH_EXCEPTIONS), reference: bounded(191), custody: bounded(500), contactAttempt: nullable(bounded(500)) };
const extraEvidence = { positionReference: bounded(191), affected: list(check, 1000, 1) };
const returnLoad = { reference: bounded(191), goods: { ...list(check, 1000),
  description: "逐项填写实际退回数量。已报缺件或丢失的数量单独沿原异常核对，受损实物计入清单。" } };
const routeDetail = { ...routeFields, planRevision: positive, occurredAt: time, plan: ref("DispatchPlan"),
  preview: ref("DispatchPreview"), originReceipts: arrayOf(text), action: values(...routeActions) };
export const DISPATCH_SCHEMAS: Record<string, SchemaObject> = {
  ...DISPATCH_EXTERNAL_SCHEMAS,
  ...DISPATCH_RELIEF_SCHEMAS,
  ...DISPATCH_COST_SCHEMAS,
  DispatchPersonalProgress: obj({ orderId: id, stops: list(obj({ direction, plannedAt: time,
    status: values("scheduled", "travelling", "arrived", "in_transit", "completed", "follow_up") }), 2) }),
  DispatchCapabilities: obj({ locationId: id, observedAt: time,
    carrier: dispatchExternalCapability("original_shipments"), routing: dispatchExternalCapability("manual_schedule") }),
  DispatchSource: source,
  DispatchPendingList: obj({ locationId: id, direction, after: pendingCursor, pageSize: { ...positive, ...DISPATCH_PENDING_PAGE } },
    ["locationId", "direction"]),
  DispatchPendingPage: obj({ rows: list(obj({ source: local, orderNo: text, appointmentAt: time, mode: values("delivery", "onsite_delivery") }),
    DISPATCH_PENDING_PAGE.maximum),
    nextAfter: nullable(pendingCursor) }),
  DispatchList: obj({ locationId: id, orderId: id, driverId: id, capacityId: id, after: routeId, state,
    activeOnly: { ...bool, description: "只查当前已派和执行中的路线，含未交回的异常及退回任务。" } }, ["locationId"]),
  DispatchPage: obj({ rows: list(obj({ ...routeFields, planRevision: positive, driverId: id, driverRevision: positive,
    capacityId: id, capacityRevision: positive, plannedStartAt: time,
    plannedEndAt: { ...time, description: "计划卸货结束时间，实际占用沿原交接及回仓核对。" },
    responsibilityStartAt: time, offeredDriverId: id }, [...Object.keys(routeFields), "planRevision", "driverId", "driverRevision",
      "capacityId", "capacityRevision", "plannedStartAt", "plannedEndAt"]), 50), nextAfter: nullable(routeId) }),
  DispatchRouteKey: obj({ routeId, revision: { ...positive,
    description: "调度员按管理范围核对历史修订，司机仅可查看当前获派计划内的修订。" } }, ["routeId"]),
  DispatchAssessment: obj({ expectedRevision: number, plan: ref("DispatchPlan") }),
  DispatchAssignment: obj({ ...command, action: values("assign"), plan: ref("DispatchPlan"), planHash: hash }),
  DispatchDecision: obj({ ...event, action: values("accept", "decline") }),
  DispatchExecution: { oneOf: [
    obj({ ...event, action: values("depart"), loaded: list(check, 1000) }),
    obj({ ...event, action: values("arrive"), stop: positive }),
    obj({ ...event, action: values("handover"), stop: positive, goods: list(check, 1000, 1), reference: { ...bounded(191),
      description: "送出填原领取或检查操作号，回收填本人按本次 operationId 上传的原订单归还签字文件编号" } }),
    obj({ ...warehouse, returns }, Object.keys(warehouse)),
    obj({ ...event, action: values("incident"), ...incident, ...extraEvidence }, [...Object.keys(event), "action", ...Object.keys(incident)]),
    obj({ ...event, action: values("backhaul"), ...returnLoad })
  ] },
  DispatchIntake: obj({ ...event, action: values("receive_return"), ...returnLoad, returns }),
  DispatchCancellation: obj({ ...event, action: values("cancel") }),
  DispatchPlan: obj({ routeId, locationId: id, driverId: id, driverRevision: positive, capacityId: id, capacityRevision: positive,
    startsAt: time, loadingMinutes: positive, stops: list(stop, 100, 1), returnMinutes: positive, unloadingMinutes: positive,
    manualTravelBasis: bounded(500), manualTravelConfirmed: { ...bool, enum: [true] } }),
  DispatchPreview: obj({ planHash: hash, timeZone: text, startsAt: time, endsAt: time, peak: legLoad,
    travelSource: { ...values("manual"), description: "本次试排的行驶缓冲沿明确的人工核定，历史缺项按原修订回读" },
    legs: list(obj({ fromStop: number, departAt: time, earliestArrivalAt: time, load: legLoad }), 101, 2),
    manifest: list(obj({ orderId: id, orderStatus: text, appointmentHash: hash, collectionHash: hash, windowStart: time, windowEnd: time,
      items: list(obj({ ...item, sourceQuantity: positive }), 1000, 1) },
      ["orderId", "orderStatus", "appointmentHash", "windowStart", "windowEnd", "items"]), 100, 1)
  }, ["planHash", "timeZone", "startsAt", "endsAt", "peak", "legs"]),
  DispatchRouteDetail: obj({ ...routeDetail, reason: bounded(500), incident: { ...obj({ ...incident, ...extraEvidence,
    stockSourceDocumentNo: { ...bounded(100), description: "获权调度人可核的未交付数量件原库存来源单号，关联本次异常修订" }
  }, Object.keys(incident)), description: "供获权调度人和现责任司机核对当前异常，救援取消或拒绝后仍沿原异常修订回读。" },
    returnLoad: { ...obj(returnLoad), description: "同趟原返仓登记清单，退回途中故障或救援后仍保留原凭证和逐项数量。" },
    execution: ref("DispatchReliefExecution"), relief: ref("DispatchReliefOffer") }, Object.keys(routeDetail)),
  DispatchOrigin: obj({ ...origin,
    local: obj({ locationId: id, mode: text, categoryCode: id, appointmentAt: time, hasDestination: bool,
      destinationKind: values("customer_address", "tenant_location") }, ["locationId", "mode", "categoryCode", "appointmentAt", "hasDestination"]),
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
  ...DISPATCH_COST_OPERATIONS,
  endpoint("relief/preview", "ReliefPreview", "沿原故障和在途清单核定救援人车、原剩余站序或退回安排", "ReliefPreview", "ReliefAssessment"),
  endpoint("relief/assign", "AssignRelief", "按试排原依据安排救援，实物接管另由接收人确认", "Receipt", "ReliefAssignment"),
  endpoint("relief/accept", "AcceptRelief", "接收人核对原位置、在途物品和原安排后确认实际责任交接", "Receipt", "ReliefAcceptance"),
  endpoint("relief/cancel", "CancelRelief", "撤回尚未实物接管的原救援安排，原路线和在途责任继续核对", "Receipt", "ReliefCancellation"),
  endpoint("relief/decline", "DeclineRelief", "本次接收人拒绝原救援安排，保留原责任和待办", "Receipt", "ReliefDecline"),
  clientOperation("get", "/api/client/v1/orders/{orderId}/dispatch", "getClientDispatchProgress",
    "读取本人订单各方向当前安排或最近结果。空列表表示尚无安排，正式交付、计租和库存沿原订单核对", { responseSchema: "DispatchPersonalProgress" }),
  endpoint("capabilities/{locationId}", "Capabilities", "读取获权地点实际承运、地图参加者状态及原人工办理方式", "Capabilities"),
  endpoint("carrier/query", "CarrierQuery", "查询获权原单已登记的唯一外部运输单，未知沿原号核对", "CarrierQueryResult", "CarrierQuery"),
  endpoint("carrier/callbacks/original", "CarrierCallbackOriginal", "按获权原订单及原回执号或供应方事件号核承运观察原件，未见记录保持未知", "CarrierCallbackResult", "CarrierCallbackLookup"),
  endpoint("routing/query", "RoutingQuery", "核对原路线当版坐标来源、地图估计及采样质量，人工排程沿原核定", "RoutingQueryResult", "RoutingQuery"),
  endpoint("pending", "Pending", "按地点和方向翻阅待派原单，时点沿原约定，具体发生项与可派条件另核", "PendingPage", "PendingList"),
  endpoint("origin", "Origin", "按原订单、服务发生项、承运里程碑或调拨单核对交接依据", "Origin", "Source"),
  endpoint("preview", "Preview", "按原单、已核人车与人工缓冲试排逐段载荷及时间", "Preview", "Assessment"),
  endpoint("assign", "Assign", "按本次试排与当版原单派单或改派", "Receipt", "Assignment"),
  endpoint("decide", "Decide", "本人接单或说明拒单原因", "Receipt", "Decision"),
  endpoint("execute", "Execute", "按站核对装载、到场、原交付、实际回收、异常及退回", "Receipt", "Execution"),
  endpoint("receive-return", "ReceiveReturn", "有调度及原归还权限的收货人核清中止运输退回的实物与回收收据", "Receipt", "Intake"),
  endpoint("cancel", "Cancel", "取消尚未出发的原排程", "Receipt", "Cancellation"),
  endpoint("routes", "Routes", "按地点、原单、人员或运力查询获权路线与当前分配", "Page", "List"),
  endpoint("route", "Route", "核对当前或指定修订的站序、原交接及载荷", "RouteDetail", "RouteKey"),
  endpoint("resources", "Resources", "按授权地点翻阅核定人员或运力的当前修订", "ResourcePage", "ResourceList"),
  endpoint("resource", "Resource", "核对人员资质、班次或运力原修订", "ResourceVersion", "ResourceKey"),
  endpoint("resources/record", "RecordResource", "核定或停用人员及运力排班", "Receipt", "ResourceCommand"),
  endpoint("operations/{operationId}", "Original", "只按当前经办人和原操作号核结果", "Receipt")
];
