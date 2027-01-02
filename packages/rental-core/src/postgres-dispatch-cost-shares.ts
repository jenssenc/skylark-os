/** 同次原运输观察内核资产份额。数量型只接受原租金确认的逐分配批次映射，不能以同池余额猜批次。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { confirmedRentSchema, LOT_RENT_METHOD, type LotRentPreview } from "./order-rent-confirmation";
import { splitCostCents } from "./operating-lot-costs";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { dispatchCostReturnAllocations } from "./postgres-dispatch-cost-allocations";
import { dispatchMetadata } from "./postgres-dispatch-source";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchCostBasis, DispatchCostFields, DispatchCostRecord } from "./transport-dispatch-costs";

const group = z.object({ id: z.string(), tenantId: z.string(), unit: z.string().min(1).max(191), inventoryMode: z.enum(["serialized", "quantity"]) });
const rentAllocation = z.object({ id: z.string(), orderLineId: z.string(), itemGroupId: z.string(), assetId: z.null(),
  status: z.literal("returned"), quantity: z.number().int().positive().safe(), metadata: dispatchMetadata });
type Target = Omit<DispatchCostRecord["shares"][number], "amount" | "capital" | "expense">;
const decode = (value: unknown): unknown => typeof value === "string" ? JSON.parse(value) : value;

function confirmedAllocationSources(assets: LotRentPreview["assets"], input: unknown) {
  const slices = new Map<string, LotRentPreview["assets"][number]["slices"]>();
  let quantity = 0;
  for (const asset of assets) for (const slice of asset.slices) {
    const parts = slices.get(slice.allocationId) ?? [];
    parts.push(slice);
    slices.set(slice.allocationId, parts);
    quantity += slice.quantity;
  }
  const allocations = new Map<string, z.infer<typeof rentAllocation>>();
  for (const value of z.array(z.unknown()).safeParse(decode(input)).data ?? []) {
    const part = rentAllocation.safeParse(value).data;
    const pickup = part?.metadata.pickupReceipt, returned = part?.metadata.returnReceipt;
    if (!part || !pickup || !returned || part.orderLineId !== pickup.orderLineId
      || part.orderLineId !== returned.orderLineId || pickup.sourceAllocationId !== returned.sourceAllocationId
      || returned.quantity !== part.quantity) continue;
    const portions = slices.get(part.id);
    if (!portions || portions.reduce((sum, slice) => sum + slice.quantity, 0) !== part.quantity
      || portions.some(slice => slice.pickupBatchId !== pickup.batchId || Date.parse(slice.pickedUpAt) !== Date.parse(pickup.pickedUpAt)
        || slice.returnKind !== "return_receipt" || slice.returnId !== returned.batchId
        || Date.parse(slice.returnedAt) !== Date.parse(returned.returnedAt))) continue;
    allocations.set(part.id, part);
  }
  return { quantity, allocations };
}

export async function dispatchCostShares(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  source: DispatchCostBasis, fields: DispatchCostFields): Promise<Pick<DispatchCostRecord, "shares" | "unassigned">> {
  const amounts = { capital: 0, expense: 0 };
  for (const row of fields.classification.allocations) amounts[row.classification] = Math.round(row.amount * 100);
  const pending = (reasons: string[]): Pick<DispatchCostRecord, "shares" | "unassigned"> => ({ shares: [], unassigned: {
    amount: sumMoney([amounts.capital / 100, amounts.expense / 100]), capital: amounts.capital / 100,
    expense: amounts.expense / 100, reasons: [...new Set(reasons)] } });
  if (fields.allocationMethod === "unassigned") return pending(["allocation_not_confirmed"]);
  // 只证部分包裹内容时无法确定整份费用的数量分母，保留已证物品但不把未知份额摊给它们。
  if (source.task.kind === "carrier" && source.parcelContents?.complete === false) return pending(source.gaps);
  const from = Date.parse(fields.classification.serviceFrom), until = Date.parse(fields.classification.serviceTo);
  const carried = source.goods.filter(row => from === until
    ? Date.parse(row.loadedAt) <= from && from <= Date.parse(row.unloadedAt)
    : Date.parse(row.loadedAt) < until && Date.parse(row.unloadedAt) > from);
  const byAllocation = new Map<string, DispatchCostBasis["goods"][number]>();
  // 同一原分配的已失与余量按凭证窗口合回真实数量；窗口开始前已失份额不再参加后续运输。
  for (const item of carried) {
    const key = item.allocationId ? JSON.stringify([item.orderId, item.allocationId]) : item.key;
    const previous = byAllocation.get(key);
    if (previous && (previous.itemGroupId !== item.itemGroupId || previous.assetId !== item.assetId
      || previous.locationId !== item.locationId || !Number.isSafeInteger(previous.quantity + item.quantity)))
      throw new ConflictException("同一原运输分配的数量、型号或地点不一致");
    byAllocation.set(key, previous ? { ...previous, quantity: previous.quantity + item.quantity,
      loadedAt: Date.parse(previous.loadedAt) < Date.parse(item.loadedAt) ? previous.loadedAt : item.loadedAt,
      unloadedAt: Date.parse(previous.unloadedAt) > Date.parse(item.unloadedAt) ? previous.unloadedAt : item.unloadedAt }
      : { ...item, key });
  }
  const goods = [...byAllocation.values()];
  if (!goods.length) return pending(source.gaps.length ? source.gaps : ["transport_goods_missing"]);
  const sources = services.foundation.coreFacts.preventiveSources(tx, actor.tenantId, actor.workspaceId);
  const returned = await dispatchCostReturnAllocations(tx, actor, source);
  const orderGoods = goods.filter(row => row.orderId !== null).map(row => ({ ...row,
    allocationId: returned.get(row.key)?.allocationId ?? row.allocationId }));
  const units = new Map<string, { unit: string; mode: string; hash: string; picked?: number;
    metadata?: z.infer<typeof dispatchMetadata> }>();
  if (orderGoods.length) {
    // 套装原报价行与实际组成型号不同，单位仍逐实际分配核对原报价冻结 groups。
    const rows = await tx.$queryRaw<{ key: string; groups: unknown; picked: unknown; metadata: unknown }[]>(sql`
      SELECT w.key,jsonb_agg(jsonb_build_object('id',g.body->'id','tenantId',g.body->'tenantId',
        'unit',g.body->'unit','inventoryMode',g.body->'inventoryMode')) AS groups,a.metadata#>'{pickupReceipt,quantity}' AS picked,
        jsonb_build_object('reservationId',a.metadata->>'reservationId','pickupReceipt',a.metadata->'pickupReceipt') AS metadata
      FROM jsonb_to_recordset(${JSON.stringify(orderGoods)}::jsonb)
        w(key text,"orderId" text,"orderLineId" text,"itemGroupId" text,"allocationId" text)
      JOIN rental_orders o ON o.id=w."orderId" AND o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
      JOIN rental_order_lines l ON l.id=w."orderLineId" AND l."orderId"=o.id
      JOIN rental_allocations a ON a.id=w."allocationId" AND a."orderId"=o.id AND a."orderLineId"=l.id AND a."itemGroupId"=w."itemGroupId"
      JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
        AND q."inventoryBasis"->>'version'='rental-quote-inventory-1'
        AND q."inventoryBasis"->>'tenantId'=o."tenantId" AND q."inventoryBasis"->>'workspaceId'=o."workspaceId"
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(q."inventoryBasis"->'groups')='array'
        THEN q."inventoryBasis"->'groups' ELSE '[]'::jsonb END) g(body)
      WHERE g.body->>'id'=w."itemGroupId" GROUP BY w.key,a.metadata`);
    for (const row of rows) {
      const values = z.array(group).length(1).safeParse(decode(row.groups)).data;
      if (values?.[0].tenantId === actor.tenantId)
        units.set(row.key, { unit: values[0].unit, mode: values[0].inventoryMode, hash: requestFingerprint(values[0]),
          picked: returned.get(row.key)?.quantity ?? z.number().int().positive().safe().safeParse(row.picked).data,
          metadata: dispatchMetadata.safeParse(decode(row.metadata)).data });
    }
  }
  const quantity = goods.filter(row => !row.assetId);
  const mappings = new Map<string, { targets: Array<{ lotId: string; revision: number; quantity: number }>; hash: string } | null>();
  const goodsByLine = new Map<string, typeof quantity>();
  for (const item of quantity) {
    const key = JSON.stringify([item.orderId, item.orderLineId]), rows = goodsByLine.get(key) ?? [];
    rows.push(item);
    goodsByLine.set(key, rows);
  }
  if (quantity.length) {
    const requested = [...goodsByLine.values()].map(([item]) => ({ orderId: item.orderId, orderLineId: item.orderLineId }));
    for (let offset = 0; offset < requested.length; offset += 100) {
      const rows = await tx.$queryRaw<{ body: unknown; quoteLine: number; orderId: string; quoteId: string;
        orderLineId: string; lineQuantity: number; allocations: unknown }[]>(sql`
        SELECT r.body,r."quoteLine",r."orderId",q.id AS "quoteId",l.id AS "orderLineId",l.quantity AS "lineQuantity",
          (SELECT jsonb_agg(jsonb_build_object('id',a.id,'orderLineId',a."orderLineId",'itemGroupId',a."itemGroupId",
            'assetId',a."assetId",'status',a.status,'quantity',a.quantity,'metadata',jsonb_build_object(
              'reservationId',a.metadata->>'reservationId','pickupReceipt',a.metadata->'pickupReceipt','returnReceipt',a.metadata->'returnReceipt')))
           FROM rental_allocations a WHERE a."orderId"=o.id AND a."orderLineId"=l.id
             AND a.id IN (SELECT part->>'allocationId'
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.body->'assets')='array' THEN r.body->'assets' ELSE '[]'::jsonb END) asset
               CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(asset->'slices')='array'
                 THEN asset->'slices' ELSE '[]'::jsonb END) part)) AS allocations
        FROM rental_confirmed_rent r JOIN rental_orders o ON o.id=r."orderId" AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
        JOIN jsonb_to_recordset(${JSON.stringify(requested.slice(offset, offset + 100))}::jsonb) w("orderId" text,"orderLineId" text)
          ON w."orderId"=r."orderId" AND w."orderLineId"=r.body->>'orderLineId'
        JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
        JOIN rental_order_lines l ON l."orderId"=o.id AND l.id=r.body->>'orderLineId' AND l."inventoryMode"='quantity'
          AND q.request->'lines'->(r."quoteLine"-1) @> jsonb_build_object('itemGroupId',l."itemGroupId",'quantity',l.quantity)
        WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
          AND r.body->>'method'=${LOT_RENT_METHOD} ORDER BY r."orderId",r."quoteLine"`);
      for (const row of rows) {
        const record = confirmedRentSchema.safeParse(decode(row.body)).data;
        if (record?.method !== LOT_RENT_METHOD || record.orderId !== row.orderId || record.quoteLine !== row.quoteLine
          || record.quoteId !== row.quoteId || record.orderLineId !== row.orderLineId || record.currency !== fields.currency) continue;
        const allocationSources = confirmedAllocationSources(record.assets, row.allocations);
        if (!Number.isSafeInteger(allocationSources.quantity) || allocationSources.quantity !== row.lineQuantity) continue;
        for (const item of goodsByLine.get(JSON.stringify([record.orderId, record.orderLineId])) ?? []) {
          const originalReturn = returned.get(item.key), allocationId = originalReturn?.allocationId ?? item.allocationId;
          const original = units.get(item.key)?.metadata, pickup = original?.pickupReceipt;
          const splits = new Map<string, z.infer<typeof rentAllocation>>();
          const targets = record.assets.flatMap(asset => {
            const quantity = asset.slices.filter(slice => {
              if (slice.allocationId === allocationId) return true;
              // 整批送出后来分次交回时，所有拆行仍指向同一领取原件。只有可核的原行、份额和交回才合回该次运输。
              if (originalReturn || !pickup || pickup.sourceAllocationId !== item.allocationId || pickup.orderLineId !== item.orderLineId)
                return false;
              const part = allocationSources.allocations.get(slice.allocationId);
              if (!part || !original?.reservationId || part.metadata.reservationId !== original.reservationId
                || part.orderLineId !== item.orderLineId || part.itemGroupId !== item.itemGroupId
                || !isDeepStrictEqual(part.metadata.pickupReceipt, pickup)) return false;
              splits.set(part.id, part);
              return true;
            }).reduce((sum, slice) => sum + slice.quantity, 0);
            return quantity ? [{ lotId: asset.lotId, revision: asset.lotRevision, quantity }] : [];
          });
          if (!targets.length) continue;
          targets.sort((a,b) => a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0);
          const value = { targets, hash: requestFingerprint({ orderId: record.orderId, orderLineId: record.orderLineId,
            targets, ...(originalReturn && { returned: originalReturn }),
            ...(splits.size && { splits: [...splits.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) }) }) };
          const old = mappings.get(item.key);
          // 多费用行可复用同一原分配，但不能让相互矛盾的批次映射相互覆盖。
          mappings.set(item.key, old === undefined || old?.hash === value.hash ? value : null);
        }
      }
    }
  }
  const targets = new Map<string, Target>(), reasons = new Set(source.gaps);
  const assets = goods.filter(row => row.assetId);
  const assetRows = assets.length ? await tx.rentalAsset.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    id: { in: assets.map(row => row.assetId!) }, AND: [await sources.assetWhere()] },
    select: { id: true, itemGroupId: true } }) : [];
  const visible = new Map(assetRows.map(row => [row.id, row]));
  const lotCache = new Map<string, Awaited<ReturnType<typeof sources.lot>>>();
  const lotIds = [...new Set([...mappings.values()].flatMap(row => row?.targets.map(target => target.lotId) ?? []))];
  for (let index = 0; index < lotIds.length; index += 100) {
    for (const lot of await sources.lots(lotIds.slice(index, index + 100))) lotCache.set(lot.id, lot);
  }
  let unresolved = 0;
  function add(value: Target) {
    const key = JSON.stringify([value.kind, value.id]), before = targets.get(key);
    if (before && (before.itemGroupId !== value.itemGroupId || before.unit !== value.unit || before.locationId !== value.locationId))
      throw new ConflictException("同一资产的运输份额存在型号、单位或地点冲突");
    targets.set(key, before ? { ...before, quantity: before.quantity + value.quantity,
      evidenceHash: requestFingerprint([before.evidenceHash, value.evidenceHash]) } : value);
  }
  for (const item of goods) {
    actor.site(item.locationId);
    let measure = units.get(item.key);
    if (!measure && source.task.kind === "transfer") {
      const original = await tx.rentalItemGroup.findFirst({ where: { id: item.itemGroupId, tenantId: actor.tenantId,
        workspaceId: actor.workspaceId, updatedAt: { lte: new Date(source.startedAt) } }, select: { unit: true, inventoryMode: true } });
      if (original?.unit && original.inventoryMode === "SERIALIZED")
        measure = { unit: original.unit, mode: "serialized", hash: requestFingerprint(original) };
    }
    if (item.assetId) {
      if (!actor.allowed("rental-core:asset:view") && !actor.allowed("rental-core:asset:manage")) throw new ForbiddenException("缺少运输资产查看权");
      if (visible.get(item.assetId)?.itemGroupId !== item.itemGroupId) throw new NotFoundException("运输资产不在当前范围或原型号已变化");
      if (item.quantity !== 1 || measure?.mode !== "serialized") { unresolved += item.quantity; reasons.add("asset_unit_unverified"); continue; }
      add({ kind: "asset", id: item.assetId, itemGroupId: item.itemGroupId, locationId: item.locationId,
        unit: measure.unit, quantity: 1, evidenceHash: requestFingerprint([item, measure.hash]) });
      continue;
    }
    const mapping = mappings.get(item.key);
    const mappedQuantity = mapping?.targets.reduce((sum,row) => sum + row.quantity, 0) ?? 0;
    // 整份原分配只属一个批次时，其明确分批也属该批；涉及多个批次的部分量不能猜是哪一份。
    const wholeMapping = measure?.picked === mappedQuantity;
    const wholeTransport = measure?.picked === item.quantity;
    const mapped = wholeMapping && mapping?.targets.length === 1 && mappedQuantity >= item.quantity
      ? [{ ...mapping.targets[0], quantity: item.quantity }] : mapping?.targets;
    const assigned = mapped?.reduce((sum,row) => sum + row.quantity, 0) ?? 0;
    if (!mapping || !mapped || measure?.mode !== "quantity" || !measure.picked || item.quantity > measure.picked
      || (!wholeMapping && !wholeTransport) || assigned > item.quantity
      || (!wholeTransport && assigned !== item.quantity)) {
      unresolved += item.quantity; reasons.add("lot_untraced"); continue;
    }
    const portions: Target[] = [];
    const carriedFrom = Math.max(from, Date.parse(item.loadedAt));
    const carriedUntil = Math.min(until, Date.parse(item.unloadedAt));
    for (const part of mapped) {
      const lot = lotCache.get(part.lotId);
      if (!lot || lot.itemGroupId !== item.itemGroupId || lot.unit !== measure.unit || lot.currency !== fields.currency
        || lot.revision < part.revision || Date.parse(lot.effectiveFrom) > carriedFrom
        || lot.effectiveTo && Date.parse(lot.effectiveTo) < carriedUntil
        || part.quantity > lot.quantity) break;
      actor.site(lot.locationId);
      portions.push({ kind: "lot", id: lot.id, itemGroupId: lot.itemGroupId, locationId: item.locationId,
        quantity: part.quantity, unit: lot.unit, evidenceHash: requestFingerprint([item, mapping.hash, part, measure.hash]) });
    }
    if (portions.length !== mapped.length) { unresolved += item.quantity; reasons.add("lot_mapping_changed"); continue; }
    portions.forEach(add);
    if (assigned < item.quantity) { unresolved += item.quantity - assigned; reasons.add("lot_untraced"); }
  }
  const sorted = [...targets].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, target]) => target);
  const total = sorted.reduce((sum,row) => sum + row.quantity, unresolved);
  if (!Number.isSafeInteger(total) || total <= 0) throw new ConflictException("运输原数量无法完整核对");
  let offset = 0;
  const shares = sorted.map(target => {
    const cents = splitCostCents(amounts, offset, target.quantity, total);
    offset += target.quantity;
    return { ...target, amount: sumMoney([cents.capital / 100, cents.expense / 100]), capital: cents.capital / 100, expense: cents.expense / 100 };
  });
  const cents = unresolved ? splitCostCents(amounts, offset, unresolved, total) : { capital: 0, expense: 0 };
  return { shares, unassigned: { amount: sumMoney([cents.capital / 100, cents.expense / 100]),
    capital: cents.capital / 100, expense: cents.expense / 100, reasons: [...reasons] } };
}
