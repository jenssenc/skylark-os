/** 只复制本服务清单的商品和履约输入，不复用原报价、签约身份或购物车的提交键。 */
import type { ClientCatalogResponse, RentalCurrency } from "@rental-os/shared";
import type { WaitlistDemand, WaitlistFields, WaitlistLine } from "@rental-os/rental-core/clients/miniprogram";
import { getCart, isDeliveryMode } from "../../core/cart";
import { pricingOptionsFor } from "../../core/catalogStore";
import { newKey } from "../../core/keys";
import { splitInstant, zonedToInstant, zoneSupported } from "../../core/time";
import { fulfillmentLabel } from "../../core/labels";

export const currencies: RentalCurrency[] = ["CNY", "HKD", "MOP", "TWD", "SGD", "USD", "EUR"];
export const labels = { active: "等待中", paused: "已暂停", expired: "已到期", cancelled: "已取消", converted: "已转单" };
export const statuses = { available: "有可选方案", shortage: "整单缺货", unsupported: "条件不支持", restricted: "资格受限", unavailable: "暂无法核实", incomplete: "尚未查全" };
export const notices = { pending: "待处理", queued: "已排队", accepted: "渠道已受理", delivered: "已送达", unknown: "结果待核", failed: "发送失败", skipped: "已跳过" };
export type Place = NonNullable<WaitlistDemand["alternativeLocations"]>[number];
type Service = NonNullable<WaitlistDemand["services"]>[number];
const times = ["起租", "归还", "最早起租", "最晚起租", "候补截止"];
export function asTime(iso: string | undefined, zone: string) {
  const { date, time } = splitInstant(iso, zone);
  return { date, time, original: iso ?? "" };
}
export function instant(input: ReturnType<typeof asTime>, zone: string) {
  if (!input.date && !input.time) return undefined;
  if (!zoneSupported(zone) || !input.date || !input.time) throw new Error("请补齐营业时区的日期和时间");
  const source = splitInstant(input.original, zone);
  if (input.original && input.date === source.date && input.time === source.time) return input.original;
  return zonedToInstant(input.date, input.time, zone);
}
export function serviceDraft(row: Service, zone: string) {
  return { ...row, key: newKey("service"), clocks: [asTime(row.scheduledStartAt, zone), asTime(row.scheduledEndAt, zone)] };
}

function serviceRequest(row: ReturnType<typeof serviceDraft>, zone: string): Service {
  const [scheduledStartAt, scheduledEndAt] = row.clocks.map(input => instant(input, zone));
  if ((scheduledStartAt || scheduledEndAt) && (!scheduledStartAt || !scheduledEndAt || Date.parse(scheduledStartAt) >= Date.parse(scheduledEndAt)))
    throw new Error("请按先后顺序填写服务起止时间，或同时清空");
  if (!Number.isInteger(row.quantity) || row.quantity < 1 || row.quantity > 100000) throw new Error("请核对增值服务数量");
  return { serviceId: row.serviceId, quantity: row.quantity, scheduledStartAt, scheduledEndAt, serviceLocationId: row.serviceLocationId };
}
export function seed(catalog: ClientCatalogResponse, query: Record<string, string>) {
  if (query.service && query.service !== catalog.workspace.workspaceCode) throw new Error("请从当前服务的商品页重新进入");
  const cart = query.cart ? getCart() : undefined;
  if (query.cart && (!cart || cart.serviceCode !== query.service || cart.revision !== Number(query.cart) || cart.submission
    || cart.bookingIdentity?.bookingIdentity === "enterprise_employee")) throw new Error("清单或签约身份已变化，请回原清单核对");
  const mode = catalog.fulfillment.enabledModes.find(code => code === cart?.fulfillmentMode);
  if (query.option && !pricingOptionsFor(catalog, query.item).some(group => group.id === query.option))
    throw new Error("租赁选项已变化，请返回商品重新选择");
  const lines: WaitlistLine[] = cart ? cart.lines.map(row => ({ lineId: newKey("line"), itemGroupId: row.itemGroupId,
    quantity: row.quantity, ...(row.pricingGroupId && { pricingGroupId: row.pricingGroupId }) }))
    : query.item ? [{ lineId: newKey("line"), itemGroupId: query.item, quantity: 1, pricingGroupId: query.option || undefined }] : [];
  if (lines.some(line => !catalog.items.some(item => item.id === line.itemGroupId))) throw new Error("清单商品已变化，请返回原目录核对");
  return { lines, startAt: cart?.startAt, endAt: cart?.endAt, fulfillmentLocationId: cart?.locationId, returnLocationId: cart?.returnLocationId,
    fulfillmentMode: mode, services: cart?.services.map(({ serviceId, quantity }) => ({ serviceId, quantity })), deliveryAddressId: cart?.deliveryAddressId };
}

