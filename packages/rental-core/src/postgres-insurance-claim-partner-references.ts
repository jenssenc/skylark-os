/** 合作责任只挂接已核异常、当时协议和原冻结扣项。此处核原件关系，不裁定客户责任或生成付款。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { PartnerClaimReference, PartnerReceipt, PartnerSettlement, PartnerSettlementLine } from "./partner-assets";
import type { InspectionClaimItem } from "./inspection-claims";
import { inspectionClaimBook } from "./postgres-inspection-claims";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import type { AccountingRentalHandovers } from "./postgres-asset-accounting-handovers";
import type { AccountingWorkBasis, accountingSources } from "./postgres-asset-accounting-sources";
import { decodePartner, partnerHistories, type AgreementRow, type PartnerActor, type PartnerRecord, type partnerHistory } from "./postgres-partner-storage";
import { partnerClaimLineValid, partnerClaimResolutions, partnerDeductionKey, partnerLossKey } from "./partner-claim-reference";
import { WorkCostRecord } from "./work-order-costs";
import { sumMoney } from "./money";

export type PartnerClaimHistory = Awaited<ReturnType<typeof partnerHistory>>;
export type PartnerClaimBook = Awaited<ReturnType<typeof inspectionClaimBook>>;
type Line = PartnerSettlement["lines"][number];
type Basis = AccountingWorkBasis | Awaited<ReturnType<typeof accountingSources>>;
const mismatch = () => new ConflictException("原损失、合作条款、接收份额或冻结扣项已变化，请核对原件");

/** 案件原读口实际只消费 $queryRaw。复用同一事务及原 ACL，类型适配不扩大本读口的存储能力。 */
export function partnerClaimBook(tx: Pick<RentalCoreFactTransaction, "$queryRaw">, actor: PartnerActor, orderId: string) {
  return inspectionClaimBook(tx as Prisma.TransactionClient, { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    userId: actor.userId, manage: false }, orderId);
}

/** 改挂、清除及原号回读仍须具备所引案件和原订单的当前读权。 */
export async function partnerClaimBooks(tx: Pick<RentalCoreFactTransaction, "$queryRaw">, actor: PartnerActor,
  references: readonly PartnerClaimReference[]) {
  const books = new Map<string, PartnerClaimBook>();
  for (const reference of references) {
    let book = books.get(reference.orderId);
    if (!book) {
      book = await partnerClaimBook(tx, actor, reference.orderId);
      books.set(reference.orderId, book);
    }
    if (!book.groups.has(reference.caseId)) throw mismatch();
  }
  return books;
}

export function partnerClaimDeduction(line: PartnerSettlementLine, reference: PartnerClaimReference) {
  const rows = line.sources.filter(source => source.kind === "work_order"
    && partnerDeductionKey(source) === partnerDeductionKey(reference.deduction));
  return rows.length === 1 ? rows[0] : null;
}

/** 当时双方已确认且已验收的原条款。后续续签、召回或当前所有人不替代事故时的授权。 */
export function partnerClaimTerms(record: PartnerRecord, history: PartnerClaimHistory, receipt: PartnerReceipt, reference: PartnerClaimReference) {
  const at = Date.parse(reference.incidentAt);
  const version = history.versions.filter(row => Date.parse(row.recordedAt) <= at).at(-1);
  const terms = version?.terms;
  if (!version || !terms || version.revision !== reference.termsRevision || terms.fee?.deduction === "none" || !terms.fee
    || !(Date.parse(terms.startAt) <= at && at < Date.parse(terms.endAt))
    || !(Date.parse(receipt.receivedAt) <= at && (history.accepted.get(receipt.id) ?? Infinity) <= at)
    || history.timeline.some(row => Date.parse(row.recordedAt) <= at && (row.input.action === "terminate"
      || row.input.action === "recall" && (row.input.receiptId === null || row.input.receiptId === receipt.id))
      && Date.parse(row.input.effectiveAt) <= at)
    || terms.currency !== record.terms.currency || terms.itemGroupId !== record.itemGroupId) return null;
  return version;
}

export function partnerClaimItem(book: PartnerClaimBook, reference: PartnerClaimReference) {
  const group = book.groups.get(reference.caseId);
  const item = group?.items.find(row => row.inspectionId === reference.source.inspectionId
    && row.exceptionIndex === reference.source.exceptionIndex);
  const at = item?.incidentAt ?? group?.target.timing?.occurredAt;
  if (!group || !item || group.target.revision !== reference.caseRevision || item.revision !== reference.inspectionRevision
    || book.view.sourceVersion !== reference.sourceVersion || !at || Date.parse(at) !== Date.parse(reference.incidentAt)
    || item.incidentAt && group.target.timing && Date.parse(item.incidentAt) !== Date.parse(group.target.timing.occurredAt)
    || item.allocationId !== reference.allocationId || item.quantity === null || reference.quantity > item.quantity
    || item.review === "pending" || item.assessed === null || item.liability === null || item.liability === "undetermined"
    || item.gaps.some(code => ["incident_conflict", "allocation_unknown", "charge_unverified"].includes(code))
    || item.incidentNotBefore && Date.parse(reference.incidentAt) < Date.parse(item.incidentNotBefore)
    || Date.parse(reference.incidentAt) > Date.parse(item.discoveredAt) || reference.amount > item.assessed) return null;
  return item;
}

