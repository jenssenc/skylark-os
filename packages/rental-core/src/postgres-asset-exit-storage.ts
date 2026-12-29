/** 固定修订和原件的 PostgreSQL 存取。退出单是最新投影，实物、原收款和办理履历只追加。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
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

async function verifyHandovers(tx: Tx, records: AssetExitRecord[]) {
  const { tenantId, workspaceId } = records[0];
  const expected = new Set(records.filter(record => record.disposition).map(record => record.id));
  // 从交接行反查整页，保留左联失配和仍在申请阶段却已有实物变更的异常。
  const matches = await tx.$queryRaw<Array<{ exitId: string; valid: boolean }>>(sql`SELECT d."exitId",
      CASE x.kind WHEN 'asset' THEN ${exitPhysicalEvidence("asset")} WHEN 'lot' THEN ${exitPhysicalEvidence("lot")} ELSE FALSE END AS valid
    ${utilizationExitSource}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."exitId" IN (${join(records.map(record => record.id))})`);
  for (const row of matches) if (!row.valid || !expected.delete(row.exitId)) throw exitInvalid();
  if (expected.size) throw exitInvalid();
}

type CashRow = Omit<AssetExitCashEntry, "recordedAt" | "occurredAt" | "amount" | "verification" | "correctsReversalId"> & {
  exitId: string; recordedAt: Date; occurredAt: Date; amount: unknown; alsoExpense: boolean;
};
type StoredEvent = Pick<AssetExitEvent, "revision" | "action" | "operationId" | "recordedBy"> & { exitId: string; recordedAt: Date; body: unknown };
type EventBody = { event?: AssetExitEvent; after?: AssetExitRecord; cash?: AssetExitCashEntry | null; requestHash?: string;
  originalOccurredAt?: string; originalValidUntil?: string; originalHandedOverAt?: string };
type EventRow = StoredEvent & { body: EventBody; requestHash: string };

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
async function verifyExitReceipts(tx: Tx, records: AssetExitRecord[], entries: StoredEvent[]): Promise<EventRow[]> {
  const { tenantId, workspaceId } = records[0];
  const byId = new Map(records.map(record => [record.id, record]));
  const keys = entries.map(row => exitOperationKey(workspaceId, row.recordedBy, row.operationId));
  const rows = await tx.$queryRaw<Array<{ idempotencyKey: string; requestHash: string; response: unknown }>>(sql`
    SELECT "idempotencyKey", "requestHash", response FROM rental_order_idempotency_records
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND action=${exitNamespace}
      AND "orderId" IS NULL AND status='succeeded'
      AND "idempotencyKey" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(keys)} AS JSONB)))`);
  if (rows.length !== entries.length) throw exitInvalid();
  const receipts = new Map(rows.map(row => [row.idempotencyKey, row]));
  return entries.map((entry, index) => {
    const { exitId: id, recordedBy: actorId, revision, operationId, action } = entry;
    const fields = byId.get(id)?.fields;
    if (!fields) throw exitInvalid();
    const row = receipts.get(keys[index]);
    const body = decode(entry.body) as EventBody | null;
    const proposal = action === "propose" ? { target: fields.target, targetLocationId: fields.targetLocationId } : null;
    const receipt = { status: "committed", id, action, operationId, revision, exitStatus: body?.event?.status };
    if (!body || !row || !/^[a-f0-9]{64}$/u.test(row.requestHash) || body.requestHash !== undefined && body.requestHash !== row.requestHash
      || !isDeepStrictEqual(decode(row.response), { tenantId, workspaceId, actorId, proposal, receipt })) throw exitInvalid();
    return { ...entry, body, requestHash: row.requestHash };
  });
}

type Projection = { asOf: string; seeCash: boolean };
export async function exitHistory(tx: Tx, record: AssetExitRecord, projection?: Projection) {
  return (await exitHistories(tx, [record], projection))[0];
}

/** 清单、详情和期间使用相同的实物及回款核验。按页加载原件，避免每张退出单单独往返数据库。 */
export async function exitHistories(tx: Tx, records: AssetExitRecord[], projection?: Projection) {
  if (!records.length) return [];
  const { tenantId, workspaceId } = records[0];
  const groups = new Map<string, { events: EventRow[]; payments: CashRow[] }>();
  for (const record of records) {
    if (tenantId !== record.tenantId || workspaceId !== record.workspaceId || groups.has(record.id)) throw exitInvalid();
    groups.set(record.id, { events: [], payments: [] });
  }
  const ids = join([...groups.keys()]);
  const stored = await tx.$queryRaw<StoredEvent[]>(sql`SELECT "exitId", revision, action, "operationId", "recordedBy", "recordedAt", body
    FROM rental_asset_exit_events WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "exitId" IN (${ids})
    ORDER BY "exitId",revision`);
  const entries = await verifyExitReceipts(tx, records, stored);
  const rows = await tx.$queryRaw<CashRow[]>(sql`SELECT "exitId", id, action, "originalReceiptId", amount, currency, "receiptReference",
    "evidenceReference", "occurredAt", "recordedAt", "recordedBy", revision, "operationId",
    EXISTS (SELECT 1 FROM rental_asset_accounting_events p WHERE p."tenantId"=c."tenantId" AND p."workspaceId"=c."workspaceId"
      AND p."paymentLine"=c."receiptReference") AS "alsoExpense" FROM rental_asset_exit_cash c
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "exitId" IN (${ids}) ORDER BY "exitId",revision`);
  await verifyHandovers(tx, records);
  for (const event of entries) groups.get(event.exitId)!.events.push(event);
  for (const payment of rows) groups.get(payment.exitId)!.payments.push(payment);
  return records.map(record => {
    const { events, payments } = groups.get(record.id)!;
    return projectHistory(record, events, payments, projection);
  });
}

