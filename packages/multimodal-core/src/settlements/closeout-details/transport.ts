/** 本合同首接、实际交付和当前保管取原数量账；单证状态原样保留，不推定必需单证齐备。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { add, compare, decimal, subtract } from "../../billing/decimal";
import { MultimodalError } from "../../contracts";
import { DeliverySchema, FulfillmentStatusSchema, IncidentSchema } from "../../exceptions/contracts";
import { effectiveOrderAllocations } from "../../orders/contract-obligations";
import type { Order } from "../../orders/contracts";
import { TransportDocumentSchema, type TransportDocument } from "../../transport-plans/contracts";
import { recordedDocumentIn, signedReceiptBatchesIn } from "../../transport-plans/documents";
import { quantity, sumQuantity } from "../../transport-plans/rules";
import { CarrierDocumentSchema, WaybillSchema, type CarrierDocument, type Waybill } from "../../waybills/contracts";
import type { CloseoutDetails, CloseoutDocumentLine } from "../contracts";
import { settlementConflict } from "../ledger";
import { workMaterialsIn } from "./operations";
import type { CloseoutDetailsContext, CloseoutDetailsOptions } from "./ports";

export const byId = <T extends { id: string }>(values: T[]): T[] => {
  if (new Set(values.map(value => value.id)).size !== values.length) settlementConflict("结单原始明细包含重复记录");
  return [...values].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};
const exactVersion = (value: unknown, original: unknown) => {
  if (!original || requestFingerprint(value) !== requestFingerprint(original)) settlementConflict("结单明细缺少准确原版本");
};

/** 同一首接只计一次。补充、换版仍待复核时沿上次生效版核实，待核版不占第二份实收量。 */
async function throughLinesIn<Native extends object>(context: CloseoutDetailsContext, order: Order, records: TransportDocument[], options: CloseoutDetailsOptions<Native>) {
  const lines: CloseoutDocumentLine[] = [];
  if (order.projectScope?.mode === "MULTI_DIRECT") return lines;
  const receipts = await signedReceiptBatchesIn(context, order);
  const covered = new Map<string, CloseoutDocumentLine["documents"]>();
  const unverified = new Map<string, "file_pending" | "expired" | "review">();
  const documents = options.plans().documents;
  const byReceipt = new Map(receipts.map(row => [row.movementId, row]));
  for (const record of records) {
    const original = await recordedDocumentIn(context, record);
    if (!original) continue;
    if (original.registration.validUntil && (!documents || documents.isExpired(original))) {
      for (const key of original.receiptMovementIds) unverified.set(key, documents ? "expired" : "review");
    } else if (original.registration.originalFile) {
      try {
        if (!documents) throw new MultimodalError("state_conflict", "缺少联运单证原件核验入口");
        await documents.assertFileIn(context, original);
      } catch (error) {
        if (!(error instanceof MultimodalError) || !["state_conflict", "denied", "not_found"].includes(error.code)) throw error;
        for (const key of original.receiptMovementIds) unverified.set(key, "file_pending");
      }
    }
    for (const row of original.registration.receipts) {
      const first = byReceipt.get(row.movementId);
      if (!first || requestFingerprint(first) !== requestFingerprint(row)) settlementConflict("已登记单证的实收批次须重新核对");
      const refs = covered.get(row.movementId) ?? [];
      refs.push({ id: original.id, revision: original.revision, number: original.registration.number,
        ...(original.registration.validUntil ? { validUntil: original.registration.validUntil } : {}) });
      covered.set(row.movementId, refs);
    }
  }
  for (const row of receipts) {
    const documents = covered.get(row.movementId) ?? [];
    const problem = documents.length > 1 ? "review" : unverified.get(row.movementId);
    lines.push({ kind: "through", sourceId: row.movementId, lineId: row.lineId, label: `${row.title} · ${row.receiptReference}`,
      expected: row.quantity, unit: row.unit, covered: !problem && documents.length === 1 ? row.quantity : null,
      state: problem ?? (documents.length === 1 ? "covered" : "missing"), documents });
  }
  return lines;
}

