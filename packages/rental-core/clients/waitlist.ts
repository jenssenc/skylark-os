/** 正式候补 SDK。会话、工作区、未决操作保留由原宿主负责；写请求不在刷新后自动重投。 */
import type { WaitlistBatch, WaitlistCommand, WaitlistControl, WaitlistConversionPage, WaitlistConversionQuery, WaitlistDelegate, WaitlistDelegated, WaitlistDelegation,
  WaitlistDetail, WaitlistListQuery, WaitlistMatch, WaitlistOrderInput, WaitlistOrderSource, WaitlistOriginal, WaitlistPage, WaitlistPeriod,
  WaitlistPaging, WaitlistQuoteInput, WaitlistReceipt, WaitlistRegister, WaitlistRevise, WaitlistSearch, WaitlistStaffListQuery, WaitlistStatistics } from "../src/waitlist";
import type { RentalMiniProgramClientPorts } from "./miniprogram/ports";
import type { RentalStaffClientPorts } from "./staff/ports";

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
    insight: (period: WaitlistPeriod) => call<import("../src/waitlist").WaitlistInsight>("/insight", period),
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
