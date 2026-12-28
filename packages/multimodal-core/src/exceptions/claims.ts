/** 索赔申请、责任企业方案和对方确认沿原事务；不自动裁决责任，不创建费用、付款或重复货物。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import { compare, decimal, exact, fromMoney } from "../billing/decimal";
import type { Order } from "../orders/contracts";
import type { CargoLine, Commission } from "../transport-plans/contracts";
import { expectPlanRevision } from "../transport-plans/context";
import { planConflict, positive, quantity, sumQuantity } from "../transport-plans/rules";
import { ExceptionAction, type Incident } from "./contracts";
import { ClaimFeeBasisSchema, ClaimFinanceStatusSchema, ClaimPreparationQuery, ClaimPreparationSchema, ClaimRequestFields, DecideTransportClaim, IncidentClaimsPage, IncidentClaimsQuery, OfferTransportClaim, OperatorClaimPreparation, RegisterClaimDecision,
  ReferencedClaimPolicyQuery, ReferencedClaimPolicyRecord, SubmitSupplierRecovery, SubmitTransportClaim, TransportClaimSchema, type ClaimFeeBasis, type TransportClaim } from "./claim-contracts";
import { exceptionDenied, type ExceptionsWorkflow } from "./context";
import type { ExceptionsContext } from "./ports";
import type { InsurancePolicy } from "./insurance-contracts";

export function claimPolicy(order: Order, policy: InsurancePolicy) {
  if (policy.tenantId !== order.tenantId || policy.customerUserId !== order.customerUserId || !policy.verification
    || !["documented", "cancelled"].includes(policy.state)) return false;
  if (policy.orderId === order.id) return policy.enterpriseId === order.enterpriseId;
  return policy.scope === "project" && policy.shareCoverageWithProject && Boolean(order.projectScope)
    && policy.projectId === order.projectScope?.projectId;
}

async function claimPolicyVersionIn(context: ExceptionsContext, order: Order, reference: NonNullable<TransportClaim["policy"]>) {
  const policy = await context.store.exceptions.version("policy", reference.id, reference.revision);
  if (!policy || policy.id !== reference.id || policy.revision !== reference.revision || !claimPolicy(order, policy))
    return planConflict("理赔引用须来自本合同或明示共享项目的准确已核保单版本；引用不自动判定保险责任");
  return policy;
}

/** 当前版本只作复权和归属核对。企业跨合同只能取共享条款，货主还须获权读取登记合同。 */
export async function referencedPolicyIn(workflow: ExceptionsWorkflow, context: ExceptionsContext, order: Order,
  reference: NonNullable<TransportClaim["policy"]>) {
  const current = await workflow.get(context, "policy", reference.id);
  const customer = context.principal.audience === "client";
  if (customer || current.orderId === order.id)
    await workflow.assertReadIn(context, { kind: "policy", value: current }, customer ? undefined : order.enterpriseId);
  if (!claimPolicy(order, current)) return exceptionDenied("原保单不在当前合同或项目共享范围内");
  const historical = await claimPolicyVersionIn(context, order, reference);
  if (current.id !== historical.id || current.revision < historical.revision || current.tenantId !== historical.tenantId
    || current.enterpriseId !== historical.enterpriseId || current.orderId !== historical.orderId || current.customerUserId !== historical.customerUserId
    || current.projectId !== historical.projectId || current.scope !== historical.scope || current.shareCoverageWithProject !== historical.shareCoverageWithProject
    || historical.projectId !== order.projectScope?.projectId)
    return planConflict("原保单历史与当前获权合同或项目范围不符");
  return historical;
}

/** 拒绝或要求改约也有回复时间。候选和正式追偿都须沿本合同真正接受过的委托。 */
function recoveryCommission(order: Order, value: Commission): value is Commission & { supplier: NonNullable<Commission["supplier"]> } {
  return value.tenantId === order.tenantId && value.orderId === order.id && value.enterpriseId === order.enterpriseId
    && value.arrangement === "delegated" && Boolean(value.supplier && value.issuedAt && value.respondedAt)
    && ["accepted", "cancel_pending", "cancelled"].includes(value.state)
    && value.projectScope?.projectId === order.projectScope?.projectId && value.projectScope?.scopeId === order.projectScope?.scopeId;
}

