/** 原趟次结束时核对最后一笔损失结转。只观察原数量账和双侧收据，不向承运方传递合同异常资料。 */
import { compare, decimal, exact } from "../billing/decimal";
import type { Order } from "../orders/contracts";
import type { Waybill } from "../waybills/contracts";
import type { ExceptionMovement } from "./cargo-scope";
import type { ExceptionCargoTransactions } from "./ledger";
import type { ExceptionsContext } from "./ports";

async function verifiedLossIn(cargo: ExceptionCargoTransactions, context: ExceptionsContext, order: Order,
  bill: Waybill, movement: ExceptionMovement) {
  const { source } = movement, repo = context.store.exceptions;
  if (source.kind !== "exception" || source.revision < 2 || movement.tenantId !== order.tenantId
    || ("contractId" in movement ? movement.contractId !== order.id || movement.projectId !== order.projectScope?.projectId
      || movement.actorEnterpriseId !== order.enterpriseId : movement.orderId !== order.id || movement.enterpriseId !== order.enterpriseId)) return false;
  const executed = await repo.version("disposition", source.id, source.revision);
  if (!executed || executed.kind !== "confirmed_loss" || executed.state !== "executed" || executed.orderId !== order.id
    || executed.movementId !== movement.id || executed.occurredAt !== movement.occurredAt || executed.updatedBy !== movement.updatedBy
    || executed.lines.length !== movement.from.length || executed.targetPositionIds.length !== movement.to.length) return false;
  const incident = await repo.get("incident", executed.incidentId);
  if (!incident || incident.orderId !== order.id || incident.tenantId !== order.tenantId || incident.enterpriseId !== order.enterpriseId
    || (incident.waybillId && incident.waybillId !== bill.id) || !incident.resolutionIds.includes(executed.id)
    || !["shortage", "loss", "damage"].includes(incident.category)) return false;
  const accepted = await repo.version("disposition", source.id, source.revision - 1), decision = accepted?.customerDecision;
  if (!accepted || accepted.kind !== "confirmed_loss" || accepted.state !== "accepted" || accepted.incidentId !== incident.id
    || decision?.decision !== "accept" || !decision.operationId || decision.userId !== order.customerUserId
    || JSON.stringify(decision) !== JSON.stringify(executed.customerDecision) || JSON.stringify(accepted.lines) !== JSON.stringify(executed.lines)) return false;
  const approval = await repo.operation(decision.operationId), result = await repo.operation(movement.operationId);
  if (approval.status !== "recorded" || approval.receipt.action !== "decide_disposition" || approval.receipt.orderId !== order.id
    || approval.receipt.actorId !== order.customerUserId || approval.receipt.actorEnterpriseId !== null
    || !approval.receipt.records.some(ref => ref.kind === "disposition" && ref.id === accepted.id && ref.revision === accepted.revision && ref.state === "accepted")
    || result.status !== "recorded" || result.receipt.action !== "execute_disposition" || result.receipt.orderId !== order.id
    || result.receipt.actorEnterpriseId !== order.enterpriseId || result.receipt.actorId !== executed.updatedBy
    || result.receipt.records.length !== 1 || !result.receipt.records.some(ref => ref.kind === "disposition" && ref.id === source.id
      && ref.revision === source.revision && ref.state === "executed")) return false;
  await cargo.workflow.assertReceiptFactsIn(context, approval.receipt);
  await cargo.workflow.assertReceiptFactsIn(context, result.receipt);
  return executed;
}

export async function canFinishAfterLossIn(cargo: ExceptionCargoTransactions, context: ExceptionsContext, order: Order, bill: Waybill) {
  if (bill.state !== "arrived" || !bill.arrivedAt || bill.reverseExecution || !bill.tripId || !bill.custodyPositionIds.length
    || bill.tenantId !== order.tenantId || bill.orderId !== order.id || bill.enterpriseId !== order.enterpriseId) return false;
  const facts = await cargo.facts(context, order), ids = new Set(bill.custodyPositionIds);
  const custody = facts.allPositions.filter(p => p.location.kind === "waybill" && p.location.waybillId === bill.id);
  if (ids.size !== bill.custodyPositionIds.length || custody.length !== ids.size || custody.some(p => !ids.has(p.id)
    || !cargo.belongs(order, p) || compare(decimal(p.quantity), exact(0n)) !== 0
    || ("projectId" in p && (p.custodianEnterpriseId !== bill.operatorEnterpriseId || p.sourceFlowId !== bill.flowId)))
    || facts.holds.some(h => ids.has(h.positionId) && h.state === "frozen")
    || facts.reservations.some(r => ids.has(r.positionId) && r.state === "reserved")) return false;

  // 同货位可多次签收或处置。至少一条已核损失须准确对应清空该位置的修订，不能凭零余量推断。
  let emptied = false;
  for (const movement of facts.movements) {
    if (movement.movementType !== "loss" || !movement.from.some(row => ids.has(row.positionId))) continue;
    const loss = await verifiedLossIn(cargo, context, order, bill, movement);
    if (!loss) return false;
    for (const row of movement.from.filter(item => ids.has(item.positionId))) {
      const position = custody.find(p => p.id === row.positionId), index = loss.lines.findIndex(item => item.positionId === row.positionId);
      const line = loss.lines[index], target = movement.to[index];
      const lost = target && facts.positions.find(p => p.id === target.positionId);
      if (!position || !line || position.batchId !== row.batchId || position.lineId !== row.lineId || position.unit !== row.unit
        || !lost || lost.location.kind !== "lost" || lost.location.evidenceId !== loss.id || loss.targetPositionIds[index] !== lost.id
        || lost.batchId !== row.batchId || lost.lineId !== row.lineId || lost.unit !== row.unit
        || [line.quantity, target.quantity, lost.quantity].some(amount => compare(decimal(amount), decimal(row.quantity)) !== 0)) return false;
      if (line.expectedRevision + 1 === position.revision) emptied = true;
    }
  }
  return emptied;
}