export function makeDraft(catalog: ClientCatalogResponse, initial: Partial<WaitlistDemand> = {}, saved?: WaitlistFields) {
  const d = saved?.demand ?? initial, zone = d.timeZone ?? catalog.timeZone;
  const clocks = [d.startAt, d.endAt, d.earliestStartAt, d.latestStartAt, saved?.expiresAt].map((iso, i) => ({ label: times[i], ...asTime(iso, zone) }));
  const modes = catalog.fulfillment.enabledModes.map(value => ({ value, name: fulfillmentLabel(value) }));
  const places = [d, ...d.alternativeLocations ?? []].map(place => ({ fulfillmentLocationId: place.fulfillmentLocationId ?? "",
    returnLocationId: place.returnLocationId ?? "", fulfillmentMode: place.fulfillmentMode }));
  const services = (d.services ?? []).map(row => serviceDraft(row, zone));
  // 编辑必须保留服务器读到的原明细，不能让表单修改上次确认的需求。
  const lines = (d.lines ?? []).map(line => ({ ...line }));
  return { clocks, zone, modes, places, lines, services, address: d.deliveryAddressId ?? "",
    budget: d.budget?.amount.toString() ?? "", currency: d.budget?.currency, sms: !!saved?.consent?.sms,
    hours: saved?.consent?.intervalHours?.toString() ?? "" };
}
export type Draft = ReturnType<typeof makeDraft>;
export function readFields(draft: Draft, catalog: ClientCatalogResponse): WaitlistFields {
  const { lines, places, clocks, zone, budget, currency, sms, hours, services } = draft;
  const [startAt, endAt, earliestStartAt, latestStartAt, expiresAt] = clocks.map(clock => instant(clock, zone));
  if (!startAt || !endAt || Date.parse(startAt) >= Date.parse(endAt) || Date.parse(earliestStartAt ?? startAt) > Date.parse(startAt)
    || Date.parse(latestStartAt ?? startAt) < Date.parse(startAt) || Date.parse(latestStartAt ?? startAt) - Date.parse(earliestStartAt ?? startAt) > 90 * 86400000)
    throw new Error("请核对取还时间，弹性范围须包含起租时间且最多 90 天");
  if (!lines.length || lines.some(line => !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 100000)) throw new Error("请核对商品与数量");
  const [first, ...alternativeLocations] = places.map((place): Place => {
    const { fulfillmentMode, fulfillmentLocationId, returnLocationId } = place;
    if (!fulfillmentMode || !fulfillmentLocationId || !catalog.fulfillment.enabledModes.includes(fulfillmentMode)) throw new Error("请选择履约方式和地点");
    if (returnLocationId && returnLocationId !== fulfillmentLocationId && !catalog.fulfillment.allowDifferentReturnLocation) throw new Error("当前服务未启用异地归还");
    return { fulfillmentMode, fulfillmentLocationId, ...(returnLocationId && { returnLocationId }) };
  });
  const needsAddress = catalog.fulfillment.deliveryDestination === "customer_address" && places.some(p => isDeliveryMode(p.fulfillmentMode));
  if (needsAddress && !draft.address) throw new Error("请选择本人配送地址");
  if (budget && (!currency || !/^\d+(?:\.\d{1,2})?$/.test(budget))) throw new Error("请核对预算与币种");
  if (sms && hours && (!Number.isInteger(Number(hours)) || Number(hours) < 24 || Number(hours) > 8760)) throw new Error("提醒间隔应为 24 至 8760 个整小时");
  return { demand: { ...first, lines, startAt, endAt, timeZone: zone, earliestStartAt, latestStartAt,
    ...(budget && currency && { budget: { currency, amount: Number(budget) } }),
    ...(services.length && { services: services.map(row => serviceRequest(row, zone)) }),
    ...(needsAddress && { deliveryAddressId: draft.address }), ...(alternativeLocations.length && { alternativeLocations }) },
    expiresAt, consent: { sms, ...(sms && hours && { intervalHours: Number(hours) }) } };
}
