/** 与原 Guard 的封闭方法表对齐。客户端不接受员工、租户、空间或授权状态；操作号同时绑定请求头和正文。 */
import { arrayOf, objectOf, clientOperation, ref, type SchemaObject, type ContractOperation } from "./http-openapi-contract";
import { RENTAL_CURRENCY_CODES, RENTAL_PRICING_UNIT_CODES, RENTAL_FULFILLMENT_MODES } from "./contracts";
import { WAITLIST_NOTICE_REASONS, WAITLIST_STATUSES } from "./waitlist";
import { waitlistPermission } from "./http-waitlist-policy";

const text: SchemaObject = { type: "string" }, id = { ...text, minLength: 1, maxLength: 191, pattern: "^[A-Za-z0-9_.:-]+$" };
const op = { ...text, pattern: "^[A-Za-z0-9_-]{1,128}$" }, at = { ...text, format: "date-time" };
const bool = { type: "boolean" }, number = { type: "number" }, count = { type: "integer", minimum: 0 }, positive = { ...count, minimum: 1 };
const values = (...list: string[]): SchemaObject => ({ ...text, enum: list });
const obj = (fields: Record<string, SchemaObject>, required = Object.keys(fields)) => objectOf(fields, required, false);
const state = values(...WAITLIST_STATUSES), status = values("available","shortage","unsupported","restricted","unavailable","incomplete");
const place = { fulfillmentMode: values(...RENTAL_FULFILLMENT_MODES), fulfillmentLocationId: id, returnLocationId: id };
const line = obj({ lineId: id, itemGroupId: id, quantity: { ...positive, maximum: 100000 }, parentLineId: id, pricingGroupId: id,
  pricingUnit: values(...RENTAL_PRICING_UNIT_CODES), usageQuantity: { ...number, minimum: 0, exclusiveMinimum: true, maximum: 10000000 },
  alternativeItemGroupIds: { ...arrayOf(id), maxItems: 12 },
  requirements: { type: "object", additionalProperties: { ...text, minLength: 1, maxLength: 128 }, maxProperties: 32,
    description: "必要规格名去除首尾空白后为 1 至 64 字符，不得重名。" } }, ["lineId","itemGroupId","quantity"]);
const service = obj({ serviceId: id, quantity: { ...positive, maximum: 100000 }, scheduledStartAt: at, scheduledEndAt: at, serviceLocationId: id }, ["serviceId","quantity"]);
const demand = obj({ ...place, lines: { ...arrayOf(line), minItems: 1, maxItems: 100 }, startAt: at, endAt: at, timeZone: { ...text, minLength: 1, maxLength: 80 }, earliestStartAt: at,
  latestStartAt: at, alternativeLocations: { ...arrayOf(obj(place, ["fulfillmentLocationId","fulfillmentMode"])), maxItems: 8 }, deliveryAddressId: id,
  services: { ...arrayOf(service), maxItems: 50 }, budget: obj({ amount: { ...number, minimum: 0, maximum: 9999999999.99, multipleOf: 0.01 }, currency: values(...RENTAL_CURRENCY_CODES) }) },
  ["fulfillmentMode","fulfillmentLocationId","lines","startAt","endAt","timeZone"]);
const fields = obj({ demand, expiresAt: at, consent: obj({ sms: bool, intervalHours: { ...positive, minimum: 24, maximum: 8760 } }, ["sms"]) }, ["demand"]);
const base = { operationId: op, confirmed: { ...bool, enum: [true] } };
const target = { intentId: id, expectedRevision: positive }, employee = { customerId: id, delegationId: id };
const command = (data: Record<string, SchemaObject>) => obj({ ...base, ...data, reason: { ...text, maxLength: 240 } }, [...Object.keys(base), ...Object.keys(data)]);
const search = (extra: Record<string, SchemaObject>) => ({ oneOf: [obj({ ...target,...extra }),obj({ demand,...extra })] });
const filters = { locationId: id, itemGroupId: id, from: at, before: at };
const list = { ...filters, status: state, reason: status, page: { ...positive, maximum: 100000 }, pageSize: { ...positive, maximum: 100 } };
const period = obj({ ...filters, asOf: at }, ["from","before","asOf"]);
const observation = { observedAt: at, status, reasons: arrayOf(text),
  shortages: arrayOf(obj({ lineId: id, lineIds: arrayOf(id), itemGroupId: id, missingQuantity: positive, reason: text,
    recoveryReasons: arrayOf(text) }, ["lineId","itemGroupId","reason"])) };