/** 分段按原运单行与单位分别核。航空分单只解释主单的分配，不能再累加到主单承运量。 */
function carrierLines(enterpriseId: string, bills: Waybill[], originals: CarrierDocument[]) {
  const types = { road: "road_original", rail: "rail_original", water: "water_original", air: "air_master" } as const;
  const lines: CloseoutDocumentLine[] = [];
  for (const bill of bills) {
    if (!["departed", "arrived", "handover", "completed"].includes(bill.state)) continue;
    const own = bill.operatorEnterpriseId === enterpriseId;
    const applicable = own ? originals.filter(doc => doc.operatorEnterpriseId === enterpriseId && doc.mode === bill.mode && doc.documentType === types[bill.mode]) : [];
    for (const item of bill.cargo) {
      const matching = applicable.flatMap(doc => doc.allocations.filter(row => row.waybillId === bill.id)
        .flatMap(row => row.cargo.filter(line => line.lineId === item.lineId && line.unit === item.unit)
          .map(line => ({ doc, quantity: line.quantity }))));
      const total = sumQuantity(matching, row => row.quantity), difference = compare(total, decimal(item.quantity));
      lines.push({ kind: "carrier", sourceId: bill.id, lineId: item.lineId, label: `${bill.number} · ${item.title}`, expected: item.quantity,
        unit: item.unit, covered: matching.length && compare(total, decimal("999999999999.999999")) <= 0 ? quantity(total) : null,
        state: !own ? "operator" : !matching.length ? "missing" : difference < 0 ? "short" : difference > 0 ? "excess" : "covered",
        documents: matching.map(({ doc }) => ({ id: doc.id, revision: doc.revision, number: doc.number })) });
    }
  }
  return lines;
}