export function intersectCargo(lines: CargoLine[], source: CargoLine[]): CargoLine[] {
  return lines.flatMap(({ lineId, unit, quantity }) => {
    const other = source.find(line => line.lineId === lineId && line.unit === unit);
    if (!other) return [];
    const maximum = compare(decimal(quantity), decimal(other.quantity)) <= 0 ? quantity : other.quantity;
    return compare(decimal(maximum), exact(0n)) > 0 ? [{ lineId, unit, quantity: maximum }] : [];
  });
}

/** 分仓、分批可能在同一货物行留下多个位置。只合计原异常逐位置的数量，未逐行登记时沿原合同核量。 */
export function claimScope(order: Order, incident: Incident) {
  const payload = order.payload;
  if (payload.kind !== "transport" || incident.orderId !== order.id || incident.tenantId !== order.tenantId
    || incident.enterpriseId !== order.enterpriseId || incident.customerUserId !== order.customerUserId
    || incident.projectId !== order.projectScope?.projectId) planConflict("索赔须来自本运输合同的原异常");
  const cargo = order.allocations.map(allocation => {
    const original = payload.cargo.find(line => line.lineId === allocation.lineId);
    if (!original || original.unit !== allocation.unit) planConflict("索赔须有原合同货物和一致的计量单位");
    return { ...allocation, unit: original.unit, title: original.title };
  });
  if (new Set(incident.affected.map(line => line.positionId)).size !== incident.affected.length)
    planConflict("原异常存在重复货位，请核对原交接依据");
  const affected = cargo.flatMap(({ lineId, unit }) => {
    const rows = incident.affected.filter(line => line.lineId === lineId && line.unit === unit);
    return rows.length ? [{ lineId, unit, quantity: quantity(sumQuantity(rows, line => line.quantity)) }] : [];
  });
  const limits = incident.affected.length ? intersectCargo(cargo, affected) : cargo;
  return { cargo: cargo.filter(line => limits.some(value => value.lineId === line.lineId)), affected, limits };
}

function recoveryCargo(limits: CargoLine[], related: TransportClaim, commission: Commission) {
  return intersectCargo(intersectCargo(limits, related.cargo), commission.cargo);
}

function assertClaimCargo(lines: CargoLine[], limits: CargoLine[], message: string) {
  if (new Set(lines.map(line => line.lineId)).size !== lines.length) planConflict("索赔须定位互不重复的原合同货物");
  for (const line of lines) {
    const limit = limits.find(value => value.lineId === line.lineId && value.unit === line.unit);
    if (!limit || compare(positive(line.quantity, line.unit), decimal(limit.quantity)) > 0) planConflict(message);
  }
}

function currentClaims(claims: TransportClaim[], order: Order, incidentId: string) {
  return claims.filter(value => value.tenantId === order.tenantId && value.enterpriseId === order.enterpriseId
    && value.orderId === order.id && value.customerUserId === order.customerUserId && value.projectId === order.projectScope?.projectId
    && value.incidentId === incidentId && value.state !== "withdrawn" && value.state !== "rejected");
}

