/** 候补只给原意向及可核缺件，不把搜索、提醒、报价、转单当成新的多份需求。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint } from "./postgres-idempotency";
import { waitOriginalObservationSource } from "./postgres-waitlist-observations";
import { demandSchema, waitDemandKey } from "./waitlist-validation";
import { forecastId } from "./forecast-validation";
import { listedWaitOrders } from "./postgres-waitlist-order";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import { getRequestDataScope, getRequestLocationIds, getRequestUserId } from "@rental-os/platform-server/request-identity";
import { FORECAST_SOURCE_LIMITS, type ForecastWaitlistSource, type ForecastSourceQuery } from "./forecast";
import type { ForecastActor } from "./forecast-access";
import type { RentalApplication } from "./application";
import type { Prisma } from "@prisma/client";

const snapshot = z.object({ intentId: forecastId, revision: z.number().int().positive(),
  status: z.enum(["active", "paused", "cancelled", "converted", "expired"]), expiresAt: z.string().datetime(),
  fields: z.object({ demand: demandSchema }) });
const observation = z.object({ observedAt: z.string().datetime(), status: z.string(),
  shortages: z.array(z.object({ itemGroupId: forecastId, missingQuantity: z.number().int().positive().safe().optional() })).max(100) });
interface Row { id: string; customerId: string; createdAt: Date; revision: number | null; occurredAt: Date | null;
  snapshot: unknown; result: unknown }
export async function forecastWaitlistSources(tx: Prisma.TransactionClient, actor: ForecastActor, query: ForecastSourceQuery,
  cutoff: Date, customers: RentalApplication["customers"]["customerOperations"]): Promise<ForecastWaitlistSource[]> {
  const { tenantId, workspaceId, locations } = actor;
  const scope = customers.waitlistCustomerScope(tenantId, workspaceId);
  const target = { id: sql` i.id`, customerId: sql` i."customerId"`, revision: sql` r.revision`, snapshot: sql` r.snapshot` };
  const rows = await tx.$queryRaw<Row[]>(sql`SELECT i.id,i."customerId",i."createdAt",r.revision,r."occurredAt",r.snapshot,o.result
    FROM rental_waitlist_intents i
    LEFT JOIN LATERAL (SELECT revision,snapshot,"occurredAt" FROM rental_waitlist_revisions r
      WHERE r."tenantId"=i."tenantId" AND r."workspaceId"=i."workspaceId" AND r."intentId"=i.id
        AND r."occurredAt"<=${postgresUtc(cutoff)} ORDER BY revision DESC LIMIT 1) r ON TRUE
    LEFT JOIN LATERAL (${waitOriginalObservationSource(actor, target, postgresUtc(cutoff))}) o ON TRUE
    WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
      AND i."createdAt">=${postgresUtc(new Date(query.from))} AND i."createdAt"<${postgresUtc(new Date(query.before))}
      AND i."createdAt"<=${postgresUtc(cutoff)}
      ${scope ? sql`AND i."customerId" IN (${scope})` : sql``}
      ${locations ? sql`AND i.places <@ CAST(${JSON.stringify(locations)} AS JSONB)
        AND (r.snapshot IS NULL OR r.snapshot->'places' <@ CAST(${JSON.stringify(locations)} AS JSONB))` : sql``}
      AND (r.snapshot IS NULL OR r.snapshot#>>'{fields,demand,fulfillmentLocationId}'=${query.locationId})
    ORDER BY i."createdAt",i.id LIMIT ${FORECAST_SOURCE_LIMITS.intents + 1}`);
  if (rows.length > FORECAST_SOURCE_LIMITS.intents) throw new ConflictException("预测来源超过一千份原意向，请缩短登记期间");
  const orderFacts = new Map<string, { createdAt: Date; cancelledAt: Date | null; updatedAt: Date }>();
  const orderSources = await listedWaitOrders(tx, actor, rows.map(r => r.id), async ids => {
    const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids },
      ...requestRentalOrderVisibilityWhere({ getRequestDataScope, getRequestLocationIds, getRequestUserId }) },
      select: { id: true, createdAt: true, cancelledAt: true, updatedAt: true } });
    for (const order of orders) orderFacts.set(order.id, order);
    return new Set(orders.map(o => o.id));
  });
  const knownOrders = new Map<string, number>();
  if (orderFacts.size) {
    const receipts = await tx.rentalOrderIdempotencyRecord.findMany({ where: { tenantId, workspaceId,
      action: "rental.order.create", status: "succeeded", orderId: { in: [...orderFacts.keys()] } },
      select: { orderId: true, updatedAt: true }, take: FORECAST_SOURCE_LIMITS.intents * 2 + 1 });
    if (receipts.length > FORECAST_SOURCE_LIMITS.intents * 2) throw new ConflictException("转单原收据超过核对上限");
    const duplicates = new Set<string>();
    for (const receipt of receipts) if (receipt.orderId) {
      if (knownOrders.has(receipt.orderId)) duplicates.add(receipt.orderId);
      knownOrders.set(receipt.orderId, receipt.updatedAt.getTime());
    }
    for (const id of duplicates) knownOrders.delete(id);
  }
  const result: ForecastWaitlistSource[] = [];
  for (const row of rows) {
    const original = snapshot.safeParse(row.snapshot).data;
    if (!original || original.intentId !== row.id || original.revision !== row.revision || !row.occurredAt)
      throw new ConflictException("候补历史修订缺失，无法确定预测来源范围");
    const demand = original.fields.demand;
    if (!demand.lines.some(line => query.itemGroupIds.includes(line.itemGroupId))) continue;
    const evidence = observation.safeParse(row.result).data;
    const originalMissing = evidence?.shortages.filter(s => query.itemGroupIds.includes(s.itemGroupId))
      .map(s => ({ itemGroupId: s.itemGroupId, missingQuantity: s.missingQuantity ?? null })) ?? [];
    const gaps = evidence ? originalMissing.some(s => s.missingQuantity === null) ? ["shortage_quantity_missing"] : []
      : ["original_stock_observation_missing"];
    const proved = orderSources.get(row.id), order = proved?.orderId ? orderFacts.get(proved.orderId) : undefined;
    let conversion: ForecastWaitlistSource["conversion"] = { state: "not_observed" };
    if (proved?.orderState === "unknown") conversion = { state: "unknown" };
    else if (proved?.orderState === "observed") {
      if (!order) conversion = { state: "unknown" };
      else if (order.createdAt <= cutoff) {
        const known = knownOrders.get(proved.orderId);
        conversion = known !== undefined && order.createdAt.getTime() <= known && known <= cutoff.getTime()
          ? { state: "observed", orderId: proved.orderId, createdAt: order.createdAt.toISOString(),
            cancelledAt: order.updatedAt <= cutoff ? order.cancelledAt?.toISOString() ?? null : null,
            associationPending: proved.associationPending === true || original.status !== "converted" }
          : { state: "unknown" };
      }
      if (order && order.updatedAt > cutoff) gaps.push("later_conversion_state");
    }
    if (conversion.state === "unknown" || original.status === "converted" && conversion.state !== "observed") gaps.push("conversion_unverified");
    result.push({ intentId: row.id, revision: original.revision, createdAt: row.createdAt.toISOString(),
      revisionAt: row.occurredAt.toISOString(), demandIdentity: requestFingerprint([tenantId, workspaceId, row.customerId, waitDemandKey(demand)]),
      status: ["active", "paused"].includes(original.status) && original.expiresAt <= cutoff.toISOString() ? "expired" : original.status,
      locationId: demand.fulfillmentLocationId, startAt: demand.startAt, endAt: demand.endAt,
      observedAt: evidence?.observedAt ?? null, originalMissing, conversion, gaps });
  }
  return result;
}
