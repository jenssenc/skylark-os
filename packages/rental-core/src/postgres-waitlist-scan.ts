/** 登记作业只定位需复核的行、兑现已到期的状态；库存变化不是可售证明，更不是发信许可。 */
import { ForbiddenException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { ACTIVE_ASSIGNMENTS } from "./allocation-policy";
import { businessDateKey, businessInstantAt, isValidTimeZone } from "./business-day";
import { postgresUtc } from "./postgres-utc";
import { rentalDueJobIntervalMs } from "./postgres-due-jobs";
import { RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { expireWait, saveRevision, waitNoticeObservation, waitOrderBound, waitRevisionSnapshot, waitRow, type WaitRow } from "./postgres-waitlist";
import { requestFingerprint } from "./postgres-idempotency";
import { waitIntentSource, waitOrderProof } from "./postgres-waitlist-order";
import type { WaitAuthority, WaitScope, WaitTx } from "./waitlist-authority";
import type { WaitlistCandidate } from "./waitlist";

/** 正常交易与转化同提交。只修有完整旧来源、订单消费和原交易收据的投影；不从最新订单认领来源。 */
async function reconcileWaitOrders(tx: WaitTx, scope: WaitScope) {
  const { tenantId, workspaceId } = scope;
  // 只按选择、意向和历史的缺口分页，不为已完成的历史订单展开每份候选 JSON。
  // 锁定本页后仍逐笔用 waitOrderProof 复核整份候选、报价、消费、原订单及收据。缺证只跳过，不据此改写。
  const pending = await tx.$queryRaw<Array<{ customerId: string; operationId: string; quoteId: string }>>(sql`WITH candidates AS MATERIALIZED (
    SELECT s."quoteId",s."createdAt"
    FROM rental_waitlist_selections s
    ${waitIntentSource}
    LEFT JOIN rental_waitlist_revisions h ON h."tenantId"=s."tenantId" AND h."workspaceId"=s."workspaceId"
      AND h."intentId"=s."intentId" AND h.revision=s.revision+1
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderKey" IS NOT NULL AND s."orderOperationId" IS NOT NULL
      AND (s."orderId" IS NULL
        OR (i."orderId" IS NULL AND i.status='active' AND i.revision=s.revision)
        OR (i."orderId"=s."orderId" AND i.status='converted' AND i.revision=s.revision+1 AND h.revision IS NULL))
    ), batch AS (
      SELECT "quoteId" FROM candidates ORDER BY "createdAt","quoteId" LIMIT 20
      OFFSET (SELECT (floor(extract(epoch FROM statement_timestamp()) * 1000 / ${rentalDueJobIntervalMs()}::numeric)::bigint
        % GREATEST(1,(count(*)+19)/20))*20 FROM candidates)
    ) SELECT s."customerId",s."orderOperationId" AS "operationId",s."quoteId" FROM rental_waitlist_selections s
      JOIN batch b ON b."quoteId"=s."quoteId" WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      ORDER BY s."createdAt",s."quoteId" FOR UPDATE OF s SKIP LOCKED`);
  for (const { customerId, operationId, quoteId: expected } of pending) {
    const proof = await waitOrderProof(tx, scope, customerId, operationId);
    if (!proof?.observedReceipt.associationPending || proof.quoteId !== expected) continue;
    const { quoteId, intentId, revision, key, orderId, createdAt } = proof;
    const row = intentId ? await waitRow(tx, scope, intentId, true) : undefined;
    // 选择、意向、历史可能只缺其中一处。锁住意向后再读下一修订；已有历史必须与原号和整份快照一致。
    const [history] = row && revision ? await tx.$queryRaw<{ revision: number; occurredAt: Date; original: boolean; snapshot: unknown }[]>(sql`
      SELECT revision,"occurredAt",snapshot,action='order' AND source IN ('personal','system') AND "delegationId" IS NULL
        AND "operationId"=${operationId} AND "actorId"=${customerId} AS original FROM rental_waitlist_revisions
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "intentId"=${row.id} AND revision>${revision}
      ORDER BY revision DESC LIMIT 1 FOR SHARE`) : [];
    const at = proof.convertedAt ?? history?.occurredAt ?? (row?.orderId ? row.updatedAt : createdAt);
    if (at < createdAt || row && (row.customerId !== customerId || !revision || row.expiresAt <= at || (row.orderId
      ? row.orderId !== orderId || row.status !== "converted" || row.revision !== revision+1 || row.updatedAt.getTime() !== at.getTime()
      : row.revision !== revision || row.status !== "active" || row.updatedAt > createdAt))) continue;
    if (history && (!row || !revision || !history.original || history.revision !== revision + 1 || history.occurredAt.getTime() !== at.getTime()
      || requestFingerprint(history.snapshot) !== requestFingerprint(waitRevisionSnapshot({ ...row, revision: revision + 1,
        status: "converted", updatedAt: at, orderId })))) continue;
    // 补关联不能按扫描顺序替两个有消费依据的来源选赢家。另一把原键未核定，也不能抢先占用同一意向或观察。
    const [ambiguous] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT linked."quoteId" AS id FROM rental_waitlist_selections s
      JOIN rental_waitlist_selections linked ON linked."tenantId"=s."tenantId" AND linked."workspaceId"=s."workspaceId"
        AND linked."quoteId"<>s."quoteId" AND (linked."orderId" IS NOT NULL OR linked."orderKey" IS NOT NULL)
        AND (linked."intentId"=s."intentId" OR linked."observationId"=s."observationId" OR linked."orderId"=${orderId})
      WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."quoteId"=${quoteId}
      UNION ALL SELECT id FROM rental_waitlist_intents WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "orderId"=${orderId} AND id IS DISTINCT FROM ${intentId}::text LIMIT 1`);
    if (ambiguous) continue;
    await tx.$executeRaw(sql`UPDATE rental_waitlist_selections SET "orderId"=${orderId},"convertedAt"=${postgresUtc(at)},"convertedIntent"="intentId"
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "quoteId"=${quoteId} AND "orderKey"=${key} AND "orderId" IS NULL`);
    if (row && !row.orderId) {
      const [converted] = await tx.$queryRaw<WaitRow[]>(sql`UPDATE rental_waitlist_intents SET "orderId"=${orderId},"activeKey"=NULL,
        status='converted',revision=revision+1,"updatedAt"=${postgresUtc(at)} WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND id=${intentId} AND revision=${revision} AND status='active' RETURNING *`);
      if (!history) await saveRevision(tx, converted, { actorId: customerId, source: "system", operationId, action: "order" });
    } else if (row && !history) await saveRevision(tx, row, { actorId: customerId, source: "system", operationId, action: "order" });
  }
}

/** 按原库存读口定位同池承运单。数量库存看本店预占，单件还要看本店实物在其他店发出的前单。
 * 发货、交寄可以只追加里程碑，不改预占和配货。这里只取交接引用，不读取运单和凭证正文。 */
function relatedSupply({ tenantId, workspaceId }: WaitScope) {
  return sql`related(id,item) AS (
    SELECT id,jsonb_array_elements_text(items) FROM due
    UNION SELECT p.id,b."componentItemGroupId" FROM related p JOIN rental_bundle_components b ON b."bundleItemGroupId"=p.item
      JOIN rental_item_groups child ON child.id=b."componentItemGroupId" AND child."tenantId"=${tenantId} AND child."workspaceId"=${workspaceId}
      WHERE NOT b.optional),
    carrier_refs(id,"orderId") AS (
      SELECT d.id,r."orderId" FROM due d JOIN related g ON g.id=d.id
      JOIN rental_reservations r ON r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
        AND r."itemGroupId"=g.item AND d.places ? r."locationId" AND r.status IN ('soft','confirmed','fulfilled')
        AND r.quantity>r."releasedQuantity" AND (r."expiresAt" IS NULL OR r."expiresAt">=(statement_timestamp() AT TIME ZONE 'UTC'))
      UNION SELECT d.id,a."orderId" FROM due d JOIN related g ON g.id=d.id
      JOIN rental_assets x ON x."tenantId"=${tenantId} AND x."workspaceId"=${workspaceId} AND x."itemGroupId"=g.item AND d.places ? x."locationId"
      JOIN rental_allocations a ON a."assetId"=x.id AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})),
    crossings AS (SELECT c.id,c."orderId",o."actualRentalStartAt",e.id AS event,e.type,e."occurredAt" FROM carrier_refs c
      JOIN rental_orders o ON o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=c."orderId" AND o."fulfillmentMode"='carrier_shipping'
      LEFT JOIN rental_carrier_shipment_events e ON e."tenantId"=o."tenantId" AND e."workspaceId"=o."workspaceId" AND e."orderId"=o.id)`;
}

/** 交接可补录更早的发生时间。确认前与派发前比较同一组事实，不依赖录入会话的时区或取最新一条时间。 */
const carrierBasis = sql`(SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(c."orderId",c."actualRentalStartAt",c.event,c.type,c."occurredAt")
  ORDER BY c."orderId",c.event)::text,'UTF8')),'hex') FROM crossings c WHERE c.id=d.id)`;
export async function waitCarrierBasis(tx: WaitTx, scope: WaitScope, rows: readonly WaitRow[]) {
  const basis = await tx.$queryRaw<{ id: string; digest: string | null }[]>(sql`WITH RECURSIVE due AS (
    SELECT id,items,places FROM rental_waitlist_intents WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND id IN (${join(rows.map(row => row.id))})), ${relatedSupply(scope)}
    SELECT d.id,${carrierBasis} AS digest FROM due d`);
  return new Map(basis.map(entry => [entry.id,entry.digest]));
}

/** 仅用变动使旧观察失效，不用变动推断恢复。递归 UNION 消除同池和循环，地点/组件始终在原空间。 */
function supplyChanges({ tenantId, workspaceId }: WaitScope, beforeSend = false) {
  // 补扫按意向租期定位；发送前不能把两笔订单之间的准备/周转空档当作安全间隔。
  // 分批归还可能只增加已释放数量，也可能把占用改成 released。此时不能再用当前状态或
  // 计划归还时刻排除刚刚解除的逾期占用；是否可租仍由原库存口径（含周转和隔离）判定。
  const window = beforeSend ? sql`` : sql`AND (r."releasedQuantity">0 OR r.status IN ('fulfilled','released','cancelled','expired')
    OR r."startAt"<d."endAt" AND r."endAt">d."startAt")`;
  return sql`${relatedSupply({ tenantId, workspaceId })},
  changed AS (SELECT DISTINCT d.id FROM due d JOIN related g ON d.id=g.id WHERE
    EXISTS (SELECT 1 FROM rental_reservations r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r."itemGroupId"=g.item AND d.places ? r."locationId" ${window}
      AND (r."updatedAt">d."checkedAt"
        OR (r.status='soft' AND r.quantity>r."releasedQuantity" AND r."expiresAt">=d."checkedAt"
          AND r."expiresAt"<(statement_timestamp() AT TIME ZONE 'UTC'))
        OR (r.status='fulfilled' AND r."endAt">d."checkedAt"
        AND r."endAt"<=(clock_timestamp() AT TIME ZONE 'UTC'))))
    OR EXISTS (SELECT 1 FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
      AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      WHERE a."itemGroupId"=g.item AND (d.places ? o."fulfillmentLocationId" OR d.places ? o."returnLocationId") AND a."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_order_lines r JOIN rental_orders o ON o.id=r."orderId"
      AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      JOIN rental_allocations a ON a."orderId"=o.id AND a."orderLineId"=r.id
      WHERE r."itemGroupId"=g.item AND a."itemGroupId" IS NULL AND a."updatedAt">d."checkedAt"
        AND (d.places ? o."fulfillmentLocationId" OR d.places ? o."returnLocationId"))
    OR EXISTS (SELECT 1 FROM crossings c WHERE c.id=d.id AND c."occurredAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_item_groups m WHERE m."tenantId"=${tenantId} AND m."workspaceId"=${workspaceId}
      AND m.id=g.item AND m."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_pricing_group_members m JOIN rental_pricing_groups p ON p.id=m."pricingGroupId"
      WHERE m."itemGroupId"=g.item AND p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_stock_balances s WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      AND s."itemGroupId"=g.item AND d.places ? s."locationId" AND s."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(d.places) site(id) JOIN rental_stock_ledger_entries l
      ON l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l."itemGroupId"=g.item AND l."locationId"=site.id
      WHERE l."createdAt">d."checkedAt" AND (l."quantityDelta"<>0 OR l."maintenanceDelta"<>0))
    OR EXISTS (SELECT 1 FROM rental_stock_dispositions s WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      AND s."itemGroupId"=g.item AND d.places ? s."locationId" AND s."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=${tenantId} AND w."workspaceId"=${workspaceId}
      AND w."itemGroupId"=g.item AND d.places ? w."locationId" AND w."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_asset_transfers t JOIN rental_asset_transfer_events e
      ON e."tenantId"=t."tenantId" AND e."workspaceId"=t."workspaceId" AND e."transferId"=t.id
      WHERE t."tenantId"=${tenantId} AND t."workspaceId"=${workspaceId} AND e."createdAt">d."checkedAt"
        AND e.body#>>'{after,itemGroupId}'=g.item
        AND (d.places ? (e.body#>>'{after,fromLocationId}') OR d.places ? (e.body#>>'{after,toLocationId}')))
    OR EXISTS (SELECT 1 FROM rental_assets a WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId}
      AND a."itemGroupId"=g.item AND d.places ? a."locationId" AND (a."updatedAt">d."checkedAt"
        OR EXISTS (SELECT 1 FROM rental_asset_controls c WHERE c."tenantId"=a."tenantId" AND c."workspaceId"=a."workspaceId"
          AND c."assetId"=a.id AND c."updatedAt">d."checkedAt")
        OR EXISTS (SELECT 1 FROM rental_asset_transfers t WHERE t."tenantId"=a."tenantId" AND t."workspaceId"=a."workspaceId"
          AND t."assetId"=a.id AND t."updatedAt">d."checkedAt")))
    OR EXISTS (SELECT 1 FROM rental_fulfillment_locations l WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
      AND d.places ? l.id AND l."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(d.fields->'demand'->'services') svc
      JOIN rental_value_added_services v ON v.id=svc->>'serviceId' AND v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId}
      WHERE v."updatedAt">d."checkedAt" OR EXISTS (SELECT 1 FROM rental_service_capacities k WHERE k."tenantId"=v."tenantId"
        AND k."workspaceId"=v."workspaceId" AND k."serviceId"=v.id AND d.places ? k."locationId"
        AND (k."updatedAt">d."checkedAt" OR EXISTS (SELECT 1 FROM rental_service_reservations z
          WHERE z."capacityId"=k.id AND z."tenantId"=k."tenantId" AND z."workspaceId"=k."workspaceId" AND z."serviceId"=k."serviceId"
            AND GREATEST(z."reservedAt",z."confirmedAt",z."usedAt",z."releasedAt")>d."checkedAt")))))`;
}
/** 人工预览不等下一次 tick。只复查当前受权地点内近期已经查过的有限队列；
 * 事件只唤醒原整单匹配，不能由归还、清洁验收、调拨发出或签收自行签发提醒。 */
export function waitPreviewChanges(scope: WaitScope, cutoff: ReturnType<typeof sql>) {
  return sql`due AS MATERIALIZED (
    SELECT i.id,i.items,i.places,i.fields,i."startAt",i."endAt",i."checkedAt" FROM waiting w
    JOIN rental_waitlist_intents i ON i.id=w.id AND i."tenantId"=${scope.tenantId} AND i."workspaceId"=${scope.workspaceId}
    WHERE NOT w.pending AND w."checkedAt">=${cutoff}
    ORDER BY w."checkedAt",w."queuedAt",w.id LIMIT 50), ${supplyChanges(scope)}`;
}
export async function waitSupplyUnchanged(tx: WaitTx, row: WaitRow, candidate: WaitlistCandidate, carrierDigest?: string | null) {
  // 原查货已按整个租期核资格。排队期间证件复审、适用范围或报价规则换版时，
  // 即使库存未动也要停止这条旧提醒；作业不读取证件内容或另行裁定客户资格。
  const since = postgresUtc(new Date(candidate.observedAt));
  const priced = candidate.request.lines.flatMap(({ itemGroupId, pricingGroupId }) => pricingGroupId ? [{ itemGroupId, pricingGroupId }] : []);
  const [updated] = await tx.$queryRaw<{ changed: boolean }[]>(sql`SELECT EXISTS (
    SELECT 1 FROM customer_qualification_refs WHERE "tenantId"=${row.tenantId} AND "customerId"=${row.customerId}
      AND ("updatedAt">${since} OR (status='approved' AND "expiresAt">${since} AND "expiresAt"<=(statement_timestamp() AT TIME ZONE 'UTC')))
    UNION ALL SELECT 1 FROM customer_membership_plan_assignments WHERE "tenantId"=${row.tenantId} AND "customerId"=${row.customerId}
      AND ("updatedAt">${since} OR (status='active' AND (("effectiveFrom">${since} AND "effectiveFrom"<=(statement_timestamp() AT TIME ZONE 'UTC'))
        OR ("effectiveTo">${since} AND "effectiveTo"<=(statement_timestamp() AT TIME ZONE 'UTC')))))
    UNION ALL SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(priced)}::jsonb) lines("itemGroupId" text, "pricingGroupId" text)
      WHERE NOT EXISTS (SELECT 1 FROM rental_pricing_groups p JOIN rental_pricing_group_members m ON m."pricingGroupId"=p.id
        WHERE p.id=lines."pricingGroupId" AND m."itemGroupId"=lines."itemGroupId"
          AND p."tenantId"=${row.tenantId} AND p."workspaceId"=${row.workspaceId} AND p.status='enabled')
    UNION ALL SELECT 1 FROM customer_membership_qualification_types WHERE "tenantId"=${row.tenantId}
      AND "workspaceId"=${row.workspaceId} AND "updatedAt">${since}
    UNION ALL SELECT 1 FROM rental_rule_version_audits WHERE "tenantId"=${row.tenantId}
      AND "workspaceId"=${row.workspaceId} AND "at">${since} AND action IN ('publish','void','supersede')
    UNION ALL SELECT 1 FROM rental_tenant_business_settings WHERE "tenantId"=${row.tenantId}
      AND "workspaceId"=${row.workspaceId} AND "updatedAt">${since}
  ) AS changed`);
  if (updated?.changed !== false) return false;
  // 配送地址可在不改候补的情况下被本人编辑或删除。只锁原客户的有效依据，不读取地址正文。
  const addressId = row.fields.demand.deliveryAddressId;
  if (addressId) {
    const [address] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM customer_delivery_addresses
      WHERE "tenantId"=${row.tenantId} AND "customerId"=${row.customerId} AND id=${addressId}
        AND status='active' AND "updatedAt"<=${since} FOR SHARE NOWAIT`);
    if (!address) return false;
  }
  const [result] = await tx.$queryRaw<{ safe: boolean }[]>(sql`WITH RECURSIVE due AS (
    SELECT id,items,places,fields,"startAt","endAt",${since} AS "checkedAt" FROM rental_waitlist_intents
      WHERE "tenantId"=${row.tenantId} AND "workspaceId"=${row.workspaceId} AND id=${row.id} AND revision=${row.revision}),
    ${supplyChanges(row, true)} SELECT NOT EXISTS (SELECT 1 FROM changed) AND
      ${carrierBasis} IS NOT DISTINCT FROM ${carrierDigest ?? null}::text AS safe FROM due d`);
  return result?.safe === true;
}

