/** 节点双签只移动原合同/项目数量账；冻结、差异、位置和原收据由调用方同 Native 提交。 */
import { add, compare, decimal, exact, subtract } from "../billing/decimal";
import { expectPlanRevision } from "../transport-plans/context";
import { planConflict, positive, positionAvailability, quantity } from "../transport-plans/rules";
import type { ProjectPlanRecord, ProjectPosition, ProjectHold, ProjectMovement } from "../transport-plans/project-contracts";
import type { HandoversContext } from "./ports";
import type { PickupHandover } from "./contracts";
import type { HandoverCargoTransactions } from "./ledger";
import { assertPickupHandoverConfirmationIn } from "./pickup-history";
import { assertProjectPickupCapacityIn, projectPickupFactsIn, projectPickupPosition, type ProjectPickupScope } from "./project-pickup-context";
const lineAt = (position: ProjectPosition, amount = position.quantity) => ({ positionId: position.id, batchId: position.batchId,
  lineId: position.lineId, unit: position.unit, quantity: amount });

export class ProjectPickupCargo {
  constructor(readonly measurements: Pick<HandoverCargoTransactions, "measure">) {}
  private async facts(context: HandoversContext, scope: ProjectPickupScope) {
    const facts = await projectPickupFactsIn(context, scope);
    for (const position of facts.positions.filter(row => projectPickupPosition(scope, row))) if (facts.reservations.some(row => row.positionId === position.id && row.reverseExecution)
      || facts.movements.some(row => ["reverse_delivery", "return"].includes(row.movementType) && row.to.some(line => line.positionId === position.id)))
      planConflict("原逆向接回货物须沿原接回节点交接，不得转成正向首段交出");
    return { ...facts, positions: facts.positions.filter(row => projectPickupPosition(scope, row)) };
  }
  private touch<T extends ProjectPosition | ProjectHold>(context: HandoversContext, scope: ProjectPickupScope, value: T): T {
    return { ...value, ...scope.projects.workflow.stamp(context, scope.receiver.project.id, value) };
  }
  private hold(context: HandoversContext, scope: ProjectPickupScope, position: ProjectPosition, amount: string, sourceId: string, reason: string): ProjectHold {
    return { ...scope.projects.workflow.stamp(context, scope.receiver.project.id), state: "frozen", contractId: position.contractId,
      responsibleEnterpriseId: position.custodianEnterpriseId, positionId: position.id, lineId: position.lineId, unit: position.unit,
      quantity: amount, sourceId, reason, releasedAt: null, releaseEvidence: null };
  }
  private async save(context: HandoversContext, scope: ProjectPickupScope, changes: ProjectPlanRecord[]) {
    for (const change of changes) await context.store.transportPlans.projects.save(change, change.value.revision - 1);
    await projectPickupFactsIn(context, scope);
  }
  async validateIn(context: HandoversContext, scope: ProjectPickupScope, value: PickupHandover) {
    if (new Set(value.lines.map(line => line.positionId)).size !== value.lines.length) planConflict("同次节点交接来源不能重复");
    const facts = await this.facts(context, scope);
    for (const line of value.lines) {
      const position = facts.positions.find(row => row.id === line.positionId); expectPlanRevision(position, line.expectedRevision);
      if (!position || compare(positive(line.quantity, position.unit), positionAvailability(position, facts.reservations, facts.holds).free) > 0)
        planConflict("节点交出只能使用本次明确范围内未预留冻结的实际保管量");
      this.measurements.measure(position, line.quantity, line.measurement, value.occurredAt);
    }
    await assertProjectPickupCapacityIn(context, scope, value); return facts;
  }
  async submitIn(context: HandoversContext, scope: ProjectPickupScope, value: PickupHandover) {
    await context.store.transportPlans.projects.lockPositions( value.lines.map(line => line.positionId));
    const facts = await this.validateIn(context, scope, value), changes: ProjectPlanRecord[] = [], holdIds: string[] = [];
    for (const line of value.lines) {
      const position = facts.positions.find(row => row.id === line.positionId)!, hold = this.hold(context, scope, position, line.quantity, value.id, "项目节点交出待受托方双签确认");
      holdIds.push(hold.id); changes.push({ kind: "hold", value: hold }, { kind: "position", value: this.touch(context, scope, position) });
    }
    await this.save(context, scope, changes); return holdIds;
  }
  private async submittedIn(context: HandoversContext, scope: ProjectPickupScope, value: PickupHandover) {
    if (value.state !== "submitted" || !value.submittedBy || !value.submissionOperationId || !value.submittedAt
      || value.holdIds.length !== value.lines.length || new Set(value.holdIds).size !== value.lines.length) planConflict("节点交接缺少原提交与逐行冻结");
    const original = await context.store.handovers.operation(value.submissionOperationId);
    if (original.status !== "recorded" || original.receipt.action !== "submit_pickup_handover" || original.receipt.actorId !== value.submittedBy
      || original.receipt.enterpriseId !== value.operatorEnterpriseId || original.receipt.orderId !== value.orderId || original.receipt.tenantId !== value.tenantId
      || !original.receipt.records.some(ref => ref.kind === "pickup_handover" && ref.id === value.id && ref.revision === value.revision && ref.state === "submitted"))
      planConflict("节点交接缺少同次交出企业原提交收据");
    await context.store.transportPlans.projects.lockPositions( value.lines.map(line => line.positionId));
    const facts = await this.facts(context, scope);
    return value.lines.map(line => {
      const position = facts.positions.find(row => row.id === line.positionId), holds = facts.holds.filter(row => value.holdIds.includes(row.id) && row.positionId === line.positionId);
      if (!position || holds.length !== 1 || holds[0].state !== "frozen" || holds[0].sourceId !== value.id || (holds[0].projectId !== scope.receiver.project.id || holds[0].contractId !== scope.receiver.order.id || holds[0].responsibleEnterpriseId !== scope.senderEnterpriseId)
        || holds[0].lineId !== position.lineId || holds[0].unit !== position.unit || compare(decimal(holds[0].quantity), decimal(line.quantity)) !== 0
        || compare(decimal(position.quantity), decimal(line.quantity)) < 0) planConflict("原节点待交保管或冻结已变化");
      return { position, line, hold: holds[0] };
    });
  }
  private release(context: HandoversContext, scope: ProjectPickupScope, hold: ProjectHold, evidence: string): ProjectHold {
    return { ...this.touch(context, scope, hold), state: "released", releasedAt: scope.projects.workflow.clock().toISOString(), releaseEvidence: evidence };
  }
  async releaseIn(context: HandoversContext, scope: ProjectPickupScope, value: PickupHandover, evidence: string) {
    const changes: ProjectPlanRecord[] = [];
    for (const { position, hold } of await this.submittedIn(context, scope, value)) changes.push({ kind: "hold", value: this.release(context, scope, hold, evidence) },
      { kind: "position", value: this.touch(context, scope, position) });
    await this.save(context, scope, changes);
  }
  async confirmIn(context: HandoversContext, scope: ProjectPickupScope, value: PickupHandover, accepted: PickupHandover["accepted"], operationId: string, occurredAt: string, evidence: string) {
    if (accepted.length !== value.lines.length || new Set(accepted.map(line => line.positionId)).size !== accepted.length) planConflict("节点实收须逐项确认原交出行");
    const submitted = await this.submittedIn(context, scope, value); await assertProjectPickupCapacityIn(context, scope, value, accepted);
    const changes: ProjectPlanRecord[] = [], from: ReturnType<typeof lineAt>[] = [], to: ReturnType<typeof lineAt>[] = [], holdIds: string[] = [];
    for (const { position, line, hold } of submitted) {
      const actual = accepted.find(row => row.positionId === line.positionId); if (!actual) planConflict("节点实收遗漏原交出行");
      const received = decimal(actual.acceptedQuantity), difference = subtract(decimal(line.quantity), received);
      if (compare(difference, exact(0n)) < 0 || compare(difference, exact(0n)) !== 0 && actual.difference === "none") planConflict("超收须先核来源，短少须保留差异");
      this.measurements.measure(position, actual.acceptedQuantity, actual.measurement, occurredAt);
      if (compare(received, exact(0n)) > 0) {
        const target: ProjectPosition = { ...scope.projects.workflow.stamp(context, scope.receiver.project.id), state: "recorded",
          batchId: position.batchId, lineId: position.lineId, unit: position.unit, quantity: actual.acceptedQuantity, contractId: position.contractId,
          custodianEnterpriseId: scope.receiver.executorEnterpriseId, location: { kind: "node", node: value.node }, sourceFlowId: position.sourceFlowId,
          receivingFlowId: scope.receiver.flow.id, receivingCommissionId: scope.receiver.commission!.id };
        changes.push({ kind: "position", value: target }); from.push(lineAt(position, actual.acceptedQuantity)); to.push(lineAt(target));
        if (line.condition !== "intact" || ["damage", "needs_review"].includes(actual.difference)) {
          const isolated = this.hold(context, scope, target, target.quantity, value.id, "节点实收破损或货况待核");
          changes.push({ kind: "hold", value: isolated }); holdIds.push(isolated.id);
        }
      }
      changes.push({ kind: "hold", value: this.release(context, scope, hold, evidence) },
        { kind: "position", value: { ...this.touch(context, scope, position), quantity: quantity(subtract(decimal(position.quantity), received)) } });
      if (compare(difference, exact(0n)) > 0) {
        const shortage = this.hold(context, scope, position, quantity(difference), value.id, "节点交接短少待核：" + actual.evidence);
        changes.push({ kind: "hold", value: shortage }); holdIds.push(shortage.id);
      }
    }
    if (!from.length) planConflict("未实收任何货物请拒绝交接，不能生成空保管转移");
    const movement: ProjectMovement = { ...scope.projects.workflow.stamp(context, scope.receiver.project.id),
      state: "recorded", contractId: scope.receiver.order.id, actorEnterpriseId: scope.receiver.executorEnterpriseId, operationId, movementType: "handover", from, to, reversedMovementId: null,
      source: { kind: "handover", id: value.id, revision: value.revision + 1 }, occurredAt, evidence, measurement: null };
    changes.push({ kind: "movement", value: movement }); await this.save(context, scope, changes);
    return { movementId: movement.id, destinationPositionIds: to.map(line => line.positionId), holdIds };
  }