export function partnerClaimHolding(proof: AccountingRentalHandovers | undefined, orderId: string, item: InspectionClaimItem,
  reference: PartnerClaimReference) {
  const at = Date.parse(reference.incidentAt);
  if (!proof || proof.gaps.some(gap => Date.parse(gap.startAt) <= at && at < Date.parse(gap.endAt)
    && !["rent_confirmation_missing", "activation_missing", "status_missing"].includes(gap.reason))) return false;
  const rows = proof.entries.filter(row => row.orderId === orderId && row.allocationId === reference.allocationId
    && row.itemGroupId === item.itemGroupId && Date.parse(row.pickup.pickedUpAt) <= at
    && (!row.returned || at <= Date.parse(row.returned.occurredAt)));
  return rows.length === 1 && reference.quantity <= rows[0].quantity
    && (proof.target.kind !== "asset" || proof.target.id === item.assetId);
}

export function partnerClaimFrozenLine(record: PartnerRecord, bill: PartnerSettlement, line: Line,
  references: readonly PartnerClaimReference[]) {
  const receipt = record.receipts.find(row => row.id === line.receiptId);
  if (!receipt || record.terms.fee.deduction === "none" || line.gaps.length || line.deductions === null
    || receipt.target.kind !== line.target.kind || receipt.target.id !== line.target.id) throw mismatch();
  if (!partnerClaimLineValid(line, references) || bill.currency !== record.terms.currency) throw mismatch();
  return receipt;
}