/** 巡检没有人类报价权。只作单向否定：原地点不可替代的必需行，连实物上限也不够时，
 * 中断旧轮次。忽略可选行、其他占用及缓冲只会高估上限；缺记录、预计归还、一次价格
 * 变化或普通流水本身均不能证明中断。下一轮仍须受权人重新核整单，作业不生成候选。 */
function requiredPools() {
  return sql`required AS (
    SELECT d.id,d."locationId",d.supply,
      line->>'itemGroupId' AS item,sum((line->>'quantity')::bigint) AS quantity
    FROM due d CROSS JOIN LATERAL jsonb_array_elements(d.fields#>'{demand,lines}') line
    WHERE d.available AND d.fields#>>'{demand,fulfillmentLocationId}'=d."locationId"
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d.fields#>'{demand,alternativeLocations}') other
        WHERE other->>'fulfillmentLocationId' IS DISTINCT FROM d."locationId")
      AND NOT (line ? 'pricingGroupId') AND COALESCE(jsonb_array_length(line->'alternativeItemGroupIds'),0)=0
    GROUP BY d.id,d."locationId",d.supply,line->>'itemGroupId'
  )`;
}

// 两次观察间真实跌破需求再恢复：只认当前机会落账后的原减量或隔离流水，不能用
// 账面累计预占跨租期相加。旧记录没有落账时钟时只依赖实际观察，不从时间戳猜测。
export async function waitRecordedLoss(tx: WaitTx, row: WaitRow, before: Date) {
  const [loss] = await tx.$queryRaw<{ id: string }[]>(sql`WITH due AS (
    SELECT id,"locationId",fields,available,supply FROM rental_waitlist_intents WHERE "tenantId"=${row.tenantId}
      AND "workspaceId"=${row.workspaceId} AND id=${row.id} AND revision=${row.revision} AND supply=${row.supply}
  ), ${requiredPools()}
    SELECT l.id FROM required q JOIN rental_waitlist_opportunities p ON p."tenantId"=${row.tenantId}
      AND p."workspaceId"=${row.workspaceId} AND p."intentId"=q.id AND p.supply=q.supply AND p."demandKey"=${row.demandKey}
    JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
    JOIN rental_item_groups m ON m."tenantId"=p."tenantId" AND m."workspaceId"=p."workspaceId" AND m.id=q.item
      AND m."inventoryMode" IN ('quantity','consumable') AND m.status='enabled'
    JOIN rental_stock_ledger_entries l ON l."tenantId"=m."tenantId" AND l."workspaceId"=m."workspaceId"
      AND l."locationId"=q."locationId" AND l."itemGroupId"=q.item
    WHERE l."createdAt">(o.result->>'supplyRecordedAt')::timestamp AND l."createdAt"<${postgresUtc(before)}
      AND l."onHandAfter"::bigint-l."onHandBefore"=l."quantityDelta"
      AND l."maintenanceQuantity" BETWEEN 0 AND l."onHandAfter"
      AND l."maintenanceQuantity"::bigint-l."maintenanceDelta" BETWEEN 0 AND l."onHandBefore"
      AND l."onHandBefore"::bigint-l."maintenanceQuantity"+l."maintenanceDelta">=q.quantity
      AND l."onHandAfter"-l."maintenanceQuantity"<q.quantity
    ORDER BY l."createdAt" DESC,l.id LIMIT 1`);
  return loss?.id;
}

