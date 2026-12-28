/** 只取 client-exceptions 已解码的同次准备结果。批次号用来核对来源，签收资格仍由当前正式端口裁定。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientPageData, type ClientScope } from "@rental-os/platform-client-contracts";

const Id = z.string().uuid(), revision = z.number().int().positive();
const selection = Symbol("delivery-source");
export const uncollectedStatus = "未提货，已结束待签";
const actual = z.array(z.object({ positionId: Id, delivered: z.string(), refused: z.string(), shortage: z.string(), damagedDelivered: z.string() }));
const preparation = z.object({
  evaluatedAt: z.string().datetime(),
  paymentCheck: z.enum(["cleared", "pending_payment", "needs_reconciliation"]).optional(),
  delivery: z.object({ id: Id, revision, orderId: Id, enterpriseId: Id, tenantId: z.string(), customerUserId: z.string(),
    operatorEnterpriseId: Id, projectId: Id.optional(), waybillId: Id, movementId: Id.nullable(), deliveredPositionIds: z.array(Id), incidentIds: z.array(Id),
    state: z.string(), occurredAt: z.string().datetime(), node: z.object({ id: Id, version: revision }),
    lines: z.array(z.object({ positionId: Id })), actual, proxy: z.object({ lines: actual }).nullish(), nonCollectionIncidentId: Id.optional(),
    release: z.object({ issuedAt: z.string().datetime() }).nullish(), pickupCheck: z.object({ checkedAt: z.string().datetime() }).optional() }),
  lines: z.array(z.object({ lineId: Id, positionId: Id, quantity: z.string(), title: z.string(), unit: z.string() })),
  authorities: z.array(z.object({ id: Id, revision, orderId: Id, enterpriseId: Id, tenantId: z.string(), customerUserId: z.string(),
    signerUserId: z.string().nullable(), validFrom: z.string().datetime(), validUntil: z.string().datetime(), state: z.string(), lineIds: z.array(Id) }))
});
export type DeliverySource = z.infer<typeof preparation>;
export function deliverySource(page: ClientPageData): DeliverySource | undefined {
  return (page as ClientPageData & { [selection]?: DeliverySource })[selection];
}

// 正文把数量与签收凭据拼在一起。助手只从同次交付行按位置回读数量，不截取凭据文本。
export function deliveryLineSummary(page: ClientPageData, item: ClientItem): ClientItem {
  const delivery = deliverySource(page)?.delivery, index = Number(item.id.slice("line-".length));
  if (delivery?.state === "cancelled") return { id: item.id, title: item.title, detail: closedLine(delivery) };
  const position = delivery?.lines[index]?.positionId;
  const confirmed = delivery?.state === "confirmed";
  const rows = confirmed ? delivery.actual : delivery?.proxy?.lines;
  const matches = rows?.filter(row => row.positionId === position);
  const row = matches?.length === 1 ? matches[0] : undefined;
  const detail = row ? (confirmed ? "" : "纸签代录待核 · ") + "实收 " + row.delivered + "；拒收 " + row.refused
    + "；短少 " + row.shortage + "；实收中破损 " + row.damagedDelivered + "（同本行单位）" : "实收情况请查原批次。";
  return { id: item.id, title: item.title, detail };
}
function closedLine(delivery: DeliverySource["delivery"]) {
  return delivery.nonCollectionIncidentId ? "本批未提货，所列为当时交付量。后续保管与处置请查原异常。"
    : "本批已撤回，所列为原交付量。请从合同核对当前待签批次。";
}
export function withDeliverySource(page: ClientPageData, raw: unknown, scope: ClientScope): ClientPageData {
  const source = preparation.parse(raw), { delivery, authorities, lines } = source;
  if (scope.principal.audience !== "client" || scope.principal.tenantId !== delivery.tenantId || scope.principal.subjectId !== delivery.customerUserId
    || new Set(lines.map(row => row.positionId)).size !== lines.length || new Set(authorities.map(row => row.id)).size !== authorities.length
    || authorities.some(row => row.tenantId !== delivery.tenantId || row.orderId !== delivery.orderId || row.enterpriseId !== delivery.enterpriseId
      || row.customerUserId !== delivery.customerUserId || row.signerUserId !== scope.principal.subjectId || row.state !== "active"
      || lines.some(line => !row.lineIds.includes(line.lineId)))) throw new ClientError("unavailable");
  // 未提货和主动撤回共用 cancelled。两者均不得沿用原待签行的确认提示。
  if (delivery.state !== "cancelled") return retainDeliverySource(page, source);
  const items = page.items.map(item => {
    if (item.id === "state" && delivery.nonCollectionIncidentId) return { ...item, status: uncollectedStatus };
    return /^line-[0-9]+$/u.test(item.id) ? { ...item, detail: closedLine(delivery) } : item;
  });
  return retainDeliverySource({ ...page, items }, source);
}

/** 随页面寿命提供现场时间与行号，不把额外字段写入原 actionBasis 或浏览器地址。 */
export function retainDeliverySource(page: ClientPageData, source: DeliverySource): ClientPageData {
  const observed = { ...page, [selection]: source };
  return observed;
}

export function batchFacts({ delivery, paymentCheck, evaluatedAt }: DeliverySource): ClientItem[] {
  const { id, orderId, node, occurredAt } = delivery;
  return [
    { id: "delivery-identity", title: "本批交付号", detail: id },
    { id: "delivery-contract", title: "原运输合同编号", detail: orderId },
    { id: "delivery-place", title: "交付节点编号", detail: node.id + " · 版本 " + node.version },
    { id: "delivery-offer-time", title: "发起交付时间", detail: new Date(occurredAt).toLocaleString("zh-CN", { hour12: false }) + "（本机时间）。本批未列明可提时段，请按原合同与交付方核对。" },
    ...(delivery.state === "offered" && paymentCheck ? [{ id: "delivery-payment-check", title: "交付前付款条件",
      detail: ({ cleared: "本次核对允许继续办理，收付款记录请查原账单。", pending_payment: "待核原收款。", needs_reconciliation: "需先与责任企业核账。" })[paymentCheck]
        + "核对时间 " + new Date(evaluatedAt).toLocaleString("zh-CN", { hour12: false }) + "（本机时区）。" }] : [])
  ];
}
