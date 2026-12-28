/** 核不可变分票关系与原逐费用价税守恒；读取旧结果不按当前配置重新计税或重做审批。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { InvoiceRequest } from "../contracts";
import { invoiceConflict, sameInvoiceAmounts, sumInvoiceAmounts, withinInvoiceAmounts } from "../ledger";
import { matchingHeader } from "../matching";
import type { InvoiceContext } from "../context";
import type { InvoiceRequestSplitRepository } from "./ports";
import { StoredInvoiceRequestSplitReceipt, InvoiceRequestSplitReceipt, type StoredInvoiceRequestSplitReceipt as StoredReceipt } from "./contracts";

const same = (left: unknown, right: unknown) => requestFingerprint(left) === requestFingerprint(right);
export function assertInvoiceSplitChildren(original: InvoiceRequest, children: readonly InvoiceRequest[]) {
  if (original.purpose !== "business" || original.colour !== "blue" || original.state !== "approved"
    || original.externalOperationId || original.documentId || original.lines.some(line => !line.basis || line.rawOriginal || line.originalAllocationId))
    invoiceConflict("只能拆分尚未外发、未关联真实票据的已审核业务蓝票申请");
  const ids = new Set(children.map(child => child.id)), originals = new Map(original.lines.map(line => [line.chargeId, line]));
  if (ids.size !== children.length || ids.has(original.id) || originals.size !== original.lines.length
    || children.length < 2 || children.length > 100 || children.reduce((count, child) => count + child.lines.length, 0) > 200)
    invoiceConflict("分票原申请、子申请或原费用引用重复或越界");
  for (const child of children) {
    if (child.tenantId !== original.tenantId || child.enterpriseId !== original.enterpriseId || child.counterpartyId !== original.counterpartyId
      || child.colour !== "blue" || child.purpose !== "business" || child.state !== "approved" || child.externalOperationId || child.documentId
      || child.revision !== 3 || !same(child.header, original.header) || !same(child.reissue ?? null, original.reissue ?? null)
      || new Set(child.lines.map(line => line.chargeId)).size !== child.lines.length
      || !sameInvoiceAmounts(child.amounts, sumInvoiceAmounts(child.lines.map(line => line.amounts))))
      invoiceConflict("分票子申请缺少原主体、已审核状态或准确价税合计");
    for (const line of child.lines) {
      const previous = originals.get(line.chargeId);
      if (!previous || line.rawOriginal || line.originalAllocationId || !same(line.basis, previous.basis))
        invoiceConflict("分票不能增加费用、改变原税务依据或关联其他红冲行");
    }
  }
  for (const [chargeId, line] of originals) {
    const selected = children.flatMap(child => child.lines).filter(value => value.chargeId === chargeId);
    if (!selected.length || !sameInvoiceAmounts(line.amounts, sumInvoiceAmounts(selected.map(value => value.amounts))))
      invoiceConflict("分票须逐原费用守恒未税额、税额和含税额，不能遗漏或重复原金额");
  }
}
export function assertStoredInvoiceRequestSplit(input: unknown): StoredReceipt {
  const receipt = StoredInvoiceRequestSplitReceipt.parse(input), { original, parent, children } = receipt;
  assertInvoiceSplitChildren(original, children);
  const mutable = new Set(["revision", "updatedBy", "updatedAt", "state", "resultEvidence"]);
  const preserved = (request: InvoiceRequest) => Object.fromEntries(Object.entries(request).filter(([key]) => !mutable.has(key)));
  if (receipt.enterprise.id !== receipt.enterpriseId || receipt.enterprise.tenantId !== receipt.tenantId
    || receipt.parentRequestId !== original.id || parent.id !== original.id || parent.revision !== original.revision + 1
    || parent.state !== "withdrawn" || parent.updatedBy !== receipt.actorId || !same(preserved(parent), preserved(original))
    || [original, parent, ...children].some(request => request.tenantId !== receipt.tenantId || request.enterpriseId !== receipt.enterpriseId)
    || children.some(child => child.createdBy !== receipt.actorId || child.updatedBy !== receipt.actorId)
    || [parent, ...children].some(request => Date.parse(request.updatedAt) > Date.parse(receipt.recordedAt)))
    invoiceConflict("分票收据、原审批、当前替代及办理人或企业范围不一致");
  return receipt;
}
export async function assertSplitLinks(repository: InvoiceRequestSplitRepository, receipt: StoredReceipt) {
  const links = await repository.links(receipt.enterpriseId, receipt.operationId);
  if (links.length !== receipt.children.length || links.some((link, index) => link.parentRequestId !== receipt.parentRequestId
    || link.childRequestId !== receipt.children[index].id || link.ordinal !== index + 1)) invoiceConflict("分票原关联缺失或与不可变收据不一致");
}

/** 退回会释放占用，但子申请号仍属于拆分时的审批。只约束新办理，不阻断旧结果核实和撤回。 */
export async function assertSplitChildScopeIn(context: InvoiceContext, value: InvoiceRequest) {
  // 子申请在同一事务完成保存、提交、批准后才建立关联，首个持久版本为第 3 版。
  if (value.revision < 3) return;
  const repository = context.store.invoiceRequestSplits;
  if (!repository || repository.tenantId !== context.access.tenantId || value.tenantId !== context.access.tenantId
    || value.enterpriseId !== context.enterprise.id) return invoiceConflict("无法核对本企业原分票范围");
  const operationId = await repository.childOperation(value.enterpriseId, value.id);
  if (!operationId) return;
  const original = await repository.operation(operationId);
  if (original.status !== "recorded" || original.receipt.operationId !== operationId || original.receipt.tenantId !== value.tenantId
    || original.receipt.enterpriseId !== value.enterpriseId) return invoiceConflict("子申请缺少原分票收据");
  const receipt = assertStoredInvoiceRequestSplit(original.receipt);
  await assertSplitLinks(repository, receipt);
  const approved = receipt.children.find(child => child.id === value.id);
  if (!approved || value.purpose !== "business" || value.colour !== "blue" || value.counterpartyId !== approved.counterpartyId
    || !matchingHeader(value.header, approved.header) || value.header.seller.taxpayerIdentity !== approved.header.seller.taxpayerIdentity
    || value.header.buyer.taxpayerIdentity !== approved.header.buyer.taxpayerIdentity || value.header.mergeBasis !== approved.header.mergeBasis
    || value.header.agencyEvidence !== approved.header.agencyEvidence || !same(value.reissue ?? null, approved.reissue ?? null))
    return invoiceConflict("分票子申请须保留原蓝票类型、销购双方、币种、渠道和重开来源，请核对原分票记录");
  const limits = new Map(approved.lines.map(line => [line.chargeId, line]));
  for (const line of value.lines) {
    const limit = limits.get(line.chargeId);
    if (!limit?.basis || !line.basis || line.rawOriginal || line.originalAllocationId || !withinInvoiceAmounts(line.amounts, limit.amounts))
      return invoiceConflict("请按本张子申请原核准的费用及逐行未税额、税额和含税额上限重新准备，不能挪用其他分票额度");
    // 允许用再次确认的可开额度重审，不允许借依据换版替换原服务或计税方式。
    const basis = line.basis, prior = limit.basis;
    if (basis.tradeId !== prior.tradeId || !same(basis.business, prior.business) || basis.serviceName !== prior.serviceName
      || basis.unit !== prior.unit || basis.quantity !== prior.quantity || !same(basis.tax, prior.tax) || basis.priceBasis !== prior.priceBasis)
      invoiceConflict("本张分票的原业务、服务、计量或计税依据已变化，请回原费用核实后另行申请");
    limits.delete(line.chargeId);
  }
}

export function publicInvoiceRequestSplit(input: StoredReceipt): InvoiceRequestSplitReceipt {
  const receipt = assertStoredInvoiceRequestSplit(input);
  return InvoiceRequestSplitReceipt.parse({ operationId: receipt.operationId, enterpriseId: receipt.enterpriseId,
    parentRequestId: receipt.parentRequestId, original: receipt.original, parent: receipt.parent,
    children: receipt.children, recordedAt: receipt.recordedAt });
}