function interruptedSupply({ tenantId, workspaceId }: WaitScope) {
  return sql`${requiredPools()}, interrupted AS (
    SELECT DISTINCT q.id FROM required q JOIN rental_item_groups m
      ON m."tenantId"=${tenantId} AND m."workspaceId"=${workspaceId} AND m.id=q.item AND m.status='enabled'
    LEFT JOIN rental_stock_balances b ON b."tenantId"=m."tenantId" AND b."workspaceId"=m."workspaceId"
      AND b."locationId"=q."locationId" AND b."itemGroupId"=q.item
    WHERE CASE
      WHEN m."inventoryMode" IN ('quantity','consumable') AND b."maintenanceQuantity" BETWEEN 0 AND b."onHandQuantity"
        THEN b."onHandQuantity"-b."maintenanceQuantity"
      WHEN m."inventoryMode"='serialized' AND EXISTS (SELECT 1 FROM rental_asset_transfers t
        WHERE t."tenantId"=m."tenantId" AND t."workspaceId"=m."workspaceId" AND t.body->>'itemGroupId'=q.item
          AND t.body->>'fromLocationId'=q."locationId" AND t.status IN ('in_transit','received'))
        THEN (SELECT count(*) FROM rental_assets a WHERE a."tenantId"=m."tenantId" AND a."workspaceId"=m."workspaceId"
          AND a."locationId"=q."locationId" AND a."itemGroupId"=q.item
          AND NOT EXISTS (SELECT 1 FROM rental_asset_transfers t WHERE t."tenantId"=a."tenantId" AND t."workspaceId"=a."workspaceId"
            AND t."activeAssetId"=a.id AND t."assetId"=a.id AND t.status='in_transit' AND t.body->>'fromLocationId'=a."locationId"))
      END < q.quantity
  )`;
}

