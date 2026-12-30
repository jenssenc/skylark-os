/** 正式候补 SDK。会话、工作区、未决操作保留由原宿主负责；写请求不在刷新后自动重投。
 * list/detail 的 lastMatch 供匹配状态、原因和原时点；lastObservation 只供原样缺件和它自己的原时点。
 * 新字段缺省时不由旧缺件推断最新匹配状态；lastMatchState=unknown 时保留待核，不自动重查或通知。
 * 后台 list/detail 可读取 noticeAssessment 的原通知依据；recheckNotBefore 仅是再核下限，原任务状态取 opportunity。
 * 个人与员工端不返回该字段，缺省不表示未通知，SDK 不据此重发或自动创建机会。
 * notify/original 的 notices 只列实际入队的原任务，notQueued 列该批确认时剔除的原预览项，旧收据可缺省。
 * search/selection 的 candidate.pricePreview 仅为原试算；币种、应付、押金、预授权逐项读取，缺省不从 differences 解析。
 * candidate.servicePreview 按原顺序保留实际服务数量、时段和地点；缺省不从 request.services 或 differences 补填，SDK 原样交给消费者。
 * orderSource 的 progress.originalServices 核原报价发生项、取货前部分核减和实际执行段；缺证不推断已完成或未执行。
 * warehouseReceipts[].allocation 只定位原订单行和实际分配；实收商品号按原件读取，不用当前型号替代组成件或换出件。
 * pickups/returns 的 itemGroupId 取实际分配型号。orderLineId 定位原行，不证明该行当前型号就是实际交接商品。
 * quote/order 仍只传原候选号或原报价号，不提交试算金额；原选择回读保留旧值，不用当前价格补齐。 */
import type { WaitlistBatch, WaitlistCommand, WaitlistControl, WaitlistConversionPage, WaitlistConversionQuery, WaitlistDelegate, WaitlistDelegated, WaitlistDelegation,
  WaitlistDetail, WaitlistListQuery, WaitlistMatch, WaitlistOrderInput, WaitlistOrderSource, WaitlistOriginal, WaitlistPage, WaitlistPeriod,
  WaitlistPaging, WaitlistQuoteInput, WaitlistQuoteSelection, WaitlistReceipt, WaitlistRegister, WaitlistRevise, WaitlistSearch, WaitlistStaffListQuery,
  WaitlistStatistics, WaitlistInsightQuery, WaitlistInsight } from "@rental-os/rental-core";
import type { RentalMiniProgramClientPorts } from "./miniprogram/ports";
import type { RentalStaffClientPorts } from "./staff/ports";
import type { ClientOrderView } from "../src/client-contracts";
import type { WaitlistOrderProgress } from "../src/waitlist";

/** 本人两端按原行和分配核对取还。交接缺证不影响原单定位；没有当时的名称时只给实际型号 ID，
 * 不用现在的套装名或换入件名称解释旧物。拆分归还后原分配余量不能代替领取数量。 */
