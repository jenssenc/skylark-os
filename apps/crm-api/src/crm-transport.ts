/** 只在 CRM 组合宿主使用。原授权读口负责业务判断，浏览器只传当前客户和短名单的选择键。
 * 选择后重新查名单和原合同，不信任先前的企业、货主、价格或履约状态。 */
import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import type { PlatformCoreTransaction } from "@rental-os/platform-core-host";
import type { AutomationIdentityTransaction } from "@rental-os/platform-server/automation";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { CrmHttpApplication } from "@rental-os/crm-core/nest";
import { CrmError, CrmTransportReviewSchema, CrmTransportSummarySchema } from "@rental-os/crm-core/contracts";
import type { createCrmTransportReads } from "./multimodal-customer-link";

type Transport<Tx extends PlatformCoreTransaction & AutomationIdentityTransaction> = NonNullable<ReturnType<typeof createCrmTransportReads<Tx>>>;
const changed = () => new CrmError("revision_conflict", "客户或运输依据已变化，请重新选择合同");
const unavailable = () => new ServiceUnavailableException("当前无法核实运输依据，请返回原业务核对");
const observedFields = ["observedOpenIncidents", "observedDisputedDeliveries"] as const;
function sourceRecords(fields: Readonly<Record<string, unknown>>, partyId: string) {
  const keys = ["incidentId", "incidentRevision", "deliveryId", "deliveryRevision"] as const;
  const present = keys.filter(key => Object.hasOwn(fields, key));
  if (!present.length) return undefined;
  if (present.length !== keys.length) throw unavailable();
  const record = (id: unknown, revision: unknown) => id === null && revision === null ? null : { id, revision };
  return { partyId, incident: record(fields.incidentId, fields.incidentRevision),
    delivery: record(fields.deliveryId, fields.deliveryRevision) };
}
function observedWindow(fields: Readonly<Record<string, unknown>>) {
  const present = observedFields.filter(key => Object.hasOwn(fields, key));
  if (!present.length) return undefined;
  if (present.length !== observedFields.length) throw unavailable();
  return { openIncidents: fields.observedOpenIncidents, disputedDeliveries: fields.observedDisputedDeliveries };
}
const timingFields = ["projectId", "projectConfigurationRevision", "projectScopeId", "projectScopeRevision", "segmentId",
  "projectScopeFromAt", "projectScopeUntilAt", "requestedArrivalAt", "promisedArrivalAt"] as const;
function contractTiming(fields: Readonly<Record<string, unknown>>) {
  const present = timingFields.filter(key => Object.hasOwn(fields, key));
  if (!present.length) return undefined;
  if (present.length !== timingFields.length || fields.projectId === null
    && timingFields.slice(1, 7).some(key => fields[key] !== null)) throw unavailable();
  return { requestedArrivalAt: fields.requestedArrivalAt, promisedArrivalAt: fields.promisedArrivalAt,
    project: fields.projectId === null ? null : { id: fields.projectId, configurationRevision: fields.projectConfigurationRevision,
      scopeId: fields.projectScopeId, scopeRevision: fields.projectScopeRevision, segmentId: fields.segmentId,
      fromAt: fields.projectScopeFromAt, untilAt: fields.projectScopeUntilAt } };
}

