/** 结单仅观察原退款及申请意图；新申请重开财务，旧报告和原退款结果保持不可变。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../../contracts";
import { BusinessReference, ChargeSchema, MoneyMovementSchema, RefundSchema, SettlementAllocationSchema, type Refund } from "../contracts";
import type { SettlementContext } from "../context";
import { moneyCents, movementBalance, settlementConflict } from "../ledger";
import { assertSettlementReceiptAuthority } from "../receipt-authority";
import { RefundApplication } from "../refund-applications/contracts";
import { assertRefundApplication } from "../refund-applications/postgres";
import type { CloseoutRefundCandidate, CloseoutRefundOptions, CloseoutRefundParticipant, CloseoutRefundRepositories } from "./ports";

const sameBusiness = (a: BusinessReference | null, b: BusinessReference) => a?.kind === b.kind && a.id === b.id;
const intent = (value: Refund) => requestFingerprint({ movementId: value.movementId, accountId: value.accountId, allocations: value.allocations,
  unallocatedAmount: value.unallocatedAmount, amount: value.amount, changeSourceId: value.changeSourceId, reason: value.reason });
const denied = (): never => { throw new MultimodalError("denied", "当前身份不可读取结单关联的原退款与申请"); };

export function createCloseoutRefundParticipant<Native extends object>(options: CloseoutRefundOptions<Native>): CloseoutRefundParticipant {
  const { runner } = options;
  const authorize = async (context: SettlementContext, business: BusinessReference) => {
    const principal = options.principalIn(context), { access, enterprise, store } = context;
    if (principal.audience !== "operator" || principal.tenantId !== access.tenantId || principal.subjectId !== access.userId) return denied();
    await runner.authorize(context, "settlements:read");
    const source = await runner.sources.business?.(store, access, enterprise.id, business);
    if (!source || source.tenantId !== access.tenantId || source.enterpriseId !== enterprise.id || !sameBusiness(source.business, business)) return denied();
  };
  const candidates = async (context: SettlementContext, joined: CloseoutRefundRepositories<Native>, business: BusinessReference) => {
    const values: CloseoutRefundCandidate[] = [], seen = new Set<string>(); let total: number | undefined;
    do {
      const page = await joined.candidates.page(context.enterprise.id, business, values.length, 100);
      if (!Number.isSafeInteger(page.total) || page.total < 0 || total !== undefined && total !== page.total
        || page.rows.length !== Math.min(100, Math.max(0, page.total - values.length))) settlementConflict("结单退款来源计数或分页发生变化");
      total = page.total;
      for (const value of page.rows) {
        const key = `${value.kind}:${value.id}`;
        if (seen.has(key) || value.kind !== "refund" && value.kind !== "refund_application") settlementConflict("结单退款来源重复或种类不符");
        seen.add(key); values.push(value);
      }
    } while (values.length < total!);
    return values;
  };
  const readIn: CloseoutRefundParticipant["readIn"] = async (context, input) => {
    const business = BusinessReference.parse(input), { store, access, enterprise } = context, ledger = store.settlements;
    await authorize(context, business);
    const native = options.nativeIn(context), joined = await options.repositoriesIn(context, native);
    if (joined.native !== native || joined.store !== store || joined.tenantId !== access.tenantId) return denied();
    const selected = await candidates(context, joined, business), facts: unknown[] = [], reasons = new Map<string, string | null>();
    const checked: Refund[] = [], applications: RefundApplication[] = [], currentRefunds = new Map<string, Refund>();
    let complete = true, pending = false;
    const missing = (message: string) => { complete = false; reasons.set(message, null); };
    const block = (message: string, movementId: string) => { pending = true; reasons.set(message, movementId); };
    const owned = (value: { id: string; tenantId: string; enterpriseId: string }, id: string) => {
      if (value.id !== id || value.tenantId !== access.tenantId || value.enterpriseId !== enterprise.id) return denied();
    };
    const related = async (value: Refund): Promise<boolean | null> => {
      owned(value, value.id);
      const raw = await ledger.movement(enterprise.id, value.movementId);
      if (!raw) { missing(`退款${value.id}缺原款项依据`); return null; }
      const movement = MoneyMovementSchema.parse(raw); owned(movement, value.movementId);
      if (movement.accountId !== value.accountId) settlementConflict("原退款账户与款项不一致");
      let matches = sameBusiness(movement.business, business) && moneyCents(value.unallocatedAmount) > 0n;
      for (const line of value.allocations) {
        const rawAllocation = await ledger.allocation(enterprise.id, line.allocationId);
        if (!rawAllocation) { missing(`退款${value.id}缺原核销依据`); return null; }
        const allocation = SettlementAllocationSchema.parse(rawAllocation); owned(allocation, line.allocationId);
        if (allocation.kind !== "allocate" || allocation.movementId !== movement.id) settlementConflict("原退款核销不属于本款项");
        const rawCharge = await ledger.charge(enterprise.id, allocation.chargeId);
        if (!rawCharge) { missing(`退款${value.id}缺原费用依据`); return null; }
        const charge = ChargeSchema.parse(rawCharge); owned(charge, allocation.chargeId);
        if (charge.counterpartyId !== movement.counterpartyId || charge.direction !== (movement.kind === "receipt" ? "receivable" : "payable"))
          settlementConflict("原退款费用与款项责任主体不一致");
        await assertSettlementReceiptAuthority(context, runner.sources, { kind: "allocation", values: [allocation] });
        if (sameBusiness(charge.business, business)) matches = true;
      }
      await assertSettlementReceiptAuthority(context, runner.sources, { kind: "refund", value, reversals: [] });
      checked.push(value); return matches;
    };
    const refundStatus = async (value: Refund) => {
      if (value.state === "draft") return block(`退款${value.id}仍为草稿，须办理或按原依据取消`, value.movementId);
      if (value.state === "reserved") return block(`退款${value.id}已占用，待核实原退款结果`, value.movementId);
      if (value.state === "unknown") return block(`退款${value.id}结果未知，请只核对原操作和原凭据`, value.movementId);
      // failed只证明本次未付出，不证明原退款义务消失；不据余额或另一个成功号自动消除旧意图。
      if (value.state === "failed") {
        const resolution = await options.failedRefundIn?.(context, value);
        if (resolution) facts.push(["refund_followup", value.id, resolution]);
        if (resolution?.fulfilled) return;
        return block(`退款${value.id}失败后的原退款义务尚待处置核定`, value.movementId);
      }
      if (value.state === "cancelled") { if (!value.evidence) missing(`退款${value.id}缺原取消依据`); return; }
      if (!value.resultReference || !value.resultEvidence || !value.resultAt || !value.resultBy) {
        missing(`退款${value.id}缺完整原成功结果依据`); return;
      }
      const movement = await ledger.movement(enterprise.id, value.movementId);
      if (!movement || movement.state !== "confirmed") { missing(`退款${value.id}缺原已核实款项`); return; }
      const allocations = await ledger.allocations(enterprise.id, { movementId: movement.id }), refunds = await ledger.movementRefunds(enterprise.id, movement.id);
      if (refunds.filter(item => item.id === value.id).length !== 1 || requestFingerprint(refunds.find(item => item.id === value.id)) !== requestFingerprint(value))
        settlementConflict("结单退款与原款项退款范围不一致");
      movementBalance(movement, allocations, refunds);
    };
    for (const candidate of selected) {
      if (candidate.kind === "refund") {
        const raw = await ledger.refund(enterprise.id, candidate.id);
        if (!raw) { missing(`退款${candidate.id}原记录缺失`); facts.push([candidate, null]); continue; }
        const value = RefundSchema.parse(raw); owned(value, candidate.id); currentRefunds.set(value.id, value);
        // 合付候选按整笔收付找到。核实只涉及别的合同后，不让它的后续状态重开本报告。
        const matches = await related(value);
        if (matches === false) continue;
        facts.push([candidate, value]);
        if (matches) await refundStatus(value);
      } else {
        const raw = await joined.applications.get(enterprise.id, candidate.id);
        if (!raw) { missing(`退款申请${candidate.id}原记录缺失`); facts.push([candidate, null]); continue; }
        const value = RefundApplication.parse(raw); owned(value, candidate.id); assertRefundApplication(value); applications.push(value);
        const rawRefund = await ledger.refund(enterprise.id, value.refundId);
        const current = rawRefund ? RefundSchema.parse(rawRefund) : undefined;
        if (current) { owned(current, value.refundId); currentRefunds.set(current.id, current); }
        const originalRelated = await related(value.draft), currentRelated = current ? await related(current) : null;
        if (originalRelated === false && currentRelated === false) continue;
        facts.push([candidate, value, current ?? null]);
        if (value.customerId !== null) {
          const movement = await ledger.movement(enterprise.id, value.draft.movementId);
          if (movement && (movement.kind !== "receipt" || movement.counterpartyId !== value.customerId)) return denied();
        }
        if (!current) missing(`退款申请${value.id}缺原办理记录`);
        if (!originalRelated && !currentRelated) continue;
        if (!current || originalRelated === null || currentRelated === null) continue;
        if (intent(current) !== intent(value.draft)) {
          // 后改草稿可能属于其他合同。只链接已按本合同核过的款项。
          if (value.state !== "withdrawn") block(`退款申请${value.id}原意图尚未处理，后改草稿不能替代原申请`,
            originalRelated ? value.draft.movementId : current.movementId);
          continue;
        }
        if (value.state === "withdrawn" && ["draft", "cancelled"].includes(current.state)) continue;
        if (value.state === "submitted" || value.state === "returned") block(`退款申请${value.id}尚待审核或重新办理`, current.movementId);
        if (value.handling && (value.handling.refundRevision > current.revision
          || value.handling.refundRevision === current.revision && (value.handling.state !== current.state || value.handling.sourceUpdatedAt !== current.updatedAt)))
          settlementConflict("退款申请办理引用与原退款版本不一致");
        await refundStatus(current);
      }
    }
    if (requestFingerprint(selected) !== requestFingerprint(await candidates(context, joined, business))) settlementConflict("结单退款候选在读取期间变化");
    for (const value of applications) {
      if (requestFingerprint(value) !== requestFingerprint(await joined.applications.get(enterprise.id, value.id))) settlementConflict("结单退款申请在读取期间变化");
    }
    for (const value of currentRefunds.values()) {
      if (requestFingerprint(value) !== requestFingerprint(await ledger.refund(enterprise.id, value.id))) settlementConflict("结单原退款在读取期间变化");
    }
    await authorize(context, business);
    if (options.nativeIn(context) !== native) return denied();
    for (const value of checked) await assertSettlementReceiptAuthority(context, runner.sources, { kind: "refund", value, reversals: [] });
    const messages = [...reasons.keys()].slice(0, 100);
    if (reasons.size > 100) messages.push(`另有${reasons.size - 100}项退款依据待处理，请沿原退款及申请列表核对`);
    return { complete, pending, reasons: messages, pendingReview: messages.map(reason => {
      const id = reasons.get(reason);
      return { reason, area: "refund", source: id ? { kind: "movements", id } : null };
    }),
      hasRecords: facts.length > 0, sourceFingerprint: requestFingerprint({ business, facts }) };
  };
  return { readIn, wrapCloseoutSource: original => async (store, access, enterpriseId, input) => {
    const business = BusinessReference.parse(input), context = await runner.context(store, access, enterpriseId);
    await authorize(context, business);
    const source = await original(store, access, enterpriseId, business); if (!source) return;
    if (source.tenantId !== access.tenantId || source.enterpriseId !== enterpriseId || !sameBusiness(source.business, business)
      || source.details && source.details.sourceVersion !== source.sourceVersion) settlementConflict("原结单范围或来源版本不一致");
    const refunds = await readIn(context, business), sourceVersion = refunds.hasRecords
      ? requestFingerprint({ original: source.sourceVersion, refunds: refunds.sourceFingerprint }) : source.sourceVersion;
    return { ...source, sourceVersion, financialSourceComplete: source.financialSourceComplete && refunds.complete && !refunds.pending,
      pendingReview: [...source.pendingReview ?? [], ...refunds.pendingReview],
      reasons: [...new Set([...source.reasons, ...refunds.reasons])], ...(source.details ? { details: { ...source.details, sourceVersion } } : {}) };
  } };
}