  /** 申请只核对，确认时在同一事务锁定交出和实收位置后再核一次，防止其间发生领用。 */
  async correctionIn(context: HandoversContext, scope: ProjectPickupScope, value: PickupHandover) {
    await context.store.transportPlans.projects.lockPositions([...value.lines.map(line => line.positionId), ...value.destinationPositionIds]);
    const facts = await projectPickupFactsIn(context, scope);
    const movement = await assertPickupHandoverConfirmationIn(context, value, facts.movements);
    if (facts.movements.some(row => row.reversedMovementId === movement.id)) planConflict("节点实收已经更正");
    const positions = new Map(facts.positions.map(row => [row.id, row]));
    const sources = value.lines.map(line => {
      const source = positions.get(line.positionId);
      if (!source || !projectPickupPosition(scope, source)) planConflict("原节点交出位置的合同或保管关系已变化");
      const original = movement.from.find(row => row.positionId === source.id);
      if (original && (original.batchId !== source.batchId || original.lineId !== source.lineId || original.unit !== source.unit))
        planConflict("节点交出位置与原实收移动的货物批次不符");
      return { source, original };
    });
    const targets = movement.to.map((line, index) => {
      const target = positions.get(line.positionId), source = positions.get(movement.from[index].positionId);
      if (!target || !source || target.contractId !== value.orderId || target.custodianEnterpriseId !== value.receiverEnterpriseId
        || target.location.kind !== "node" || target.location.node.id !== value.node.id || target.location.node.version !== value.node.version
        || target.receivingFlowId !== scope.receiver.flow.id || target.receivingCommissionId !== scope.receiver.commission!.id
        || target.sourceFlowId !== source.sourceFlowId || target.batchId !== line.batchId || target.lineId !== line.lineId || target.unit !== line.unit)
        planConflict("节点实收位置与原委托、批次或保管企业不符");
      if (compare(decimal(target.quantity), decimal(line.quantity)) !== 0
        || facts.reservations.some(row => row.positionId === target.id && row.state !== "released")
        || facts.movements.some(row => row.id !== movement.id && row.from.some(part => part.positionId === target.id))
        || facts.holds.some(row => row.positionId === target.id && row.state === "frozen" && row.sourceId !== value.id))
        planConflict("节点实收已有下游领用、数量移动或其他隔离，不能直接更正");
      return target;
    });
    const holds = facts.holds.filter(row => row.sourceId === value.id && row.state === "frozen");
    if (holds.length !== value.holdIds.length) planConflict("原交接差异隔离已变化，须核对后续处置");
    for (const hold of holds) {
      const position = positions.get(hold.positionId);
      if (!value.holdIds.includes(hold.id) || !position || hold.contractId !== value.orderId || hold.responsibleEnterpriseId !== position.custodianEnterpriseId
        || hold.lineId !== position.lineId || hold.unit !== position.unit || ![...value.lines, ...movement.to].some(row => row.positionId === position.id))
        planConflict("节点更正只能释放本次实收涉及的短少或货况隔离");
    }
    return { movement, sources, targets, holds };
  }