export async function transportDetailsIn<Native extends object>(context: CloseoutDetailsContext, order: Order, options: CloseoutDetailsOptions<Native>) {
  const { store } = context, exceptions = options.exceptions(), enterpriseId = order.enterpriseId;
  const belongs = (value: { tenantId: string; enterpriseId: string; orderId: string }) => {
    if (value.tenantId !== order.tenantId || value.enterpriseId !== enterpriseId || value.orderId !== order.id)
      throw new MultimodalError("denied", "结单明细越出本企业原合同");
  };
  const fulfillment = FulfillmentStatusSchema.parse(await exceptions.fulfillmentIn(context, order.id));
  if (fulfillment.orderId !== order.id || (fulfillment.projectId ?? null) !== (order.projectScope?.projectId ?? null))
    settlementConflict("结单数量来源与原合同项目不一致");
  const effective = effectiveOrderAllocations(order), balances = new Map(fulfillment.balances.map(value => [value.lineId, value]));
  if (balances.size !== fulfillment.balances.length || balances.size !== effective.length || effective.some(line => {
    const value = balances.get(line.lineId);
    return !value || value.unit !== line.unit || compare(decimal(value.contracted), decimal(line.quantity)) !== 0;
  })) settlementConflict("结单数量未完整对应原合同有效货物范围");
  // 项目实收含其他合同交接，首接只能取本合同原receive及其反向流水，不能直接抄received。
  const cargo = order.projectScope ? await exceptions.cargo.facts(context, order) : null;
  if (cargo && cargo.project?.id !== order.projectScope?.projectId) settlementConflict("首接数量来源不属于原合同项目");
  const firstMovements = cargo?.movements.filter(value => "projectId" in value && value.contractId === order.id
    && ["receive", "receive_reversal"].includes(value.movementType)) ?? [];
  for (const value of firstMovements) {
    if (value.tenantId !== order.tenantId) settlementConflict("首接数量来源越出原租户");
    exactVersion(value, await store.transportPlans.projects.version("movement", value.id, value.revision));
  }
  const quantities: CloseoutDetails["quantities"] = [...fulfillment.balances].sort((a, b) => a.lineId < b.lineId ? -1 : 1).map(value => {
    const received = firstMovements.filter(item => item.movementType === "receive").flatMap(item => item.to),
      reversed = firstMovements.filter(item => item.movementType === "receive_reversal").flatMap(item => item.from),
      matching = (line: { lineId: string; unit: string }) => line.lineId === value.lineId && line.unit === value.unit;
    const firstReceived = cargo ? quantity(subtract(sumQuantity(received.filter(matching), line => line.quantity),
      sumQuantity(reversed.filter(matching), line => line.quantity))) : value.received;
    const title = order.payload.kind === "transport" ? order.payload.cargo.find(line => line.lineId === value.lineId)?.title : undefined;
    return { cargoId: value.lineId, unit: value.unit, contracted: value.contracted, firstReceived,
      ...(title ? { title } : {}), received: value.received,
      ...(value.handedOver !== undefined ? { handedOver: value.handedOver } : {}),
      ...(value.terminatedDelivery !== undefined ? { terminatedDelivery: value.terminatedDelivery, requiredDelivery: value.requiredDelivery } : {}),
      delivered: value.delivered, returned: value.returned, lost: value.lost,
      remaining: quantity(add(add(decimal(value.unreceived), decimal(value.atNodes)), decimal(value.inCustody))) };
  });
  const drafts = byId(TransportDocumentSchema.array().parse(await store.transportPlans.records(order.id, "document")));
  const documents: CloseoutDetails["documents"] = [];
  for (const value of drafts) {
    belongs(value); await options.plans().assertReadIn(context, { kind: "document", value }, enterpriseId, "owner");
    exactVersion(value, await store.transportPlans.version("document", value.id, value.revision));
    documents.push({ id: value.id, state: value.state, version: String(value.revision), ...(value.state === "draft"
      ? { kind: "transport_document_draft" } : { kind: "transport_document", number: value.registration.number }) });
  }
  const waybills = byId(WaybillSchema.array().parse(await store.waybills.waybills({ orderId: order.id })))
    .filter(value => value.operatorEnterpriseId === enterpriseId || value.state !== "draft");
  const carrierDocuments = new Map<string, ReturnType<typeof CarrierDocumentSchema.parse>>();
  for (const value of waybills) {
    belongs(value); await options.waybills().assertReadIn(context, enterpriseId, { kind: "waybill", value });
    exactVersion(value, await store.waybills.version("waybill", value.id, value.revision));
    documents.push({ id: value.id, kind: "waybill", number: value.number, state: value.state, version: String(value.revision) });
    for (const document of byId(CarrierDocumentSchema.array().parse(await store.waybills.documents({ waybillId: value.id })))) {
      if (!document.allocations.some(line => line.waybillId === value.id)) settlementConflict("原承运单证未关联本次运单");
      // 原整单方读权不含受托方内部单证；这里只收本企业原单证，其他仍沿原受托端办理。
      if (document.operatorEnterpriseId !== enterpriseId) continue;
      const previous = carrierDocuments.get(document.id);
      if (previous && requestFingerprint(previous) !== requestFingerprint(document)) settlementConflict("同一原承运单证出现不同版本");
      carrierDocuments.set(document.id, document);
    }
  }
  const carriers = byId([...carrierDocuments.values()]);
  for (const value of carriers) {
    await options.waybills().assertReadIn(context, enterpriseId, { kind: "document", value });
    exactVersion(value, await store.waybills.version("document", value.id, value.revision));
    documents.push({ id: value.id, kind: value.documentType, number: value.number, state: value.state, version: String(value.revision) });
  }
  const deliveries = byId(DeliverySchema.array().parse(await store.exceptions.records(order.id, "delivery")));
  const confirmations = deliveries.some(item => item.state === "confirmed")
    ? await store.exceptions.deliveryReceipts?.(enterpriseId, order.id) ?? [] : [];
  for (const value of deliveries) {
    belongs(value); await exceptions.assertReadIn(context, { kind: "delivery", value }, enterpriseId);
    exactVersion(value, await store.exceptions.version("delivery", value.id, value.revision));
    const waybill = waybills.find(bill => bill.id === value.waybillId);
    const receipt = value.state === "confirmed" ? {
      status: await exceptions.deliveries?.reviewConfirmationIn(context, order, value, confirmations) ?? "original_pending" as const,
      method: value.signature?.method ?? null, signedAt: value.signature?.signedAt ?? null,
      releaseRevision: value.release?.deliveryRevision ?? null, pickupRevision: value.pickupCheck?.deliveryRevision ?? null,
      authorityRevision: value.signature?.authorityRevision ?? null, fileVersion: value.proxy?.verification?.document?.version ?? null
    } : undefined;
    documents.push({ id: value.id, kind: "delivery", state: value.state, version: String(value.revision),
      ...(waybill ? { number: waybill.number } : {}), ...(receipt ? { receipt } : {}) });
  }
  const incidents = byId(IncidentSchema.array().parse(await store.exceptions.records(order.id, "incident")));
  for (const value of incidents) {
    belongs(value); await exceptions.assertReadIn(context, { kind: "incident", value }, enterpriseId);
    exactVersion(value, await store.exceptions.version("incident", value.id, value.revision));
  }
  const documentLines = carrierLines(enterpriseId, waybills, carriers);
  const documentReasons: string[] = [];
  try { documentLines.push(...await throughLinesIn(context, order, drafts, options)); }
  catch (error) {
    if (!(error instanceof MultimodalError) || error.code !== "state_conflict") throw error;
    documentReasons.push("本合同首接批次或联运单证原签发版本待核，请从原运输工作台补正");
  }
  if (drafts.some(row => row.state === "pending_review" || row.state === "returned")) documentReasons.push("联运单证仍有待核或退补记录");
  const operations = await workMaterialsIn(context, order, options.handovers?.());
  const archiveSourceReady = !!operations && !documentReasons.length && documentLines.some(line => line.kind === "carrier")
    && (order.projectScope?.mode === "MULTI_DIRECT" || documentLines.some(line => line.kind === "through"));
  return { quantities, documentLines, ...(operations?.items.length ? { operations } : {}),
    documents: documents.sort((a, b) => `${a.kind}:${a.id}` < `${b.kind}:${b.id}` ? -1 : 1),
    exceptions: incidents.map(value => ({ id: value.id, state: value.state, summary: value.description.slice(0, 2000), financialImpact: null })),
    archiveSourceReady, facts: { fulfillment, firstMovements: byId(firstMovements), drafts, waybills, carriers, deliveries, incidents },
    reasons: [...documentReasons,
      ...(cargo ? ["项目合同首接只计本合同原始收货；跨合同实收、交出及退回仍沿原货物账，不能把交接量算作首接或最终交付"] : [])] };
}
