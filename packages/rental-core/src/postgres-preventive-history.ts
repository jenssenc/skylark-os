/** 养护只消费已获权的原实物、登记和交接。读数须能唯一归属一件资产，批次不能套用全池次数。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { matchesRentalCategoryCode } from "./category-identity";
import { assetProfileId } from "./asset-operating-profile";
import type { RentalCoreFactRepository } from "./postgres-core-facts";
import { readAssetRegistrationSources } from "./postgres-asset-receiving-sources";
import { exitHandoverTotals } from "./postgres-asset-exit-facts";
import { verifiedLotHistory } from "./postgres-asset-utilization-lineage";
import { readAssetPossessions, type RentalPossessionHandover, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { UtilizationHistory, UtilizationReadLimit } from "./asset-utilization-history";
import type { PreventiveBasis, PreventivePlan, PreventiveReading, PreventiveSubject } from "./preventive-maintenance";
import type { PreventiveHistory } from "./preventive-maintenance-due";

type Tx = Prisma.TransactionClient;
type Sources = ReturnType<RentalCoreFactRepository<Tx>["preventiveSources"]>;
type Scope = Pick<UtilizationSourceScope, "tenantId" | "workspaceId" | "locations"> & { own: boolean; actorId: string };

function observation(target: PreventiveSubject): PreventiveHistory {
  return { target, inspections: new Map(), readings: new Map(), completed: new Map() };
}

function possessionScope({ tenantId, workspaceId, locations, own, actorId }: Scope, sources: Sources): UtilizationSourceScope {
  const orders = sources.orderWhere();
  return { tenantId, workspaceId, locations,
    orders: locations ? { AND: [orders, { fulfillmentLocationId: { in: [...locations] } },
      { OR: [{ returnLocationId: null }, { returnLocationId: { in: [...locations] } }] }] } : orders,
    assertExit(exit) {
      if (own && exit.createdBy !== actorId || locations && (!locations.includes(exit.locationId)
        || exit.targetLocationId && !locations.includes(exit.targetLocationId))) throw new ForbiddenException("养护对象的交接不在当前范围");
    }
  };
}

const reading = z.object({ fieldCode: assetProfileId, current: z.number().finite().nonnegative() });
const correction = z.object({ fieldCode: assetProfileId, from: z.number().finite().nonnegative(), to: z.number().finite().nonnegative(),
  id: assetProfileId, correctedAt: z.string().datetime({ offset: true }), reason: z.string().trim().min(1) });
const field = z.object({ code: assetProfileId, type: z.string(), unit: z.string().optional(), usageMetric: z.boolean().optional() });
const observed = z.object({ readings: z.array(reading), corrections: z.array(correction), fields: z.array(field) });
type Inspection = { assetId: string; id: string; revision: number; at: Date; fields: unknown; readings: unknown;
  corrections: unknown; unambiguous: boolean };

function recordInspection(history: PreventiveHistory, row: Inspection, asOf: string, metrics: Set<string>) {
  const parsed = observed.safeParse(row);
  if (!row.unambiguous || !parsed.success || !Number.isSafeInteger(row.revision) || row.revision < 1
    || row.at.getTime() > Date.parse(asOf)) {
    history.readingGap = row.unambiguous ? "history_missing" : "reading_ambiguous";
    return;
  }
  const { readings, corrections, fields } = parsed.data;
  const source = { type: "inspection" as const, id: row.id, revision: row.revision };
  const collectedAt = row.at.toISOString();
  const values: PreventiveReading[] = [];
  for (const { fieldCode, current } of readings) {
    if (!metrics.has(fieldCode)) continue;
    const definitions = fields.filter(item => item.code === fieldCode);
    const definition = definitions[0];
    if (definitions.length !== 1 || definition.type !== "number" || definition.usageMetric !== true || !definition.unit
      || values.some(value => value.fieldCode === fieldCode)) {
      history.readingGap = "reading_ambiguous";
      continue;
    }
    const changes = corrections.filter(change => change.fieldCode === fieldCode);
    if (changes.some((change, i) => Date.parse(change.correctedAt) < Date.parse(changes[i-1]?.correctedAt ?? collectedAt)
      || Date.parse(change.correctedAt) > Date.parse(asOf) || change.to !== (changes[i+1]?.from ?? current))) {
      history.readingGap = "reading_changed";
      continue;
    }
    const value: PreventiveReading = { source, fieldCode, unit: definition.unit, value: current, collectedAt,
      receivedAt: changes.at(-1)?.correctedAt ?? collectedAt, quality: changes.length ? "corrected" : "verified" };
    values.push(value);
    const sequence = history.readings.get(fieldCode) ?? [];
    sequence.push(value);
    history.readings.set(fieldCode, sequence);
  }
  history.inspections.set(row.id, { source, at: collectedAt, readings: values });
}

// 检查字段单位只读原订单冻结模板。同一份检查涉及多件时，没有逐件归属的读数不能分摊。
type InspectionBinding = { assetId: string; orderId: string; allocationId: string; dispositionId: string | null };
async function readInspections(tx: Tx, scope: Scope, bindings: InspectionBinding[],
  histories: ReadonlyMap<string, PreventiveHistory>, asOf: string, metrics: Set<string>) {
  if (!bindings.length) return;
  const rows = await tx.$queryRaw<Inspection[]>(sql`
    WITH requested AS (
      SELECT DISTINCT * FROM jsonb_to_recordset(${JSON.stringify(bindings)}::jsonb)
        AS item("assetId" text,"orderId" text,"allocationId" text,"dispositionId" text)
    )
    SELECT r."assetId",i.id,i.revision,i."createdAt" AS at,t.fields,
      i.results#>'{__r1InspectionMeta,usageReadings}' AS readings,
      coalesce(i.results#>'{__r1InspectionMeta,usageCorrections}','[]'::jsonb) AS corrections,
      CASE WHEN items.bound='[]'::jsonb THEN
        CASE WHEN i.stage='pickup' THEN i.id=a.metadata#>>'{pickupReceipt,batchId}' AND NOT EXISTS (
          SELECT 1 FROM rental_allocations other WHERE other."orderId"=o.id AND other.id<>a.id
            AND other.metadata#>>'{pickupReceipt,batchId}'=i.id)
        ELSE d."inspectionId"=i.id AND NOT EXISTS (
          SELECT 1 FROM rental_stock_dispositions other WHERE other."tenantId"=o."tenantId" AND other."workspaceId"=o."workspaceId"
            AND other."orderId"=o.id AND other."inspectionId"=i.id AND other.id<>d.id) END
      WHEN jsonb_typeof(items.bound)='array' THEN jsonb_array_length(items.bound)=1
        AND items.bound->0 @> jsonb_build_object('allocationId',a.id,'quantity',1)
        AND (i.stage='return' OR items.bound->0 @> jsonb_build_object('assetId',a."assetId",'itemGroupId',a."itemGroupId"))
      ELSE FALSE END AS unambiguous
    FROM requested r JOIN rental_allocations a ON a.id=r."allocationId" AND a."orderId"=r."orderId" AND a."assetId"=r."assetId" AND a.quantity=1
    JOIN rental_orders o ON o.id=a."orderId" AND o."tenantId"=${scope.tenantId} AND o."workspaceId"=${scope.workspaceId}
    LEFT JOIN rental_stock_dispositions d ON d.id=r."dispositionId" AND d."tenantId"=o."tenantId" AND d."workspaceId"=o."workspaceId"
      AND d."orderId"=o.id AND d."assetId"=a."assetId" AND d."itemGroupId"=a."itemGroupId" AND d.quantity=1
    JOIN rental_inspection_records i ON i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId" AND i."orderId"=o.id
      AND i.stage IN ('pickup','return')
    CROSS JOIN LATERAL (SELECT CASE i.stage WHEN 'pickup' THEN i.results#>'{__r1InspectionMeta,pickupItems}'
      ELSE i.results#>'{__r1InspectionMeta,returnedItems}' END AS bound) items
    LEFT JOIN LATERAL (
      SELECT CASE WHEN count(*)=1 THEN jsonb_agg(snapshot->'fields')->0 END AS fields
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o."inspectionTemplateSnapshots")='array' THEN o."inspectionTemplateSnapshots" END) snapshot
      WHERE coalesce(snapshot->>'sourceTemplateId',snapshot->>'id')=i."templateId" AND snapshot->>'code'=i."templateCode"
        AND snapshot->>'version'=i."templateVersion" AND snapshot->>'stage'=i.stage AND snapshot->>'tenantId'=o."tenantId"
    ) t ON true
    WHERE items.bound @> jsonb_build_array(jsonb_build_object('allocationId',a.id))
      OR i.stage='pickup' AND i.id=a.metadata#>>'{pickupReceipt,batchId}'
      OR i.stage='return' AND i.id=d."inspectionId"
    ORDER BY i."createdAt",i.id LIMIT 10001`);
  if (rows.length > 10000) throw new UtilizationReadLimit("养护检查历史");
  for (const row of rows) recordInspection(histories.get(row.assetId)!, row, asOf, metrics);
}

async function readActivity(tx: Tx, scope: Scope, access: UtilizationSourceScope, histories: Map<string, PreventiveHistory>,
  asOf: string, metrics: Set<string>, inspections: boolean) {
  const items = [...histories.values()].filter(item => item.registration && item.registration.at < asOf)
    .map(item => ({ assetId: item.target.id, history: new UtilizationHistory({ startAt: item.registration!.at, endAt: asOf, asOf }), sites: [] }));
  async function collect(batch: typeof items): Promise<void> {
    const evidence: { assetId: string; row: RentalPossessionHandover }[] = [];
    try {
      await readAssetPossessions(tx, access, batch, (assetId, row) => evidence.push({ assetId, row }));
    } catch (error) {
      if (!(error instanceof UtilizationReadLimit) || batch.length === 1) throw error;
      const middle = Math.floor(batch.length / 2);
      await collect(batch.slice(0, middle));
      await collect(batch.slice(middle));
      return;
    }
    for (const { assetId, history } of batch) {
      if (!history.gaps.length) continue;
      const item = histories.get(assetId)!;
      item.rentalGap = history.gaps.some(row => row.reason === "scope_limited") ? "scope_limited" : "history_missing";
      item.readingGap = item.rentalGap;
    }
    const bindings: InspectionBinding[] = [];
    for (const { assetId, row } of evidence) {
      const item = histories.get(assetId)!;
      if (row.quantity !== 1 || row.itemGroupId !== item.target.itemGroupId) {
        item.rentalGap = item.readingGap = "target_changed";
        continue;
      }
      bindings.push({ assetId, orderId: row.orderId, allocationId: row.allocationId, dispositionId: row.received?.id ?? null });
      // 一份领取只计一次，承运交寄尚未回仓时不增加完成次数。
      const end = row.received ?? row.exchangeOut;
      if (!end || !row.returned) continue;
      const key = JSON.stringify([row.orderId, row.pickup.sourceAllocationId, row.pickup.batchId]);
      const prior = item.completed.get(key), at = Date.parse(end.occurredAt);
      if (!end.recordedAt || Date.parse(end.recordedAt) > Date.parse(asOf) || at > Date.parse(asOf)
        || at < Date.parse(row.pickup.pickedUpAt) || prior !== undefined && prior !== at) item.rentalGap = "history_missing";
      else item.completed.set(key, at);
    }
    if (inspections) await readInspections(tx, scope, bindings, histories, asOf, metrics);
  }
  for (let i = 0; i < items.length; i += 100) await collect(items.slice(i, i + 100));
}

export async function preventiveHistory(tx: Tx, scope: Scope, sources: Sources, plan: PreventivePlan,
  basis: PreventiveBasis, asOf: string, canReadOrders: boolean) {
  const { tenantId, workspaceId } = scope, { locationId, target } = plan;
  const access = possessionScope(scope, sources);
  if (target.kind === "lot") {
    const lot = await sources.lot(target.lotId);
    const remaining = lot.quantity - ((await exitHandoverTotals(tx, tenantId, workspaceId, "lot", [lot.id])).get(lot.id)?.quantity ?? 0);
    if (lot.locationId !== locationId || target.revision !== lot.revision || target.unit !== lot.unit || target.quantity > remaining
      || lot.effectiveTo || Date.parse(lot.effectiveFrom) > Date.parse(asOf))
      throw new ConflictException("养护批次的地点、有效期、修订、单位或在册份额已变化");
    const model = await tx.rentalItemGroup.findFirst({ where: { tenantId, workspaceId, id: lot.itemGroupId, inventoryMode: "QUANTITY" },
      select: { categoryCode: true, unit: true } });
    if (!model || !matchesRentalCategoryCode(model.categoryCode, basis.categoryCode) || model.unit !== lot.unit
      || !(await verifiedLotHistory(tx, access, [lot])).has(lot.id)) throw new ConflictException("养护批次缺少原接收或有效计量依据");
    const item = observation({ kind: "lot", id: lot.id, locationId, itemGroupId: lot.itemGroupId, label: lot.label,
      unit: lot.unit, quantity: target.quantity });
    item.registration = { source: { type: "registration", id: lot.id, revision: lot.revision }, at: lot.effectiveFrom, readings: [] };
    item.rentalGap = item.readingGap = "partial_quantity";
    return [item];
  }
  if (target.kind === "category" && !matchesRentalCategoryCode(target.categoryCode, basis.categoryCode))
    throw new BadRequestException("养护品类与当前空间不一致");
  const where = await sources.assetWhere(target.kind === "asset" ? target.assetId : undefined);
  const assets = await tx.rentalAsset.findMany({ where: { tenantId, workspaceId, locationId, AND: [where],
    ...(target.kind === "asset" && { id: target.assetId }), ...(target.kind === "model" && { itemGroupId: target.itemGroupId }) },
    select: { id: true, assetNo: true, itemGroupId: true, itemGroup: {
      select: { tenantId: true, workspaceId: true, inventoryMode: true, categoryCode: true, unit: true } } },
    orderBy: { id: "asc" }, take: 1001 });
  if (assets.length > 1000) throw new BadRequestException("养护对象超过本次一千件上限，请收窄到型号或单件");
  if (target.kind === "asset" && !assets.length) throw new NotFoundException("养护资产不在当前地点或授权范围");
  const ids = assets.map(row => row.id);
  const retired = await exitHandoverTotals(tx, tenantId, workspaceId, "asset", ids);
  const registrations = await readAssetRegistrationSources(tx, tenantId, workspaceId, ids);
  const histories = new Map<string, PreventiveHistory>();
  for (const asset of assets) {
    const { itemGroup: group, id } = asset;
    if (retired.has(id)) continue;
    if (group.tenantId !== tenantId || group.workspaceId !== workspaceId || group.inventoryMode !== "SERIALIZED"
      || !matchesRentalCategoryCode(group.categoryCode, basis.categoryCode) || !group.unit.trim())
      throw new ServiceUnavailableException("养护资产的型号、计量单位或品类待核实");
    const item = observation({ id, kind: "asset", itemGroupId: asset.itemGroupId, locationId, unit: group.unit, quantity: 1, label: asset.assetNo });
    const origin = registrations.get(id);
    if (origin?.status === "recorded" && origin.recordedAt <= asOf) item.registration = {
      source: { type: "registration", id: origin.eventId, revision: 1 }, at: origin.recordedAt, readings: [] };
    else item.rentalGap = item.readingGap = "history_missing";
    histories.set(id, item);
  }
  const conditions = basis.projects.flatMap(row => row.conditions);
  const metrics = new Set(conditions.flatMap(row => row.kind === "meter" ? [row.fieldCode] : []));
  const inspections = !!metrics.size || plan.baselines.some(row => row.source.type === "inspection");
  if (inspections || conditions.some(row => row.kind === "rentals")) {
    if (canReadOrders) await readActivity(tx, scope, access, histories, asOf, metrics, inspections);
    else for (const history of histories.values()) history.readingGap = history.rentalGap = "scope_limited";
  }
  return [...histories.values()];
}
