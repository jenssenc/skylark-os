/** 正向节点短少只沿交出方原货位办理。差异转入异常时仍冻结，实收及接收方的隔离量不参与。 */
import { compare, decimal, exact, subtract } from "../billing/decimal";
import type { PickupHandover } from "../handovers/contracts";
import { isReverseHandoverExecution } from "../handovers/execution-contracts";
import { assertPickupHandoverConfirmationIn } from "../handovers/pickup-history";
import { planConflict, quantity } from "../transport-plans/rules";
import type { ProjectHold, ProjectPosition } from "../transport-plans/project-contracts";
import type { Incident } from "./contracts";
import type { ExceptionCargoScope } from "./cargo-scope";
import type { ExceptionsContext, StoredExceptionsReceipt } from "./ports";

function difference(pickup: PickupHandover, positionId: string) {
  const sent = pickup.lines.find(row => row.positionId === positionId);
  const received = pickup.accepted.find(row => row.positionId === positionId);
  if (!sent || !received) return planConflict("短少须对应原双签的同一交出行");
  const delta = subtract(decimal(sent.quantity), decimal(received.acceptedQuantity));
  if (compare(delta, exact(0n)) <= 0) return;
  return { sent: sent.quantity, received: received.acceptedQuantity, shortage: quantity(delta) };
}

function assertSource(pickup: PickupHandover, position: ProjectPosition, hold: ProjectHold, shortage: string) {
  const source = pickup.sourcePositions?.find(row => row.positionId === position.id);
  if (isReverseHandoverExecution(pickup.receiverExecution) || pickup.state !== "confirmed" || !pickup.receivedAt
    || position.tenantId !== pickup.tenantId || position.contractId !== pickup.orderId || position.projectId !== pickup.receiverExecution.projectId
    || position.custodianEnterpriseId !== pickup.operatorEnterpriseId || position.location.kind !== "node"
    || position.location.node.id !== pickup.node.id || position.location.node.version !== pickup.node.version
    || (pickup.sourcePositions && (!source || source.batchId !== position.batchId || source.lineId !== position.lineId || source.unit !== position.unit))
    || hold.tenantId !== pickup.tenantId || hold.projectId !== position.projectId || hold.contractId !== position.contractId
    || hold.responsibleEnterpriseId !== position.custodianEnterpriseId || hold.sourceId !== pickup.id || !pickup.holdIds.includes(hold.id)
    || hold.positionId !== position.id || hold.lineId !== position.lineId || hold.unit !== position.unit
    || compare(decimal(hold.quantity), decimal(shortage)) !== 0) planConflict("短少冻结与原双签、交出货位或保管企业不符");
}

