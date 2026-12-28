/** 只取已确认的原批次份额。冻结计租切片用来定位分配，出租时间仍要与实际交接逐份相符。 */
import { ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { CompositionMemberSource } from "./fixed-compositions";
import type { UtilizationHistory } from "./asset-utilization-history";
import type { UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { decodePossessionJson } from "./postgres-asset-possession";
import { confirmedRentSchema, LOT_RENT_METHOD, type LotRentPreview } from "./order-rent-confirmation";
import { postgresUtc } from "./postgres-utc";

type Slice = LotRentPreview["assets"][number]["slices"][number];
type Portion = Pick<Slice, "quantity" | "pickupBatchId" | "returnId" | "returnKind"> & {
  orderId: string; orderLineId: string; assigned: number; pickup: number; returned: number; recorded: number;
};
export interface LotPossessionMapping {
  portions: ReadonlyMap<string, Portion>;
  from: number;
  until: number;
}

const limit = 10000;
const overflow = () => new ServiceUnavailableException("经营批次的原交接超过读取上限，请缩小期间");
type RentKey = { orderId: string; quoteLine: number };
type FrozenRent = RentKey & { originalLineId: string | null; lineQuantity: number | null; body: unknown };
export type LotSourceReader = (id: string) => Promise<CompositionMemberSource>;

// 一次真实归还可以按量归到多个批次。各份必须指向相同的交接，原分配数量只核对一次。
function allocationTotals(shares: LotRentPreview["assets"]) {
  const totals = new Map<string, { source: Slice; assigned: number; conflict: boolean }>();
  let quantity = 0;
  for (const share of shares) for (const slice of share.slices) {
    quantity += slice.quantity;
    const existing = totals.get(slice.allocationId);
    if (!existing) {
      totals.set(slice.allocationId, { source: slice, assigned: slice.quantity, conflict: false });
      continue;
    }
    const { source } = existing;
    if (source.pickupBatchId !== slice.pickupBatchId || source.returnKind !== slice.returnKind || source.returnId !== slice.returnId
      || Date.parse(source.pickedUpAt) !== Date.parse(slice.pickedUpAt) || Date.parse(source.returnedAt) !== Date.parse(slice.returnedAt)) {
      existing.conflict = true;
    } else existing.assigned += slice.quantity;
  }
  return { totals, quantity };
}

// 一条归属涉及多个批次时，共同份额也要过原批次及本人范围。拆并后原修订仍可核对。
async function lotSourceIssue(shares: LotRentPreview["assets"], recorded: number, lot: CompositionMemberSource,
  sources: Map<string, CompositionMemberSource | null>, readLot: LotSourceReader) {
  for (const part of shares) {
    if (!sources.has(part.lotId)) {
      if (sources.size >= limit) throw overflow();
      try {
        sources.set(part.lotId, await readLot(part.lotId));
      } catch (error) {
        if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
        sources.set(part.lotId, null);
      }
    }
    const source = sources.get(part.lotId);
    if (!source) return "scope_limited";
    if (source.kind !== "lot" || source.id !== part.lotId || source.revision < part.lotRevision
      || source.itemGroupId !== lot.itemGroupId || source.locationId !== lot.locationId || source.unit !== lot.unit
      || recorded < Date.parse(source.sourceRecordedAt)
      || part.slices.some(slice => Date.parse(slice.pickedUpAt) < Date.parse(source.effectiveFrom)
        || Date.parse(slice.returnedAt) > recorded)) return "source_conflict";
  }
}

/** 先按原租户、空间和批次找订单，再按当前订单及两端地点权限批读。返回值不带金额、办理人和凭证正文。 */
export async function readLotMapping(tx: Tx, scope: UtilizationSourceScope, lot: CompositionMemberSource,
  history: UtilizationHistory, until: number, readLot: LotSourceReader): Promise<LotPossessionMapping> {
  const { tenantId, workspaceId, locations } = scope;
  const from = Date.parse(lot.effectiveFrom);
  const portions = new Map<string, Portion>();
  const mapping = { portions, from, until };
  // 归属必须在实收后确认。窗前已确认的旧单、截至时点之后才登记的份额不参与本次权限缺口和读取上限。
  // 非标准时点仍交原合同复核，避免异常原件既不计量也不留缺口。
  const start = new Date(Math.max(from, history.start));
  const matches = await tx.$queryRaw<RentKey[]>(sql`SELECT r."orderId",r."quoteLine" FROM rental_confirmed_rent r
    JOIN rental_orders o ON o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId" AND o.id=r."orderId"
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND o."createdAt"<${postgresUtc(new Date(until))}
      AND r.body->>'method'=${LOT_RENT_METHOD} AND r.body->'assets' @> jsonb_build_array(jsonb_build_object('lotId',${lot.id}::text))
      AND CASE WHEN (r.body->>'recordedAt') ~ 'Z$' AND pg_input_is_valid(r.body->>'recordedAt','timestamp with time zone')
        THEN (r.body->>'recordedAt')::timestamptz > ${start}::timestamptz
          AND (r.body->>'recordedAt')::timestamptz <= ${new Date(history.asOf)}::timestamptz
        ELSE true END
    ORDER BY r."orderId",r."quoteLine" LIMIT ${limit + 1}`);
  if (!matches.length) return mapping;
  if (matches.length > limit) throw overflow();
  const orderIds = [...new Set(matches.map(row => row.orderId))];
  const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: orderIds },
    AND: [scope.orders] }, select: { id: true, quoteId: true, currency: true, fulfillmentLocationId: true, returnLocationId: true } });
  const visible = new Map(orders.filter(order => !locations || locations.includes(order.fulfillmentLocationId)
    && (!order.returnLocationId || locations.includes(order.returnLocationId))).map(order => [order.id, order]));
  if (visible.size !== orderIds.length) history.gap("scope_limited", from, until);
  const keys = matches.filter(row => visible.has(row.orderId));
  const seen = new Set<string>();
  // 仅在本次读取的事务内复用已核的批次。
  const sources = new Map<string, CompositionMemberSource | null>([[lot.id, lot]]);
  // 一笔原确认正文上限 256 KiB。报价行序号绑定原型号和件数，订单收费行再绑定原订单行。
  // 原价单或库存快照失配时保留归集正文，仅标记本次交接的窗口。
  const batchSize = 64;
  for (let offset = 0; offset < keys.length; offset += batchSize) {
    const batch = keys.slice(offset, offset + batchSize);
    const records = await tx.$queryRaw<FrozenRent[]>(sql`SELECT r."orderId",r."quoteLine",
      CASE WHEN jsonb_typeof(o."chargeLines")='array' AND octet_length(o."chargeLines"::text)<=1048576 THEN
        jsonb_path_query_array(o."chargeLines", '$[*] ? (@.type == "rental")')->(r."quoteLine"-1)->>'originalOrderLineId'
      END AS "originalLineId", CASE WHEN q.id IS NOT NULL THEN l.quantity END AS "lineQuantity",
      CASE WHEN octet_length(r.body::text)<=262144 THEN r.body END AS body
      FROM rental_confirmed_rent r JOIN rental_orders o ON o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
        AND o.id=r."orderId"
      LEFT JOIN rental_order_lines l ON l."orderId"=o.id AND l.id=r.body->>'orderLineId'
        AND l."inventoryMode"='quantity' AND l."itemGroupId"=${lot.itemGroupId} AND l."cancelledQuantity"=0
      LEFT JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
        AND q.request->'lines'->(r."quoteLine"-1) @> jsonb_build_object('itemGroupId',l."itemGroupId",'quantity',l.quantity)
        AND q."inventoryBasis"->>'version'='rental-quote-inventory-1'
        AND q."inventoryBasis"->>'tenantId'=o."tenantId" AND q."inventoryBasis"->>'workspaceId'=o."workspaceId"
        AND q."inventoryBasis"->'groups' @> jsonb_build_array(jsonb_build_object(
          'id',l."itemGroupId",'tenantId',o."tenantId",'inventoryMode','quantity'))
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
        AND (r."orderId",r."quoteLine") IN (${join(batch.map(row => sql`(${row.orderId},${row.quoteLine})`))})
      ORDER BY r."orderId",r."quoteLine"`);
    if (records.length !== batch.length) history.gap("source_conflict", from, until, lot.id);
    for (const row of records) {
      const record = confirmedRentSchema.safeParse(decodePossessionJson(row.body)).data;
      const order = visible.get(row.orderId);
      if (!order || record?.method !== LOT_RENT_METHOD || record.orderId !== order.id || record.quoteLine !== row.quoteLine
        || record.quoteId !== order.quoteId || record.currency !== order.currency) {
        history.gap("source_conflict", from, until, lot.id);
        continue;
      }
      const recorded = Date.parse(record.recordedAt);
      if (recorded > history.asOf) continue;
      const share = record.assets.find(item => item.lotId === lot.id);
      if (!share) {
        history.gap("source_conflict", from, until, lot.id);
        continue;
      }
      if (!share.slices.some(slice => Date.parse(slice.pickedUpAt) < until && Date.parse(slice.returnedAt) > history.start)) continue;
      const issue = await lotSourceIssue(record.assets, recorded, lot, sources, readLot);
      const { totals, quantity } = allocationTotals(record.assets);
      if (issue || record.orderLineId !== row.originalLineId || quantity !== row.lineQuantity) {
        for (const slice of share.slices) history.gap(issue ?? "source_conflict",
          Math.max(from, Date.parse(slice.pickedUpAt)), Math.min(until, Date.parse(slice.returnedAt)), lot.id);
        continue;
      }
      for (const slice of share.slices) {
        const { allocationId, quantity, pickupBatchId, returnKind, returnId } = slice;
        const pickup = Date.parse(slice.pickedUpAt), returned = Date.parse(slice.returnedAt);
        const total = totals.get(allocationId);
        const duplicate = seen.has(allocationId);
        seen.add(allocationId);
        if (seen.size > limit) throw overflow();
        if (duplicate || !total || total.conflict) {
          const previous = portions.get(allocationId);
          if (previous) history.gap("source_conflict", previous.pickup, Math.min(previous.returned, until), lot.id);
          portions.delete(allocationId);
          history.gap("source_conflict", Math.max(from, pickup), Math.min(returned, until), lot.id);
          continue;
        }
        if (returned <= history.start || pickup >= until) continue;
        portions.set(allocationId, { orderId: order.id, orderLineId: record.orderLineId, assigned: total.assigned,
          quantity, pickupBatchId, returnKind, returnId, pickup, returned, recorded });
      }
    }
  }
  return mapping;
}