const intent = { intentId: id, revision: positive, status: state, fields, createdAt: at, updatedAt: at, queuedAt: at, expiresAt: at,
  source: values("personal","delegated"), reserved: { ...bool, enum: [false] } };
const summary = { ...intent, orderId: id, quoteId: id, customerId: id, lastObservation: obj(observation),
  associationPending: { ...bool, enum: [true], description: "已核到原订单，候补关联待补齐，原状态和修订尚不能用来重复下单。" } };
const quote = obj({ quoteId: id, expiresAt: at, currency: values(...RENTAL_CURRENCY_CODES), payableAmount: number, depositAmount: number,
  receivableAmount: number, preAuthAmount: number, difference: number, comparedQuoteId: id }, ["quoteId","expiresAt","currency","payableAmount","depositAmount","receivableAmount","preAuthAmount"]);
const notice = { opportunityId: id, revision: positive, observedAt: at, expiresAt: at, reason: values(...WAITLIST_NOTICE_REASONS), acceptedAt: at, deliveredAt: at, openedAt: at,
  status: values("pending","queued","accepted","delivered","failed","unknown","skipped") };
const noticeFields = ["opportunityId","revision","observedAt","expiresAt","status"];
const receipt = obj({ state: values("committed"), operationId: op, action: values("register","revise","pause","resume","cancel","delegate","revoke","open","quote","order","notify"),
  intentId: id, revision: positive, status: state, delegationId: id, quote, orderId: id, duplicate: bool, batchId: id, opportunities: count,
  expiresAt: at, reserved: intent.reserved,
  associationPending: { ...bool, enum: [true], description: "原订单已成功，候补关联待补齐。仅核原单，不可重新下单。" },
  notices: arrayOf(obj({ ...notice, intentId: id, notificationLogId: id,
    receiptQueryable: { ...bool, description: "有原服务商回执依据，可沿原通知管理查询，不表示送达或允许重发。" } },
    [...noticeFields,"intentId"])) }, ["state","operationId","action"]);
const rejection = (action: "quote" | "order") => ({ state: values("rejected"), operationId: op, action: values(action),
  reason: values(action === "quote" ? "selection_changed" : "order_not_accepted"), retryable: { ...bool, enum: [false] } });