export async function scanWaitlist(access: WaitAuthority, tenantId: string, workspaceId: string) {
  if (!hasRentalBusinessTenantFence()) throw new ForbiddenException("缺少当前作业准入");
  try {
    await access.db.$transaction(async tx => {
      await lockRentalBusinessTenant(tx, tenantId);
      await access.entitlement(tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.waitlist);
      await reconcileWaitOrders(tx, { tenantId, workspaceId });
      const expired = await tx.$queryRaw<WaitRow[]>(sql`SELECT i.* FROM rental_waitlist_intents i WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND status IN ('paused','active') AND "expiresAt"<=(clock_timestamp() AT TIME ZONE 'UTC')
        AND NOT ${waitOrderBound} ORDER BY "expiresAt",id LIMIT 50 FOR UPDATE OF i SKIP LOCKED`);
      for (const row of expired) await expireWait(tx, row);
      // 营业日沿本空间的原日历。夜间没有任何写入也须唤醒上一营业日的观察，不能用服务器零点或固定 24 小时推算。
      // 缺少有效日历仍执行定时补扫，不用默认时区裁定营业时间或改变已入队短信的期限。
      const [calendar] = await tx.$queryRaw<{ zone: string | null; at: Date }[]>(sql`
        SELECT settings #>> '{calendar,timeZone}' AS zone,(statement_timestamp() AT TIME ZONE 'UTC') AS at
        FROM rental_tenant_business_settings WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}`);
      const day = calendar?.zone && isValidTimeZone(calendar.zone)
        ? new Date(businessInstantAt(businessDateKey(calendar.at.toISOString(), calendar.zone), 0, calendar.zone)) : undefined;
      // 分段轮转，有限窗口内按组件、地点和租期读取原变动，未观察到恢复仍按固定间隔复查。
      await tx.$executeRaw(sql`WITH RECURSIVE due AS MATERIALIZED (
        SELECT id,items,places,fields,"startAt","endAt","checkedAt",available,supply,"locationId" FROM rental_waitlist_intents i
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND status='active' AND NOT ${waitOrderBound}
          AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND ("checkedAt" IS NOT NULL OR available)
          AND ("sweptAt" IS NULL OR "sweptAt"<(clock_timestamp() AT TIME ZONE 'UTC')-INTERVAL '1 minute'
            ${day ? sql`OR "checkedAt"<${postgresUtc(day)}` : sql``})
        ORDER BY "sweptAt" NULLS FIRST,id LIMIT 50 FOR UPDATE SKIP LOCKED),
      ${supplyChanges({ tenantId, workspaceId })}, ${interruptedSupply({ tenantId, workspaceId })}, swept AS (
      UPDATE rental_waitlist_intents i SET "sweptAt"=(clock_timestamp() AT TIME ZONE 'UTC'),
        available=i.available AND loss.id IS NULL,
        "checkedAt"=CASE WHEN loss.id IS NOT NULL OR d.id IN (SELECT id FROM changed) OR d."checkedAt"<(clock_timestamp() AT TIME ZONE 'UTC')-INTERVAL '15 minutes'
          ${day ? sql`OR d."checkedAt"<${postgresUtc(day)}` : sql``}
          THEN NULL ELSE i."checkedAt" END FROM due d LEFT JOIN interrupted loss ON loss.id=d.id
        WHERE i.id=d.id AND i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
        RETURNING loss.id AS interrupted,i.supply)
      UPDATE rental_waitlist_opportunities p SET reason='supply_lost',"previewKey"=NULL FROM swept
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."intentId"=swept.interrupted
          AND p.supply=swept.supply AND p."dispatchedAt" IS NULL AND p.reason IS NULL`);
      await lockRentalBusinessTenant(tx, tenantId);
    }, { isolationLevel: "ReadCommitted", timeout: 15000 });
  } catch (error) {
    // 未选装空间没有待触发业务，其他准入或数据异常仍由原调度器记录。
    if (!(error instanceof ForbiddenException) || (error.getResponse() as { code?: string }).code !== "RENTAL_INDUSTRY_NOT_ENABLED") throw error;
  }
}
