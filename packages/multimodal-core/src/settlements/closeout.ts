/** 自营成本守恒分摊及财务结单版本；原账、付款分配及回退变化使旧结清失效，履约仍来自运输事实。 */
import { createHash } from "node:crypto";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { CorePrincipal } from "@rental-os/core-contracts";
import { MultimodalError } from "../contracts";
import { ProjectCloseoutScope, ProjectCloseoutRow, ProjectCloseoutView, SettlementId, TransportSettlementProof, TransportSettlementScope } from "./contracts";
import { AllocateDirectCost, BusinessReference, CloseoutAdditionalFee, CloseoutContractFees, CloseoutDetails, closeoutReferenceRows, CloseoutSchema, CloseoutViewSchema, CostAllocationSchema, CreateCloseout, ExportCloseout, SettlementExportSchema, SettlementQuery,
  type Closeout, type CloseoutFinancialBlocker, type CostAllocation } from "./contracts";
import type { SettlementContext, SettlementContextRunner } from "./context";
import { activeRefund, chargeBalance, isNoReceivableCharge, moneyCents, movementBalance, settlementConflict, splitDirectCost } from "./ledger";
import { paymentCloseoutFacts } from "./payment-orders/closeout";
import { readCloseoutCostsIn, transportCostLines } from "./closeout-costs";
import { assertClaimChargeIdentity, assertClaimMovementAuthority, matchesClaimMovement } from "./claim-finance/authority";
import { assertCostReadIn, readCostHistoryIn } from "./cost-reversals/history";
import { netAllocated, signedMoney } from "./ledger";
import type { Charge, CloseoutLineSummary } from "./contracts";
import { readSettlementScopeIn } from "./list-scope/service";

// 仅将获权作业明细交给报告和导出入口。原保存记录及办理收据始终按原版保留。
function visibleReport(context: SettlementContext, report: Closeout): Closeout {
  if (!report.details?.operations || !context.access.operationsRead && context.access.handoverPermissions?.includes("handovers:read")) return report;
  const { operations: _operations, ...details } = report.details;
  return { ...report, details };
}

// 一行超收/超付不能抵销另一行欠款。只从当前获权凭据提取票据状态。
function lineSummary(charges: readonly Charge[], balances: Closeout["balances"], details: CloseoutDetails | null) {
  const amounts = new Map(balances.map(row => [row.chargeId, row]));
  const invoices = new Map<string, CloseoutDetails["invoiceObligations"][number]>();
  const claims = new Map(details?.claimInvoices?.map(item => [item.chargeId, item]));
  const active = new Map(charges.filter(row => row.state !== "void").map(row => [row.id, row]));
  if (claims.size !== (details?.claimInvoices?.length ?? 0)) settlementConflict("结单包含重复的理赔票据依据");
  for (const item of claims.values()) {
    const charge = active.get(item.chargeId), claim = charge && assertClaimChargeIdentity(charge);
    if (!charge || charge.state !== "confirmed" || !claim || claim.claimId !== item.claimId || claim.direction !== item.direction
      || claim.claimRevision !== item.claimRevision || charge.revision !== item.chargeRevision
      || requestFingerprint(item.amounts) !== requestFingerprint(amounts.get(charge.id)?.amounts ?? null))
      settlementConflict("理赔票据核定与本合同当前费用或价税不一致");
  }
  for (const row of details?.invoiceObligations ?? []) {
    const charge = active.get(row.chargeId);
    if (!charge || charge.source.kind === "claim" || invoices.has(row.chargeId) || (charge.direction === "receivable" ? "outgoing" : "incoming") !== row.direction)
      settlementConflict("结单票据义务与原费用方向不一致或重复");
    invoices.set(row.chargeId, row);
  }
  const groups = new Map<CloseoutLineSummary["kind"], Charge[]>();
  for (const charge of active.values()) {
    const inbound = charge.direction === "receivable";
    const kind = charge.source.kind === "claim" ? (inbound ? "recovery" : "compensation") : (inbound ? "sales" : "procurement");
    const group = groups.get(kind) ?? [];
    group.push(charge); groups.set(kind, group);
  }
  return [...groups].map(([kind, rows]): CloseoutLineSummary => {
    const count = { balanced: 0, outstanding: 0, pending: 0, redRequired: 0, unknown: 0 };
    let confirmed = 0, notApplicable = 0, gross = 0n, settled = 0n, outstanding = 0n, excess = 0n;
    for (const row of rows) {
      if (row.state !== "confirmed") continue;
      const balance = amounts.get(row.id);
      if (!balance) throw new MultimodalError("state_conflict", "已确认费用缺少原余额");
      confirmed++; gross += moneyCents(balance.amounts.gross); settled += moneyCents(balance.settledGross);
      const left = BigInt(balance.outstandingGross.replace(".", ""));
      if (left > 0n) outstanding += left;
      else excess -= left;
      if (row.source.kind === "claim") {
        const review = claims.get(row.id)?.review;
        if (review?.applicability === "not_applicable") notApplicable++;
        else if (review) count.pending++;
        else count.unknown++;
        continue;
      }
      const invoice = invoices.get(row.id);
      // 原开票依据换版时仍可由已确认费用上界证明超开，不能在项目汇总中把已知红冲退成未知。
      if (invoice?.state === "red_required") count.redRequired++;
      else if (!invoice || invoice.remainingGross === null) count.unknown++;
      else if (invoice.state === "outstanding") count.outstanding++;
      else if (invoice.state === "balanced" && invoice.remainingGross === "0.00") count.balanced++;
      else if (["request_pending", "delivery_pending", "difference_pending", "dispute_pending"].includes(invoice.state)) count.pending++;
      else count.unknown++;
    }
    const amount = (value: bigint) => confirmed ? signedMoney(value) : null;
    return { kind, confirmed, draft: rows.filter(r => r.state === "draft").length, gross: amount(gross), settled: amount(settled),
      outstanding: amount(outstanding), excess: amount(excess), invoices: notApplicable ? { ...count, notApplicable } : count };
  });
}

function sameFinancialBasis(saved: Closeout | undefined, current: Pick<Closeout, "sourceFingerprint" | "financialFingerprint">) {
  if (!saved) return false;
  return saved.financialFingerprint ? saved.financialFingerprint === current.financialFingerprint : saved.sourceFingerprint === current.sourceFingerprint;
}

