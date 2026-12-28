/** 原收据只按历史快照投影；当前原业务权威仅决定可见性，不重算金额或覆盖原版本。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../../contracts";
import type { BusinessReference, Charge, MoneyMovement, SettlementResult, Statement } from "../contracts";
import type { SettlementContext } from "../context";
import type { SettlementBusinessRelation, SettlementSources } from "../ports";
import type { PaymentAllocationPlan } from "../payment-orders/contracts";
import { assertClaimChargeAuthority, assertClaimMovementAuthority } from "../claim-finance/authority";
import { assertChargeDue } from "../charge-due";
import { readSettlementScopeIn } from "../list-scope/service";

export async function assertSettlementReceiptAuthority(context: SettlementContext, sources: Partial<SettlementSources>, result: SettlementResult) {
  const { store, access, enterprise } = context, repository = store.settlements;
  const deny = (): never => { throw new MultimodalError("denied", "当前身份不可读取原财务操作关联的全部业务范围"); };
  const scoped = <T extends { id: string; tenantId: string; enterpriseId: string }>(value: T | undefined, id: string): T => {
    if (!value || value.id !== id || value.tenantId !== access.tenantId || value.enterpriseId !== enterprise.id) return deny();
    return value;
  };
  const businesses = new Map<string, Promise<void>>(), charges = new Map<string, Promise<Charge>>(), movements = new Map<string, Promise<MoneyMovement>>();
  const business = (reference: BusinessReference, expected?: SettlementBusinessRelation, enterpriseId = enterprise.id) => {
    const key = JSON.stringify([enterpriseId, reference.kind, reference.id, expected?.counterpartyId ?? null, expected?.direction ?? null]);
    let checked = businesses.get(key);
    if (!checked) {
      checked = (async () => {
        const current = await sources.business?.(store, access, enterpriseId, reference,
          expected ? { counterpartyId: expected.counterpartyId, direction: expected.direction } : undefined);
        if (!current || current.tenantId !== access.tenantId || current.enterpriseId !== enterpriseId || current.business.kind !== reference.kind || current.business.id !== reference.id
          || expected && (current.counterpartyId !== expected.counterpartyId || current.direction !== expected.direction)) deny();
      })(); businesses.set(key, checked);
    }
    return checked;
  };
  const charge = (id: string): Promise<Charge> => {
    let checked = charges.get(id);
    if (!checked) { checked = (async () => { const value = scoped(await repository.charge(enterprise.id, id), id);
      if (value.source.kind === "claim") await assertClaimChargeAuthority(context, sources, value); else await business(value.business, value);
      return value; })(); charges.set(id, checked); }
    return checked;
  };
  const movementBusiness = (value: MoneyMovement) => value.claim ? assertClaimMovementAuthority(context, sources, value) : value.business ? business(value.business, { counterpartyId: value.counterpartyId,
    direction: value.kind === "receipt" ? "receivable" : "payable" }) : Promise.resolve();
  const movement = (id: string): Promise<MoneyMovement> => {
    let checked = movements.get(id);
    if (!checked) { checked = (async () => { const value = scoped(await repository.movement(enterprise.id, id), id); await movementBusiness(value); return value; })(); movements.set(id, checked); }
    return checked;
  };
  const statement = async (value: Statement) => {
    for (const line of value.lines) {
      const current = await charge(line.chargeId);
      if (current.counterpartyId !== value.counterpartyId || current.direction !== value.direction) deny();
    }
    // 旧账单无行快照时只用原charge定位当前权威；不拿当前金额或时间补入历史。
    for (const original of value.chargeSnapshots) {
      if (!value.lines.some(line => line.chargeId === original.chargeId)) deny();
      const current = await charge(original.chargeId);
      if (current.source.kind === "claim") {
        if (original.business.kind !== current.business.kind || original.business.id !== current.business.id) deny();
      } else await business(original.business, value);
    }
  };
  const plan = async (value: PaymentAllocationPlan) => {
    await movement(value.sourceMovementId);
    for (const item of value.items) {
      for (const debt of item.debts) {
        const current = await charge(debt.chargeId);
        if (current.direction !== "payable" || current.counterpartyId !== item.counterpartyId) deny();
      }
      if (item.paymentMovementId) {
        const paid = await movement(item.paymentMovementId);
        if (paid.kind !== "payment" || paid.counterpartyId !== item.counterpartyId) deny();
      }
    }
  };
  switch (result.kind) {
    case "charge":
      if (result.value.source.kind === "claim") await assertClaimChargeAuthority(context, sources, result.value);
      else await business(result.value.business, result.value); return;
    case "charge_due": {
      const original = await charge(result.value.chargeId), stored = scoped(await repository.chargeDueById(enterprise.id, result.value.id), result.value.id);
      assertChargeDue(original, stored);
      if (requestFingerprint(stored) !== requestFingerprint(result.value)) deny();
      return;
    }
    case "revenue": await charge(result.value.chargeId); return;
    case "movement": await movementBusiness(result.value); return;
    case "allocation":
      for (const allocation of result.values) {
        const originalCharge = await charge(allocation.chargeId), originalMovement = await movement(allocation.movementId);
        if (originalCharge.counterpartyId !== originalMovement.counterpartyId || originalCharge.direction !== (originalMovement.kind === "receipt" ? "receivable" : "payable")) deny();
        if ((originalCharge.source.kind === "claim" || originalMovement.claim) && originalMovement.claim?.id !== originalCharge.claim?.claimId) deny();
        if (allocation.statementId) {
          const bill = scoped(await repository.statement(enterprise.id, allocation.statementId), allocation.statementId);
          if (bill.counterpartyId !== originalCharge.counterpartyId || bill.direction !== originalCharge.direction || bill.currency !== originalCharge.currency
            || !bill.lines.some(line => line.chargeId === originalCharge.id)) deny();
        }
      }
      return;
    case "refund":
      await movement(result.value.movementId);
      for (const line of result.value.allocations) {
        const original = scoped(await repository.allocation(enterprise.id, line.allocationId), line.allocationId);
        if (original.kind !== "allocate" || original.movementId !== result.value.movementId) deny();
        await charge(original.chargeId);
      }
      return;
    case "statement": await statement(result.value); return;
    case "cost": for (const line of result.value.allocations) await business(line.business); return;
    case "reconciliation": {
      await movement(result.value.movementId);
      for (const id of result.value.chargeIds) await charge(id);
      for (const candidate of result.value.candidates) {
        if (!result.value.chargeIds.includes(candidate.chargeId)) deny();
        const current = await charge(candidate.chargeId);
        if (current.source.kind === "claim") {
          if (candidate.business.kind !== current.business.kind || candidate.business.id !== current.business.id
            || current.counterpartyId !== result.value.counterpartyId || current.direction !== result.value.direction) deny();
        } else await business(candidate.business, { counterpartyId: result.value.counterpartyId, direction: result.value.direction });
      }
      if (result.value.statementId) await statement(scoped(await repository.statement(enterprise.id, result.value.statementId), result.value.statementId));
      return;
    }
    case "payment_order":
      // 跨卖方普通用户已由上游authorizeOrder逐项核原付款人范围，不借企业权限再次推定跨企业权。
      if (!access.operationsRead && !access.supervisionRead && result.value.items.some(item => item.enterpriseId !== enterprise.id)) return;
      for (const item of result.value.items) await business(item.contract.business, { counterpartyId: item.customerId, direction: "receivable" }, item.enterpriseId);
      return;
    case "payment_item": {
      const { item } = scoped(result.value, result.value.item.id);
      if (item.enterpriseId !== enterprise.id || item.merchant.enterpriseId !== enterprise.id || item.contract.tenantId !== access.tenantId
        || item.contract.enterpriseId !== enterprise.id || item.contract.customerId !== item.customerId) return deny();
      return business(item.contract.business, { counterpartyId: item.customerId, direction: "receivable" });
    }
    case "payment_allocation": await plan(result.value); return;
    case "allocation_reversal": {
      const original = scoped(await repository.paymentOrders.plan(enterprise.id, result.value.planId), result.value.planId);
      const item = original.items.find(value => value.id === result.value.allocationItemId);
      if (!item || original.sourceMovementId !== result.value.sourceMovementId || item.paymentMovementId !== result.value.originalPaymentMovementId) deny();
      await plan(original); await movement(result.value.originalPaymentMovementId);
      if (result.value.refundId) {
        const refund = scoped(await repository.refund(enterprise.id, result.value.refundId), result.value.refundId);
        if (refund.movementId !== result.value.originalPaymentMovementId) deny();
      }
      return;
    }
    case "closeout": {
      // 旧报告沿原金额展示。当前业务权限只用于核对原费用、合付款和本合同的关系。
      const report = result.value, ids = new Set(report.balances.map(row => row.chargeId));
      if (ids.size !== report.balances.length || new Set(report.movements.map(row => row.movementId)).size !== report.movements.length) deny();
      const claims = report.details?.claimInvoices ?? [];
      if (new Set(claims.map(row => row.chargeId)).size !== claims.length || claims.some(row => !ids.has(row.chargeId)
        || requestFingerprint(report.balances.find(item => item.chargeId === row.chargeId)?.amounts ?? null) !== requestFingerprint(row.amounts))) deny();
      for (const id of ids) {
        const current = await charge(id);
        if (current.business.kind !== report.business.kind || current.business.id !== report.business.id) deny();
      }
      let unboundAllowed: boolean | undefined;
      for (const { movementId } of report.movements) {
        const original = await movement(movementId);
        if (original.business?.kind === report.business.kind && original.business.id === report.business.id) continue;
        if (original.claim) deny();
        if (!original.business) {
          unboundAllowed ??= (await readSettlementScopeIn(context, sources)).allowUnboundMoney;
          if (!unboundAllowed) deny();
        }
        // 正反核销均追加保留。后续反核销不抹去原报告当时的依据。
        const lines = await repository.allocations(enterprise.id, { movementId });
        const related = lines.filter(line => line.kind === "allocate" && ids.has(line.chargeId));
        if (!related.length) deny();
        for (const line of related) {
          const debt = await charge(line.chargeId);
          if (line.movementId !== movementId || line.tenantId !== access.tenantId || line.enterpriseId !== enterprise.id
            || debt.source.kind === "claim" || debt.counterpartyId !== original.counterpartyId
            || debt.direction !== (original.kind === "receipt" ? "receivable" : "payable")) deny();
        }
      }
      return;
    }
  }
}