export async function pickupShortagesIn(cargo: ExceptionCargoScope, context: ExceptionsContext, enterpriseId: string, handoverId: string) {
  const { workflow } = cargo, handovers = workflow.dependencies.handovers;
  if (!handovers) return planConflict("原节点交接核对尚未接通");
  await workflow.enterprise(context, enterpriseId, "exceptions:read");
  const pickup = await handovers.get(context, "pickup_handover", handoverId);
  await handovers.assertReadIn(context, { kind: "pickup_handover", value: pickup }, enterpriseId);
  const order = await workflow.order(context, pickup.orderId);
  await workflow.owner(context, order, enterpriseId, "exceptions:read");
  if (pickup.state !== "confirmed" || !pickup.receivedAt || pickup.operatorEnterpriseId !== enterpriseId || !order.projectScope
    || isReverseHandoverExecution(pickup.receiverExecution)) return planConflict("请从本企业已双签的正向项目交出单核对短少");
  const facts = await cargo.facts(context, order);
  const movement = await assertPickupHandoverConfirmationIn(context, pickup, facts.movements);
  if (facts.movements.some(row => row.reversedMovementId === movement.id)) return planConflict("本次节点实收已更正");
  const incidents = (await context.store.exceptions.records(order.id, "incident")).filter(row => row.pickupShortage?.handoverId === pickup.id);
  const rows = [];
  for (const { positionId } of pickup.lines) {
    const amounts = difference(pickup, positionId);
    if (!amounts) continue;
    const position = facts.positions.find(row => row.id === positionId);
    const holds = facts.holds.filter(row => row.positionId === positionId && pickup.holdIds.includes(row.id));
    const hold = holds[0];
    if (!position || !("projectId" in position) || holds.length !== 1 || !("projectId" in hold))
      return planConflict("原交出货位或短少冻结缺失");
    assertSource(pickup, position, hold, amounts.shortage);
    const line = order.payload.kind === "transport" && order.payload.cargo.find(row => row.lineId === position.lineId);
    const reports = incidents.filter(row => row.pickupShortage?.originalHoldId === hold.id);
    if (!line || line.unit !== position.unit || reports.length !== (hold.state === "frozen" ? 0 : 1))
      return planConflict("交接短少与原合同口径或后续异常记录不符");
    rows.push({ position, hold, positionId, positionRevision: position.revision, batchId: position.batchId, title: line.title,
      unit: position.unit, ...amounts, incidentId: reports[0]?.id ?? null });
  }
  return { order, pickup, rows };
}

/** 处置完成后两份冻结都可能已释放。重放只核转办当时的交接、货位及冻结版本。 */
export async function assertPickupShortageReceiptIn(context: ExceptionsContext, incident: Incident, receipt: StoredExceptionsReceipt) {
  const source = incident.pickupShortage;
  if (!source) return;
  const repo = context.store.transportPlans.projects, line = incident.affected[0];
  const pickup = await context.store.handovers.version("pickup_handover", source.handoverId, source.expectedRevision);
  const movement = pickup?.movementId && await repo.get("movement", pickup.movementId);
  if (!pickup || !movement || pickup.orderId !== incident.orderId || pickup.operatorEnterpriseId !== receipt.actorEnterpriseId
    || receipt.actorEnterpriseId !== incident.enterpriseId || receipt.actorId !== incident.createdBy || receipt.records.length !== 1
    || receipt.operationId !== source.reportOperationId || incident.revision !== 1 || incident.category !== "shortage"
    || incident.affected.length !== 1 || !line.holdId || line.positionId !== source.positionId)
    return planConflict("短少报告缺少同次原交接与异常依据");
  await assertPickupHandoverConfirmationIn(context, pickup, [movement]);
  const amounts = difference(pickup, line.positionId);
  const position = await repo.version("position", line.positionId, source.expectedPositionRevision);
  const after = await repo.version("position", line.positionId, source.expectedPositionRevision + 1);
  const original = await repo.version("hold", source.originalHoldId, 1);
  const released = await repo.version("hold", source.originalHoldId, 2);
  const frozen = await repo.version("hold", line.holdId, 1);
  if (!amounts || !position || !after || !original || original.state !== "frozen" || !released || released.state !== "released"
    || !frozen || frozen.state !== "frozen" || frozen.sourceId !== incident.id || frozen.projectId !== incident.projectId
    || frozen.contractId !== incident.orderId || frozen.responsibleEnterpriseId !== incident.enterpriseId || frozen.positionId !== position.id
    || line.unit !== position.unit || line.lineId !== position.lineId || frozen.lineId !== line.lineId || frozen.unit !== line.unit
    || line.quantity !== amounts.shortage || frozen.quantity !== line.quantity || after.quantity !== position.quantity
    || after.batchId !== position.batchId || after.custodianEnterpriseId !== position.custodianEnterpriseId
    || [after, released, frozen].some(row => row.updatedBy !== receipt.actorId)) return planConflict("原短少转办缺少准确货位或等量冻结历史");
  assertSource(pickup, position, original, amounts.shortage);
  assertSource(pickup, after, released, amounts.shortage);
}