const control = { ...target, action: values("pause","resume","cancel") };
const nullable = (shape: SchemaObject) => ({ ...shape, nullable: true });
const inventoryLine = { lineId: id, itemGroupId: id, quantity: positive, unit: nullable(text), status: values("satisfied","blocked","unknown") };
const grouped = { source: values("instant","intent"), currency: values(...RENTAL_CURRENCY_CODES), taxRate: number, quoted: number, ordered: nullable(number) };
const origin = { orderId: id, kind: values("original","reschedule","location","substitute"), observedAt: at };
const stage = values("quoted","converted","cancelled");
export const WAITLIST_SCHEMAS: Record<string, SchemaObject> = {
  WaitlistOrderSource: { oneOf: [obj({ ...origin, source: values("instant") }), obj({ ...origin, source: values("intent"), intentId: id, revision: positive })] },
  WaitlistSearch: search({}), WaitlistStaffSearch: search(employee), WaitlistRegister: command({ fields }), WaitlistStaffRegister: command({ fields,...employee }),
  WaitlistRevise: command({ fields,...target }), WaitlistStaffRevise: command({ fields,...target,...employee }), WaitlistControl: command(control),
  WaitlistStaffControl: command({ ...control,...employee }), WaitlistDelegate: command({ employeeId: id, locationId: id, expiresAt: at }),
  WaitlistRevoke: command({ delegationId: id }), WaitlistOpen: command({ opportunityId: id }), WaitlistPreview: obj({ locationId: id }),
  WaitlistNotify: command({ locationId: id, batchKey: { ...text, pattern: "^[a-f0-9]{64}$" } }), WaitlistPeriod: period,
  WaitlistQuoteInput: obj({ ...base, source: search({}), candidateId: id, observedAt: at }), WaitlistOrderInput: obj({ ...base, quoteId: id, quoteOperationId: op }),
  WaitlistList: obj(list, []), WaitlistStaffList: obj({ ...list, customerId: id }, []),
  WaitlistMatch: obj({ ...observation, complete: bool, originalInventory: arrayOf(obj(inventoryLine)),
    candidates: arrayOf(obj({ candidateId: id, kind: values("original","reschedule","location","substitute"),
    observedAt: at, expiresAt: at, request: ref("ClientQuoteRequest"), differences: arrayOf(text), basis: arrayOf(text) })) },
    [...Object.keys(observation),"complete","candidates"]),
  WaitlistReceipt: receipt, WaitlistOriginal: { oneOf: [receipt, obj(rejection("quote")), obj(rejection("order")),
    obj({ state: values("unknown"), operationId: op, retryable: { ...bool, enum: [false] } })] },
  WaitlistPage: obj({ items: arrayOf(obj(summary,Object.keys(intent))), total: count, page: positive, pageSize: positive }),
  WaitlistDetail: obj({ ...summary, page: list.page, pageSize: list.pageSize, moreHistory: bool, moreOpportunities: bool,
    quoteStage: { ...values("not_quoted","unconsumed","expired","consumed"), description: "本修订的最新正式报价或成交原报价。未返回不表示未报价。" },
    quoteExpiresAt: at,
    history: arrayOf(obj({ revision: positive, action: text, occurredAt: at, source: values("personal","delegated","system"),
      queuedAt: { ...at, description: "本次修订保存的排队时点；原件缺失时省略。" } }, ["revision","action","occurredAt","source"])),
    opportunities: arrayOf(obj(notice, noticeFields)) },
    [...Object.keys(intent),"page","pageSize","moreHistory","moreOpportunities","history","opportunities"]),
  WaitlistDelegations: arrayOf(obj({ delegationId: id, employeeId: id, locationId: id, expiresAt: at, state: values("active","revoked","expired") })),
  WaitlistBatch: obj({ locationId: id, limit: positive, displayMinutes: positive, intervalMinutes: positive, intervalHours: positive,
    retentionDays: positive, batchKey: text,
    entries: arrayOf(obj({ intentId: id, revision: positive, eligible: bool, reason: text }, ["intentId","revision","eligible"])) },
    ["locationId","limit","displayMinutes","intervalMinutes","intervalHours","batchKey","entries"]),
  WaitlistInsight: obj({ period, timeZone: text,
    groups: arrayOf(obj({ ...grouped, quotes: count, orders: count, cancelled: count, cancelledAmount: nullable(number),
      retainedOrders: count, retainedAmount: nullable(number), cashOrders: count, attributedCash: nullable(number) })),
    demands: arrayOf(obj({ intentId: id, status: state, revision: positive, requestedAt: at, lastCheckedAt: nullable(at),
      missingAt: nullable(at), recoveredAt: nullable(at), expectedAt: nullable(at), lines: positive,
      inventoryAt: nullable(at), inventoryRevision: nullable(positive), inventoryComplete: nullable(bool),
      requestedLines: arrayOf(obj({ ...inventoryLine, parentLineId: id }, Object.keys(inventoryLine))),
      inventoryPools: arrayOf(obj({ itemGroupId: id, lineIds: arrayOf(id), missingQuantity: nullable(positive),
        recoveryReasons: arrayOf(text) }, ["itemGroupId","lineIds","missingQuantity"])),
      shortages: arrayOf(obj({ lineId: id, itemGroupId: id, missingQuantity: positive, reason: text,
        firstMissingAt: at, lastMissingAt: at, lastMissingQuantity: nullable(positive), recoveredAt: nullable(at) },
      ["lineId","itemGroupId","reason","firstMissingAt","lastMissingAt","lastMissingQuantity","recoveredAt"])) })),
    trades: arrayOf(obj({ ...grouped, intentId: nullable(id), quoteId: id, kind: origin.kind, orderId: nullable(id), cancelled: bool,
      gaps: arrayOf(text), assets: arrayOf(obj({ assetId: id, month: text, rent: number })),
      assetCash: nullable(arrayOf(obj({ assetId: id, collected: number, refunded: number, voided: number, net: number }))),
      attributedCash: nullable(number) })) }),
  WaitlistConversionQuery: obj({ period, source: grouped.source, intentId: id, stage, page: list.page, pageSize: list.pageSize }, ["period"]),
  WaitlistConversionPage: obj({ period, page: list.page, pageSize: list.pageSize, total: count, items: arrayOf(obj({
    ...origin, source: grouped.source, intentId: id, revision: positive, quoteId: id, quotedAt: at, quoteExpiresAt: at, stage,
    convertedAt: at, cancelledAt: at, cancellation: values("payment_timeout","cancelled","unknown"),
    reductions: arrayOf(obj({ sequence: positive, appliedAt: at, items: arrayOf(obj({ lineId: id, quantity: positive })) }))
  }, ["source","kind","observedAt","quoteId","quotedAt","quoteExpiresAt","stage","reductions"])) }),
  WaitlistStatistics: obj({ period, registered: count, converted: count, conversionRate: { ...number, nullable: true }, active: count, paused: count, cancelled: count,
    expired: count, cancelledOrders: count, opportunities: count, accepted: count, delivered: count, opened: count, quotes: count, orders: count,
    instantSearches: count, instantQuotes: count, instantOrders: count, instantCancelledOrders: count,
    shortages: arrayOf(obj({ itemGroupId: id, intents: count, missingQuantity: { ...count, nullable: true } })) })
};