export function createCustomerTransportReview<Tx extends PlatformCoreTransaction & AutomationIdentityTransaction>(
  reads: Transport<Tx>, transaction: <T>(read: (tx: Tx) => Promise<T>) => Promise<T>
): NonNullable<CrmHttpApplication["transportReview"]> | undefined {
  if (typeof reads.listOn !== "function") return undefined;
  return async (who, customerId, { expectedRevision, selection }) => {
    if (who.audience !== "operator") throw new ForbiddenException();
    const principal = { ...who, audience: who.audience };
    return transaction(async tx => {
      const query = { customerId, expectedRevision };
      const page = await reads.listOn!(tx, principal, query);
      if (page.rows.length > 10 || new Set(page.rows.map(row => row.orderId)).size !== page.rows.length) throw unavailable();
      const contracts = page.rows.map(row => ({ enterpriseId: row.enterpriseId, orderId: row.orderId,
        internalNumber: row.internalNumber, orderRevision: row.orderRevision,
        acceptedAt: row.acceptedAt, orderUpdatedAt: row.orderUpdatedAt,
        contractTiming: row.contractFields === undefined ? undefined : contractTiming(row.contractFields),
        selection: requestFingerprint({ principal, query, row }) }));
      let selected = null;
      if (selection) {
        const row = page.rows[contracts.findIndex(value => value.selection === selection)];
        if (!row) throw changed();
        const { enterpriseId, partyId, orderId, orderRevision } = row;
        const original = await reads.readOn(tx, principal, { ...query, enterpriseId, partyId, orderId });
        const { source, target, mapping, relationHash } = await reads.revalidateOn(tx, principal, original);
        if (target.reference.objectId !== customerId || target.reference.revision !== String(expectedRevision)
          || source.reference.container?.id !== enterpriseId || source.reference.objectId !== partyId
          || source.fields.orderId !== orderId || source.fields.orderRevision !== orderRevision
          || source.fields.acceptedAt !== row.acceptedAt || relationHash !== row.relationHash) throw changed();
        const { orderUpdatedAt, acceptedAt, incidentCoverage, openIncidents, incidentState, incidentCategory, incidentOccurredAt,
          incidentResolvedAt, deliveryCoverage, pendingDeliveries, disputedDeliveries, deliveryState, signedAt } = source.fields;
        const summary = CrmTransportSummarySchema.safeParse({ selection, enterpriseId, orderId, orderRevision, orderUpdatedAt,
          acceptedAt, mappingRevision: mapping.revision, incidentCoverage, openIncidents, incidentState, incidentCategory,
          incidentOccurredAt, incidentResolvedAt, deliveryCoverage, pendingDeliveries, disputedDeliveries, deliveryState, signedAt,
          contractTiming: contractTiming(source.fields), observedWindow: observedWindow(source.fields),
          sourceRecords: sourceRecords(source.fields, partyId) });
        if (!summary.success || (incidentCoverage === "complete") !== (openIncidents !== null)
          || (deliveryCoverage === "complete") !== (pendingDeliveries !== null)
          || (deliveryCoverage === "complete") !== (disputedDeliveries !== null)
          || (deliveryState === "confirmed") !== (signedAt !== null) || (incidentState === "resolved") !== (incidentResolvedAt !== null)
          || (incidentState === null) !== (incidentOccurredAt === null) || (incidentState === null) !== (incidentCategory === null)) throw unavailable();
        if (incidentCoverage === "unavailable" && (source.fields.incidentId !== null || source.fields.incidentRevision !== null)
          || deliveryCoverage === "unavailable" && (source.fields.deliveryId !== null || source.fields.deliveryRevision !== null)) throw unavailable();
        const window = summary.data.observedWindow;
        if (window && (incidentCoverage !== "unavailable" && incidentState === null && window.openIncidents !== 0
          || deliveryCoverage !== "unavailable" && deliveryState === null && window.disputedDeliveries !== 0
          || incidentState === "open" && window.openIncidents === 0
          || deliveryState === "proxy_disputed" && window.disputedDeliveries === 0
          || incidentCoverage === "complete" && window.openIncidents !== openIncidents
          || deliveryCoverage === "complete" && window.disputedDeliveries !== disputedDeliveries)) throw unavailable();
        selected = summary.data;
      }
      const result = CrmTransportReviewSchema.safeParse({ customerId, revision: expectedRevision, observedAt: new Date().toISOString(),
        coverage: page.coverage, contracts, selected });
      if (!result.success) throw unavailable();
      return result.data;
    });
  };
}
