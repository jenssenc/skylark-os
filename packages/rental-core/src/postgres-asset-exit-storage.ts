/** 固定修订和原件的 PostgreSQL 存取。退出单是最新投影，实物、原收款和办理履历只追加。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import { postgresUtc } from "./postgres-utc";
import type { AssetExitCashEntry, AssetExitCommand, AssetExitEvent, AssetExitRecord } from "./asset-exit";
import { exitPhysicalEvidence } from "./postgres-asset-exit-facts";
import { utilizationExitSource } from "./postgres-asset-utilization-exit";
import { cashAction, ExitEventSchema, exitFundHistory, exitFunds, exitInvalid, exitNamespace, exitOperationKey,
  exitOwnershipValid, ExitRecordSchema, nextExitStatus } from "./asset-exit-policy";
import { requestFingerprint } from "./postgres-idempotency";

export interface ExitRow {
  id: string; tenantId: string; workspaceId: string; kind: string; targetId: string; itemGroupId: string;
  locationId: string; targetLocationId: string | null; type: string; quantity: number; status: string;
  revision: number; createdBy: string; body: unknown;
}
function decode(value: unknown): unknown {
  try { return typeof value === "string" ? JSON.parse(value) : value; } catch { throw exitInvalid(); }
}

export function parseExitRow(row: ExitRow, tenantId: string, workspaceId: string): AssetExitRecord {
  const parsed = ExitRecordSchema.safeParse(decode(row.body));
  if (!parsed.success) throw exitInvalid();
  const record = parsed.data;
  const { fields, source, disposition, approval, funds } = record;
  if (row.tenantId !== tenantId || row.workspaceId !== workspaceId || record.tenantId !== tenantId || record.workspaceId !== workspaceId
    || record.id !== row.id || record.status !== row.status || record.revision !== row.revision || record.createdBy !== row.createdBy
    || fields.type !== row.type || fields.quantity !== row.quantity || fields.target.kind !== row.kind || fields.target.id !== row.targetId
    || fields.target.locationId !== row.locationId || fields.targetLocationId !== row.targetLocationId || source.itemGroupId !== row.itemGroupId
    || !isDeepStrictEqual(source.target, fields.target) || source.quantity - source.exitedQuantity !== source.remainingQuantity
    || source.remainingQuantity < fields.quantity || (fields.target.kind === "asset" && source.quantity !== 1)
    || (record.status === "disposed") !== !!disposition || (record.status === "approved" && !approval) || (!!disposition && !!fields.sale) !== !!funds
    || (approval && (!exitOwnershipValid(source, fields) || approval.approvedBy === record.createdBy || approval.revision > record.revision
      || !["approved", "cancelled", "disposed"].includes(record.status) || Date.parse(approval.validUntil) <= Date.parse(approval.approvedAt)))
    || (disposition && (!approval || disposition.quantity !== fields.quantity || disposition.revision !== approval.revision + 1
      || Date.parse(disposition.handedOverAt) < Date.parse(approval.approvedAt) || Date.parse(disposition.handedOverAt) > Date.parse(disposition.recordedAt)
      || Date.parse(disposition.recordedAt) >= Date.parse(approval.validUntil)))) throw exitInvalid();
  if (funds && fields.sale) {
    try {
      if (!isDeepStrictEqual(funds, exitFunds(fields.sale, funds.received, funds.reversed, funds.refunded))) throw exitInvalid();
    } catch (error) {
      if (error instanceof ConflictException || error instanceof RangeError) throw exitInvalid();
      throw error;
    }
  }
  return record;
}

export async function loadExit(tx: Tx, tenantId: string, workspaceId: string, id: string, lock = false) {
  const rows = await tx.$queryRaw<ExitRow[]>(sql`SELECT * FROM rental_asset_exits WHERE "tenantId"=${tenantId}
    AND "workspaceId"=${workspaceId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`);
  if (!rows.length) return null;
  if (rows.length !== 1 || rows[0].id !== id) throw exitInvalid();
  return parseExitRow(rows[0], tenantId, workspaceId);
}

async function verifyHandover(tx: Tx, record: AssetExitRecord) {
  const { disposition, fields, source, tenantId, workspaceId, id } = record;
  if (!disposition) return;
  const { target } = fields;
  const matches = await tx.$queryRaw<Array<{ exitId: string }>>(sql`SELECT d."exitId" ${utilizationExitSource}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."exitId"=${id} AND d.revision=${disposition.revision}
      AND x.kind=${target.kind} AND x."targetId"=${target.id} AND x.type=${fields.type}
      AND x."itemGroupId"=${source.itemGroupId} AND x."locationId"=${target.locationId}
      AND COALESCE(d."assetHistoryId",d."stockLedgerEntryId")=${disposition.sourceId}
      AND d."approvalRevision"=${record.approval!.revision} AND d.quantity=${disposition.quantity}
      AND d."handedOverAt"=${postgresUtc(new Date(disposition.handedOverAt))}
      AND d."recordedAt"=${postgresUtc(new Date(disposition.recordedAt))}
      AND d."recordedBy"=${disposition.recordedBy} AND d."evidenceReference"=${disposition.evidenceReference}
      AND ${exitPhysicalEvidence(target.kind)}`);
  if (matches.length !== 1 || matches[0].exitId !== id || (target.kind === "asset") !== (disposition.sourceType === "asset_history")) throw exitInvalid();
}

type CashRow = Omit<AssetExitCashEntry, "recordedAt" | "occurredAt" | "amount" | "verification" | "correctsReversalId"> & {
  recordedAt: Date; occurredAt: Date; amount: unknown; alsoExpense: boolean;
};
type EventRow = Pick<AssetExitEvent, "revision" | "action" | "operationId" | "recordedBy"> & { recordedAt: Date; body: unknown };

/** 两条写入口均沿 Tenant → workspace 原锁序调用。成本付款、退回和处置款不能用同一资金凭证行抵两次。 */
export async function assertAssetPaymentReferenceAvailable(tx: Tx, tenantId: string, workspaceId: string, reference: string) {
  const found = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_asset_exit_cash
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "receiptReference"=${reference}
    UNION ALL SELECT id FROM rental_asset_accounting_events
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "paymentLine"=${reference} LIMIT 1`);
  if (found.length) throw new ConflictException("该资金凭证行已登记，请核对原支出或处置款");
}

/** 每个已提交修订都必须有同一事务写入的本人原收据。原始时区偏移在入账时转成 UTC，
 * 不能拿转换后的时刻反推请求指纹。存量事件沿原号、动作、目标、办理人和修订核对。 */
async function verifyExitReceipts(tx: Tx, record: AssetExitRecord, entries: EventRow[]) {
  const { tenantId, workspaceId, id, fields } = record;
  const keys = entries.map(row => exitOperationKey(workspaceId, row.recordedBy, row.operationId));
  const rows = await tx.$queryRaw<Array<{ idempotencyKey: string; requestHash: string; response: unknown }>>(sql`
    SELECT "idempotencyKey", "requestHash", response FROM rental_order_idempotency_records
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND action=${exitNamespace}
      AND "orderId" IS NULL AND status='succeeded'
      AND "idempotencyKey" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(keys)} AS JSONB)))`);
  if (rows.length !== entries.length) throw exitInvalid();
  const receipts = new Map(rows.map(row => [row.idempotencyKey, row]));
  for (const [index, entry] of entries.entries()) {
    const { recordedBy: actorId, revision, operationId, action } = entry;
    const row = receipts.get(keys[index]);
    const body = decode(entry.body) as { event?: AssetExitEvent; requestHash?: string } | null;
    const proposal = action === "propose" ? { target: fields.target, targetLocationId: fields.targetLocationId } : null;
    const receipt = { status: "committed", id, action, operationId, revision, exitStatus: body?.event?.status };
    if (!row || !/^[a-f0-9]{64}$/u.test(row.requestHash) || body?.requestHash !== undefined && body.requestHash !== row.requestHash
      || !isDeepStrictEqual(decode(row.response), { tenantId, workspaceId, actorId, proposal, receipt })) throw exitInvalid();
  }
}

export async function exitHistory(tx: Tx, record: AssetExitRecord, projection?: { asOf?: string; seeCash: boolean }) {
  const { id, tenantId, workspaceId } = record;
  const entries = await tx.$queryRaw<EventRow[]>(sql`SELECT revision, action, "operationId", "recordedBy", "recordedAt", body
    FROM rental_asset_exit_events WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "exitId"=${id} ORDER BY revision`);
  if (entries.length !== record.revision) throw exitInvalid();
  await verifyExitReceipts(tx, record, entries);
  const rows = await tx.$queryRaw<CashRow[]>(sql`SELECT id, action, "originalReceiptId", amount, currency, "receiptReference",
    "evidenceReference", "occurredAt", "recordedAt", "recordedBy", revision, "operationId",
    EXISTS (SELECT 1 FROM rental_asset_accounting_events p WHERE p."tenantId"=c."tenantId" AND p."workspaceId"=c."workspaceId"
      AND p."paymentLine"=c."receiptReference") AS "alsoExpense" FROM rental_asset_exit_cash c
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "exitId"=${id} ORDER BY revision`);
  const cash: AssetExitCashEntry[] = rows.map(({ alsoExpense, ...row }) => {
    if (alsoExpense) throw exitInvalid();
    // 撤回与重登的关联只在原办理事件中追加。凭证行金额和发生时间仍以原款表为准。
    const body = decode(entries[row.revision - 1]?.body) as { cash?: AssetExitCashEntry } | null;
    const correctsReversalId = body?.cash?.correctsReversalId;
    return { ...row, ...(correctsReversalId && { correctsReversalId }), verification: "manual_evidence", amount: Number(row.amount),
      recordedAt: row.recordedAt.toISOString(), occurredAt: row.occurredAt.toISOString() };
  });
  await verifyHandover(tx, record);
  try {
    const checked = verifyHistory(record, entries, cash);
    if (!projection) return { record, cash, ...checked };
    // 当时已知口径只取登记时已经存在的连续修订。无资金权限时连末笔收款人的身份和修订一并收起。
    const through = projection.asOf ? Date.parse(projection.asOf) : Infinity;
    const history = checked.history.filter(event => Date.parse(event.recordedAt) <= through && (projection.seeCash || !cashAction(event.action)));
    if (!history.length) throw new NotFoundException("该时点没有可见的退出记录");
    if (history.length === record.revision) return { record, cash, ...checked };
    const snapshot = (decode(entries[history.length - 1].body) as { after: AssetExitRecord }).after;
    const payments = cash.filter(item => item.revision <= snapshot.revision);
    return { record: snapshot, history, cash: payments, ...exitFundHistory(snapshot, payments) };
  } catch (error) {
    // 已落库的原件不一致时禁止把错误登记成新命令的业务拒绝。
    if (error instanceof ConflictException || error instanceof RangeError) throw exitInvalid();
    throw error;
  }
}

function verifyHistory(record: AssetExitRecord, entries: EventRow[], cash: AssetExitCashEntry[]) {
  const { id, tenantId, workspaceId } = record;
  const { balances, receipts } = exitFundHistory(record, cash);
  const history: AssetExitEvent[] = [];
  let cashIndex = 0;
  for (const [index, row] of entries.entries()) {
    const body = decode(row.body) as { event?: unknown; after?: unknown; cash?: unknown; requestHash?: string; originalOccurredAt?: string } | null;
    const parsed = ExitEventSchema.safeParse(body?.event);
    const snapshot = ExitRecordSchema.safeParse(body?.after);
    if (!parsed.success || !snapshot.success) throw exitInvalid();
    const event = parsed.data, after = snapshot.data;
    if (event.revision !== index + 1 || row.revision !== event.revision || row.action !== event.action || row.operationId !== event.operationId
      || row.recordedBy !== event.recordedBy || row.recordedAt.toISOString() !== event.recordedAt || after.revision !== event.revision
      || after.id !== id || after.tenantId !== tenantId || after.workspaceId !== workspaceId || after.updatedAt !== event.recordedAt
      || after.recordedBy !== event.recordedBy || after.createdAt !== record.createdAt || after.createdBy !== record.createdBy
      || !isDeepStrictEqual(after.fields, record.fields) || !isDeepStrictEqual(after.source, record.source) || after.reason !== record.reason
      || after.status !== event.status || !isDeepStrictEqual(after.funds, balances.get(event.revision) ?? null)
      || (index === 0 && (event.recordedBy !== record.createdBy || event.recordedAt !== record.createdAt
        || event.reason !== record.reason || event.timeZone !== record.source.timeZone))
      || (index > 0 && row.recordedAt < entries[index - 1].recordedAt) || (event.conflicts.length > 0 && event.action !== "check")
      || (event.action === "approve" && (record.approval?.approvedBy !== event.recordedBy || record.approval.approvedAt !== event.recordedAt))
      || (event.action === "reject" && event.recordedBy === record.createdBy)
      || (event.action === "dispose" && (record.disposition?.recordedBy !== event.recordedBy || record.disposition.recordedAt !== event.recordedAt))
      || !isDeepStrictEqual(after.approval, record.approval && record.approval.revision <= event.revision ? record.approval : null)
      || !isDeepStrictEqual(after.disposition, record.disposition && record.disposition.revision <= event.revision ? record.disposition : null)
      || (event.action === "approve") !== (event.revision === record.approval?.revision)
      || (event.action === "dispose") !== (event.revision === record.disposition?.revision)) throw exitInvalid();
    if (nextExitStatus(history.at(-1)?.status, event.action, event.conflicts.length > 0) !== event.status) throw exitInvalid();
    if (cashAction(event.action)) {
      const payment = cash[cashIndex++];
      if (!payment || !isDeepStrictEqual(body?.cash, payment) || payment.revision !== event.revision || payment.action !== event.action
        || payment.operationId !== event.operationId || payment.recordedBy !== event.recordedBy || payment.recordedAt !== event.recordedAt) throw exitInvalid();
      if (body?.originalOccurredAt !== undefined || payment.correctsReversalId) {
        const { amount, currency, receiptReference, evidenceReference, originalReceiptId, correctsReversalId, operationId } = payment;
        const occurredAt = body?.originalOccurredAt;
        if (typeof occurredAt !== "string" || Date.parse(occurredAt) !== Date.parse(payment.occurredAt)) throw exitInvalid();
        const input = { operationId, expectedRevision: payment.revision - 1, confirmed: true, reason: event.reason,
          amount, currency, occurredAt, receiptReference, evidenceReference, ...(originalReceiptId && { originalReceiptId }),
          ...(correctsReversalId && { correctsReversalId }) };
        if (body?.requestHash !== requestFingerprint({ tenantId, workspaceId, actorId: event.recordedBy, id, action: event.action, input }))
          throw exitInvalid();
      }
    } else if (body?.cash !== null) throw exitInvalid();
    if (index === entries.length - 1 && !isDeepStrictEqual(after, record)) throw exitInvalid();
    history.push(event);
  }
  if (cashIndex !== cash.length) throw exitInvalid();
  return { history, receipts, balances };
}

export async function persistExit(tx: Tx, record: AssetExitRecord, event: AssetExitEvent, cash: AssetExitCashEntry | null, input: AssetExitCommand) {
  if (!ExitRecordSchema.safeParse(record).success || !ExitEventSchema.safeParse(event).success) throw exitInvalid();
  const { tenantId, workspaceId, id, source, fields, status, revision, disposition } = record;
  const { target } = fields;
  if (cash) await assertAssetPaymentReferenceAvailable(tx, tenantId, workspaceId, cash.receiptReference);
  const body = JSON.stringify(record);
  const changed = revision === 1 ? await tx.$executeRaw(sql`INSERT INTO rental_asset_exits
      (id, "tenantId", "workspaceId", kind, "targetId", "itemGroupId", "locationId", "targetLocationId", type, quantity, status, revision, "createdBy", body)
      VALUES (${id}, ${tenantId}, ${workspaceId}, ${target.kind}, ${target.id}, ${source.itemGroupId}, ${target.locationId},
        ${fields.targetLocationId}, ${fields.type}, ${fields.quantity}, ${status}, 1, ${record.createdBy}, CAST(${body} AS JSONB)) ON CONFLICT DO NOTHING`)
    : await tx.$executeRaw(sql`UPDATE rental_asset_exits SET revision=${revision}, status=${status}, body=CAST(${body} AS JSONB)
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${id} AND revision=${revision - 1}`);
  if (changed !== 1) throw new ConflictException("退出单标识或修订已变化，请按原操作核对");
  const requestHash = requestFingerprint({ tenantId, workspaceId, actorId: event.recordedBy, id, action: event.action, input });
  const eventBody = { event, after: record, cash, requestHash, ...("occurredAt" in input && { originalOccurredAt: input.occurredAt }) };
  const appended = await tx.$executeRaw(sql`INSERT INTO rental_asset_exit_events
    ("tenantId", "workspaceId", "exitId", revision, action, "operationId", "recordedBy", "recordedAt", body)
    VALUES (${tenantId}, ${workspaceId}, ${id}, ${revision}, ${event.action}, ${event.operationId}, ${event.recordedBy},
      ${postgresUtc(new Date(event.recordedAt))}, CAST(${JSON.stringify(eventBody)} AS JSONB)) ON CONFLICT DO NOTHING`);
  if (appended !== 1) throw new ConflictException("原操作号或退出修订已登记，请核对原操作收据");
  if (event.action === "dispose" && disposition) {
    const single = target.kind === "asset";
    const added = await tx.$executeRaw(sql`INSERT INTO rental_asset_exit_dispositions
      ("tenantId", "workspaceId", "exitId", revision, "approvalRevision", "assetId", "lotId", "assetHistoryId", "stockLedgerEntryId",
        quantity, "handedOverAt", "recordedAt", "recordedBy", "evidenceReference")
      VALUES (${tenantId}, ${workspaceId}, ${id}, ${revision}, ${record.approval!.revision}, ${single ? target.id : null}, ${single ? null : target.id},
        ${single ? disposition.sourceId : null}, ${single ? null : disposition.sourceId}, ${disposition.quantity},
        ${postgresUtc(new Date(disposition.handedOverAt))}, ${postgresUtc(new Date(disposition.recordedAt))},
        ${disposition.recordedBy}, ${disposition.evidenceReference}) ON CONFLICT DO NOTHING`);
    if (added !== 1) throw new ConflictException("原实物或库存流水已完成交接，不能重复退出");
    await verifyHandover(tx, record);
  }
  if (cash) {
    const added = await tx.$executeRaw(sql`INSERT INTO rental_asset_exit_cash
      (id, "tenantId", "workspaceId", "exitId", revision, action, "originalReceiptId", amount, currency, "receiptReference",
        "evidenceReference", "occurredAt", "recordedAt", "recordedBy", "operationId")
      VALUES (${cash.id}, ${tenantId}, ${workspaceId}, ${id}, ${revision}, ${cash.action}, ${cash.originalReceiptId}, ${cash.amount},
        ${cash.currency}, ${cash.receiptReference}, ${cash.evidenceReference},
        ${postgresUtc(new Date(cash.occurredAt))}, ${postgresUtc(new Date(cash.recordedAt))},
        ${cash.recordedBy}, ${cash.operationId}) ON CONFLICT DO NOTHING`);
    if (added !== 1) throw new ConflictException("处置收款或调整凭证已登记，请核对原凭证");
  }
}