  async reverseIn(context: HandoversContext, scope: ProjectPickupScope, value: PickupHandover, operationId: string, occurredAt: string, evidence: string) {
    const { movement, sources, targets, holds } = await this.correctionIn(context, scope, value);
    const changes: ProjectPlanRecord[] = [];
    for (const target of targets) changes.push({ kind: "position", value: { ...this.touch(context, scope, target), quantity: "0" } });
    for (const { source, original } of sources) {
      // 短少量始终留在原位，只加回确实移走的实收量。零实收行也须推进解除隔离后的位置版本。
      const restored = original ? quantity(add(decimal(source.quantity), decimal(original.quantity))) : source.quantity;
      changes.push({ kind: "position", value: { ...this.touch(context, scope, source), quantity: restored } });
    }
    for (const hold of holds) changes.push({ kind: "hold", value: this.release(context, scope, hold, evidence) });
    const reverse: ProjectMovement = { ...scope.projects.workflow.stamp(context, scope.receiver.project.id),
      state: "recorded", actorEnterpriseId: value.receiverEnterpriseId, contractId: value.orderId, operationId, movementType: "handover",
      from: movement.to, to: movement.from, reversedMovementId: movement.id, source: { kind: "handover", id: value.id, revision: value.revision + 1 },
      occurredAt, evidence, measurement: null };
    changes.push({ kind: "movement", value: reverse });
    await this.save(context, scope, changes);
    return reverse.id;
  }
}
