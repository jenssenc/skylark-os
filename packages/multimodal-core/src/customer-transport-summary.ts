/** 供成员列出已成交运输合同并逐份核对。原企业客户、订单和签收异常逐项核权，
 * 不投影联系人、运价、签名、凭证或内部处置详情。单批签收不代表合同履约完毕。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { ZodError } from "zod";
import { MultimodalError } from "./contracts";
import type { ExceptionsContext } from "./exceptions/ports";
import type { Delivery, Incident } from "./exceptions/contracts";
import type { OrderDocument } from "./orders/contracts";
import type { MultimodalService } from "./service";

export const transportSummaryFields = Object.freeze([
  "entityKind", "orderId", "orderRevision", "orderUpdatedAt", "acceptedAt",
  "incidentCoverage", "openIncidents", "incidentId", "incidentRevision", "incidentState", "incidentCategory",
  "incidentOccurredAt", "incidentResolvedAt", "deliveryCoverage", "pendingDeliveries", "disputedDeliveries",
  "deliveryId", "deliveryRevision", "deliveryState", "signedAt", "recordsHash",
  "observedOpenIncidents", "observedDisputedDeliveries",
  "projectId", "projectConfigurationRevision", "projectScopeId", "projectScopeRevision", "segmentId",
  "projectScopeFromAt", "projectScopeUntilAt", "requestedArrivalAt", "promisedArrivalAt"
] as const);

const denied = () => new MultimodalError("denied", "原客户运输合同或履约依据不可用");
const windowSize = 5;

function confirmedSignature(delivery: Delivery) {
  const { signature, proxy, state } = delivery;
  if (state !== "confirmed") {
    if (signature || delivery.movementId || delivery.actual.length) return undefined;
    return null;
  }
  if (!signature || !delivery.actual.length || Date.parse(signature.signedAt) < Date.parse(delivery.occurredAt)) return undefined;
  if (signature.method === "customer_platform") {
    if (proxy || signature.signerUserId !== delivery.customerUserId) return undefined;
  } else {
    const check = proxy?.verification;
    if (!proxy || !check || check.decision !== "verify" || !check.document || check.sourceRevision + 1 !== delivery.revision
      || check.authorityId !== signature.authorityId || check.authorityRevision !== signature.authorityRevision
      || proxy.receiptFileId && check.document.fileId !== proxy.receiptFileId || signature.signedAt !== proxy.signedAt) return undefined;
  }
  return signature.signedAt;
}

type TransportService = Pick<MultimodalService, "orders" | "exceptions">;

// 候选和点查共用原责任企业、项目范围以及受理与成交凭据。列表不读取异常或签收明细。
async function confirmedOrderIn(service: TransportService, context: ExceptionsContext, row: OrderDocument,
  enterpriseId: string, partyId: string) {
  if (row.kind !== "order") throw denied();
  const order = row.value;
  if (order.tenantId !== context.access.tenantId || order.enterpriseId !== enterpriseId || order.customerId !== partyId
    || order.kind !== "transport" || order.payload.kind !== "transport" || order.state !== "customer_confirmed") throw denied();
  await service.orders.assertReadIn(context, row, "enterprise", enterpriseId);
  const project = await service.exceptions.workflow.project(context, order);
  const acceptance = await service.orders.acceptance.readIn(context, enterpriseId, order.id, { expectedOrderRevision: order.revision });
  if (acceptance.status !== "recorded" || acceptance.stage !== "already_in_original_flow" || !acceptance.confirmed
    || acceptance.enterpriseId !== enterpriseId || acceptance.orderId !== order.id || acceptance.orderRevision !== order.revision
    || acceptance.confirmed.acceptedAt !== order.acceptedAt) throw denied();
  return { order, project, acceptance, acceptedAt: acceptance.confirmed.acceptedAt };
}
function originalContractFields(order: Awaited<ReturnType<typeof confirmedOrderIn>>["order"]) {
  const project = order.projectScope;
  // 两条读路共用原合同字段，合同读权不依赖异常读权。
  return { projectId: project?.projectId ?? null, projectConfigurationRevision: project?.configurationRevision ?? null,
    projectScopeId: project?.scopeId ?? null, projectScopeRevision: project?.scopeRevision ?? null,
    segmentId: project?.service.segmentId ?? null, projectScopeFromAt: project?.service.fromAt ?? null,
    projectScopeUntilAt: project?.service.untilAt ?? null,
    requestedArrivalAt: order.payload.kind === "transport" ? order.payload.requestedArrivalAt : null,
    promisedArrivalAt: order.acceptedQuote?.promisedArrivalAt ?? null };
}

export async function customerTransportListIn(service: TransportService, context: ExceptionsContext,
  parties: ReadonlyMap<string, ReadonlySet<string>>, orderId?: string) {
  const { access, store } = context;
  if (!parties.size || !access.orderPermissions.includes("orders:read")) throw denied();
  const rows: { enterpriseId: string; partyId: string; orderId: string; orderRevision: number; internalNumber: string;
    acceptedAt: string; orderUpdatedAt: string; contractFields: ReturnType<typeof originalContractFields> & { projectRevision: number | null } }[] = [];
  let remaining = 10, complete = true;
  for (const [enterpriseId, ids] of parties) {
    if (!remaining) { complete = false; break; }
    await service.orders.workflow.enterprise(context, enterpriseId, "orders:read");
    const page = await store.orders.page({ kind: "order", state: "customer_confirmed", enterpriseId,
      transportCustomerIds: [...ids], ...(orderId ? { recordId: orderId } : {}), offset: 0, limit: remaining }, { kind: "enterprise", enterpriseId });
    if (!Number.isSafeInteger(page.total) || page.total < 0 || page.rows.length !== Math.min(page.total, remaining)) throw denied();
    // 仅原查询的同范围总数可证明本页覆盖。缺权、缺凭据或版本不符的原单不暴露定位，也不补猜数量。
    if (page.transportVersionsComplete !== true || page.total > page.rows.length) complete = false;
    remaining -= page.rows.length;
    for (const row of page.rows) {
      if (row.kind !== "order" || !ids.has(row.value.customerId) || orderId && row.value.id !== orderId) throw denied();
      try {
        const { order, project, acceptedAt } = await confirmedOrderIn(service, context, row, enterpriseId, row.value.customerId);
        rows.push({ enterpriseId, partyId: order.customerId, orderId: order.id, orderRevision: order.revision,
          internalNumber: order.internalNumber, acceptedAt, orderUpdatedAt: order.updatedAt,
          contractFields: { ...originalContractFields(order), projectRevision: project?.revision ?? null } });
      } catch (error) {
        if (!(error instanceof MultimodalError)) throw error;
        complete = false;
      }
    }
  }
  return { coverage: complete ? "complete" as const : "partial" as const, rows };
}

export async function customerTransportSummaryIn(service: TransportService,
  context: ExceptionsContext, enterpriseId: string, partyId: string, entityKind: string, orderId: string) {
  const { access, store } = context;
  if (!access.orderPermissions.includes("orders:read") || !access.exceptionPermissions.includes("exceptions:read")) throw denied();
  const page = await store.orders.page({ kind: "order", enterpriseId, customerId: partyId, recordId: orderId,
    state: "customer_confirmed", offset: 0, limit: 1 }, { kind: "enterprise", enterpriseId });
  const row = page.rows[0];
  if (page.total !== 1 || page.rows.length !== 1 || row?.kind !== "order" || row.value.id !== orderId) throw denied();
  const { order, acceptance, acceptedAt } = await confirmedOrderIn(service, context, row, enterpriseId, partyId);
  // 合同名单只核原合同与项目。选择后读取履约，另核责任企业的异常与签收权限。
  await service.exceptions.workflow.owner(context, order, enterpriseId, "exceptions:read");

  const incidents: Incident[] = [], deliveries: Delivery[] = [];
  let signedAt: string | null = null;
  const read = async (kind: "incident" | "delivery") => {
    let page;
    try {
      page = await store.exceptions.page({ orderId, kind, offset: 0, limit: windowSize }, undefined,
        { userId: access.userId, enterpriseId });
    } catch (error) {
      // 仅本类原证据的缺版、缺项和解码失败可独立撤下。授权拒绝及数据库/事务错误不能降级。
      if (error instanceof ZodError || error instanceof MultimodalError
        && ["not_found", "state_conflict", "revision_conflict"].includes(error.code)) return "unavailable";
      throw error;
    }
    const { rows, total } = page;
    if (!Number.isSafeInteger(total) || total < 0 || rows.length !== Math.min(total, windowSize)) return "unavailable";
    for (const record of rows) {
      if (record.value.orderId !== orderId || record.kind !== kind) throw denied();
      await service.exceptions.assertReadIn(context, record, enterpriseId);
    }
    // 全类核权后才发布观察，避免较后记录缺证时保留半批计数或旧签收时间。
    const ownIncidents = rows.flatMap(record => record.kind === "incident" ? [record.value] : []);
    const ownDeliveries = rows.flatMap(record => record.kind === "delivery" ? [record.value] : []);
    const signatures = ownDeliveries.map(confirmedSignature);
    if (signatures.some(at => at === undefined)) return "unavailable";
    incidents.push(...ownIncidents);
    deliveries.push(...ownDeliveries);
    if (ownDeliveries.length) signedAt = signatures[0] ?? null;
    return rows.length === total ? "complete" : "partial";
  };
  // 原分页按修订时间、原号倒序。已见风险取自逐条核权后的窗口，全量计数仍以完整覆盖为前提。
  const incidentCoverage = await read("incident"), deliveryCoverage = await read("delivery");
  const incident = incidents[0], delivery = deliveries[0];
  const observedOpenIncidents = incidentCoverage === "unavailable" ? null : incidents.filter(item => item.state === "open").length;
  const observedPendingDeliveries = deliveries.filter(item => item.state === "offered" || item.state === "proxy_pending_verify").length;
  const observedDisputedDeliveries = deliveryCoverage === "unavailable" ? null : deliveries.filter(item => item.state === "proxy_disputed").length;
  const version = ({ id, revision }: Incident | Delivery) => ({ id, revision });
  return { entityKind, orderId, orderRevision: order.revision, orderUpdatedAt: order.updatedAt, acceptedAt,
    // 原合同与已接受报价的时间分别投影。它们不能冒充当前运输预估或整单实际到货。
    ...originalContractFields(order),
    observedOpenIncidents, observedDisputedDeliveries,
    incidentCoverage, openIncidents: incidentCoverage === "complete" ? observedOpenIncidents : null,
    incidentId: incident?.id ?? null, incidentRevision: incident?.revision ?? null, incidentState: incident?.state ?? null,
    incidentCategory: incident?.category ?? null, incidentOccurredAt: incident?.occurredAt ?? null,
    incidentResolvedAt: incident?.state === "resolved" ? incident.resolvedAt : null,
    deliveryCoverage, pendingDeliveries: deliveryCoverage === "complete" ? observedPendingDeliveries : null,
    disputedDeliveries: deliveryCoverage === "complete" ? observedDisputedDeliveries : null,
    deliveryId: delivery?.id ?? null, deliveryRevision: delivery?.revision ?? null, deliveryState: delivery?.state ?? null,
    signedAt, recordsHash: requestFingerprint({ acceptance, incidentCoverage, deliveryCoverage,
      incidents: incidents.map(version), deliveries: deliveries.map(version) })
  } satisfies Record<typeof transportSummaryFields[number], string | number | null>;
}