export class TransportClaims {
  constructor(readonly workflow: ExceptionsWorkflow) {}
  private async authority(context: ExceptionsContext, order: Order, enterpriseId: string | null, write = false) {
    if (enterpriseId === null) await this.workflow.customer(context, order, write);
    else await this.workflow.owner(context, order, enterpriseId, write ? "exceptions:manage" : "exceptions:read", write);
  }
  private amount(value: string) { if (compare(fromMoney(value), exact(0n)) <= 0) planConflict("申请或确认金额须大于零，不能用零冒充未知金额"); }
  private async parties(context: ExceptionsContext, order: Order, supplier?: NonNullable<Commission["supplier"]>) {
    const enterprise = await context.store.find(order.enterpriseId), party = await context.store.directory.party(order.enterpriseId, supplier?.id ?? order.customerId), original = order.acceptedQuote;
    if (!enterprise || enterprise.tenantId !== context.access.tenantId || !party || party.tenantId !== context.access.tenantId || party.enterpriseId !== order.enterpriseId
      || party.state === "deleted" || party.kind !== (supplier ? "carrier" : "customer")) planConflict("原合同责任主体或真实客户/供应商关系缺失");
    if (!original || original.seller.id !== order.enterpriseId || original.seller.tenantId !== order.tenantId || original.customer.id !== order.customerId
      || original.customer.enterpriseId !== order.enterpriseId || original.customer.tenantId !== order.tenantId) planConflict("索赔主体须具有原已接受合同快照，不能用当前目录补造历史卖方或客户");
    return { responsible: { kind: "organization" as const, legalName: original.seller.legalName, registrationCode: original.seller.creditCode,
      enterpriseId: original.seller.id, directoryPartyId: null, revision: original.seller.revision },
      // 旧委托快照未保存主体类别；只有同一原目录修订或明确企业关联才补可证类别，否则保留缺失供财务核实。
      counterparty: supplier ? { kind: party.revision === supplier.revision && party.legalName === supplier.legalName && party.registrationCode === supplier.registrationCode
        && party.linkedEnterpriseId === supplier.linkedEnterpriseId ? party.entityKind : supplier.linkedEnterpriseId ? "organization" as const : null,
        legalName: supplier.legalName, registrationCode: supplier.registrationCode,
        enterpriseId: supplier.linkedEnterpriseId, directoryPartyId: supplier.id, revision: supplier.revision }
        : { kind: original.customer.entityKind, legalName: original.customer.legalName, registrationCode: original.customer.registrationCode,
          enterpriseId: null, directoryPartyId: original.customer.id, revision: original.customer.revision } };
  }
  /** 只沿本人当前索赔及两份合同读权读取原引用修订，覆盖共享本身不授予保单正文读权。 */
  referencedPolicy(principal: CorePrincipal, claimId: string, input: unknown) {
    const query = ReferencedClaimPolicyQuery.parse(input), { workflow } = this;
    return workflow.execution.run({ principal, permission: "orders:self", purpose: "business", write: false, startsNewBusiness: false }, async (store, access) => {
      const context = workflow.context(principal, { store, access }); workflow.require(context, "orders:self");
      const claim = await workflow.get(context, "claim", claimId);
      await workflow.assertReadIn(context, { kind: "claim", value: claim });
      expectPlanRevision(claim, query.expectedClaimRevision);
      if (!claim.policy) planConflict("本索赔未引用保单");
      const order = await workflow.order(context, claim.orderId);
      const value = await referencedPolicyIn(workflow, context, order, claim.policy);
      return ReferencedClaimPolicyRecord.parse({ kind: "policy", value });
    });
  }
  async preparationIn(context: ExceptionsContext, order: Order, incidentId: string, enterpriseId: string | null, view?: "application") {
    const incident = await this.workflow.get(context, "incident", incidentId);
    const { cargo, affected, limits } = claimScope(order, incident);
    const policies = await context.store.exceptions.policies(order.id, order.projectScope?.projectId ?? null);
    const claims = enterpriseId ? currentClaims(await context.store.exceptions.records(order.id, "claim"), order, incidentId) : [];
    const confirmed = claims.filter(value => value.direction === "customer_compensation" && value.state === "confirmed"
      && value.offer && value.decision?.decision === "accept");
    // 占用按异常和原供应商判定。同一供应商的另一份委托也不能重复形成追偿。
    const occupied = new Set(claims.filter(value => value.direction === "supplier_recovery").map(value => value.counterparty.directoryPartyId));
    const commissions = enterpriseId ? (await context.store.transportPlans.records(order.id, "commission"))
      .filter(value => recoveryCommission(order, value)).filter(value => !occupied.has(value.supplier.id)) : [];
    const preparation = ClaimPreparationSchema.parse({ incidentId, incidentRevision: incident.revision, orderId: order.id, cargo,
      policies: policies.filter(value => claimPolicy(order, value)).map(value => ({ id: value.id, revision: value.revision, policyNumber: value.policyNumber })),
      commissions: commissions.map(value => ({ id: value.id, revision: value.revision, title: value.segment.title, supplier: value.supplier.legalName })),
      confirmedClaims: confirmed.map(value => ({ id: value.id, revision: value.revision, amount: value.offer!.amount })) });
    if (!enterpriseId || view !== "application") return preparation;
    const recoveries = confirmed.flatMap(claim => commissions.flatMap(commission => {
      const eligible = recoveryCargo(limits, claim, commission);
      return eligible.length ? [{ claimId: claim.id, commissionId: commission.id, cargo: eligible }] : [];
    }));
    return OperatorClaimPreparation.parse({ ...preparation, application: { affected, recoveries,
      existing: claims.map(value => ({ id: value.id, revision: value.revision, direction: value.direction,
        counterparty: value.counterparty.legalName, state: value.state })) } });
  }
  preparation(principal: CorePrincipal, enterpriseId: string | null, incidentId: string, input: unknown = {}) {
    const { view } = ClaimPreparationQuery.parse(input);
    return this.workflow.execution.run({ principal, permission: enterpriseId ? "exceptions:read" : "orders:self", purpose: "business" }, async (store, access) => {
      const context = this.workflow.context(principal, { store, access }), incident = await this.workflow.get(context, "incident", incidentId), order = await this.workflow.order(context, incident.orderId);
      await this.authority(context, order, enterpriseId); return this.preparationIn(context, order, incidentId, enterpriseId, view);
    });
  }
  submit(principal: CorePrincipal, enterpriseId: string | null, input: unknown) { return this.start(principal, enterpriseId, "customer_compensation", SubmitTransportClaim.parse(input)); }
  recover(principal: CorePrincipal, enterpriseId: string, input: unknown) { return this.start(principal, enterpriseId, "supplier_recovery", SubmitSupplierRecovery.parse(input)); }
  private start(principal: CorePrincipal, enterpriseId: string | null, direction: TransportClaim["direction"], command: ReturnType<typeof SubmitTransportClaim.parse> & Partial<ReturnType<typeof SubmitSupplierRecovery.parse>>) {
    return this.workflow.change(principal, enterpriseId, enterpriseId ? "exceptions:manage" : "orders:self", "submit_claim", command.incidentId, command, async context => {
      const incident = await this.workflow.get(context, "incident", command.incidentId), order = await this.workflow.order(context, incident.orderId);
      await this.authority(context, order, enterpriseId, true); expectPlanRevision(incident, command.expectedIncidentRevision);
      const { limits } = claimScope(order, incident);
      this.amount(command.requestedAmount);
      assertClaimCargo(command.cargo, limits, "索赔数量不能超过本合同分配或原异常涉及量，计量单位须一致");
      if (command.policy) await claimPolicyVersionIn(context, order, command.policy);
      if (order.state !== "customer_confirmed") planConflict("索赔须依原已确认合同；已终止责任须先核其正式保留依据");
      if (command.deadlineAt && Date.parse(command.deadlineAt) < Date.parse(incident.occurredAt)) planConflict("所登记索赔时效不能早于实际异常；期限依据不能由系统猜测");
      const existing = currentClaims(await context.store.exceptions.records(order.id, "claim"), order, incident.id);
      let commission = null, related = null;
      if (direction === "supplier_recovery") {
        if (!enterpriseId || !command.commissionId || !command.relatedClaimId) return exceptionDenied("追偿须由本合同责任企业关联原客户赔付和真实委托");
        related = existing.find(value => value.id === command.relatedClaimId);
        expectPlanRevision(related, command.expectedRelatedClaimRevision!);
        if (!related || related.direction !== "customer_compensation" || related.state !== "confirmed" || !related.offer || related.decision?.decision !== "accept")
          planConflict("供应商追偿须关联本合同同异常已确认客户赔付，不自动向多个企业重复索赔");
        commission = await context.store.transportPlans.get("commission", command.commissionId); expectPlanRevision(commission, command.expectedCommissionRevision!);
        if (!commission || !recoveryCommission(order, commission)) planConflict("追偿须关联本合同和项目范围内已接受的真实采购委托");
        assertClaimCargo(command.cargo, recoveryCargo(limits, related, commission), "追偿货物超原委托或关联客户赔付范围");
      }
      const parties = await this.parties(context, order, commission?.supplier ?? undefined);
      if (existing.some(value => value.direction === direction && value.counterparty.directoryPartyId === parties.counterparty.directoryPartyId))
        planConflict("同原异常及对方已有未终止索赔，须沿原申请处理，不另建重复债权");
      const value = TransportClaimSchema.parse({ ...ClaimRequestFields.strip().parse(command), ...this.workflow.stamp(context, order, order.enterpriseId), ...parties,
        project: order.projectScope ?? null, direction, requesterEnterpriseId: enterpriseId, state: "submitted", incidentId: incident.id, incidentRevision: incident.revision,
        incidentOccurredAt: incident.occurredAt, relatedClaimId: related?.id ?? null, commissionId: commission?.id ?? null, commissionRevision: commission?.revision ?? null,
        originEvidence: command.originEvidence, offer: null, decision: null, closedAt: null, closeEvidence: null, revisionEvidence: command.evidence });
      await context.store.exceptions.save({ kind: "claim", value }, 0);
      const receipt = this.workflow.result(context, order, enterpriseId, command.operationId, "submit_claim", [{ kind: "claim", value }]);
      await this.workflow.event(context, receipt, "claim_submitted", command.evidence); return receipt;
    });
  }
  offer(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) {
    const command = OfferTransportClaim.parse(input);
    return this.workflow.change(principal, enterpriseId, "exceptions:confirm", "offer_claim", id, command, async context => {
      const previous = await this.workflow.get(context, "claim", id), order = await this.workflow.order(context, previous.orderId);
      await this.workflow.owner(context, order, enterpriseId, "exceptions:confirm", true); expectPlanRevision(previous, command.expectedRevision);
      if (previous.state !== "submitted") planConflict("仅原待核申请可提出赔付或追偿确认方案"); this.amount(command.amount);
      if (Date.parse(command.dueAt) < Date.parse(previous.incidentOccurredAt)) planConflict("所登记赔付或追偿期限不能早于实际异常");
      if (previous.direction === "supplier_recovery") {
        const source = await this.workflow.get(context, "claim", previous.relatedClaimId!);
        if (source.state !== "confirmed" || source.orderId !== order.id || source.direction !== "customer_compensation") planConflict("原客户赔付依据已变化");
      }
      const value = TransportClaimSchema.parse({ ...previous, ...this.workflow.stamp(context, order, order.enterpriseId, previous), state: "offered", revisionEvidence: command.evidence,
        offer: { amount: command.amount, currency: command.currency, dueAt: command.dueAt, by: context.access.userId, at: this.workflow.clock().toISOString(),
          liabilityEvidence: command.liabilityEvidence, handoverEvidence: command.handoverEvidence, evidence: command.evidence } });
      await context.store.exceptions.save({ kind: "claim", value }, previous.revision);
      const receipt = this.workflow.result(context, order, enterpriseId, command.operationId, "offer_claim", [{ kind: "claim", value }]);
      await this.workflow.event(context, receipt, "claim_offered", command.evidence); return receipt;
    });
  }
  decide(principal: CorePrincipal, id: string, input: unknown) { return this.decision(principal, null, id, DecideTransportClaim.parse(input)); }
  registerDecision(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) { return this.decision(principal, enterpriseId, id, RegisterClaimDecision.parse(input)); }
  private decision(principal: CorePrincipal, enterpriseId: string | null, id: string, command: ReturnType<typeof DecideTransportClaim.parse> & Partial<ReturnType<typeof RegisterClaimDecision.parse>>) {
    return this.workflow.change(principal, enterpriseId, enterpriseId ? "exceptions:confirm" : "orders:self", "decide_claim", id, command, async context => {
      const previous = await this.workflow.get(context, "claim", id), order = await this.workflow.order(context, previous.orderId);
      if (enterpriseId) await this.workflow.owner(context, order, enterpriseId, "exceptions:confirm", true);
      else { await this.workflow.customer(context, order, true); if (previous.direction !== "customer_compensation") exceptionDenied("客户本人不能代供应商确认追偿"); }
      expectPlanRevision(previous, command.expectedRevision);
      if (previous.state !== "offered" || !previous.offer) planConflict("须按原企业已提出的精确金额方案确认");
      const at = this.workflow.clock().toISOString(), signedAt = command.signedAt ?? at;
      if (Date.parse(signedAt) > Date.parse(at) || Date.parse(signedAt) < Date.parse(previous.offer.at)) planConflict("实际对方确认时间须在原方案之后且不在未来");
      const value = TransportClaimSchema.parse({ ...previous, ...this.workflow.stamp(context, order, order.enterpriseId, previous), state: command.decision === "accept" ? "confirmed" : "rejected",
        decision: { decision: command.decision, method: enterpriseId ? "external_counterparty_document" : "customer_platform", by: context.access.userId,
          signedBy: command.signedBy ?? previous.counterparty.legalName, signedAt, recordedAt: at, identityEvidence: command.identityEvidence ?? "原本人客户授权及平台确认", evidence: command.evidence },
        closedAt: at, closeEvidence: command.evidence, revisionEvidence: command.evidence });
      await context.store.exceptions.save({ kind: "claim", value }, previous.revision);
      const receipt = this.workflow.result(context, order, enterpriseId, command.operationId, "decide_claim", [{ kind: "claim", value }]);
      await this.workflow.event(context, receipt, "claim_decided", command.evidence); return receipt;
    });
  }
  withdraw(principal: CorePrincipal, enterpriseId: string | null, id: string, input: unknown) { return this.close(principal, enterpriseId, id, input, false); }
  reject(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) { return this.close(principal, enterpriseId, id, input, true); }
  private close(principal: CorePrincipal, enterpriseId: string | null, id: string, input: unknown, reject: boolean) {
    const command = ExceptionAction.parse(input);
    return this.workflow.change(principal, enterpriseId, reject ? "exceptions:confirm" : enterpriseId ? "exceptions:manage" : "orders:self", reject ? "reject_claim" : "withdraw_claim", id, command, async context => {
      const previous = await this.workflow.get(context, "claim", id), order = await this.workflow.order(context, previous.orderId);
      if (reject) await this.workflow.owner(context, order, enterpriseId!, "exceptions:confirm", true); else {
        await this.authority(context, order, enterpriseId, true);
        if (previous.createdBy !== context.access.userId || previous.requesterEnterpriseId !== enterpriseId) exceptionDenied("仅原申请人在原入口撤回未确认索赔");
      }
      expectPlanRevision(previous, command.expectedRevision);
      if (!["submitted", "offered"].includes(previous.state)) planConflict("已确认或终止索赔不能覆盖，原费用更正须另走核定与财务调整");
      const value = TransportClaimSchema.parse({ ...previous, ...this.workflow.stamp(context, order, order.enterpriseId, previous), state: reject ? "rejected" : "withdrawn",
        closedAt: this.workflow.clock().toISOString(), closeEvidence: command.evidence, revisionEvidence: command.evidence });
      await context.store.exceptions.save({ kind: "claim", value }, previous.revision);
      const receipt = this.workflow.result(context, order, enterpriseId, command.operationId, reject ? "reject_claim" : "withdraw_claim", [{ kind: "claim", value }]);
      await this.workflow.event(context, receipt, "claim_closed", command.evidence); return receipt;
    });
  }
  /** MM10只读准确双方确认版本；不提供伪造的sales/purchase角色，也不自行生成费用或税额。 */
  async feeBasisIn(context: ExceptionsContext, enterpriseId: string, id: string, revision: number): Promise<ClaimFeeBasis> {
    this.workflow.context(context.principal, context);
    const current = await this.workflow.get(context, "claim", id), value = await context.store.exceptions.version("claim", id, revision), order = await this.workflow.order(context, current.orderId);
    if (!value || value.tenantId !== context.access.tenantId || current.enterpriseId !== enterpriseId || value.enterpriseId !== enterpriseId || value.orderId !== order.id
      || current.revision !== revision || value.state !== "confirmed" || !value.offer || value.decision?.decision !== "accept") planConflict("费用依据须来自本企业当前准确已确认索赔，不能拿申请或旧版本当债权");
    return ClaimFeeBasisSchema.parse({ tenantId: value.tenantId, enterpriseId, claimId: id, claimRevision: revision, orderId: order.id, project: value.project,
      direction: value.direction, settlementDirection: value.direction === "customer_compensation" ? "payable" : "receivable",
      debtor: value.direction === "customer_compensation" ? value.responsible : value.counterparty, creditor: value.direction === "customer_compensation" ? value.counterparty : value.responsible,
      amount: value.offer.amount, currency: value.offer.currency, dueAt: value.offer.dueAt, confirmedAt: value.decision.signedAt,
      incidentId: value.incidentId, commissionId: value.commissionId, evidence: value.decision.evidence });
  }
  /** 同一异常可有多起报案。只按原合同和异常查索赔，不将各案定损合计成已付金额。 */
  incidentProgress(principal: CorePrincipal, enterpriseId: string, incidentId: string, input: unknown) {
    const { orderId, expectedRevision, offset, limit } = IncidentClaimsQuery.parse(input);
    const { workflow } = this;
    return workflow.execution.run({ principal, permission: "exceptions:read", purpose: "business", write: false, startsNewBusiness: false }, async (store, access) => {
      const context = workflow.context(principal, { store, access });
      workflow.require(context, "exceptions:read");
      if (access.supervisionRead || access.operationsRead || access.globalRead) return exceptionDenied("异常赔付与追偿仅供合同责任企业核对");
      const incident = await workflow.get(context, "incident", incidentId);
      if (incident.orderId !== orderId || incident.enterpriseId !== enterpriseId) return exceptionDenied("原异常与责任企业或合同不符");
      await workflow.assertReadIn(context, { kind: "incident", value: incident }, enterpriseId);
      expectPlanRevision(incident, expectedRevision);
      const page = await store.exceptions.page({ orderId, kind: "claim", claimIncidentId: incident.id, offset, limit }, undefined,
        { userId: access.userId, enterpriseId });
      const rows = [];
      for (const record of page.rows) {
        if (record.kind !== "claim" || record.value.incidentId !== incident.id || record.value.orderId !== orderId
          || record.value.enterpriseId !== enterpriseId) return exceptionDenied("索赔与当前异常范围不符");
        await workflow.assertReadIn(context, record, enterpriseId);
        const claim = record.value;
        const finance = claim.state === "confirmed" ? await this.financeIn(context, claim) : null;
        rows.push({ id: claim.id, revision: claim.revision, direction: claim.direction, state: claim.state, policy: claim.policy,
          counterparty: claim.counterparty.legalName, requestedAmount: claim.requestedAmount, currency: claim.currency,
          relatedClaimId: claim.relatedClaimId, offerAmount: claim.offer?.amount ?? null, dueAt: claim.offer?.dueAt ?? null, finance });
      }
      return IncidentClaimsPage.parse({ enterpriseId, orderId, incidentId: incident.id, incidentRevision: incident.revision, rows, total: page.total });
    });
  }
  private async financeIn(context: ExceptionsContext, value: TransportClaim) {
    const { id, revision: claimRevision, enterpriseId } = value;
    if (value.state !== "confirmed") return ClaimFinanceStatusSchema.parse({ claimId: id, claimRevision, status: "not_ready", charges: [],
      evidence: "尚未取得双方确认的金额方案，没有据此确认费用。" });
    const { claimFinance } = this.workflow.dependencies;
    if (!claimFinance) return ClaimFinanceStatusSchema.parse({ claimId: id, claimRevision, status: "not_connected", charges: [],
      evidence: "原赔付/追偿费用参加者未接通；业务金额确认不表示已入账、已赔付或已收回。" });
    const basis = await this.feeBasisIn(context, enterpriseId, id, claimRevision);
    const status = ClaimFinanceStatusSchema.parse(await claimFinance.readIn(context, basis, "progress"));
    if (status.claimId !== id || status.claimRevision !== claimRevision) planConflict("原费用观察不是本次精确索赔版本");
    return status;
  }
  finance(principal: CorePrincipal, enterpriseId: string | null, id: string) {
    return this.workflow.execution.run({ principal, permission: enterpriseId ? "exceptions:read" : "orders:self", purpose: "business" }, async (store, access) => {
      const context = this.workflow.context(principal, { store, access }), value = await this.workflow.get(context, "claim", id);
      await this.workflow.assertReadIn(context, { kind: "claim", value }, enterpriseId ?? undefined);
      return this.financeIn(context, value);
    });
  }
}