export function waitlistOrderHandovers(source: WaitlistOrderSource | undefined,
  order: Pick<ClientOrderView, "id" | "orderNo" | "status" | "lines" | "allocations">) {
  if (!source || !order.id || source.orderId !== order.id) return;
  const progress: WaitlistOrderProgress | undefined = source.progress;
  if (!progress || progress.orderNo !== order.orderNo || progress.status !== order.status
    || typeof progress.evidenceComplete !== "boolean" || !Array.isArray(progress.pickups) || !Array.isArray(progress.returns)
    || !Array.isArray(progress.warehouseReceipts) || !Array.isArray(order.lines)
    || order.allocations !== undefined && !Array.isArray(order.allocations)) return;
  const at = Date.parse(progress.observedAt);
  if (order.lines.some(line => !line?.id) || order.allocations?.some(row => !row?.id)
    || progress.pickups.some(row => !row?.sourceAllocationId) || progress.returns.some(row => !row?.allocationId)
    || progress.warehouseReceipts.some(row => !row?.receiptId)) return;
  const lines = new Map(order.lines.map(line => [line.id, line]));
  const allocations = new Map(order.allocations?.map(row => [row.id, row]));
  if (!Number.isFinite(at) || lines.size !== order.lines.length || allocations.size !== (order.allocations?.length ?? 0)) return;
  const known = (id: string | undefined) => typeof id === "string" && !!id.trim();
  const valid = (quantity: number, time: string) => Number.isSafeInteger(quantity) && quantity > 0 && Date.parse(time) <= at;
  const linked = (line: string, id: string, quantity?: number) => {
    const allocation = allocations.get(id);
    return known(id) && lines.has(line) && (order.allocations === undefined || !!allocation && allocation.orderLineId === line
      && (quantity === undefined || allocation.quantity === quantity));
  };
  const label = (lineId?: string, item?: string) => {
    const line = lineId && lines.get(lineId);
    return line && line.itemGroupId === item && line.itemGroupName || item;
  };
  const returned = new Map(progress.returns.map(row => [row.allocationId, row]));
  const currentQuantity = ({ sourceAllocationId, quantity, pendingReturnQuantity: pending }: WaitlistOrderProgress["pickups"][number]) => {
    if (pending === undefined) return true;
    if (!Number.isSafeInteger(pending) || pending < 0 || pending > quantity) return false;
    // 两个详情可能在分批交回前后分别读取。只接受与当前分配一致的服务端余量，不能在客户端重新推算。
    const source = allocations.get(sourceAllocationId);
    return order.allocations === undefined || (pending === 0 ? source?.status === "returned"
      : source?.status === "picked_up" && source.quantity === pending);
  };
  if (returned.size !== progress.returns.length || new Set(progress.pickups.map(row => row.sourceAllocationId)).size !== progress.pickups.length
    || new Set(progress.warehouseReceipts.map(row => row.receiptId)).size !== progress.warehouseReceipts.length
    || progress.pickups.some(row => !linked(row.orderLineId,row.sourceAllocationId) || !currentQuantity(row)
    || !valid(row.quantity,row.pickedUpAt) || !(Date.parse(row.pickedUpAt) <= Date.parse(row.recordedAt) && Date.parse(row.recordedAt) <= at))
    || progress.returns.some(row => !linked(row.orderLineId,row.allocationId,row.quantity) || !linked(row.orderLineId,row.sourceAllocationId)
      || !valid(row.quantity,row.returnedAt))) return;
  for (const row of progress.warehouseReceipts) {
    if (!valid(row.quantity,row.receivedAt) || !known(row.itemGroupId)) return;
    if (!row.allocation) continue; // 旧原件可独立证明仓库实收，不能据此认领某一订单行。
    const { orderLineId, allocationId } = row.allocation, part = returned.get(allocationId);
    if (!linked(orderLineId,allocationId,row.quantity) || part && (part.orderLineId !== orderLineId || part.quantity !== row.quantity
      || part.itemGroupId !== undefined && part.itemGroupId !== row.itemGroupId || Date.parse(part.returnedAt) > Date.parse(row.receivedAt))) return;
  }
  return { ...progress, evidenceComplete: progress.evidenceComplete && progress.pickups.every(row => known(row.itemGroupId))
      && progress.returns.every(row => known(row.itemGroupId)) && progress.warehouseReceipts.every(row => !!row.allocation),
    pickups: progress.pickups.map(row => ({ ...row, itemLabel: label(row.orderLineId,row.itemGroupId) })),
    returns: progress.returns.map(row => ({ ...row, itemLabel: label(row.orderLineId,row.itemGroupId) })),
    warehouseReceipts: progress.warehouseReceipts.map(row => ({ ...row, itemLabel: label(row.allocation?.orderLineId,row.itemGroupId) })) };
}

