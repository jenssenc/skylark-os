/** 只取 client-exceptions 已解码的同次准备结果。批次号用来核对来源，签收资格仍由当前正式端口裁定。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientPageData, type ClientScope } from "@rental-os/platform-client-contracts";

const Id = z.string().uuid(), revision = z.number().int().positive();
const selection = Symbol("delivery-source");
const preparation = z.object({
  evaluatedAt: z.string().datetime(),
  paymentCheck: z.enum(["cleared", "pending_payment", "needs_reconciliation"]).optional(),
  delivery: z.object({ id: Id, revision, orderId: Id, enterpriseId: Id, tenantId: z.string(), customerUserId: z.string(),
    state: z.string(), occurredAt: z.string().datetime(), node: z.object({ id: Id, version: revision }),
    release: z.object({ issuedAt: z.string().datetime() }).nullish(), pickupCheck: z.object({ checkedAt: z.string().datetime() }).optional() }),
  lines: z.array(z.object({ lineId: Id, positionId: Id, quantity: z.string(), title: z.string(), unit: z.string() })),
  authorities: z.array(z.object({ id: Id, revision, orderId: Id, enterpriseId: Id, tenantId: z.string(), customerUserId: z.string(),
    signerUserId: z.string().nullable(), validFrom: z.string().datetime(), validUntil: z.string().datetime(), state: z.string(), lineIds: z.array(Id) }))
});
export type DeliverySource = z.infer<typeof preparation>;
export function deliverySource(page: ClientPageData): DeliverySource | undefined {
  return (page as ClientPageData & { [selection]?: DeliverySource })[selection];
}
export function withDeliverySource(page: ClientPageData, raw: unknown, scope: ClientScope): ClientPageData {
  const source = preparation.parse(raw), { delivery, authorities, lines } = source;
  if (scope.principal.audience !== "client" || scope.principal.tenantId !== delivery.tenantId || scope.principal.subjectId !== delivery.customerUserId
    || new Set(lines.map(row => row.positionId)).size !== lines.length || new Set(authorities.map(row => row.id)).size !== authorities.length
    || authorities.some(row => row.tenantId !== delivery.tenantId || row.orderId !== delivery.orderId || row.enterpriseId !== delivery.enterpriseId
      || row.customerUserId !== delivery.customerUserId || row.signerUserId !== scope.principal.subjectId || row.state !== "active"
      || lines.some(line => !row.lineIds.includes(line.lineId)))) throw new ClientError("unavailable");
  return retainDeliverySource(page, source);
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
