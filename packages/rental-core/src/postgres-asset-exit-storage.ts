/** 固定修订和原件的 PostgreSQL 存取。退出单是最新投影，实物、原收款和办理履历只追加。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import { postgresUtc } from "./postgres-utc";
import type { AssetExitCashEntry, AssetExitEvent, AssetExitRecord } from "./asset-exit";
import { cashAction, ExitEventSchema, exitFundHistory, exitInvalid, ExitRecordSchema, nextExitStatus } from "./asset-exit-policy";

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
  const { fields, source, disposition, approval } = record;
  if (row.tenantId !== tenantId || row.workspaceId !== workspaceId || record.tenantId !== tenantId || record.workspaceId !== workspaceId
    || record.id !== row.id || record.status !== row.status || record.revision !== row.revision || record.createdBy !== row.createdBy
    || fields.type !== row.type || fields.quantity !== row.quantity || fields.target.kind !== row.kind || fields.target.id !== row.targetId
    || fields.target.locationId !== row.locationId || fields.targetLocationId !== row.targetLocationId || source.itemGroupId !== row.itemGroupId
    || !isDeepStrictEqual(source.target, fields.target) || source.quantity - source.exitedQuantity !== source.remainingQuantity
    || source.remainingQuantity < fields.quantity || (record.status === "disposed") !== !!disposition
    || (record.status === "approved" && !approval) || (!!disposition && !!fields.sale) !== !!record.funds
    || (approval && (approval.approvedBy === record.createdBy || approval.revision > record.revision
      || !["approved", "cancelled", "disposed"].includes(record.status) || Date.parse(approval.validUntil) <= Date.parse(approval.approvedAt)))
    || (disposition && (!approval || disposition.quantity !== fields.quantity || disposition.revision !== approval.revision + 1
      || Date.parse(disposition.handedOverAt) < Date.parse(approval.approvedAt) || Date.parse(disposition.handedOverAt) > Date.parse(disposition.recordedAt)
      || Date.parse(disposition.recordedAt) >= Date.parse(approval.validUntil)))) throw exitInvalid();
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
  const physical = target.kind === "asset" ? sql`d."assetId"=${target.id} AND d."assetHistoryId"=${disposition.sourceId}
    AND EXISTS (SELECT 1 FROM rental_asset_status_history h WHERE h."tenantId"=d."tenantId" AND h."workspaceId"=d."workspaceId"
      AND h.id=d."assetHistoryId" AND h."assetId"=d."assetId" AND h.source='disposition' AND h."sourceId"=d."exitId"
      AND h.operator=d."recordedBy" AND h."fromStatus" IN ('available','disabled') AND h."toStatus"='disabled')`
    : sql`d."lotId"=${target.id} AND d."stockLedgerEntryId"=${disposition.sourceId}
    AND EXISTS (SELECT 1 FROM rental_stock_ledger_entries l WHERE l."tenantId"=d."tenantId" AND l."workspaceId"=d."workspaceId"
      AND l.id=d."stockLedgerEntryId" AND l."batchNo"=d."lotId" AND l."sourceDocumentNo"=d."exitId" AND l."quantityDelta"=-d.quantity
      AND l."entryKind"='single' AND l.operator=d."recordedBy" AND l."idempotencyKey"=('asset-exit:' || d."exitId")
      AND l."onHandBefore"-l."onHandAfter"=d.quantity AND l."maintenanceDelta"=0 AND l."onHandAfter">=l."maintenanceQuantity"+l."reservedQuantity"
      AND l."locationId"=${target.locationId} AND l."itemGroupId"=${source.itemGroupId}
      AND l."operationType"=${fields.type === "scrap" ? "scrap" : "retire"})`;
  const matches = await tx.$queryRaw<Array<{ exitId: string }>>(sql`SELECT d."exitId" FROM rental_asset_exit_dispositions d
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."exitId"=${id} AND d.revision=${disposition.revision}
      AND d."approvalRevision"=${record.approval!.revision} AND d.quantity=${disposition.quantity}
      AND d."handedOverAt"=${postgresUtc(new Date(disposition.handedOverAt))}
      AND d."recordedAt"=${postgresUtc(new Date(disposition.recordedAt))}
      AND d."recordedBy"=${disposition.recordedBy} AND d."evidenceReference"=${disposition.evidenceReference} AND ${physical}`);
  if (matches.length !== 1 || matches[0].exitId !== id || (target.kind === "asset") !== (disposition.sourceType === "asset_history")) throw exitInvalid();
}

type CashRow = Omit<AssetExitCashEntry, "recordedAt" | "occurredAt" | "amount" | "verification"> & { recordedAt: Date; occurredAt: Date; amount: unknown };
type EventRow = Pick<AssetExitEvent, "revision" | "action" | "operationId" | "recordedBy"> & { recordedAt: Date; body: unknown };
export async function exitHistory(tx: Tx, record: AssetExitRecord) {
  const { id, tenantId, workspaceId } = record;
  const entries = await tx.$queryRaw<EventRow[]>(sql`SELECT revision, action, "operationId", "recordedBy", "recordedAt", body
    FROM rental_asset_exit_events WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "exitId"=${id} ORDER BY revision`);
  if (entries.length !== record.revision) throw exitInvalid();
  const rows = await tx.$queryRaw<CashRow[]>(sql`SELECT id, action, "originalReceiptId", amount, currency, "receiptReference",
    "evidenceReference", "occurredAt", "recordedAt", "recordedBy", revision, "operationId" FROM rental_asset_exit_cash
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "exitId"=${id} ORDER BY revision`);
  const cash: AssetExitCashEntry[] = rows.map(row => ({ ...row, verification: "manual_evidence", amount: Number(row.amount),
    recordedAt: row.recordedAt.toISOString(), occurredAt: row.occurredAt.toISOString() }));
  await verifyHandover(tx, record);
  try {
    return { cash, history: verifyHistory(record, entries, cash) };
  } catch (error) {
    // 已落库的原件不一致时禁止把错误登记成新命令的业务拒绝。
    if (error instanceof ConflictException || error instanceof RangeError) throw exitInvalid();
    throw error;
  }
}

function verifyHistory(record: AssetExitRecord, entries: EventRow[], cash: AssetExitCashEntry[]) {
  const { id, tenantId, workspaceId } = record;
  const balances = exitFundHistory(record, cash);
  const history: AssetExitEvent[] = [];
  let cashIndex = 0;
  for (const [index, row] of entries.entries()) {
    const body = decode(row.body) as { event?: unknown; after?: unknown; cash?: unknown } | null;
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
    } else if (body?.cash !== null) throw exitInvalid();
    if (index === entries.length - 1 && !isDeepStrictEqual(after, record)) throw exitInvalid();
    history.push(event);
  }
  if (cashIndex !== cash.length) throw exitInvalid();
  return history;
}

export async function persistExit(tx: Tx, record: AssetExitRecord, event: AssetExitEvent, cash: AssetExitCashEntry | null) {
  if (!ExitRecordSchema.safeParse(record).success || !ExitEventSchema.safeParse(event).success) throw exitInvalid();
  const { tenantId, workspaceId, id, source, fields, status, revision, disposition } = record;
  const { target } = fields;
  const body = JSON.stringify(record);
  const changed = revision === 1 ? await tx.$executeRaw(sql`INSERT INTO rental_asset_exits
      (id, "tenantId", "workspaceId", kind, "targetId", "itemGroupId", "locationId", "targetLocationId", type, quantity, status, revision, "createdBy", body)
      VALUES (${id}, ${tenantId}, ${workspaceId}, ${target.kind}, ${target.id}, ${source.itemGroupId}, ${target.locationId},
        ${fields.targetLocationId}, ${fields.type}, ${fields.quantity}, ${status}, 1, ${record.createdBy}, CAST(${body} AS JSONB)) ON CONFLICT DO NOTHING`)
    : await tx.$executeRaw(sql`UPDATE rental_asset_exits SET revision=${revision}, status=${status}, body=CAST(${body} AS JSONB)
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${id} AND revision=${revision - 1}`);
  if (changed !== 1) throw new ConflictException("退出单标识或修订已变化，请按原操作核对");
  const appended = await tx.$executeRaw(sql`INSERT INTO rental_asset_exit_events
    ("tenantId", "workspaceId", "exitId", revision, action, "operationId", "recordedBy", "recordedAt", body)
    VALUES (${tenantId}, ${workspaceId}, ${id}, ${revision}, ${event.action}, ${event.operationId}, ${event.recordedBy},
      ${postgresUtc(new Date(event.recordedAt))}, CAST(${JSON.stringify({ event, after: record, cash })} AS JSONB)) ON CONFLICT DO NOTHING`);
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