type Transport = <T>(path: string, body?: object, key?: string) => Promise<T>;
const id = encodeURIComponent;
function paging(query?: WaitlistPaging) {
  return query ? "?page=" + id(String(query.page ?? 1)) + "&pageSize=" + id(String(query.pageSize ?? 20)) : "";
}
function common(call: Transport) {
  return {
    detail: (intentId: string, query?: WaitlistPaging) => call<WaitlistDetail>("/intents/" + id(intentId) + paging(query)),
    orderSource: (orderId: string) => call<WaitlistOrderSource>("/orders/" + id(orderId) + "/source"),
    original: (operationId: string) => call<WaitlistOriginal>("/operations/" + id(operationId))
  };
}
function personal(call: Transport) {
  return {
    ...common(call),
    selection: (quoteId: string) => call<WaitlistQuoteSelection>("/quotes/" + id(quoteId) + "/selection"),
    list: (query: WaitlistListQuery = {}) => call<WaitlistPage>("/list", query),
    search: (input: WaitlistSearch) => call<WaitlistMatch>("/search", input),
    register: (input: WaitlistRegister) => call<WaitlistReceipt>("/register", input, input.operationId),
    revise: (input: WaitlistRevise) => call<WaitlistReceipt>("/revise", input, input.operationId),
    control: (input: WaitlistControl) => call<WaitlistReceipt>("/control", input, input.operationId),
    delegate: (input: WaitlistDelegate) => call<WaitlistReceipt>("/delegate", input, input.operationId),
    delegations: (query?: WaitlistPaging) => call<WaitlistDelegation[]>("/delegations" + paging(query)),
    revoke: (input: WaitlistCommand & { delegationId: string }) => call<WaitlistReceipt>("/revoke", input, input.operationId),
    open: (input: WaitlistCommand & { opportunityId: string }) => call<WaitlistReceipt>("/open", input, input.operationId),
    quote: (input: WaitlistQuoteInput) => call<WaitlistReceipt>("/quote", input, input.operationId),
    order: (input: WaitlistOrderInput) => call<WaitlistReceipt>("/order", input, input.operationId)
  };
}
export function createRentalMiniProgramWaitlistApi({ request }: RentalMiniProgramClientPorts) {
  return personal((path, data, idempotencyKey) => request("/waitlist" + path,
    { method: data ? "POST" : "GET", data, idempotencyKey, replayAfterRefresh: false }));
}
export function createRentalWebsiteWaitlistClient(authedJson: <T>(path: string, init?: RequestInit) => Promise<T>) {
  return personal((path, body, key) => authedJson("/waitlist" + path, { method: body ? "POST" : "GET",
    cache: "no-store", body: body && JSON.stringify(body), headers: key ? { "Idempotency-Key": key } : undefined }));
}
function employeeTransport({ request }: RentalStaffClientPorts): Transport {
  return (path, data, idempotencyKey) => request("/rental/v1/waitlist" + path,
    { method: data ? "POST" : "GET", data, idempotencyKey, replayAfterRefresh: false });
}
function employee(call: Transport) {
  return {
    ...common(call),
    list: (query: WaitlistStaffListQuery = {}) => call<WaitlistPage>("/list", query),
    search: (input: WaitlistSearch & WaitlistDelegated) => call<WaitlistMatch>("/search", input),
    register: (input: WaitlistRegister & WaitlistDelegated) => call<WaitlistReceipt>("/register", input, input.operationId),
    revise: (input: WaitlistRevise & WaitlistDelegated) => call<WaitlistReceipt>("/revise", input, input.operationId),
    control: (input: WaitlistControl & WaitlistDelegated) => call<WaitlistReceipt>("/control", input, input.operationId),
    preview: (locationId: string) => call<WaitlistBatch>("/preview", { locationId }),
    notify: (input: WaitlistCommand & { locationId: string; batchKey: string }) => call<WaitlistReceipt>("/notify", input, input.operationId),
    insight: (query: WaitlistInsightQuery) => call<WaitlistInsight>("/insight", query),
    statistics: (period: WaitlistPeriod) => call<WaitlistStatistics>("/statistics", period)
  };
}
// 员工小程序只提供 staff 白名单内的动作；后台订单页另有原报价及转单明细读口。
export function createRentalStaffMiniProgramWaitlistApi(ports: RentalStaffClientPorts) {
  return employee(employeeTransport(ports));
}
export function createRentalStaffWaitlistApi(ports: RentalStaffClientPorts) {
  const call = employeeTransport(ports);
  return { ...employee(call), conversions: (query: WaitlistConversionQuery) => call<WaitlistConversionPage>("/conversions", query) };
}