export class SettlementCloseoutService {
  constructor(private readonly runner: SettlementContextRunner) {}
  private async finish(context: SettlementContext, write = false) {
    await context.access.revalidate?.();
    const current = await this.runner.context(context.store, context.access, context.enterprise.id);
    await this.runner.authorize(current, write ? "settlements:close" : "settlements:read", write);
  }
  costs(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const query = SettlementQuery.parse(input); return this.runner.read(principal, enterpriseId, async context => {
      const scope = await readSettlementScopeIn(context, this.runner.sources), page = await context.store.settlements.costs(enterpriseId, query, scope);
      for (const value of page.rows) await assertCostReadIn(context, this.runner, value);
      const currentScope = await readSettlementScopeIn(context, this.runner.sources);
      if (JSON.stringify(currentScope) !== JSON.stringify(scope))
        throw new MultimodalError("revision_conflict", "成本列表的原业务范围已变化，请重新读取");
      await this.finish(context); return page;
    });
  }
  allocateCost(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const parsed = AllocateDirectCost.parse(input);
    return this.runner.change(principal, enterpriseId, "settlements:cost", "direct-cost-allocate", parsed, async context => {
      const existing = await context.store.settlements.costBySource(enterpriseId, parsed.sourceId);
      if (existing) {
        await assertCostReadIn(context, this.runner, existing);
        if (existing.sourceId !== parsed.sourceId) settlementConflict("已有成本的原来源索引与记录不一致");
        if (existing.amount !== parsed.amount || existing.category !== parsed.category || existing.taxStatus !== parsed.taxStatus || existing.basis !== parsed.basis
          || existing.replacesId !== parsed.replacesId || JSON.stringify(existing.items) !== JSON.stringify(parsed.items) || existing.remainderBusinessId !== parsed.remainderBusinessId || existing.occurredAt !== parsed.occurredAt) settlementConflict("同一自营成本已经按不同依据分摊，不能重复计成本");
        return { kind: "cost", value: existing };
      }
      if (!this.runner.sources.directCost) settlementConflict("尚未接入真实自营成本及原分摊计量依据");
      const source = await this.runner.sources.directCost!(context.store, context.access, enterpriseId, parsed.sourceId);
      if (!source || source.tenantId !== context.access.tenantId || source.enterpriseId !== enterpriseId || source.sourceId !== parsed.sourceId || source.amount !== parsed.amount
        || source.category !== parsed.category || source.occurredAt !== parsed.occurredAt || source.basis !== parsed.basis || source.taxStatus !== parsed.taxStatus
        || JSON.stringify(source.items) !== JSON.stringify(parsed.items) || source.remainderBusinessId !== parsed.remainderBusinessId)
        settlementConflict("自营成本金额、税务、原计量依据或尾差归属尚未核实");
      const previous = parsed.replacesId ? await context.store.settlements.cost(enterpriseId, parsed.replacesId) : undefined;
      if (parsed.replacesId && (!previous || previous.id === parsed.sourceId || await context.store.settlements.costReplacement(enterpriseId, previous.id))) settlementConflict("原成本不存在或已被其他核实版本替代");
      if ((source!.replacesSourceId ?? null) !== (previous?.sourceId ?? null)) settlementConflict("原成本来源未确认本次更正关系，不能按当前输入任意替代成本");
      const previousHistory = previous ? await readCostHistoryIn(context, this.runner, previous.id) : [];
      for (const item of parsed.items) {
        const business = this.runner.sources.business ? await this.runner.sources.business(context.store, context.access, enterpriseId, item.business) : undefined;
        if (!business || business.tenantId !== context.access.tenantId || business.enterpriseId !== enterpriseId || business.business.kind !== item.business.kind || business.business.id !== item.business.id)
          settlementConflict("成本分摊目标须为本企业当前获权原业务");
      }
      const { operationId: _operationId, ...fields } = parsed;
      const value = CostAllocationSchema.parse({ ...fields, ...this.runner.stamp(context), state: "confirmed", allocations: splitDirectCost(parsed) });
      await context.store.settlements.appendCost(value);
      // 更正也影响已移出当前分摊的原业务，须保留完整前版范围做末次复权。
      for (const original of previousHistory) await assertCostReadIn(context, this.runner, original);
      await assertCostReadIn(context, this.runner, value);
      const current = await this.runner.context(context.store, context.access, enterpriseId);
      await this.runner.authorize(current, "settlements:cost", true);
      if (!["active", "suspended"].includes(current.enterprise.state)) settlementConflict("企业尚未开通，不能确认实际账务");
      return { kind: "cost", value };
    });
  }
  private async current(context: SettlementContext, business: BusinessReference, history: readonly Closeout[], input?: ReturnType<typeof CreateCloseout.parse>) {
    const latest = history[0];
    const repository = context.store.settlements, enterpriseId = context.enterprise.id, reasons: string[] = [];
    const financialBlockers = new Map<string, CloseoutFinancialBlocker>();
    const block = (reason: string, source: CloseoutFinancialBlocker["source"] = null,
      area: CloseoutFinancialBlocker["area"] = source?.kind === "movements" ? "payment" : "scope") =>
      financialBlockers.set(JSON.stringify([area, reason, source]), { reason, source, area });
    const original = this.runner.sources.closeout ? await this.runner.sources.closeout(context.store, context.access, enterpriseId, business) : undefined;
    if (!original || original.tenantId !== context.access.tenantId || original.enterpriseId !== enterpriseId || original.business.kind !== business.kind || original.business.id !== business.id) settlementConflict("尚未取得原订单或独立服务的结单范围与完整性依据");
    const source = this.runner.sources.invoiceCloseout ? await this.runner.sources.invoiceCloseout(context.store, context.access, enterpriseId, business, original!) : original!;
    if (source.tenantId !== original!.tenantId || source.enterpriseId !== original!.enterpriseId || source.business.kind !== business.kind || source.business.id !== business.id
      || !original!.financialSourceComplete && source.financialSourceComplete || source.fulfillmentComplete !== original!.fulfillmentComplete
      || source.documentsComplete !== original!.documentsComplete || source.invoicesComplete !== original!.invoicesComplete
      || JSON.stringify(source.contractFees) !== JSON.stringify(original!.contractFees)
      || JSON.stringify(source.transportScopeReasons) !== JSON.stringify(original!.transportScopeReasons)
      || JSON.stringify(source.transportExecution) !== JSON.stringify(original!.transportExecution)
      || JSON.stringify(source.transportWaybills) !== JSON.stringify(original!.transportWaybills)
      || source.financialSourceVersion !== original!.financialSourceVersion || source.additionalFeeVersion !== original!.additionalFeeVersion
      || JSON.stringify(source.additionalFees) !== JSON.stringify(original!.additionalFees))
      settlementConflict("票据结单参加者不能改写原业务范围或补造完整性");
    reasons.push(...source!.reasons);
    const details = source!.details ? CloseoutDetails.parse(source!.details) : null;
    const contractFees = source!.contractFees ? CloseoutContractFees.parse(source!.contractFees) : undefined;
    const additionalFees = source!.additionalFees ? CloseoutAdditionalFee.array().nonempty().parse(source!.additionalFees) : undefined;
    if (contractFees && (contractFees.tenantId !== context.access.tenantId || contractFees.enterpriseId !== enterpriseId
      || contractFees.business.kind !== business.kind || contractFees.business.id !== business.id)) settlementConflict("合同收费行与原结单业务不一致");
    if (!details) reasons.push("原数量、单证、异常、票据义务及附件明细尚未接入，结单资料不完整");
    if (details && details.sourceVersion !== source!.sourceVersion) settlementConflict("结单明细与原来源版本不一致");
    const transport = business.kind === "transport" && original!.transportScopeReasons !== undefined;
    const scopeReasons = business.kind === "service" ? original!.serviceScopeReasons : original!.transportScopeReasons;
    if (scopeReasons) {
      // 原合同范围与各参加者的缺口分开显示。退款待核不表示已验收的合同重新缺少验收或计费范围。
      for (const reason of scopeReasons) block(reason);
    } else if (!original!.financialSourceComplete && !original!.pendingReview?.some(item => item.area === "scope")) {
      // 项目汇总只取得阻断项。按合同分开提示各岗核实范围，不能从已入账行推定全部义务齐备。
      if (business.kind === "transport") {
        block("请核实运输合同的生效范围、变更和终止责任");
        if (contractFees?.procurementRead !== "unavailable") block("请核实全部承运段的委托、改约与取消责任范围", null, "procurement");
        block("请核实已核准附加费之外的迟来费用及截止依据", null, "additional");
      } else block("原合同全部费用、变更及迟来费用的适用范围尚待核实");
    }
    if (business.kind === "service" || transport) {
      if (!contractFees || !contractFees.rows.some(row => row.direction === "receivable" && row.state === "confirmed")
        || business.kind === "service" && contractFees.procurementRead !== "not_applicable")
        block(transport ? "须按原运输合同核实有效销售收费行" : "独立服务须按原合同核实收费行与委托范围", null, "sales");
      if (transport && (!source.transportExecution || contractFees?.procurementRead !== "read"))
        block("须逐运单核清本企业实际执行、委托接受及采购变更", null, "procurement");
      if (!source.additionalFeeVersion) block("本合同附加及迟来费用的核准范围待核", null, "additional");
      if (!this.runner.sources.invoiceCloseout || !source.financialSourceVersion) block("原票据及红冲核对来源待核", null, "invoice");
    }
    const refundMovements = new Set<string>();
    for (const pending of original!.pendingReview ?? []) {
      block(pending.reason, pending.source, pending.area);
      if (pending.area === "refund" && pending.source?.kind === "movements") refundMovements.add(pending.source.id);
    }
    if (contractFees) {
      if (!contractFees.salesRead) block("未能核实原客户接受的报价版本", null, "sales");
      if (contractFees.procurementRead === "unavailable") block("尚未取得本合同的全部委托、接受及取消记录", null, "procurement");
      for (const fee of contractFees.rows) {
        if (["confirmed", "reference_only", "no_receivable", "commission_cancelled", "draft"].includes(fee.state)) continue;
        block(`${fee.name}：${fee.note}`, fee.charge ? { kind: "charges", id: fee.charge.id } : null,
          fee.direction === "payable" ? "procurement" : "sales");
      }
    }
    if (source!.fulfillmentComplete !== true) reasons.push(source!.fulfillmentComplete === null ? "履约状态待核" : "履约尚未完成");
    const pendingDocuments = details?.documents.filter(row => row.kind === "delivery"
      ? ["offered", "proxy_pending_verify", "proxy_disputed"].includes(row.state)
      : row.kind === "service_delivery" && ["submitted", "disputed"].includes(row.state)) ?? [];
    const documentGaps = details?.documentLines?.filter(row => row.state !== "covered" && row.state !== "operator") ?? [];
    const pendingSignatures = details?.documents.some(row => row.kind === "transport_document" && !["recorded", "invalidated"].includes(row.state));
    const receiptGaps = details?.documents.filter(row => row.kind === "delivery" && row.state === "confirmed" && row.receipt?.status !== "matched") ?? [];
    const workPending = details?.operations?.items.some(row => row.status === "pending" || row.status === "review");
    // 只沿同一成交目录继承。补件与原报告一并保存，不能从文件名猜测用途。
    const basis = original!.materials, selection = input?.materialSelection;
    const files = new Map((latest?.materials && latest.materials.key === basis?.key ? latest.materials.files : []).map(file => [file.position, file]));
    if (selection) {
      if (!details || !basis || selection.key !== basis.key || selection.expectedVersion !== (latest?.version ?? 0) || !input?.sourceFingerprint)
        throw new MultimodalError("revision_conflict", "成交目录或原报告已变化，请重新核对材料");
      const positions = new Set<number>();
      for (const { position, attachmentId } of selection.files) {
        const selected = input.attachments?.find(row => row.attachmentId === attachmentId);
        if (!basis.directory.originals[position] || positions.has(position) || !selected)
          throw new MultimodalError("state_conflict", "请逐项关联本次选入的原文件，每项只选一份");
        positions.add(position);
        const proof = await this.runner.sources.attachment?.(context.store, context.access, enterpriseId, attachmentId, { business, write: false });
        if (!proof?.version || !proof.sha256 || proof.tenantId !== context.access.tenantId || proof.enterpriseId !== enterpriseId
          || proof.attachmentId !== attachmentId || proof.fileName !== selected.fileName)
          throw new MultimodalError("denied", "请重新选取当前合同有权读取的原版文件");
        files.set(position, { position, attachmentId, fileName: proof.fileName, version: proof.version, sha256: proof.sha256 });
      }
    }
    const materials = basis && { ...basis, files: [...files.values()].sort((a, b) => a.position - b.position) };
    const missing = materials?.directory.originals.filter((_, index) => !files.has(index)) ?? [];
    if (missing.length) reasons.push(`成交目录缺 ${missing.length} 项原件，请按签发方和适用范围补齐`);
    // 归档绑定成交目录、原件以及履约事实。收款、普通开票和历史报告的展示字段不参与。
    const archiveBlockers: string[] = [];
    const orderBasis = original!.archiveOrder;
    if (!materials) archiveBlockers.push("缺少生效合同的成交材料目录");
    if (!orderBasis) archiveBlockers.push("合同生效版本或约定还箱依据待核");
    if (!original!.archiveSourceReady) archiveBlockers.push(transport ? "请核对交接作业读权、原签发批次和分段单证" : "请核对服务验收回执");
    if (source.fulfillmentComplete !== true || !details?.quantities.length || details.quantities.some(row => row.remaining === null || /[1-9]/.test(row.remaining)))
      archiveBlockers.push("履约或实物余量尚未核清");
    if (details?.exceptions.some(row => ["open", "disputed"].includes(row.state))) archiveBlockers.push("仍有未决异常或验收争议");
    if (details?.documentLines?.some(row => row.state === "operator")) archiveBlockers.push("受托方原单证尚未取得核验依据");
    if (missing.length) archiveBlockers.push("请先补齐目录原件并保存阶段报告");
    if (pendingDocuments.length || documentGaps.length || pendingSignatures || receiptGaps.length || workPending || source.documentsComplete === false)
      archiveBlockers.push("回单、原签发、交接或作业资料未核清");
    // 阶段报告的经办人可能看不到交接明细，不能因此抹去已确认的归档。
    const now = this.runner.clock(), prior = history.find(row => row.archive?.reportVersion === row.version)?.archive;
    // 已过期原件不能经一次阶段保存后改填为无期限。
    const expired = new Set<string>();
    for (const saved of history) {
      if (!saved.archive || saved.archive.reportVersion !== saved.version) continue;
      for (const file of saved.materials?.files ?? []) {
        const end = saved.archive.originals[file.position]?.validUntil;
        if (end && Date.parse(end) <= now.getTime()) expired.add(file.sha256);
      }
    }
    if (materials?.files.some(file => expired.has(file.sha256))) archiveBlockers.push("原件已过期，请补换新原件并保存阶段报告");
    if (orderBasis?.serviceDocuments.length && !materials?.files.length) archiveBlockers.push("服务约定材料尚未关联原件，须先核对成交目录");
    const archiveBasis = !archiveBlockers.length && materials && details ? requestFingerprint({
      orderBasis, materials, ...closeoutReferenceRows(details), operations: details.operations ?? null,
      lines: details.documentLines ?? [], exceptions: details.exceptions.map(({ id, state }) => ({ id, state }))
    }) : undefined;
    const valid = (row: NonNullable<Closeout["archive"]>["originals"][number]) =>
      Date.parse(row.issuedAt) <= now.getTime() && (row.validUntil === null || Date.parse(row.validUntil) > now.getTime());
    let archive = prior && prior.basis === archiveBasis && prior.originals.every(valid) ? prior : undefined;
    const confirmation = input?.confirmArchive;
    if (confirmation && input) {
      if (input.confirmFinancialSettlement || input.confirmPrepaid || selection || input.attachments?.length)
        return settlementConflict("请先保存补件，再单独确认本合同归档");
      if (!archiveBasis || !materials) return settlementConflict(archiveBlockers.join("；") || "归档依据待核");
      if (archive || !input.sourceFingerprint || confirmation.expectedVersion !== (latest?.version ?? 0) || confirmation.basis !== archiveBasis)
        throw new MultimodalError("revision_conflict", "报告或归档依据已变化，请读取原报告后核对");
      if (confirmation.originals.length !== materials.directory.originals.length || !confirmation.originals.every(valid))
        return settlementConflict("请逐项核定原件编号、签发时间及有效期，过期原件须先补换");
      if (confirmation.serviceFiles.length !== (orderBasis?.serviceDocuments.length ?? 0)
        || confirmation.serviceFiles.some(id => !materials.files.some(file => file.attachmentId === id)))
        return settlementConflict("请为每项服务约定材料指定本合同目录中的原件");
      archive = { basis: archiveBasis, originals: confirmation.originals, serviceFiles: confirmation.serviceFiles, reportVersion: confirmation.expectedVersion + 1,
        confirmedAt: now.toISOString(), confirmedBy: context.access.userId, evidence: input.evidence };
    }
    if (prior && !archive) reasons.push("原归档依据已变化或失效，须重新核对原件及履约资料");
    const documentsComplete = archive ? true : missing.length || pendingDocuments.length || documentGaps.length || pendingSignatures || receiptGaps.length || workPending
      || materials?.files.some(file => expired.has(file.sha256))
      ? false : source!.documentsComplete;
    if (workPending) reasons.push("请沿合同作业材料逐项核清交接、场站及检验依据");
    if (receiptGaps.length) reasons.push(`有 ${receiptGaps.length} 份已签回单仍须核对原签收收据、授权、放货或纸签材料`);
    if (documentGaps.length) reasons.push(`有 ${documentGaps.length} 项单证需核对原件、有效期或分配量`);
    if (transport && (!details?.quantities.length || details.quantities.some(line => line.remaining === null || /[1-9]/.test(line.remaining))
      || details.exceptions.some(row => row.state === "open") || pendingDocuments.length))
      block("请核清实物余量、签收回执和未决异常对本合同的财务影响");
    if (documentsComplete !== true) reasons.push(pendingDocuments.length ? `有 ${pendingDocuments.length} 份回单待签收、验收或补证`
      : documentsComplete === null ? materials ? "请核对原件效力及履约单证" : "必需单证范围待核" : "履约单证待齐");
    // 明确未完成的票据不能被外层的汇总覆盖；票额依据不全时也不能由空余额反推完成。
    const charges = await repository.businessCharges(enterpriseId, business);
    const obligations = details?.invoiceObligations ?? [];
    const active = charges.filter(charge => charge.state !== "void");
    // 同一超开会同时出现在票据义务和原红冲核对中。只按已核实的费用号归并，不从文案猜原账。
    const redCharges = new Set<string>(), located = new Set<string>();
    const chargesById = new Map(charges.map(charge => [charge.id, charge]));
    for (const review of source.invoiceReview ?? []) {
      const charge = chargesById.get(review.chargeId);
      if (!charge || charge.state !== "confirmed" || charge.source.kind === "claim" || charge.direction !== review.direction
        || !review.reasons.length || review.requiresRedCorrection && charge.direction !== "receivable")
        settlementConflict("结单票据待办与本合同原费用不符");
      for (const reason of review.reasons) {
        located.add(reason);
        block(reason, { kind: "charges", id: review.chargeId }, "invoice");
      }
      if (review.requiresRedCorrection) redCharges.add(review.chargeId);
    }
    if (!source.financialSourceComplete) {
      const invoiceReasons = source.reasons.filter(reason => !original!.reasons.includes(reason) && !located.has(reason));
      for (const reason of invoiceReasons) block(reason, null, "invoice");
      if (original!.financialSourceComplete && !invoiceReasons.length && !located.size) block("票据结清依据尚待核实", null, "invoice");
    }
    const claimInvoices = new Map(details?.claimInvoices?.map(item => [item.chargeId, item]));
    for (const charge of active) {
      if (charge.source.kind !== "claim" || charge.state !== "confirmed") continue;
      const name = charge.direction === "payable" ? "客户赔付" : "供应商追偿";
      if (!claimInvoices.get(charge.id)?.review)
        block(`${name} ${charge.source.id} 的票据适用性待核，请沿原费用核实独立税务依据`, { kind: "charges", id: charge.id }, "invoice");
    }
    const covered = active.length > 0 && active.length === obligations.length + claimInvoices.size && active.every(charge => charge.state === "confirmed"
      && (charge.source.kind === "claim" ? !!claimInvoices.get(charge.id)?.review
        : obligations.some(row => row.chargeId === charge.id && row.direction === (charge.direction === "receivable" ? "outgoing" : "incoming"))));
    if ((business.kind === "service" || transport) && !covered)
      block(transport ? "运输合同的实际费用与票据义务未逐行核齐" : "独立服务的实际费用与票据义务未逐行核齐", null, "invoice");
    if (transport) for (const row of obligations) {
      if (["basis_pending", "basis_partial", "dispute_pending", "difference_pending"].includes(row.state))
        block("原费用的开票依据、对账争议或实际票面差异待核", { kind: "charges", id: row.chargeId }, "invoice");
    }
    const unpaidInvoice = obligations.some(row => ["outstanding", "red_required", "request_pending", "delivery_pending", "dispute_pending", "difference_pending"].includes(row.state));
    const claimInvoicePending = details?.claimInvoices?.some(row => row.review?.applicability === "required");
    const invoicesComplete = unpaidInvoice || claimInvoicePending ? false : !covered || obligations.some(row => row.state !== "balanced" || row.remainingGross !== "0.00") ? null
      : (business.kind === "service" || transport) && source.financialSourceComplete ? true : source.invoicesComplete;
    if (invoicesComplete === null) reasons.push("全部票据义务范围待核");
    if (invoicesComplete === false) {
      if (obligations.some(row => row.state === "delivery_pending")) reasons.push("销项票已匹配，尚须核对原票交付结果");
      if (obligations.some(row => row.state !== "delivery_pending" && row.state !== "balanced")) reasons.push("尚有待开、待收、待红冲或存在差异的票据");
    }
    for (const item of obligations) if (item.state === "red_required" && !redCharges.has(item.chargeId))
      block(item.direction === "outgoing" ? "原销项已超出有效金额，须核对红冲" : "供应商来票超出有效金额，须核对红冲", { kind: "charges", id: item.chargeId }, "invoice");
    // 尚无费用编号时按核准依据逐笔列待办。同名同额的不同协议行不能合并。
    const additionalDrafts = new Set<string>();
    for (const fee of additionalFees ?? []) if (fee.charge?.state !== "confirmed") {
      if (fee.charge?.state === "draft") additionalDrafts.add(fee.charge.id);
      block(`附加费 ${fee.name} 已核准，原费用尚未确认入账`, fee.charge ? { kind: "charges", id: fee.charge.id }
        : { kind: "additional", id: fee.basisId, approvalId: fee.approvalId, version: fee.version }, "additional");
    }
    const movements = await repository.businessMovements(enterpriseId, business), costs = await readCloseoutCostsIn(context, this.runner, business);
    let transportScope: TransportSettlementScope | undefined;
    if (transport && source.transportExecution && contractFees?.procurementRead === "read") {
      transportScope = TransportSettlementScope.parse({ ...source.transportExecution, orderRevision: contractFees.orderRevision,
        ...transportCostLines(business, costs.values), additionalCount: additionalFees?.length ?? 0 });
      if (source.transportExecution.selfWaybills && (!transportScope.directCost || transportScope.directCost === "0.00"))
        block("本合同自营段已有执行，未见有效直接成本分摊，须核漏记成本或无成本依据", null, "cost");
    }
    if (new Set(charges.map(charge => charge.id)).size !== charges.length || new Set(movements.map(movement => movement.id)).size !== movements.length)
      settlementConflict("结单的原费用或收付款记录存在重复");
    const balances = [], movementBalances = [], movementUses = [], financialFacts: unknown[] = [costs.values];
    if (costs.estimated) reasons.push("自营成本仍含税务暂估，利润尚非最终值");
    for (const charge of charges) {
      if (charge.tenantId !== context.access.tenantId || charge.enterpriseId !== enterpriseId
        || charge.business.kind !== business.kind || charge.business.id !== business.id) settlementConflict("结单费用不属于当前企业及原业务");
      const target = { kind: "charges" as const, id: charge.id };
      const adjustments = await repository.adjustments(enterpriseId, charge.id), revenues = await repository.revenues(enterpriseId, charge.id), allocations = await repository.allocations(enterpriseId, { chargeId: charge.id });
      const refunds = (await Promise.all([...new Set(allocations.map(value => value.movementId))]
        .map(movementId => repository.movementRefunds(enterpriseId, movementId)))).flat();
      const balance = chargeBalance(charge, adjustments, revenues, allocations, refunds), statements = await repository.statementsForCharge(enterpriseId, charge.id);
      balances.push(balance); financialFacts.push(charge, adjustments, revenues, allocations, statements);
      const allocationIds = new Set(allocations.map(value => value.id)), refundReservations = refunds.filter(value =>
        activeRefund(value) && value.allocations.some(line => allocationIds.has(line.allocationId)));
      // 仅受在途退款影响的当前报告增加该依据；无占额时保持原指纹，历史保存版不重算。
      if (refundReservations.length) financialFacts.push({ chargeId: charge.id, refundReservations });
      if (charge.state === "draft" && !additionalDrafts.has(charge.id))
        block(`费用${charge.id}尚未确认`, target, charge.source.kind === "claim" ? "claim" : charge.direction === "payable" ? "procurement" : "sales");
      if (charge.noReceivable && (!isNoReceivableCharge(charge) || adjustments.length || revenues.length || allocations.length || statements.length
        || !contractFees?.rows.some(row => row.state === "no_receivable" && row.charge?.id === charge.id && row.charge.revision === charge.revision)))
        block(`费用${charge.id}的无应收核定缺少当前合同及原操作复核，或仍有账务记录待处理`, target);
      if (charge.state === "confirmed") {
        if (balance.outstandingGross !== "0.00") block(`费用${charge.id}待收付或应退余额${balance.outstandingGross}`, target, "payment");
        const valid = statements.filter(value => value.state === "confirmed").flatMap(value => value.lines).filter(value => value.chargeId === charge.id)
          .reduce((sum, value) => sum + moneyCents(value.amount), 0n);
        if (valid !== moneyCents(balance.amounts.gross) || statements.some(value => value.state === "pending" || value.state === "disputed")) block(`费用${charge.id}双边对账尚未一致`, target, "statement");
        if (charge.source.kind !== "claim" && charge.direction === "payable" && charge.deductibleTax === null)
          reasons.push(`费用${charge.id}成本税务依据待齐`);
      }
    }
    for (const movement of movements) {
      const target = { kind: "movements" as const, id: movement.id };
      const allocations = await repository.allocations(enterpriseId, { movementId: movement.id }), refunds = await repository.movementRefunds(enterpriseId, movement.id);
      const sourceBound = movement.business?.kind === business.kind && movement.business.id === business.id;
      const relevantAllocations = allocations.filter(value => chargesById.has(value.chargeId));
      if (movement.tenantId !== context.access.tenantId || movement.enterpriseId !== enterpriseId || !sourceBound && !relevantAllocations.length
        || relevantAllocations.some(value => {
          const charge = chargesById.get(value.chargeId)!;
          return charge.counterpartyId !== movement.counterpartyId || charge.direction !== (movement.kind === "receipt" ? "receivable" : "payable");
        })) settlementConflict("结单款项缺少本企业、本合同的原收付及核销关系");
      const balance = movementBalance(movement, allocations, refunds); movementBalances.push(balance);
      if (movement.state === "pending" || movement.state === "unknown") block(`收付款${movement.id}结果待核`, target);
      // 理赔追偿与赔付只沿原债务核实，不能以客户预收身份读取。未处置余额仍按原款项阻断。
      if (movement.claim) {
        await assertClaimMovementAuthority(context, this.runner.sources, movement);
        if (!sourceBound) settlementConflict("原理赔款项不得跨合同核销");
      }
      if (relevantAllocations.some(value => !matchesClaimMovement(chargesById.get(value.chargeId)!, movement)))
        settlementConflict("理赔款项与原债务费用或确认版本不一致");
      const purpose = movement.business && !movement.claim ? await this.runner.sources.prepaid?.closeoutMovement(context, movement.id, business) : null;
      if (purpose && (purpose.movementId !== movement.id || purpose.business.kind !== business.kind || purpose.business.id !== business.id
        || purpose.bankAvailableAmount !== balance.availableAmount)) settlementConflict("结单资金用途与原银行余额或本合同不符");
      const disposition = purpose?.contractDispositionFingerprint;
      const crossContract = !movement.business ? [] : sourceBound ? allocations.filter(value => !chargesById.has(value.chargeId)) : relevantAllocations;
      const coveredUses = new Set(purpose?.carryoverAllocationIds);
      if (crossContract.some(value => !disposition || !coveredUses.has(value.originalId ?? value.id)))
        block(`收付款${movement.id}的跨合同核销缺少原结转依据`, target);
      // 整笔银行余额仍供核对。只有本合同原收付或已核实的用途可以给本合同留下余款。
      const undisposed = purpose?.undisposedAmount ?? (sourceBound ? balance.availableAmount : "0.00");
      // 合付只能归集本合同的正反核销；其他合同或无指定用途的余额不转入本合同。
      const allocated = netAllocated(relevantAllocations);
      if (allocated > moneyCents(balance.allocatedAmount)) settlementConflict("本合同净核销超过原凭证已核销金额");
      movementUses.push({ movementId: movement.id, state: movement.state, sourceBound,
        kind: movement.claim ? movement.kind === "receipt" ? "recovery" : "compensation" : movement.kind,
        allocated: movement.state === "confirmed" ? signedMoney(allocated) : null,
        undisposed: movement.state === "confirmed" && sourceBound ? undisposed : null });
      if (undisposed !== "0.00") block(`${movement.claim ? "理赔款" : "收付款"}${movement.id}仍有未处置余额${undisposed}`, target, movement.claim ? "claim" : "payment");
      const relevantIds = new Set(relevantAllocations.map(value => value.id));
      const relevantRefunds = refunds.filter(refund => sourceBound && moneyCents(refund.unallocatedAmount) > 0n
        || refund.allocations.some(line => relevantIds.has(line.allocationId)));
      // 有逐笔退款待办时不重复按整笔款项计数。没有接入明细或明细超出上限时仍拦截原账。
      if (!refundMovements.has(movement.id) && relevantRefunds.some(value => activeRefund(value) || value.state === "draft"))
        block(`收付款${movement.id}存在本合同未处理退款`, target, "refund");
      if (!sourceBound || disposition) financialFacts.push({ movement, allocations: relevantAllocations, refunds: relevantRefunds, undisposed, disposition });
      else {
        // 没有跨合同用途的原款项保持原指纹与历史核对口径。
        financialFacts.push(movement, allocations, refunds);
        if (purpose) financialFacts.push(purpose);
      }
    }
    const payment = await paymentCloseoutFacts(context, business, charges, movements);
    for (const item of payment.financialBlockers) block(item.reason, item.source, "payment");
    if (payment.facts.length) financialFacts.push(payment.facts);
    if (!source.financialSourceComplete && !financialBlockers.size) block("本合同财务义务的完整依据尚待核实");
    // 同一附加费核准和入账版本已进入原 sourceVersion；增加可读明细不应重新打开未变化的旧报告。
    const { archiveOrder: _archiveOrder, archiveSourceReady: _archiveReady,
      additionalFees: _additionalFees, additionalFeeVersion: _checkedAdditional, financialSourceVersion,
      transportScopeReasons: _transportReasons, transportWaybills: _waybills, transportExecution: _execution,
      pendingReview: _pendingReview, invoiceReview: _invoiceReview, serviceScopeReasons: _serviceScope, ...fingerprintSource } = source;
    if (fingerprintSource.details) fingerprintSource.details = { ...fingerprintSource.details, ...closeoutReferenceRows(fingerprintSource.details) };
    const fingerprint = createHash("sha256").update(JSON.stringify({ source: fingerprintSource, financialFacts })).digest("hex");
    // 保存时仍核对整份报告。比较已确认版本时，普通蓝票进度不撤销财务确认，当前超开和差异仍逐项拦截。
    const financialFingerprint = (business.kind === "service" || transportScope) && financialSourceVersion && source.additionalFeeVersion && contractFees && covered
      ? requestFingerprint({ enterpriseId, business, financialSourceVersion, financialFacts }) : undefined;
    const blockers = [...financialBlockers.values()];
    return { business, fulfillmentComplete: source!.fulfillmentComplete, documentsComplete, invoicesComplete,
      archiveReview: { ...(archiveBasis ? { basis: archiveBasis } : {}), blockers: archiveBlockers,
        serviceDocuments: orderBasis?.serviceDocuments ?? [] }, ...(archive ? { archive } : {}),
      lineSummary: lineSummary(charges, balances, details), movementUses,
      ...(transportScope ? { transportScope } : {}),
      details, ...(materials ? { materials } : {}), ...(contractFees ? { contractFees } : {}), ...(additionalFees ? { additionalFees } : {}),
      ...(financialFingerprint ? { financialFingerprint } : {}),
      reasons: [...new Set([...reasons, ...blockers.map(item => item.reason)])], balances, movements: movementBalances, sourceFingerprint: fingerprint, financialBlockers: blockers };
  }
  get(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const business = BusinessReference.parse(input);
    return this.runner.read(principal, enterpriseId, async context => {
      const view = await this.viewIn(context, business);
      await this.finish(context);
      return view;
    }, "closeout");
  }
  /** 逐合同沿原报告重算，不复制财务状态；项目协调授权不能代替本企业结单读权。 */
  project(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const projectId = SettlementId.parse(input);
    return this.runner.read(principal, enterpriseId, async context => {
      const scopeIn = this.runner.sources.projectCloseoutScopeIn;
      if (!scopeIn) return settlementConflict("尚未接入项目合同来源");
      const scope = ProjectCloseoutScope.parse(await scopeIn(context, projectId));
      if (scope.tenantId !== context.access.tenantId || scope.enterpriseId !== enterpriseId || scope.projectId !== projectId
        || new Set(scope.contracts.map(item => item.orderId)).size !== scope.contracts.length)
        throw new MultimodalError("denied", "项目结单范围与本企业合同不符");
      const contracts = [];
      for (const item of scope.contracts) {
        const view = await this.viewIn(context, { kind: "transport", id: item.orderId }, true);
        const { fulfillmentComplete, documentsComplete, invoicesComplete, financialState, contractFees } = view.current;
        const latest = view.history[0];
        if (contractFees && contractFees.orderRevision !== item.orderRevision)
          throw new MultimodalError("revision_conflict", "项目合同修订已变化，请重新核对");
        const work = view.current.details?.operations?.items;
        const materials = view.current.materials;
        const pending = work?.filter(row => row.status === "pending" || row.status === "review").map(({ role, topic, next }) => ({ role, topic, next }));
        contracts.push(ProjectCloseoutRow.parse({ ...item, report: { fulfillmentComplete, documentsComplete, invoicesComplete, financialState },
          ...(materials ? { materialReview: { total: materials.directory.originals.length, archivedVersion: view.current.archive?.reportVersion,
            missing: materials.directory.originals.length - materials.files.length } } : {}),
          ...(work?.length ? { operationalReview: { total: work.length, pending } } : {}),
          latest: latest ? { id: latest.id, version: latest.version } : null, originalReportChanged: view.originalReportChanged,
          financialReview: view.financialReview, lineSummary: view.lineSummary }));
      }
      await this.finish(context);
      const current = ProjectCloseoutScope.parse(await scopeIn(context, projectId));
      if (JSON.stringify(scope) !== JSON.stringify(current)) throw new MultimodalError("revision_conflict", "项目合同范围已变化，请重新核对");
      return ProjectCloseoutView.parse({ ...scope, contracts });
    }, "closeout");
  }
  private async viewIn(context: SettlementContext, business: BusinessReference, summaryOnly = false) {
      const history = await this.runner.closeoutHistory(context, business), latest = history[0], current = await this.current(context, business, history);
      const originalReportChanged = Boolean(latest && (latest.sourceFingerprint !== current.sourceFingerprint
        || latest.archive && !current.archive));
      // 保存阶段报告不能撤销正式结清，也不能替代发生变化后的重新确认。
      const confirmed = history.find(value => value.financialState === "settled");
      const financialState = sameFinancialBasis(confirmed, current) && !current.financialBlockers.length ? "settled" : "open";
      const reopened = Boolean(confirmed && financialState === "open");
      const { financialBlockers: _blockers, lineSummary: summary, movementUses, ...facts } = current;
      const report = CloseoutSchema.parse({ ...this.runner.stamp(context), ...facts, id: latest?.id ?? business.id, revision: latest?.revision ?? 1,
        version: latest?.version ?? 1, financialState,
        ...(financialState === "settled" && confirmed?.transportProof ? { transportProof: confirmed.transportProof } : {}),
        evidence: reopened ? "原财务结清依据已变化，须重新核对；原报告仍保留" : originalReportChanged ? "原报告依据已变化，须核对当前业务账"
          : "按当前原业务账读取，保存报告须另行确认" });
      const visible = (summaryOnly ? history.filter(value => value === latest || value === confirmed) : history)
        .map(saved => visibleReport(context, saved));
      for (const value of [report, ...visible]) await this.runner.assertCloseout(context, value);
      const prepaidReview = summaryOnly ? undefined : await this.runner.sources.prepaidReviewIn?.(context, current, history);
      return CloseoutViewSchema.parse({ current: report, history: visible, originalReportChanged, lineSummary: summary, movementUses,
        ...(prepaidReview ? { prepaidReview } : {}), financialReview: {
        state: reopened ? "reopened" : confirmed ? "settled" : "unconfirmed",
        lastConfirmed: confirmed ? { reportId: confirmed.id, version: confirmed.version } : null, blockers: current.financialBlockers
      } });
  }
  create(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const parsed = CreateCloseout.parse(input);
    return this.runner.change(principal, enterpriseId, "settlements:close", "closeout-create", parsed, async context => {
      const history = await this.runner.closeoutHistory(context, parsed.business);
      const latest = history[0];
      const current = await this.current(context, parsed.business, history, parsed);
      if (parsed.confirmFinancialSettlement && !parsed.sourceFingerprint)
        throw new MultimodalError("revision_conflict", "确认财务结清须先读取并核对当前报告依据");
      if (parsed.sourceFingerprint !== undefined && parsed.sourceFingerprint !== current.sourceFingerprint)
        throw new MultimodalError("revision_conflict", "结单原账或履约票据依据已变化，请保留输入并重新核对当前报告");
      let prepaidFinalization: Closeout["prepaidFinalization"];
      if (parsed.confirmPrepaid) {
        const { reference, cutoffEvidence, expectedVersion, sourceVersion } = parsed.confirmPrepaid;
        if (parsed.confirmFinancialSettlement) return settlementConflict("请分别办理实测费用核定与整单财务结清");
        if (!parsed.sourceFingerprint || expectedVersion !== (latest?.version ?? 0))
          throw new MultimodalError("revision_conflict", "原结单版本已变化，请重新核对后再核定对客费用");
        const review = await this.runner.sources.prepaidReviewIn?.(context, current, history);
        if (!review?.scope) return settlementConflict(review?.reason ?? "尚未取得本合同最终实测结算依据");
        if (review.confirmedVersion !== null || review.scope.sourceVersion !== sourceVersion)
          throw new MultimodalError("revision_conflict", "本合同对客费用已核定或来源已换版，请查看原报告");
        prepaidFinalization = { operationId: parsed.operationId, scope: review.scope, reference, cutoffEvidence };
      }
      if (parsed.confirmFinancialSettlement && current.financialBlockers.length) settlementConflict([...new Set(current.financialBlockers.map(item => item.reason))].join("；"));
      let transportProof: Closeout["transportProof"];
      if (parsed.confirmFinancialSettlement && current.transportScope) {
        if (!parsed.transportProof || !current.financialFingerprint) return settlementConflict("运输结清须核实本合同截至本次的全部附加、迟来费用及成本依据");
        const { expectedVersion, ...proof } = parsed.transportProof;
        if (expectedVersion !== (latest?.version ?? 0)) throw new MultimodalError("revision_conflict", "报告已有新版本，请重新核对原结算范围");
        transportProof = TransportSettlementProof.parse(proof);
      } else if (parsed.transportProof) return settlementConflict("运输结清依据只用于本合同正式财务结清");
      if (parsed.confirmFinancialSettlement && sameFinancialBasis(history.find(row => row.financialState === "settled"), current))
        throw new MultimodalError("revision_conflict", "本合同当前依据已经正式结清，请读取原确认版本");
      if ((latest?.version ?? 0) >= Number.MAX_SAFE_INTEGER) settlementConflict("结单版本序号已达上限");
      const { financialBlockers: _blockers, lineSummary: _summary, movementUses: _movementUses, ...facts } = current;
      // 人工证据只补入本次报告；不补造缺失的原明细，也不改变原业务事实指纹或历史版本。
      if (parsed.attachments?.length) {
        if (!facts.details) settlementConflict("原结单明细尚未接入，不能单凭附件生成结单资料");
        const attachments = new Map(facts.details!.attachments.map(item => [item.attachmentId, item]));
        for (const attachment of parsed.attachments) {
          const previous = attachments.get(attachment.attachmentId);
          if (previous && previous.fileName !== attachment.fileName) settlementConflict("同一结单原文件的名称不一致，请重新核对");
          attachments.set(attachment.attachmentId, attachment);
        }
        facts.details = CloseoutDetails.parse({ ...facts.details, attachments: [...attachments.values()] });
      }
      const value = CloseoutSchema.parse({ ...this.runner.stamp(context), ...facts, version: (latest?.version ?? 0) + 1,
        ...(prepaidFinalization ? { prepaidFinalization } : {}),
        ...(transportProof ? { transportProof } : {}),
        financialState: parsed.confirmFinancialSettlement ? "settled" : "open", evidence: parsed.evidence });
      await this.runner.assertCloseout(context, value, true);
      await this.finish(context, true);
      await context.store.settlements.appendCloseout(value);
      await this.finish(context, true); return { kind: "closeout", value };
    });
  }
  async export(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const parsed = ExportCloseout.parse(input), business = { kind: parsed.kind, id: parsed.id };
    const view = parsed.reportId ? undefined : await this.get(principal, enterpriseId, business);
    const value = parsed.reportId ? await this.runner.read(principal, enterpriseId, async context => {
      const original = (await this.runner.closeoutHistory(context, business)).find(item => item.id === parsed.reportId);
      const visible = original && visibleReport(context, original);
      if (visible) await this.runner.assertCloseout(context, visible);
      await this.finish(context); return visible;
    }, "closeout") : view!.current;
    if (!value) settlementConflict("原保存结单版本不存在或不可见");
    return SettlementExportSchema.parse({ fileName: `multimodal-closeout-${value!.id}.json`, mediaType: "application/json",
      content: JSON.stringify({ documentType: "业务结单报告", generatedBy: enterpriseId, savedSnapshot: Boolean(parsed.reportId), originalReportChanged: view?.originalReportChanged ?? null,
        ...(view?.financialReview ? { financialReview: view.financialReview } : {}), report: value }, null, 2) });
  }
}
