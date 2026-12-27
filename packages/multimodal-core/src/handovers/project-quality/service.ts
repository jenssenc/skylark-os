/** 普通项目检验来源沿原交接权限／当前保管关系读取；保存、检验、复检仍用原Quality及原收据。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { add, compare, decimal, exact, subtract } from "../../billing/decimal";
import { Id } from "../../enterprise-contracts";
import { MultimodalError } from "../../contracts";
import { planConflict, positionAvailability, quantity } from "../../transport-plans/rules";
import type { MultimodalHandoversService } from "../service";
import type { HandoversContext } from "../ports";
import type { StationStay, StationTask } from "../station-contracts";
import type { Quality } from "../contracts";
import type { ProjectHold } from "../../transport-plans/project-contracts";
import type { HandoversWorkflow } from "../context";
import { handoverDenied } from "../context";
import { ProjectQualityHoldSource, ProjectQualityQuery, ProjectQualitySourceRow, ProjectQualitySourcesPage } from "./contracts";
import { isReceivedHold, projectInspectionFactsIn, projectInspectionSourceIn } from "./source";

function currentInspection(qualities: Quality[], hold: ProjectHold) {
  const prior = qualities.filter(value => value.tenantId === hold.tenantId && value.orderId === hold.contractId
    && value.operatorEnterpriseId === hold.responsibleEnterpriseId && value.positionId === hold.positionId
    && value.state === "recorded" && value.holdId === hold.id);
  if (!prior.length) return undefined;
  const replaced = new Set(prior.map(value => value.previousQualityId));
  const leaf = prior.filter(value => !replaced.has(value.id));
  const latest = leaf[0];
  if (leaf.length !== 1 || !latest.evaluation || latest.evaluation.outcome === "passed" || latest.isolation !== "logical_hold"
    || latest.isolationSourceId !== hold.sourceId || compare(decimal(latest.quantity), decimal(hold.quantity)) !== 0)
    planConflict("原项目隔离与最近一次检验不符，请核对原记录");
  return latest;
}

// 已取消作业只占已完成量。排程、开始和恢复重核同一隔离，扣除其他作业的承诺量。
function reworkRemaining(tasks: StationTask[], quality: Quality, currentTaskId?: string) {
  let used = exact(0n);
  for (const task of tasks) {
    if (task.id === currentTaskId || task.process !== "rework" || task.qualityId !== quality.id || task.state === "draft") continue;
    const lines = task.state === "cancelled" ? task.completed : task.lines;
    for (const line of lines) if (line.positionId === quality.positionId) used = add(used, decimal(line.quantity));
  }
  return subtract(decimal(quality.quantity), used);
}

/** 返工沿存储的接收合同查原隔离。跨合同交接中，场站作业本身仍归上段原存储单。 */
export async function projectReworkOptionsIn(workflow: HandoversWorkflow, context: HandoversContext, stay: StationStay, currentTaskId?: string) {
  const transfer = stay.projectTransfer;
  if (!transfer || stay.reverseTransfer || stay.state !== "received" || !stay.handoverId || stay.tenantId !== context.access.tenantId
    || transfer.receiverEnterpriseId !== stay.operatorEnterpriseId || transfer.source.orderId !== stay.orderId)
    planConflict("项目返工须沿本企业已实收的场站存储和原交接办理");
  const order = await workflow.order(context, transfer.receiver.orderId);
  if (order.projectScope?.projectId !== transfer.receiver.projectId || order.payload.kind !== "transport")
    planConflict("返工检验与当前项目接收合同不符");
  const snapshot = await projectInspectionFactsIn(workflow, context, order);
  const qualities = await context.store.handovers.records(order.id, "quality");
  const tasks = await context.store.handovers.stationRecords(stay.stationId, "task");
  const options = [];
  for (const positionId of stay.positionIds) {
    const holds = snapshot.facts.holds.filter(row => row.positionId === positionId && row.state === "frozen"
      && row.contractId === order.id && row.responsibleEnterpriseId === stay.operatorEnterpriseId);
    if (!holds.length) continue;
    const source = await projectInspectionSourceIn(workflow, context, stay.operatorEnterpriseId, order, positionId, snapshot);
    const { position, handover } = source;
    if (!handover || !("stationStayId" in handover) || handover.id !== stay.handoverId || handover.stationStayId !== stay.id
      || handover.waybillId !== stay.waybillId || handover.node.id !== stay.node.id || handover.node.version !== stay.node.version
      || handover.state !== "confirmed" || !handover.projectTransfer || requestFingerprint(handover.projectTransfer) !== requestFingerprint(transfer))
      planConflict("项目返工位置不属于本次已确认的场站交接");
    const cargo = order.payload.cargo.find(row => row.lineId === position.lineId && row.unit === position.unit);
    if (!cargo) planConflict("项目返工货物与接收合同计量依据不符");
    for (const hold of holds) {
      const quality = currentInspection(qualities, hold);
      if (!quality) continue;
      if (hold.lineId !== position.lineId || hold.unit !== position.unit || hold.projectId !== position.projectId
        || quality.isolationSourceId !== quality.rootQualityId && !isReceivedHold(source, hold))
        planConflict("返工隔离与原检验货位不符");
      const remaining = reworkRemaining(tasks, quality, currentTaskId);
      if (compare(remaining, exact(0n)) <= 0) continue;
      options.push({ id: position.id, revision: position.revision, lineId: position.lineId, title: cargo.title, quantity: position.quantity,
        unit: position.unit, rework: { batchId: position.batchId, qualityId: quality.id, isolated: hold.quantity, remaining: quantity(remaining) } });
    }
  }
  return options.sort((a, b) => a.rework.qualityId.localeCompare(b.rework.qualityId));
}

