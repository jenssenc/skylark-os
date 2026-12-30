/** 共同计划和逐段结果按当前授权读取。协调方只能查询本方保管明细，跨企业交接按批次展示实收。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import { MultimodalError } from "../contracts";
import { ProjectCargoView, ProjectContractProgress, ProjectPlansOverview } from "./project-contracts";
import type { PlansWorkflow } from "./context";
import type { PlansContext } from "./ports";
import { planDenied } from "./context";
import { ProjectPlansWorkflow, visibleApproval, visibleProjectPlan } from "./project-context";
import { ProjectPlansVersions } from "./project-plans";
import { ProjectPlansCargo } from "./project-cargo";
import { prepareProjectPlan } from "./project-preparation";
import { planConflict } from "./rules";
import { ProjectCargoExecutionTransactions } from "./project-execution";
import { ProjectHandoverCargoTransactions, projectHandoverProgress } from "./project-handover";
import { EnterpriseProjectPage, EnterpriseProjectSummary, ProjectDirectoryQuery } from "../orders/project-directory-contracts";
import { effectiveOrderAllocations } from "../orders/contract-obligations";
import { validateProjectPlan } from "./project-rules";
import { projectCoordinationStatus } from "../orders/project-coordination-rules";
export class MultimodalProjectPlansService {
  readonly workflow: ProjectPlansWorkflow;
  readonly plans: ProjectPlansVersions;
  readonly cargo: ProjectPlansCargo;
  readonly execution: ProjectCargoExecutionTransactions;
  readonly handovers: ProjectHandoverCargoTransactions;
  constructor(original: PlansWorkflow) { this.workflow = new ProjectPlansWorkflow(original); this.plans = new ProjectPlansVersions(this.workflow); this.cargo = new ProjectPlansCargo(this.workflow); this.execution = new ProjectCargoExecutionTransactions(this.workflow); this.handovers = new ProjectHandoverCargoTransactions(this.workflow); }
  assertReceipt(...args: Parameters<ProjectPlansWorkflow["assertReceipt"]>) { return this.workflow.assertReceipt(...args); }
  private read<Result>(principal: CorePrincipal, enterpriseId: string, work: (context: Parameters<ProjectPlansWorkflow["authority"]>[0]) => Promise<Result>) {
    const workflow = this.workflow.original;
    return workflow.execution.run({ principal, permission: "plans:read", purpose: "business" }, async (store, access) => {
      const context = workflow.context(principal, { store, access }); await workflow.enterprise(context, enterpriseId, "plans:read"); return work(context);
    });
  }
  page(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const query = ProjectDirectoryQuery.parse(input);
    return this.read(principal, enterpriseId, async context => {
      const at = this.workflow.clock(), page = await context.store.orders.projectPage(enterpriseId, query, at), rows: EnterpriseProjectSummary[] = [];
      for (const project of page.rows) {
        if (project.tenantId !== context.access.tenantId) planDenied("项目目录不能跨当前租户读取");
        const orders = await this.workflow.orders(context, project, true), own = orders.filter(value => value.enterpriseId === enterpriseId),
          coordinates = this.workflow.coordinator(project, enterpriseId, orders, at), relations: EnterpriseProjectSummary["relations"] = [];
        if (coordinates && project.mode === "MULTI_DIRECT") await this.workflow.assertAcceptedCoordinatorIn(context, project);
        const recipient = project.mode === "MULTI_DIRECT" && project.coordinator?.enterpriseId === enterpriseId;
        if (coordinates) relations.push(project.mode === "SINGLE_LEAD" ? "lead" : "coordinator");
        else if (recipient) relations.push("coordination_recipient");
        if (own.length) relations.push("seller");
        const explicitCoordination = coordinates && project.mode === "MULTI_DIRECT";
        if (!relations.length || query.relation === "coordinated" && !explicitCoordination || query.relation === "coordination_requests" && !recipient || query.relation === "contract" && !own.length)
          planDenied("当前企业的项目协调或原合同关系已变化，请刷新目录");
        rows.push(EnterpriseProjectSummary.parse({ id: project.id, number: project.number, mode: project.mode, state: project.state, revision: project.revision,
          updatedAt: project.updatedAt, relations, ownContractCount: own.length, coordinationUntil: recipient ? project.coordinator!.validUntil : null,
          coordinationStatus: recipient ? projectCoordinationStatus(project.coordinator!, at) : null }));
      }
      return EnterpriseProjectPage.parse({ rows, total: page.total });
    });
  }
  overview(principal: CorePrincipal, enterpriseId: string, projectId: string) {
    return this.read(principal, enterpriseId, async context => {
      const { project, orders, coordinates } = await this.workflow.authority(context, enterpriseId, projectId, false, true);
      const supervision = context.access.supervisionRead && context.access.dataScope === "all", all = coordinates || supervision;
      const contracts = orders.filter(value => all || value.enterpriseId === enterpriseId), ids = new Set(contracts.map(value => value.id));
      const plans = await context.store.transportPlans.projects.records(projectId, "plan");
      await this.workflow.assertCurrentRead(context, enterpriseId, project, coordinates);
      return ProjectPlansOverview.parse({ projectId, projectRevision: project.revision, mode: project.mode, visibility: all ? "coordination" : "contract",
        contracts: contracts.map(value => ({ orderId: value.id, number: value.internalNumber, scopeTitle: value.projectScope!.service.title, scopeId: value.projectScope!.scopeId,
          scopeRevision: value.projectScope!.scopeRevision, orderRevision: value.revision, quoteId: value.quoteId, quoteVersion: value.quoteVersion,
          cargo: effectiveOrderAllocations(value).map(line => ({ ...line, title: value.payload.kind === "transport" ? value.payload.cargo.find(cargo => cargo.lineId === line.lineId)!.title : "原合同货物" })), own: value.enterpriseId === enterpriseId })),
        plans: plans.map(value => { const bindings = value.bindings.filter(binding => ids.has(binding.orderId)), flows = new Set(bindings.flatMap(binding => binding.flowIds)),
          segments = new Set(value.flows.filter(flow => flows.has(flow.id)).map(flow => flow.segmentId));
          let contractBasisCurrent = true;
          try { validateProjectPlan(value, project, orders); }
          catch (error) { if (error instanceof MultimodalError && error.code === "state_conflict") contractBasisCurrent = false; else throw error; }
          return { id: value.id, revision: value.revision, version: value.version, state: value.state, contractBasisCurrent, segments: value.segments.filter(segment => segments.has(segment.id)),
            flows: value.flows.filter(flow => flows.has(flow.id)).map(({ id, title, segmentId, sources, cargo }) => ({ id, title, segmentId, cargo,
              originLines: sources.length ? [] : cargo.map(({ lineId, unit }) => ({ lineId, unit })) })),
            bindings, approvals: value.approvals.filter(approval => ids.has(approval.orderId))
              .map(approval => supervision ? approval : visibleApproval(approval, enterpriseId)) }; }) });
    });
  }
  prepare(principal: CorePrincipal, enterpriseId: string, projectId: string) {
    return this.read(principal, enterpriseId, async context => {
      const { project, orders } = await this.workflow.authority(context, enterpriseId, projectId, true);
      const plans = await context.store.transportPlans.projects.records(projectId, "plan"), current = plans.filter(value => value.state === "confirmed");
      if (plans.some(value => value.state === "draft")) planConflict("已有共同计划草稿，请编辑原稿，不能另建后继");
      if (current.length > 1 || plans.length && current.length !== 1) planConflict("原共同计划没有唯一当前版本，须核原结果");
      await this.workflow.assertCurrentRead(context, enterpriseId, project, true);
      return prepareProjectPlan(project, orders, current[0]);
    });
  }
  plan(principal: CorePrincipal, enterpriseId: string, id: string) {
    return this.read(principal, enterpriseId, async context => {
      const plan = await this.workflow.get(context, "plan", id);
      const { project, coordinates } = await this.workflow.authority(context, enterpriseId, plan.projectId, false, true);
      const supervision = context.access.supervisionRead && context.access.dataScope === "all";
      if (!coordinates && !supervision) planDenied("完整共同计划仅向当前协调方开放，承接方请读自己的计划范围");
      await this.workflow.assertCurrentRead(context, enterpriseId, project, coordinates);
      return supervision ? plan : visibleProjectPlan(plan, enterpriseId, project);
    });
  }
  private async cargoScopeIn(context: PlansContext, enterpriseId: string, projectId: string) {
    const { project, orders, coordinates } = await this.workflow.authority(context, enterpriseId, projectId, false, true);
    const contracts = new Set(orders.filter(value => value.enterpriseId === enterpriseId).map(value => value.id));
    const supervision = context.access.supervisionRead && context.access.dataScope === "all";
    const visible = (position: { custodianEnterpriseId: string; contractId: string }) =>
      supervision || position.custodianEnterpriseId === enterpriseId && contracts.has(position.contractId);
    return { project, orders, coordinates, supervision, contracts, visible };
  }
  async assertPositionReadIn(context: PlansContext, enterpriseId: string, positionId: string) {
    await this.workflow.original.enterprise(context, enterpriseId, "plans:read");
    const position = await this.workflow.get(context, "position", positionId);
    const scope = await this.cargoScopeIn(context, enterpriseId, position.projectId);
    if (position.custodianEnterpriseId !== enterpriseId || !scope.visible(position)) planDenied("原项目货位不在当前企业保管和合同范围");
  }
  ledger(principal: CorePrincipal, enterpriseId: string, projectId: string) {
    return this.read(principal, enterpriseId, async context => {
      const scope = await this.cargoScopeIn(context, enterpriseId, projectId);
      const { project, orders, coordinates, supervision } = scope;
      const { ledger, movements } = await this.cargo.ledgerFactsIn(context, projectId);
      if (ledger.projectRevision !== project.revision) planConflict("项目已变化，请重新读取货物账");
      const positions = ledger.positions.filter(scope.visible), ids = new Set(positions.map(value => value.id));
      const reservations = ledger.reservations.filter(value => supervision || value.executorEnterpriseId === enterpriseId && scope.contracts.has(value.contractId));
      const holds = ledger.holds.filter(value => supervision || ids.has(value.positionId) && value.responsibleEnterpriseId === enterpriseId
        && scope.contracts.has(value.contractId));
      if (!coordinates && !supervision) {
        await this.workflow.assertCurrentRead(context, enterpriseId, project, false);
        return ProjectCargoView.parse({ visibility: "contract", projectId, positions, reservations, holds });
      }

      const readProgress = this.workflow.dependencies().progressIn;
      const progress: ProjectContractProgress[] = [];
      if (readProgress) {
        for (const order of orders) {
          const row = ProjectContractProgress.parse(await readProgress(context, projectId, order.id));
          if (row.orderId !== order.id || row.orderRevision !== order.revision) planConflict("合同版本已变化，请重新读取履约进度");
          progress.push(row);
        }
      }
      const plans = await context.store.transportPlans.projects.records(projectId, "plan");
      const active = plans.filter(value => value.state === "confirmed");
      if (active.length > 1) planConflict("共同计划缺少唯一确认版");
      let handovers: ReturnType<typeof projectHandoverProgress> | undefined;
      if (active.length) {
        // 合同调整与后继计划之间仍可读原项目账，不能把旧版份额当成当前待交量。
        try {
          validateProjectPlan(active[0], project, orders);
          handovers = projectHandoverProgress(active[0], plans, movements);
        } catch (error) {
          if (!(error instanceof MultimodalError && error.code === "state_conflict")) throw error;
        }
      }
      await this.workflow.assertCurrentRead(context, enterpriseId, project, coordinates);
      return ProjectCargoView.parse({ visibility: "coordination", ledger: { ...ledger, positions, reservations, holds },
        progress: readProgress ? progress : undefined, handovers });
    });
  }
}
