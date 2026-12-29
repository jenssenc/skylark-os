/** 管理端与员工 SDK 共用的只读凭证匹配。退款只由采购读口核验，不能按金额、发生月份或批次相同猜出退货关联。 */
import type { AssetExitView } from "./asset-exit";
import type { PurchaseRefund, PurchaseReturnView } from "./asset-purchase-returns";

export interface AssetExitPurchaseRefund {
  id: string; revision: number; operationId: string; recordedAt: string; refund: PurchaseRefund;
  /** 仅退款的两个标识均为空。其它实物退回可沿原关联回到另一张退出单。 */
  returnId: string | null; exitId: string | null;
}

/** undefined 表示两次读取的对象或修订不符，须重读。null 表示缺少可读的资金依据。 */
export function exitPurchaseRefunds(view: AssetExitView, claimId: string, result: PurchaseReturnView): AssetExitPurchaseRefund[] | null | undefined {
  const origin = view.origins?.find(row => row.claimId === claimId);
  const claim = result.claims[0];
  const through = Date.parse(view.observedAt);
  if (!Number.isFinite(through) || !origin?.purchase || result.timeZone !== view.timeZone || result.claims.length !== 1
    || !claim || claim.claimId !== claimId || claim.acquisitionId !== origin.acquisitionId || claim.lineId !== origin.lineId
    || claim.receiptType !== origin.receiptType || claim.receiptId !== origin.receiptId || claim.claimQuantity !== origin.claimQuantity
    || claim.itemGroupId !== view.record.source.itemGroupId || claim.locationId !== origin.locationId || claim.unit !== origin.unit
    || claim.supplierName !== origin.supplierName || claim.lineQuantity !== origin.lineQuantity
    || claim.acquisitionRevision < origin.documentRevision) return undefined;
  const { purchase } = origin;
  if (!view.historical) {
    if (claim.acquisitionRevision !== origin.documentRevision || claim.receivedQuantity !== origin.receivedQuantity
      || claim.returnedQuantity !== purchase.returnedQuantity || claim.remainingQuantity !== purchase.remainingQuantity) return undefined;
    // 同一交接余量也可能已被另一个来源占用，当前份额自身的修订不一定改变。
    const options = claim.handovers.options.filter(row => row.exitId === view.record.id);
    if (!purchase.options || options.length !== purchase.options.length || options.some((row, i) =>
      row.rootId !== purchase.options![i].rootId || row.availableQuantity !== purchase.options![i].availableQuantity)) return undefined;
  }
  const observed = (row: { recordedAt: string }) => !view.historical || Date.parse(row.recordedAt) <= through;
  const links = claim.handovers.entries.filter(observed);
  if (links.length !== purchase.entries.length || links.some((row, index) => {
    const entry = purchase.entries[index];
    return row.id !== entry.id || row.claimId !== claimId || row.revision !== entry.revision || row.quantity !== entry.quantity
      || row.handover.exitId !== entry.exitId || row.handover.rootId !== entry.rootId || row.handover.physicalId !== entry.physicalId
      || row.handover.exitRevision !== entry.exitRevision || row.handover.targetId !== entry.targetId || row.recordedAt !== entry.recordedAt;
  })) return undefined;
  if (!claim.refunds) return null;
  const returns = new Map(links.map(row => [row.id, row.handover]));
  const seen = new Set<string>();
  const rows: AssetExitPurchaseRefund[] = [];
  for (const entry of claim.refunds.entries.filter(observed)) {
    const { id, revision, operationId, recordedAt, refund, returnId } = entry;
    const handover = returnId === null ? null : returns.get(returnId);
    if (entry.claimId !== claimId || entry.receiptId !== claim.receiptId || entry.lineId !== claim.lineId
      || entry.acquisitionId !== claim.acquisitionId || entry.acquisitionRevision > origin.documentRevision
      || !(Date.parse(recordedAt) <= through && Date.parse(refund.recordedAt) <= Date.parse(recordedAt))
      || refund.currency !== claim.refunds.currency || seen.has(refund.refundId)
      || returnId !== null && (!handover || handover.kind !== refund.kind || handover.targetId !== refund.targetId)) return undefined;
    seen.add(refund.refundId);
    rows.push({ id, revision, operationId, recordedAt, refund, returnId, exitId: handover?.exitId ?? null });
  }
  return rows;
}