export class ProjectQualitySources {
  constructor(readonly handovers: Pick<MultimodalHandoversService, "workflow">) {}
  page(principal: CorePrincipal, enterpriseId: string, orderId: string, input: unknown) {
    const query = ProjectQualityQuery.parse(input); Id.parse(orderId); const { workflow } = this.handovers;
    return workflow.execution.run({ principal, permission: "handovers:read", purpose: "business", write: false, startsNewBusiness: false }, async (store, access) => {
      const context = workflow.context(principal, { store, access }); await workflow.enterprise(context, enterpriseId, "handovers:read");
      const order = await workflow.order(context, orderId), snapshot = await projectInspectionFactsIn(workflow, context, order), { project, facts } = snapshot,
        related = facts.positions.filter(value => value.contractId === order.id && value.custodianEnterpriseId === enterpriseId);
      if (order.enterpriseId !== enterpriseId && !related.length) handoverDenied("本企业没有该合同已实收的项目保管关系");
      const candidates = related.filter(value => (!query.positionId || value.id === query.positionId)
        && value.location.kind === "node" && compare(decimal(value.quantity), exact(0n)) > 0)
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0), rows: ProjectQualitySourceRow[] = [],
        qualities = await store.handovers.records(order.id, "quality");
      for (const position of candidates.slice(query.offset, query.offset + query.limit)) {
        if (position.location.kind !== "node") planConflict("原项目位置不是节点保管");
        const available = positionAvailability(position, facts.reservations, facts.holds), holds: ProjectQualitySourceRow["holds"] = [];
        let source: Awaited<ReturnType<typeof projectInspectionSourceIn>> | undefined, reasons: string[] = [];
        try { source = await projectInspectionSourceIn(workflow, context, enterpriseId, order, position.id, snapshot); }
        catch (error) { if (!(error instanceof MultimodalError) || error.code !== "state_conflict") throw error; reasons = [error.message]; }
        for (const hold of facts.holds.filter(value => value.positionId === position.id && value.state === "frozen" && value.contractId === order.id
          && value.responsibleEnterpriseId === enterpriseId && value.sourceId)) {
          const latest = currentInspection(qualities, hold);
          if (source && (latest || isReceivedHold(source, hold))) holds.push(ProjectQualityHoldSource.parse({ id: hold.id, revision: hold.revision, quantity: hold.quantity, sourceId: hold.sourceId,
            kind: latest ? "quality" : "handover", qualityId: latest?.id ?? null }));
        }
        const cargo = order.payload.kind === "transport" ? order.payload.cargo.find(value => value.lineId === position.lineId && value.unit === position.unit) : undefined;
        if (!cargo) planConflict("原项目检验货物不属于本合同货物行");
        rows.push(ProjectQualitySourceRow.parse({ id: position.id, revision: position.revision, lineId: position.lineId, batchId: position.batchId, title: cargo.title, unit: position.unit,
          quantity: position.quantity, available: quantity(available.free), reserved: quantity(available.reserved), frozen: quantity(available.frozen), node: position.location.node,
          receivedAt: source?.receivedAt ?? null, modes: source?.modes ?? [], status: source ? "available" : "needs_reconciliation", reasons, holds }));
      }
      await workflow.enterprise(context, enterpriseId, "handovers:read");
      return ProjectQualitySourcesPage.parse({ enterpriseId, orderId, orderNumber: order.internalNumber, projectId: project.id, projectRevision: project.revision, total: candidates.length,
        offset: query.offset, limit: query.limit, rows });
    });
  }
}
