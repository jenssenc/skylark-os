/** 保单仅登记有据原件；覆盖取原合同/项目计划和货物，跨合同只投影客户明示共享的最小覆盖事实。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import type { Order } from "../orders/contracts";
import type { CargoLine, PlanSegment } from "../transport-plans/contracts";
import { compare, decimal, exact, fromMoney } from "../billing/decimal";
import { expectPlanRevision } from "../transport-plans/context";
import { planConflict, positive, segmentCargo } from "../transport-plans/rules";
import { contractSegmentCargo } from "../transport-plans/project-rules";
import { ExceptionAction } from "./contracts";
import { CancelInsurancePolicy, InsuranceCoverageQuery, InsuranceCoverageSchema, InsuranceOptionsSchema, InsurancePolicySchema, PolicyFields,
  SaveInsurancePolicy, VerifyInsurancePolicy, type InsuranceCoverage, type InsuranceOptions, type InsurancePolicy } from "./insurance-contracts";
import { exceptionDenied, type ExceptionsWorkflow } from "./context";
import type { ExceptionsContext } from "./ports";

type CoverageRow = { segment: PlanSegment; cargo: CargoLine[]; fromAt: string; untilAt: string };

function coversSegment(policy: InsurancePolicy, segment: PlanSegment) {
  return policy.plan.segments.some(value => value.id === segment.id && value.mode === segment.mode
    && value.from.id === segment.from.id && value.from.version === segment.from.version
    && value.to.id === segment.to.id && value.to.version === segment.to.version);
}

/** 一份保单需同时覆盖本行货量与期间。不能拼接多份不足的登记或泄露未匹配的保单原件。 */
function coverageForLine(row: CoverageRow, line: CargoLine, title: string, policies: InsurancePolicy[], warnings: string[]) {
  const matches: InsuranceCoverage["segments"][number]["cargo"][number]["policies"] = [];
  const gaps = new Set<string>();
  for (const policy of policies) {
    const insured = policy.cargo.find(value => value.lineId === line.lineId && value.unit === line.unit);
    if (!insured) continue;
    if (policy.cancellation && Date.parse(policy.cancellation.effectiveAt) <= Date.parse(row.untilAt)) {
      gaps.add("撤保已在运输结束前或结束时生效");
      continue;
    }
    const sufficient = compare(decimal(insured.quantity), decimal(line.quantity)) >= 0;
    const fullPeriod = Date.parse(policy.validFrom) <= Date.parse(row.fromAt) && Date.parse(policy.validUntil) >= Date.parse(row.untilAt);
    if (!sufficient) gaps.add("保单货量不足");
    if (!fullPeriod) gaps.add("保险期间未覆盖完整运输时段");
    if (!sufficient || !fullPeriod) continue;
    matches.push({ id: policy.id, revision: policy.revision, policyNumber: policy.policyNumber, insurer: policy.insurer.legalName,
      scope: policy.scope, status: policy.verification ? "documented_scope" : "pending_verification",
      deductible: policy.deductible, exclusions: policy.exclusions });
  }
  if (!matches.length) {
    const reason = gaps.size ? [...gaps].join("、") : "未取得该段及货物的相符保单";
    warnings.push(`${row.segment.title} · ${title} 的保险未落实。${reason}。`);
  }
  const status = matches.some(value => value.status === "documented_scope") ? "documented_scope" : matches.length ? "pending_verification" : "uncovered";
  return { lineId: line.lineId, unit: line.unit, quantity: line.quantity, title, status, policies: matches };
}