function route(personal: boolean, suffix: string, name: string, summary: string, body?: string, result = "Receipt"): ContractOperation {
  const method = body ? "post" : "get", path = (personal ? "/client" : "/rental") + "/v1/waitlist/" + suffix;
  const operationId = (personal ? "clientWaitlist" : "rentalWaitlist") + name;
  const data = { responseSchema: "Waitlist" + result, ...(body ? { requestSchema: "Waitlist" + body } : {}),
    ...(result === "Detail" || result === "Delegations" ? { parameters: [
      { name: "page", in: "query" as const, schema: { ...list.page, default: 1 } },
      { name: "pageSize", in: "query" as const, schema: { ...list.pageSize, default: 20 } }] } : {}),
    ...(result === "Receipt" ? { parameters: [{ name: "Idempotency-Key", in: "header" as const, required: true, schema: op, description: "与正文 operationId 相同" }] } : {}) };
  if (personal) {
    const operation = clientOperation(method, "/api" + path, operationId, summary, data);
    if (suffix === "quote" || suffix === "order") operation.errorResponses = {
      "422": { description: "原操作已明确拒绝，按同号回读裁定后回原清单选择。", schema: obj({ ...rejection(suffix), message: text }) },
      "409": { description: "交易或原操作依据冲突，只按原号核对；未确认结果不得重投。", schema: "RentalHttpErrorResponse" }
    };
    return operation;
  }
  const permission = waitlistPermission(method, path);
  if (!permission) throw new Error("候补业务路由未登记权限");
  return { method, path: "/api" + path, operationId, tag: "RentalCore", permissions: [permission], summary, ...data };
}
function common(personal: boolean) {
  const staff = personal ? "" : "Staff";
  return [route(personal,"intents/{intentId}","Detail","当前可见候补、修订和通知履历",undefined,"Detail"),
    route(personal,"orders/{orderId}/source","OrderSource","同时核原订单、候补与客户范围，按建单收据回查来源",undefined,"OrderSource"),
    route(personal,"operations/{operationId}","Original","只核原号，未知不重做",undefined,"Original"),
    route(personal,"list","List","在客户及地点可见范围内查询候补",staff + "List","Page"),
    route(personal,"search","Search","核对整单候选，不登记、不锁货",staff + "Search","Match"),
    route(personal,"register","Register","登记缺货需求，等价需求返回原编号",staff + "Register"),
    route(personal,"revise","Revise","按原修订更新需求或同意",staff + "Revise"),
    route(personal,"control","Control","暂停、恢复或取消候补",staff + "Control")];
}
export const WAITLIST_OPERATIONS: ContractOperation[] = [
  ...common(true), ...common(false),
  route(true,"delegations","Delegations","本人候补委托及当前状态",undefined,"Delegations"),
  route(true,"delegate","Delegate","本人授权指定员工及地点代办","Delegate"),
  route(true,"revoke","Revoke","本人撤销候补委托","Revoke"),
  route(true,"open","Open","本人查看原提醒并回到当前清单","Open"),
  route(true,"quote","Quote","本人确认方案后取得正式报价","QuoteInput"),
  route(true,"order","Order","本人明确提交原报价并复核原建单结果","OrderInput"),
  route(false,"preview","Preview","按队列逐项核对当前供给与联系条件","Preview","Batch"),
  route(false,"notify","Notify","确认原预览批次并登记原通知任务，不表示送达","Notify"),
  route(false,"insight","Insight","核对同范围的缺件、原样恢复、报价、成交与已归属资产经营金额","Period","Insight"),
  route(false,"conversions","Conversions","按登记期和截止时点核对原报价、成交、整单及部分取消（后台原报价与订单读权）","ConversionQuery","ConversionPage"),
  route(false,"statistics","Statistics","登记期及截至时点的需求、缺件与实际转单","Period","Statistics")
];
