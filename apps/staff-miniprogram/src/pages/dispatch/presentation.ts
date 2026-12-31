import type { DispatchIncident, DispatchManifestItem, DispatchRouteDetail, TransportLoad } from "@rental-os/rental-core/clients/staff";
import { type TaskAction } from "../../api/dispatch";
import { formatBusinessDate, formatBusinessTime, zonedParts, zoneSupported } from "../../core/time";

export const states: Record<DispatchRouteDetail["state"], string> = {
  assigned: "待接单", accepted: "已接单，待装车", en_route: "前往站点", in_review: "已到场，待核交接", returning: "返仓中",
  completed: "路线已完成", cancelled: "路线已取消", declined: "已拒单，待安排", incident: "异常待处理"
};
export const incidents: Record<DispatchIncident["kind"], string> = {
  refused: "客户拒收", absent: "客户不在", address: "地址有误", window: "时段有误", vehicle: "车辆故障", driver: "人员异常",
  missing: "缺件", damage: "损坏", lost: "丢失"
};
export function time(value: string, zone: string) {
  if (!Number.isFinite(Date.parse(value))) return "时间待核";
  if (!zone || !zoneSupported(zone)) return value;
  return formatBusinessDate(value, zone) + " " + formatBusinessTime(value, zone) + ":" + String(zonedParts(new Date(value), zone).second).padStart(2, "0");
}
function weight(load: TransportLoad) {
  return load.pieces + " 件 · " + load.grams + " 克 · " + load.cubicCentimeters + " 立方厘米";
}
export function manifestMatches(route: DispatchRouteDetail) {
  const { plan, preview } = route;
  if (!preview.manifest || preview.manifest.length !== plan.stops.length) return false;
  const seen = new Set<string>();
  return preview.manifest.every((row, index) => {
    const stop = plan.stops[index];
    if (row.orderId !== stop.source.orderId || !row.items.length || stop.goods.length !== row.items.length) return false;
    const goods = new Map(stop.goods.map(item => [item.allocationId, item.quantity]));
    return row.items.every(item => {
      if (seen.has(item.allocationId) || !Number.isSafeInteger(item.quantity) || item.quantity <= 0
        || item.quantity !== goods.get(item.allocationId) || !(item.sourceQuantity >= item.quantity)) return false;
      seen.add(item.allocationId);
      return true;
    });
  });
}
export function taskActions(route: DispatchRouteDetail): TaskAction[] {
  if (route.state === "assigned") return manifestMatches(route) ? ["accept", "decline"] : ["decline"];
  if (!manifestMatches(route)) return [];
  switch (route.state) {
    case "accepted": return ["depart"];
    case "en_route": return ["arrive", "incident"];
    case "in_review": return route.action === "arrive" ? ["handover", "incident"] : [];
    case "returning": return route.action === "backhaul" ? [] : ["warehouse", "incident"];
    case "incident": return ["backhaul"];
    default: return [];
  }
}
export function purpose(route: DispatchRouteDetail) {
  const current = route.plan.stops[route.stop - 1];
  if (route.action === "backhaul") return "中止返仓已登记，须由其他获权接收人独立清点。";
  if (route.state === "returning") return "各站交接已登记。回收件仍须仓库按原单验收，逐站核对原归还操作号。";
  if (route.state === "incident") return "核对车上仍由本人保管的货物。按实际数量登记返仓，丢失或缺少的物品另循原处置。";
  if (route.state === "accepted") return "请逐件核实本趟送出物品。错货、缺货或需换型请先联系原配货人员。";
  if (route.state === "in_review" && current) return current.source.direction === "outbound"
    ? "请先办理原订单交付，取得原领取或检查的操作号，再核对本站物品。"
    : "按本次清单核对后请客户现场签字。回收后物品在途，回仓仍需按原单验收。";
  return "客户签收、租金及库存状态请分别核对原订单和验收记录。";
}
export function itemTitle(item: DispatchManifestItem) {
  return ["型号 " + item.itemGroupId, ...(item.assetId ? ["单件 " + item.assetId] : []),
    "订单行 " + item.orderLineId, "原分配 " + item.allocationId, "本次 " + item.quantity + " / 原分配 " + item.sourceQuantity].join("\n");
}
export function presentRoute(route: DispatchRouteDetail) {
  const { plan, preview } = route;
  const at = (value: string) => time(value, preview.timeZone);
  const manifest = manifestMatches(route) ? preview.manifest : undefined;
  const portions = (rows: { allocationId: string; quantity: number }[], label: string) => rows.map(row => {
    const matches = manifest?.flatMap(entry => entry.items.filter(item => item.allocationId === row.allocationId)
      .map(item => ({ orderId: entry.orderId, item }))) ?? [];
    const original = matches.length === 1 && Number.isSafeInteger(row.quantity) && row.quantity > 0
      && row.quantity <= matches[0].item.quantity ? matches[0] : undefined;
    return [label + row.quantity, "原分配 " + row.allocationId, ...(original
      ? ["原订单 " + original.orderId, "订单行 " + original.item.orderLineId, "型号 " + original.item.itemGroupId,
        ...(original.item.assetId ? ["单件 " + original.item.assetId] : []), "本次计划份额 " + original.item.quantity]
      : ["原物品归属待核，请核对冻结清单与原单"])].join("\n");
  }).join("\n\n");
  const stops = plan.stops.map((stop, index) => {
    const entry = manifest?.[index], leg = preview.legs.find(row => row.fromStop === index);
    const number = index + 1, stage = stop.source.direction === "outbound" ? "送出" : "回收";
    return { orderId: stop.source.orderId, number, title: "第 " + number + " 站 · " + stage, recoverable: false,
      pickup: stop.source.direction === "outbound" && number === route.stop && route.state === "in_review" && !!entry,
      receive: stop.source.direction === "collection" && number < route.stop && route.state === "returning" && !!entry,
      current: number === route.stop && ["en_route", "in_review"].includes(route.state),
      facts: ["原订单 " + stop.source.orderId, stop.source.occurrenceId ? "配送发生项 " + stop.source.occurrenceId : "原订单约定",
        entry ? "原预约窗 " + at(entry.windowStart) + " 至 " + at(entry.windowEnd) : "原预约窗待核",
        "预计到站 " + at(stop.arrivalAt), "行驶 " + stop.travelMinutes + " 分钟 · 装卸 " + stop.handlingMinutes + " 分钟",
        "现场条件 " + stop.siteConditions, "所需资质 " + stop.requiredQualifications.join("、"),
        ...(stop.requiredHandling.length ? ["装卸要求 " + stop.requiredHandling.join("、")] : []),
        "本站载荷 " + weight(stop.load), "载荷依据 " + stop.loadReference,
        ...(leg ? ["途中载荷 " + weight(leg.load)] : [])].join("\n"),
      items: entry?.items.map(item => ({ id: item.allocationId, text: itemTitle(item) })) ?? [] };
  });
  const incident = route.incident;
  const returnLoad = route.returnLoad;
  return { title: states[route.state], purpose: purpose(route), stops, missingManifest: !manifest,
    incidentFacts: incident ? ["异常类型 " + incidents[incident.kind], "原异常凭证 " + incident.reference,
      "实物保管情况 " + incident.custody, "联系尝试 " + (incident.contactAttempt ?? "未提供"),
      "位置依据 " + (incident.positionReference ?? "未提供"),
      ...(incident.stockSourceDocumentNo ? ["库存来源单号 " + incident.stockSourceDocumentNo] : []),
      ...(incident.affected?.length ? [portions(incident.affected, "本次涉及数量 ")] : [])].join("\n") : "",
    returnLoadFacts: returnLoad ? ["原返仓凭证 " + returnLoad.reference, returnLoad.goods.length
      ? portions(returnLoad.goods, "实际返仓数量 ") : "本次返仓清单未登记物品。"].join("\n") : "",
    facts: ["路线 " + route.routeId + " · 修订 " + route.revision + " · 排程修订 " + route.planRevision,
      "运力 " + plan.capacityId + " · 修订 " + plan.capacityRevision, "人员修订 " + plan.driverRevision,
      "计划装车至卸货 " + at(preview.startsAt) + " 至 " + at(preview.endsAt), "营业时区 " + preview.timeZone,
      "各项峰值 " + weight(preview.peak), "装车 / 返程 / 卸货（分钟） " + [plan.loadingMinutes, plan.returnMinutes, plan.unloadingMinutes].join(" / "),
      "行驶缓冲依据 " + plan.manualTravelBasis, "上次事件 " + at(route.occurredAt),
      ...(route.reason ? ["原办理依据 " + route.reason] : []),
      ...(route.originReceipts.length ? ["关联原收据 " + route.originReceipts.join("、")] : [])].join("\n") };
}