function projectHistory(record: AssetExitRecord, entries: EventRow[], rows: CashRow[], projection?: Projection) {
  if (entries.length !== record.revision) throw exitInvalid();
  const cash: AssetExitCashEntry[] = rows.map(({ alsoExpense, exitId, ...row }) => {
    if (alsoExpense || exitId !== record.id) throw exitInvalid();
    // 撤回与重登的关联只在原办理事件中追加。凭证行金额和发生时间仍以原款表为准。
    const correctsReversalId = entries[row.revision - 1]?.body.cash?.correctsReversalId;
    return { ...row, ...(correctsReversalId && { correctsReversalId }), verification: "manual_evidence", amount: Number(row.amount),
      recordedAt: row.recordedAt.toISOString(), occurredAt: row.occurredAt.toISOString() };
  });
  try {
    const checked = verifyHistory(record, entries, cash);
    if (!projection) return { record, cash, ...checked };
    // 当时已知口径只取登记时已经存在的连续修订。无资金权限时连末笔收款人的身份和修订一并收起。
    const through = Date.parse(projection.asOf);
    const history = checked.history.filter(event => Date.parse(event.recordedAt) <= through && (projection.seeCash || !cashAction(event.action)));
    if (!history.length) throw new NotFoundException("该时点没有可见的退出记录");
    if (history.length === record.revision) return { record, cash, ...checked };
    const snapshot = entries[history.length - 1].body.after!;
    const payments = cash.filter(item => item.revision <= snapshot.revision);
    return { record: snapshot, history, cash: payments, ...exitFundHistory(snapshot, payments) };
  } catch (error) {
    // 已落库的原件不一致时禁止把错误登记成新命令的业务拒绝。
    if (error instanceof ConflictException || error instanceof RangeError) throw exitInvalid();
    throw error;
  }
}

/** 仅以原填写的时间字符串核指纹，含时区偏移。旧审批、交接没有保存该字符串时沿用行源与原收据核验。 */
function verifyIntent(record: AssetExitRecord, event: AssetExitEvent, row: EventRow, payment?: AssetExitCashEntry) {
  const { body, requestHash } = row;
  const { tenantId, workspaceId, id, fields, approval, disposition } = record;
  const { action, recordedBy: actorId, operationId, reason, revision } = event;
  const input = { operationId, reason, expectedRevision: revision - 1, confirmed: true };
  if (action === "propose") Object.assign(input, { fields });
  if (action === "approve") {
    const validUntil = body.originalValidUntil;
    if (validUntil === undefined) return;
    if (!approval || typeof validUntil !== "string" || Date.parse(validUntil) !== Date.parse(approval.validUntil)) throw exitInvalid();
    Object.assign(input, { validUntil, evidenceReference: approval.evidenceReference });
  }
  if (action === "dispose") {
    const handedOverAt = body.originalHandedOverAt;
    if (handedOverAt === undefined) return;
    if (!approval || !disposition || typeof handedOverAt !== "string" || Date.parse(handedOverAt) !== Date.parse(disposition.handedOverAt))
      throw exitInvalid();
    Object.assign(input, { handedOverAt, quantity: disposition.quantity, approvalRevision: approval.revision,
      evidenceReference: disposition.evidenceReference });
  }
  if (payment) {
    const { amount, currency, receiptReference, evidenceReference, originalReceiptId, correctsReversalId } = payment;
    const occurredAt = body.originalOccurredAt;
    if (occurredAt === undefined && body.requestHash === undefined && !correctsReversalId) return;
    if (typeof occurredAt !== "string" || Date.parse(occurredAt) !== Date.parse(payment.occurredAt)) throw exitInvalid();
    Object.assign(input, { amount, currency, receiptReference, evidenceReference, occurredAt,
      ...(originalReceiptId && { originalReceiptId }), ...(correctsReversalId && { correctsReversalId }) });
  }
  if (requestHash !== requestFingerprint({ tenantId, workspaceId, actorId, id, action, input })) throw exitInvalid();
}

function verifyHistory(record: AssetExitRecord, entries: EventRow[], cash: AssetExitCashEntry[]) {
  const { id, tenantId, workspaceId } = record;
  const { balances, receipts } = exitFundHistory(record, cash);
  const history: AssetExitEvent[] = [];
  let cashIndex = 0;
  for (const [index, row] of entries.entries()) {
    const { body } = row;
    const parsed = ExitEventSchema.safeParse(body.event);
    const snapshot = ExitRecordSchema.safeParse(body.after);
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
    const payment = cashAction(event.action) ? cash[cashIndex++] : undefined;
    if (payment) {
      if (!isDeepStrictEqual(body.cash, payment) || payment.revision !== event.revision || payment.action !== event.action
        || payment.operationId !== event.operationId || payment.recordedBy !== event.recordedBy || payment.recordedAt !== event.recordedAt) throw exitInvalid();
    } else if (body.cash !== null || cashAction(event.action)) throw exitInvalid();
    verifyIntent(after, event, row, payment);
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
  const eventBody = { event, after: record, cash, requestHash,
    ...("occurredAt" in input && { originalOccurredAt: input.occurredAt }),
    ...("validUntil" in input && { originalValidUntil: input.validUntil }),
    ...("handedOverAt" in input && { originalHandedOverAt: input.handedOverAt }) };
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
    await verifyHandovers(tx, [record]);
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