export class TransportInsurance {
  constructor(readonly workflow: ExceptionsWorkflow) {}
  private async authority(context: ExceptionsContext, order: Order, enterpriseId: string | null, write = false) {
    if (enterpriseId === null) await this.workflow.customer(context, order, write);
    else await this.workflow.owner(context, order, enterpriseId, write ? "exceptions:manage" : "exceptions:read", write);
  }
  private async basisIn(context: ExceptionsContext, order: Order, scope: InsurancePolicy["scope"]) {
    const project = await this.workflow.project(context, order);
    if (order.payload.kind !== "transport") return planConflict("保单须对应真实运输货物");
    if (scope === "project" && !project) planConflict("旧合同不能伪造共同项目保单");
    const requester = project && context.principal.audience === "client" && project.requesterUserId === context.access.userId;
    if (scope === "project" && !requester) exceptionDenied("项目统一保单须由原项目货主办理");
    const current = project ? await context.store.transportPlans.projects.records(project.id, "plan") : await context.store.transportPlans.records(order.id, "plan");
    const plans: InsuranceOptions["plans"] = [], rows: CoverageRow[] = [];
    for (const plan of current) {
      if (plan.state !== "confirmed") continue;
      const segments: PlanSegment[] = [];
      for (const segment of plan.segments) {
        const service = order.projectScope?.service;
        if (scope === "contract" && service && service.category !== "full_transport" && service.segmentId !== segment.id) continue;
        // 同一运输段可由几份直签合同分担，只核本合同绑定的批次流。
        const cargo = "bindings" in plan && scope === "contract" ? contractSegmentCargo(plan, order.id, segment.id) : segmentCargo(plan, segment.id);
        if (!cargo.length) continue;
        segments.push(segment);
        rows.push({ segment, cargo, fromAt: segment.departureFrom, untilAt: segment.arrivalUntil });
      }
      if (segments.length) plans.push({ kind: project ? "project" : "contract", id: plan.id, revision: plan.revision, version: plan.version, segments });
    }
    const cargo = scope === "project" && project ? project.cargo : order.allocations.map(value => {
      const original = order.payload.kind === "transport" ? order.payload.cargo.find(line => line.lineId === value.lineId) : undefined;
      if (!original) return planConflict("合同约定货物分配缺少原口径");
      return { ...value, unit: original.unit };
    });
    const options = InsuranceOptionsSchema.parse({ orderId: order.id, orderRevision: order.revision, projectId: project?.id ?? null,
      scopes: requester ? ["contract", "project"] : ["contract"],
      plans, cargo: cargo.map(value => ({ lineId: value.lineId, unit: value.unit, quantity: value.quantity,
        title: order.payload.kind === "transport" ? order.payload.cargo.find(line => line.lineId === value.lineId)?.title ?? value.lineId : value.lineId })) });
    return { options, rows };
  }
  options(principal: CorePrincipal, enterpriseId: string | null, orderId: string, scope: InsurancePolicy["scope"] = "contract") {
    return this.workflow.execution.run({ principal, permission: enterpriseId ? "exceptions:read" : "orders:self", purpose: "business" }, async (store, access) => {
      const context = this.workflow.context(principal, { store, access }), order = await this.workflow.order(context, orderId);
      await this.authority(context, order, enterpriseId);
      if (scope === "project" && enterpriseId !== null) exceptionDenied("企业本合同入口不取得全项目投保资料，项目统一保单由货主登记");
      return (await this.basisIn(context, order, scope)).options;
    });
  }
  private fields(fields: InsurancePolicy | ReturnType<typeof SaveInsurancePolicy.parse>) {
    if (Date.parse(fields.validFrom) >= Date.parse(fields.validUntil) || Date.parse(fields.issuedAt) > this.workflow.clock().getTime()
      || compare(fromMoney(fields.insuredValue), exact(0n)) <= 0) planConflict("保单期间须有效、保险价值须大于零，签发时间不能在未来");
  }
  save(principal: CorePrincipal, enterpriseId: string | null, input: unknown) {
    const command = SaveInsurancePolicy.parse(input);
    return this.workflow.change(principal, enterpriseId, enterpriseId ? "exceptions:manage" : "orders:self", "save_policy", command.id ?? null, command, async context => {
      const order = await this.workflow.order(context, command.orderId); await this.authority(context, order, enterpriseId, true);
      expectPlanRevision(order, command.expectedOrderRevision); this.fields(command);
      if (order.state !== "customer_confirmed") planConflict("须先具有原客户已确认合同");
      const previous = command.id ? await this.workflow.get(context, "policy", command.id) : undefined; expectPlanRevision(previous, command.expectedRevision);
      if (previous && (previous.orderId !== order.id || previous.state !== "draft" || previous.sourceEnterpriseId !== enterpriseId
        || previous.createdBy !== context.access.userId || previous.scope !== command.scope)) exceptionDenied("仅原登记人可编辑原范围保单草稿");
      const { options } = await this.basisIn(context, order, command.scope);
      if (!options.scopes.includes(command.scope) || command.shareCoverageWithProject !== (command.scope === "project"))
        exceptionDenied("项目统一保单须由货主明确同意向项目各合同方共享最小覆盖信息；协调授权不代替此同意");
      const plan = options.plans.find(value => value.id === command.planId); expectPlanRevision(plan, command.expectedPlanRevision);
      if (!plan || new Set(command.segmentIds).size !== command.segmentIds.length || command.segmentIds.some(id => !plan.segments.some(segment => segment.id === id)))
        planConflict("覆盖段须选择原已确认计划中的实际范围");
      if (new Set(command.cargo.map(value => value.lineId)).size !== command.cargo.length) planConflict("保单货物行不能重复");
      for (const line of command.cargo) {
        const original = options.cargo.find(value => value.lineId === line.lineId);
        if (!original || original.unit !== line.unit || compare(positive(line.quantity, line.unit), decimal(original.quantity)) > 0) planConflict("保单货物须沿原合同或项目口径且不超约定量");
      }
      const value = InsurancePolicySchema.parse({ ...PolicyFields.strip().parse(command), ...this.workflow.stamp(context, order, order.enterpriseId, previous), state: "draft",
        scope: command.scope, sourceEnterpriseId: enterpriseId, shareCoverageWithProject: command.shareCoverageWithProject,
        plan: { ...plan!, segments: plan!.segments.filter(segment => command.segmentIds.includes(segment.id)) }, cargo: command.cargo,
        verification: null, cancellation: null, withdrawalEvidence: null, externalConnection: "not_connected" });
      await context.store.exceptions.save({ kind: "policy", value }, command.expectedRevision);
      return this.workflow.result(context, order, enterpriseId, command.operationId, "save_policy", [{ kind: "policy", value }]);
    });
  }
  verify(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) {
    const command = VerifyInsurancePolicy.parse(input);
    return this.workflow.change(principal, enterpriseId, "exceptions:confirm", "verify_policy", id, command, async context => {
      const previous = await this.workflow.get(context, "policy", id), order = await this.workflow.order(context, previous.orderId);
      await this.workflow.owner(context, order, enterpriseId, "exceptions:confirm", true); expectPlanRevision(previous, command.expectedRevision); this.fields(previous);
      if (previous.state !== "draft" || Date.parse(command.issuerConfirmedAt) < Date.parse(previous.issuedAt)
        || Date.parse(command.issuerConfirmedAt) > this.workflow.clock().getTime()) planConflict("核验须来自原草稿及真实保险人确认，时间不得早于签发或晚于当前");
      const source = previous.plan.kind === "project" ? await context.store.transportPlans.projects.get("plan", previous.plan.id) : await context.store.transportPlans.get("plan", previous.plan.id);
      if (!source || source.tenantId !== context.access.tenantId || source.revision !== previous.plan.revision || source.state !== "confirmed"
        || ("projectId" in source ? source.projectId !== previous.projectId : source.orderId !== order.id)) planConflict("保单登记后原计划已变化，须由原登记人重新核对草稿范围");
      const value = InsurancePolicySchema.parse({ ...previous, ...this.workflow.stamp(context, order, order.enterpriseId, previous), state: "documented",
        verification: { verifiedBy: context.access.userId, verifiedAt: this.workflow.clock().toISOString(), issuerConfirmedAt: command.issuerConfirmedAt,
          documentReference: command.documentReference, evidence: command.evidence } });
      await context.store.exceptions.save({ kind: "policy", value }, previous.revision);
      const receipt = this.workflow.result(context, order, enterpriseId, command.operationId, "verify_policy", [{ kind: "policy", value }]);
      await this.workflow.event(context, receipt, "policy_documented", command.evidence); return receipt;
    });
  }
  cancel(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) {
    const command = CancelInsurancePolicy.parse(input);
    return this.workflow.change(principal, enterpriseId, "exceptions:confirm", "cancel_policy", id, command, async context => {
      const previous = await this.workflow.get(context, "policy", id), order = await this.workflow.order(context, previous.orderId);
      await this.workflow.owner(context, order, enterpriseId, "exceptions:confirm", true); expectPlanRevision(previous, command.expectedRevision);
      if (previous.state !== "documented" || !previous.verification || Date.parse(command.effectiveAt) < Date.parse(previous.issuedAt)
        || Date.parse(command.effectiveAt) > this.workflow.clock().getTime()) planConflict("只能登记原保险人已生效撤销凭据，不能把取消申请当作撤保成功");
      const value = InsurancePolicySchema.parse({ ...previous, ...this.workflow.stamp(context, order, order.enterpriseId, previous), state: "cancelled",
        cancellation: { effectiveAt: command.effectiveAt, recordedBy: context.access.userId, recordedAt: this.workflow.clock().toISOString(), documentReference: command.documentReference, evidence: command.evidence } });
      await context.store.exceptions.save({ kind: "policy", value }, previous.revision);
      const receipt = this.workflow.result(context, order, enterpriseId, command.operationId, "cancel_policy", [{ kind: "policy", value }]);
      await this.workflow.event(context, receipt, "policy_cancelled", command.evidence); return receipt;
    });
  }
  withdraw(principal: CorePrincipal, enterpriseId: string | null, id: string, input: unknown) {
    const command = ExceptionAction.parse(input);
    return this.workflow.change(principal, enterpriseId, enterpriseId ? "exceptions:manage" : "orders:self", "withdraw_policy", id, command, async context => {
      const previous = await this.workflow.get(context, "policy", id), order = await this.workflow.order(context, previous.orderId);
      await this.authority(context, order, enterpriseId, true); expectPlanRevision(previous, command.expectedRevision);
      if (previous.state !== "draft" || previous.sourceEnterpriseId !== enterpriseId || previous.createdBy !== context.access.userId) exceptionDenied("只能撤回本人原草稿；已核保单须登记真实撤保凭据");
      const value = InsurancePolicySchema.parse({ ...previous, ...this.workflow.stamp(context, order, order.enterpriseId, previous), state: "withdrawn", withdrawalEvidence: command.evidence });
      await context.store.exceptions.save({ kind: "policy", value }, previous.revision);
      return this.workflow.result(context, order, enterpriseId, command.operationId, "withdraw_policy", [{ kind: "policy", value }]);
    });
  }
  coverage(principal: CorePrincipal, enterpriseId: string | null, input: unknown) {
    const command = InsuranceCoverageQuery.parse(input);
    return this.workflow.execution.run({ principal, permission: enterpriseId ? "exceptions:read" : "orders:self", purpose: "business" }, async (store, access) => {
      const context = this.workflow.context(principal, { store, access }), order = await this.workflow.order(context, command.orderId);
      await this.authority(context, order, enterpriseId); return this.coverageIn(context, order, command.waybillId);
    });
  }
  /** 调用者先复权原合同；跨合同仅返回货主已共享的覆盖摘要，不给保额、被保险人或原件。 */
  async coverageIn(context: ExceptionsContext, order: Order, waybillId?: string): Promise<InsuranceCoverage> {
    this.workflow.context(context.principal, context);
    const { options, rows: planned } = await this.basisIn(context, order, "contract");
    let rows = planned;
    const evaluatedAt = this.workflow.clock().toISOString(), warnings: string[] = [];
    if (waybillId) {
      const scope = await this.workflow.waybill(context, waybillId), { waybill, segment } = scope;
      if (scope.order.id !== order.id || segment.id !== waybill.segmentId) planConflict("保险核对运单须属于本合同真实计划段");
      // 迟到的在途运单至少核至当前时刻，不能把计划终点当成已经到达。
      const overdue = waybill.departedAt && !waybill.arrivedAt && Date.parse(evaluatedAt) > Date.parse(segment.arrivalUntil);
      if (overdue) warnings.push("本运单已过计划到达时间，保险期间暂核至本次查询时刻。实际到达后请重新核对。");
      rows = [{ segment, cargo: waybill.cargo, fromAt: waybill.departedAt ?? segment.departureFrom,
        untilAt: waybill.arrivedAt ?? (overdue ? evaluatedAt : segment.arrivalUntil) }];
    }
    const policies = (await context.store.exceptions.policies(order.id, options.projectId)).filter(policy =>
      policy.tenantId === context.access.tenantId && policy.customerUserId === order.customerUserId && policy.state !== "withdrawn"
      && (policy.scope === "contract" ? policy.orderId === order.id
        : options.projectId !== null && policy.projectId === options.projectId && policy.shareCoverageWithProject));
    if (!rows.length) warnings.push("尚无可核对的已确认运输计划，不能判断保险覆盖。");
    const titles = new Map(options.cargo.map(line => [line.lineId, line.title]));
    const segments = rows.map(row => {
      const eligible = policies.filter(policy => coversSegment(policy, row.segment));
      return { segmentId: row.segment.id, title: row.segment.title, fromAt: row.fromAt, untilAt: row.untilAt,
        cargo: row.cargo.map(line => coverageForLine(row, line, titles.get(line.lineId) ?? line.lineId, eligible, warnings)) };
    });
    if (segments.some(segment => segment.cargo.some(line => line.status === "pending_verification"))) warnings.push("部分保单仍待核验保险人原件，登记不代表承保成立。");
    warnings.push("保险人接口未连接；覆盖仅按原件、货物和期间核对，免赔与除外仍以原条款及实际理赔核定为准。");
    return InsuranceCoverageSchema.parse({ orderId: order.id, projectId: options.projectId, evaluatedAt, externalConnection: "not_connected", segments, warnings });
  }
}
