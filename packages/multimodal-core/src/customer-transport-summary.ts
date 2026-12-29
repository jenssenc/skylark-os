/** 仅供成员核对一份已确认运输合同。原企业客户、订单和签收异常逐项核权，
 * 不投影联系人、运价、签名、凭证或内部处置详情。单批签收不代表合同履约完毕。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "./contracts";
import type { ExceptionsContext } from "./exceptions/ports";
import type { Delivery, Incident } from "./exceptions/contracts";
import type { MultimodalService } from "./service";

export const transportSummaryFields = Object.freeze([
  "entityKind", "orderId", "orderRevision", "orderUpdatedAt", "acceptedAt",
  "incidentCoverage", "openIncidents", "incidentId", "incidentRevision", "incidentState", "incidentCategory",
  "incidentOccurredAt", "incidentResolvedAt", "deliveryCoverage", "pendingDeliveries", "disputedDeliveries",
  "deliveryId", "deliveryRevision", "deliveryState", "signedAt", "recordsHash"
] as const);

const denied = () => new MultimodalError("denied", "原客户运输合同或履约依据不可用");
const windowSize = 5;

function confirmedSignature(delivery: Delivery) {
  const { signature, proxy, state } = delivery;
  if (state !== "confirmed") {
    if (signature || delivery.movementId || delivery.actual.length) throw denied();
    return null;
  }
  if (!signature || !delivery.actual.length || Date.parse(signature.signedAt) < Date.parse(delivery.occurredAt)) throw denied();
  if (signature.method === "customer_platform") {
    if (proxy || signature.signerUserId !== delivery.customerUserId) throw denied();
  } else {
    const check = proxy?.verification;
    if (!proxy || !check || check.decision !== "verify" || !check.document || check.sourceRevision + 1 !== delivery.revision
      || check.authorityId !== signature.authorityId || check.authorityRevision !== signature.authorityRevision
      || proxy.receiptFileId && check.document.fileId !== proxy.receiptFileId || signature.signedAt !== proxy.signedAt) throw denied();
  }
  return signature.signedAt;
}

export async function customerTransportSummaryIn(service: Pick<MultimodalService, "orders" | "exceptions">,
  context: ExceptionsContext, enterpriseId: string, partyId: string, entityKind: string, orderId: string) {
  const { access, store } = context;
  if (!access.orderPermissions.includes("orders:read") || !access.exceptionPermissions.includes("exceptions:read")) throw denied();
  const page = await store.orders.page({ kind: "order", enterpriseId, customerId: partyId, recordId: orderId,
    state: "customer_confirmed", offset: 0, limit: 1 }, { kind: "enterprise", enterpriseId });
  const row = page.rows[0];
  if (page.total !== 1 || page.rows.length !== 1 || row?.kind !== "order") throw denied();
  const order = row.value;
  if (order.id !== orderId || order.tenantId !== access.tenantId || order.enterpriseId !== enterpriseId || order.customerId !== partyId
    || order.kind !== "transport" || order.payload.kind !== "transport" || order.state !== "customer_confirmed") throw denied();
  await service.orders.assertReadIn(context, row, "enterprise", enterpriseId);
  await service.exceptions.workflow.owner(context, order, enterpriseId, "exceptions:read");
  await service.exceptions.workflow.project(context, order);
  const acceptance = await service.orders.acceptance.readIn(context, enterpriseId, orderId, { expectedOrderRevision: order.revision });
  if (acceptance.status !== "recorded" || acceptance.stage !== "already_in_original_flow" || !acceptance.confirmed
    || acceptance.confirmed.acceptedAt !== order.acceptedAt) throw denied();

  const incidents: Incident[] = [], deliveries: Delivery[] = [];
  let signedAt: string | null = null;
  const read = async (kind: "incident" | "delivery") => {
    const { rows, total } = await store.exceptions.page({ orderId, kind, offset: 0, limit: windowSize }, undefined,
      { userId: access.userId, enterpriseId });
    if (!Number.isSafeInteger(total) || total < 0 || rows.length !== Math.min(total, windowSize)) throw denied();
    for (const record of rows) {
      if (record.value.orderId !== orderId || record.kind !== kind) throw denied();
      await service.exceptions.assertReadIn(context, record, enterpriseId);
      if (record.kind === "incident") incidents.push(record.value);
      else if (record.kind === "delivery") {
        const at = confirmedSignature(record.value);
        if (!deliveries.length) signedAt = at;
        deliveries.push(record.value);
      }
    }
    return rows.length === total ? "complete" : "partial";
  };
  // 原分页按修订时间、原号倒序。覆盖不足只报窗口中的最近修订，不推断未见记录已解决。
  const incidentCoverage = await read("incident"), deliveryCoverage = await read("delivery");
  const incident = incidents[0], delivery = deliveries[0];
  const version = ({ id, revision }: Incident | Delivery) => ({ id, revision });
  return { entityKind, orderId, orderRevision: order.revision, orderUpdatedAt: order.updatedAt, acceptedAt: acceptance.confirmed.acceptedAt,
    incidentCoverage, openIncidents: incidentCoverage === "complete" ? incidents.filter(item => item.state === "open").length : null,
    incidentId: incident?.id ?? null, incidentRevision: incident?.revision ?? null, incidentState: incident?.state ?? null,
    incidentCategory: incident?.category ?? null, incidentOccurredAt: incident?.occurredAt ?? null,
    incidentResolvedAt: incident?.state === "resolved" ? incident.resolvedAt : null,
    deliveryCoverage, pendingDeliveries: deliveryCoverage === "complete"
      ? deliveries.filter(item => item.state === "offered" || item.state === "proxy_pending_verify").length : null,
    disputedDeliveries: deliveryCoverage === "complete" ? deliveries.filter(item => item.state === "proxy_disputed").length : null,
    deliveryId: delivery?.id ?? null, deliveryRevision: delivery?.revision ?? null, deliveryState: delivery?.state ?? null,
    signedAt, recordsHash: requestFingerprint({ acceptance, incidents: incidents.map(version), deliveries: deliveries.map(version) })
  } satisfies Record<typeof transportSummaryFields[number], string | number | null>;
}