/** 同行再次解除争议可替换本次引用，旧版仍在原事件保留。跨行、跨协议的同一损失合计不得超核损。 */
async function otherReferences(tx: RentalCoreFactTransaction, actor: PartnerActor, record: PartnerRecord, line: Line,
  references: readonly PartnerClaimReference[]) {
  const orderIds = [...new Set(references.map(row => row.orderId))];
  const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_partner_agreements a
    WHERE a."tenantId"=${actor.tenantId} AND a."workspaceId"=${actor.workspaceId} AND (a.id=${record.id} OR EXISTS (
      SELECT 1 FROM rental_partner_events e CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(e.body#>'{input,claimReferences}')='array'
          THEN e.body#>'{input,claimReferences}' ELSE '[]'::jsonb END) ref
      WHERE e."tenantId"=a."tenantId" AND e."workspaceId"=a."workspaceId" AND e."agreementId"=a.id AND e.action='resolve'
        AND ref->>'orderId' IN (SELECT jsonb_array_elements_text(${JSON.stringify(orderIds)}::jsonb))))
    ORDER BY a.id LIMIT 501`);
  if (rows.length > 500) throw mismatch();
  const records = rows.map(row => {
    const original = decodePartner(actor, row);
    actor.visible(original.terms, original.createdBy);
    return original;
  });
  const histories = await partnerHistories(tx, actor, records);
  const result: Array<{ target: Line["target"]; month: string; references: readonly PartnerClaimReference[] }> = [];
  for (const original of records) {
    const latest = new Map<string, readonly PartnerClaimReference[]>();
    for (const resolution of partnerClaimResolutions(histories.get(original.id)!.timeline))
      latest.set(resolution.lineId, resolution.references);
    for (const bill of original.settlements) for (const other of bill.lines) {
      if (bill.status === "superseded") continue;
      if (original.id === record.id && other.id === line.id) continue;
      const refs = latest.get(other.id);
      if (refs?.length) result.push({ target: other.target, month: bill.month, references: refs });
    }
  }
  return result;
}

export async function verifyPartnerClaimReferences<Tx extends RentalCoreFactTransaction>(tx: Tx,
  accounting: RentalAssetAccountingRepository<Tx>, actor: PartnerActor, record: PartnerRecord, bill: PartnerSettlement,
  line: Line, references: readonly PartnerClaimReference[], history: PartnerClaimHistory, basis: Map<string, Basis>, now: Date) {
  if (!references.length) return;
  const receipt = partnerClaimFrozenLine(record, bill, line, references);
  const facts = basis.get(JSON.stringify([line.target.kind, line.target.id]));
  if (!facts) throw mismatch();
  const books = await partnerClaimBooks(tx, actor, references);
  const start = Math.min(...references.map(row => Date.parse(row.incidentAt)));
  const end = Math.max(...references.map(row => Date.parse(row.incidentAt))) + 1;
  if (end > now.getTime()) throw mismatch();
  const proofs = await accounting.rentalHandovers(tx, actor.tenantId, line.target.kind, [line.target.id],
    { startAt: new Date(start - 1).toISOString(), endAt: new Date(end).toISOString(), asOf: now.toISOString() });
  const workIds = [...new Set(references.map(row => row.deduction.sourceId))];
  const costs = await tx.$queryRaw<Array<{ id: string; revision: number; body: unknown }>>(sql`SELECT id,revision,body
    FROM rental_work_order_costs WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
      AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(workIds)}::jsonb))`);
  const byCost = new Map(costs.map(row => {
    const cost = WorkCostRecord.safeParse(row.body).data;
    if (!cost || cost.status !== "confirmed" || cost.id !== row.id || cost.revision !== row.revision
      || cost.tenantId !== actor.tenantId || cost.workspaceId !== actor.workspaceId) throw mismatch();
    return [row.id, cost] as const;
  }));
  const beneficiaryIds = [...new Set(costs.flatMap(row => {
    const cost = byCost.get(row.id)!;
    return cost.fields.distribution?.targets.map(target => target.workOrderId) ?? [cost.id];
  }))];
  const works = await tx.$queryRaw<Array<{ id: string; orderId: string | null; inspectionId: string | null; assetId: string | null; quantity: number }>>(sql`
    SELECT id,"orderId","inspectionId","assetId",quantity FROM rental_work_orders
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
      AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(beneficiaryIds)}::jsonb))`);
  const byWork = new Map(works.map(row => [row.id, row]));
  const totals = new Map<string, number>(), allocatedCosts = new Map<string, number>();
  const expenseLimits = new Map(facts.costs.filter(row => row.kind === "work_order" && row.classification === "expense")
    .map(row => [row.id, row.amount]));
  for (const reference of references) {
    const book = books.get(reference.orderId)!, item = partnerClaimItem(book, reference);
    const cost = byCost.get(reference.deduction.sourceId);
    const beneficiary = cost?.fields.distribution?.targets.find(target => line.target.kind === "asset" && target.assetId === line.target.id);
    const work = cost && byWork.get(cost.fields.distribution ? beneficiary?.workOrderId ?? "" : cost.id);
    const original = partnerClaimDeduction(line, reference)!;
    if (!item || !partnerClaimTerms(record, history, receipt, reference) || book.view.currency !== bill.currency
      || !partnerClaimHolding(proofs.get(line.target.id), reference.orderId, item, reference)
      || !cost || String(cost.revision) !== original.revision || cost.fields.currency !== bill.currency
      || !work || work.orderId !== reference.orderId || work.inspectionId !== reference.source.inspectionId
      || work.assetId !== item.assetId || reference.quantity > work.quantity
      || !facts.entries.some(row => row.source === "work_order" && row.sourceId === original.sourceId && row.key === original.key
        && row.revision === original.revision && row.month === bill.month && row.amount === original.amount)) throw mismatch();
    totals.set(partnerLossKey(reference), sumMoney([totals.get(partnerLossKey(reference)) ?? 0, reference.amount]));
    allocatedCosts.set(cost.id, sumMoney([allocatedCosts.get(cost.id) ?? 0, reference.amount]));
  }
  const existing = await otherReferences(tx, actor, record, line, references);
  for (const row of existing) {
    for (const reference of row.references) {
      const key = partnerLossKey(reference);
      if (totals.has(key)) totals.set(key, sumMoney([totals.get(key)!, reference.amount]));
      if (row.target.kind === line.target.kind && row.target.id === line.target.id && allocatedCosts.has(reference.deduction.sourceId))
        allocatedCosts.set(reference.deduction.sourceId, sumMoney([allocatedCosts.get(reference.deduction.sourceId)!, reference.amount]));
      if (row.month === bill.month && row.target.kind === line.target.kind && row.target.id === line.target.id
        && references.some(current => current.deduction.sourceId === reference.deduction.sourceId
          && current.deduction.key === reference.deduction.key))
        throw new ConflictException("本次原扣项已在另一结算行关联损失，请沿原行核对");
    }
  }
  // 正常跨月费用各占原份额。后续改期、改版或换订单不能让旧引用与新引用叠加超过这件标的的原费用。
  for (const [costId, amount] of allocatedCosts) {
    const limit = expenseLimits.get(costId);
    if (limit === undefined) throw mismatch();
    if (amount > limit) throw new ConflictException("同一原工单的合作责任已占用费用份额，请沿原结算行更正或清除引用");
  }
  for (const reference of references) {
    if (totals.get(partnerLossKey(reference))! > partnerClaimItem(books.get(reference.orderId)!, reference)!.assessed!)
      throw new ConflictException("同一原损失的合作责任合计不能超过已核损失");
  }
  actor.current();
}
