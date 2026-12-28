/** 按原异常和已核保单登记线下案件。原号恢复核对当时版本，定损和保险人核准均不直接产生收付。 */
import { randomUUID } from "node:crypto";
import type { CorePrincipal } from "@rental-os/core-contracts";
import type { Order } from "../orders/contracts";
import { expectPlanRevision } from "../transport-plans/context";
import { contractSegmentCargo } from "../transport-plans/project-rules";
import { assertCargoAgainst, planConflict, segmentCargo } from "../transport-plans/rules";
import { claimPolicy, claimScope, intersectCargo, referencedPolicyIn } from "./claims";
import { exceptionDenied, type ExceptionsWorkflow } from "./context";
import { IncidentSchema, type Incident } from "./contracts";
import { InsuranceCasePage, InsuranceCasePreparation, InsuranceCaseQuery, InsuranceCaseSchema, InsuranceProgressSchema, RecordInsuranceReply,
  ReportInsuranceCase, SupplementInsuranceCase, insuranceCasePending, insuranceReplyOptions, type InsuranceCase, type InsuranceCaseRow } from "./insurance-case-contracts";
import { InsuranceReferenceQuery, InsuranceReferenceRecord, type InsurancePolicy } from "./insurance-contracts";
import type { ExceptionsContext, StoredExceptionsReceipt } from "./ports";

export function customerInsuranceProgress(item: InsuranceCase) {
  const { id, report, policy, cargo } = item;
  return InsuranceProgressSchema.parse({ id, caseNumber: report.caseNumber, insurer: policy.insurer, policyNumber: policy.policyNumber,
    segmentTitle: policy.segmentTitle, reportedAt: report.reportedAt, location: report.location, cargo,
    materials: item.supplements.filter(row => row.source === "customer").map(({ revision, at, material, evidence }) => ({ revision, at, material, evidence })),
    replies: item.replies.map(({ revision, reply }) => ({ revision, kind: reply.kind, respondedAt: reply.respondedAt, summary: reply.summary,
      ...("amount" in reply ? { amount: reply.amount } : {}), ...("dueAt" in reply ? { dueAt: reply.dueAt } : {}) })),
    canSupplement: insuranceCasePending(item) });
}

function eligible(order: Order, incident: Incident, policy: InsurancePolicy) {
  const at = Date.parse(incident.occurredAt);
  return claimPolicy(order, policy) && policy.projectId === incident.projectId
    && Date.parse(policy.validFrom) <= at && Date.parse(policy.validUntil) >= at
    && (policy.state === "documented" && !policy.cancellation || policy.state === "cancelled"
      && !!policy.cancellation && at < Date.parse(policy.cancellation.effectiveAt));
}

function matchesReportedPolicy(order: Order, incident: Incident, item: InsuranceCase, policy: InsurancePolicy) {
  return eligible(order, incident, policy) && policy.id === item.policy.id && policy.revision === item.policy.revision
    && policy.policyNumber === item.policy.policyNumber && policy.insurer.legalName === item.policy.insurer
    && policy.plan.segments.some(segment => segment.id === item.policy.segmentId && segment.title === item.policy.segmentTitle);
}

/** 计划后续可能换版，只核登记保单时的段、流和本合同份额。 */
async function policyOptions(context: ExceptionsContext, order: Order, incident: Incident, policy: InsurancePolicy) {
  const { cargo, limits } = claimScope(order, incident);
  const { plan } = policy;
  const original = plan.kind === "project" ? await context.store.transportPlans.projects.version("plan", plan.id, plan.revision)
    : await context.store.transportPlans.version("plan", plan.id, plan.revision);
  if (!original || original.tenantId !== order.tenantId || original.state !== "confirmed" || original.id !== plan.id
    || original.revision !== plan.revision || original.version !== plan.version || ("projectId" in original
      ? !order.projectScope || original.projectId !== order.projectScope.projectId
      : original.orderId !== order.id || original.enterpriseId !== order.enterpriseId))
    return planConflict("保单缺少相符的原计划确认版本");
  let insured = intersectCargo(limits, policy.cargo);
  const bill = incident.waybillId ? await context.store.waybills.get("waybill", incident.waybillId) : null;
  if (incident.waybillId && (!bill || bill.id !== incident.waybillId || bill.orderId !== order.id || bill.tenantId !== order.tenantId
    || bill.enterpriseId !== order.enterpriseId || bill.operatorEnterpriseId !== incident.operatorEnterpriseId))
    return planConflict("异常所引运单与原合同不符");
  if (bill) insured = intersectCargo(insured, bill.cargo);
  const options: InsuranceCasePreparation["options"] = [];
  for (const segment of plan.segments) {
    if (bill && (bill.planId !== original.id || bill.segmentId !== segment.id)) continue;
    const source = original.segments.find(row => row.id === segment.id);
    if (!source || source.mode !== segment.mode || source.from.id !== segment.from.id || source.from.version !== segment.from.version
      || source.to.id !== segment.to.id || source.to.version !== segment.to.version) return planConflict("保险登记段与原计划节点版本不符");
    const flow = "bindings" in original ? contractSegmentCargo(original, order.id, segment.id) : segmentCargo(original, segment.id);
    const lines = intersectCargo(insured, flow);
    if (!lines.length) continue;
    options.push({ id: policy.id, revision: policy.revision, policyNumber: policy.policyNumber, insurer: policy.insurer.legalName,
      segmentId: segment.id, segmentTitle: segment.title,
      deductible: policy.deductible, exclusions: policy.exclusions,
      local: policy.orderId === order.id ? { insured: policy.insured.legalName, insuredValue: policy.insuredValue,
        validFrom: policy.validFrom, validUntil: policy.validUntil, insuranceType: policy.insuranceType, claimInstructions: policy.claimInstructions } : null,
      cargo: lines.map(line => ({ ...line, title: cargo.find(row => row.lineId === line.lineId)!.title })) });
  }
  return options;
}

function entry(incident: Incident, id: string) {
  const item = incident.insuranceCases?.find(value => value.id === id);
  if (!item || !insuranceCasePending(item)) return planConflict("本异常没有该待办保险案件，请重新核对");
  return item;
}

function key(value: string) { return value.normalize("NFKC").trim().toLowerCase(); }

async function reportedPolicyIn(workflow: ExceptionsWorkflow, context: ExceptionsContext, order: Order, incident: Incident, caseId?: string) {
  const cases = incident.insuranceCases?.filter(item => item.id === caseId);
  if (cases?.length !== 1) return planConflict("请从原异常选择唯一的保险案件");
  const [item] = cases;
  const policy = await referencedPolicyIn(workflow, context, order, item.policy);
  if (!matchesReportedPolicy(order, incident, item, policy)) return planConflict("本次报案与所引保单或运输段不符");
  return { item, policy };
}

export class TransportInsuranceCases {
  constructor(private readonly workflow: ExceptionsWorkflow) {}

  page(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const query = InsuranceCaseQuery.parse(input), { workflow } = this;
    return workflow.execution.run({ principal, permission: "exceptions:read", purpose: "business", write: false, startsNewBusiness: false }, async (store, access) => {
      const context = workflow.context(principal, { store, access });
      workflow.require(context, "exceptions:read");
      if (access.supervisionRead || access.globalRead || access.operationsRead) return exceptionDenied("保险案件仅供合同责任企业核对");
      const order = await workflow.order(context, query.orderId);
      await workflow.owner(context, order, enterpriseId, "exceptions:read");
      const evaluatedAt = workflow.clock().toISOString();
      const page = await store.exceptions.insuranceCases(enterpriseId, query, evaluatedAt);
      const rows: InsuranceCaseRow[] = [];
      for (const { incident, caseId } of page.rows) {
        if (incident.orderId !== order.id || incident.enterpriseId !== enterpriseId) return exceptionDenied("报案与原合同不符");
        await workflow.assertReadIn(context, { kind: "incident", value: incident }, enterpriseId);
        const { item, policy } = await reportedPolicyIn(workflow, context, order, incident, caseId);
        const reply = item.replies.at(-1)?.reply;
        // 保险人结论不代表已到账。补件截止只取最新一次要求，不能沿用上一轮期限。
        rows.push({ id: item.id, incidentId: incident.id, incidentRevision: incident.revision,
          caseNumber: item.report.caseNumber, policy: item.policy, reportedAt: item.report.reportedAt, location: item.report.location, loss: item.report.loss,
          cargo: item.cargo, progress: reply?.kind ?? "reported", supplementCount: item.supplements.length,
          dueAt: reply?.kind === "materials_requested" ? reply.dueAt : null, amount: reply && "amount" in reply ? reply.amount : null,
          local: policy.orderId === order.id ? { insured: policy.insured.legalName, insuredValue: policy.insuredValue,
            validFrom: policy.validFrom, validUntil: policy.validUntil, insuranceType: policy.insuranceType } : null });
      }
      return InsuranceCasePage.parse({ enterpriseId, orderId: order.id, evaluatedAt, rows, total: page.total });
    });
  }

  /** 已办结也可核原件。来源和所引保单在同一事务读取，调用方不能指定保单或替换其修订。 */
  referencedPolicy(principal: CorePrincipal, enterpriseId: string, kind: "claim" | "incident", id: string, input: unknown) {
    const query = InsuranceReferenceQuery.parse(input), { workflow } = this;
    return workflow.execution.run({ principal, permission: "exceptions:read", purpose: "business", write: false, startsNewBusiness: false }, async (store, access) => {
      const context = workflow.context(principal, { store, access });
      workflow.require(context, "exceptions:read");
      if (access.supervisionRead || access.globalRead || access.operationsRead) return exceptionDenied("保险原件仅供合同责任企业核对");
      const record = kind === "incident"
        ? { kind: "incident" as const, value: await workflow.get(context, "incident", id) }
        : { kind: "claim" as const, value: await workflow.get(context, "claim", id) };
      if (record.value.enterpriseId !== enterpriseId) return exceptionDenied("请从原合同责任企业核对所引保单");
      await workflow.assertReadIn(context, record, enterpriseId);
      expectPlanRevision(record.value, query.expectedRevision);
      const order = await workflow.order(context, record.value.orderId);
      let policy: InsurancePolicy;
      if (record.kind === "incident") {
        policy = (await reportedPolicyIn(workflow, context, order, record.value, query.caseId)).policy;
      } else {
        if (query.caseId || !record.value.policy) return planConflict("请核对原索赔的保单引用");
        policy = await referencedPolicyIn(workflow, context, order, record.value.policy);
      }
      if (policy.orderId === order.id) return InsuranceReferenceRecord.parse({ kind: "policy", value: policy });
      const { revision, policyNumber, insurer, deductible, exclusions } = policy;
      return InsuranceReferenceRecord.parse({ kind: "shared", value: { id: policy.id, revision, policyNumber, insurer: insurer.legalName, deductible, exclusions } });
    });
  }

  private async source(context: ExceptionsContext, enterpriseId: string | null, id: string, permission: "exceptions:read" | "exceptions:manage" | "exceptions:confirm") {
    const incident = await this.workflow.get(context, "incident", id), order = await this.workflow.order(context, incident.orderId);
    if (enterpriseId === null) await this.workflow.customer(context, order, true);
    else {
      if (context.access.supervisionRead || context.access.globalRead || context.access.operationsRead) return exceptionDenied("须由合同责任企业办理保险案件");
      await this.workflow.owner(context, order, enterpriseId, permission, permission !== "exceptions:read");
    }
    if (incident.state !== "open" || incident.enterpriseId !== order.enterpriseId || incident.customerUserId !== order.customerUserId
      || incident.projectId !== order.projectScope?.projectId) return planConflict("请核对未办结的本合同原异常");
    return { incident, order };
  }

  preparation(principal: CorePrincipal, enterpriseId: string, id: string) {
    return this.workflow.execution.run({ principal, permission: "exceptions:read", purpose: "business", startsNewBusiness: false }, async (store, access) => {
      const context = this.workflow.context(principal, { store, access });
      const { incident, order } = await this.source(context, enterpriseId, id, "exceptions:read");
      const policies = await store.exceptions.policies(order.id, incident.projectId ?? null), options: InsuranceCasePreparation["options"] = [];
      for (const policy of policies) {
        if (!eligible(order, incident, policy) || incident.insuranceCases?.some(item => item.policy.id === policy.id)) continue;
        options.push(...await policyOptions(context, order, incident, policy));
      }
      return InsuranceCasePreparation.parse({ incidentId: id, incidentRevision: incident.revision, orderId: order.id, enterpriseId, options, externalConnection: "not_connected" });
    });
  }

  report(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) {
    const command = ReportInsuranceCase.parse(input);
    return this.workflow.change(principal, enterpriseId, "exceptions:manage", "report_insurance_case", id, command, async context => {
      const { incident, order } = await this.source(context, enterpriseId, id, "exceptions:manage");
      expectPlanRevision(incident, command.expectedRevision);
      const policy = await this.workflow.get(context, "policy", command.policyId);
      if (!claimPolicy(order, policy)) return exceptionDenied("报案须引用本合同或货主明示共享的已核保单");
      expectPlanRevision(policy, command.policyRevision);
      if (!eligible(order, incident, policy)) return planConflict("出险时点缺少原保单有效依据，请另核合同责任");
      const option = (await policyOptions(context, order, incident, policy)).find(row => row.segmentId === command.segmentId);
      if (!option) return planConflict("所选运输段没有与原异常相符的保险标的");
      assertCargoAgainst(option.cargo, command.cargo);
      const stamp = this.workflow.stamp(context, order, incident.operatorEnterpriseId, incident);
      if (Date.parse(command.reportedAt) < Date.parse(incident.occurredAt) || Date.parse(command.reportedAt) > Date.parse(stamp.updatedAt))
        return planConflict("实际报案时间须在出险后且不晚于当前时间");
      const records = await context.store.exceptions.records(order.id, "incident");
      if (records.some(row => row.insuranceCases?.some(item => row.id === id && item.policy.id === policy.id
        || key(item.policy.insurer) === key(option.insurer) && key(item.report.caseNumber) === key(command.caseNumber))))
        return planConflict("该保单在本次异常已有报案，或本合同已有同保险人报案号，请沿原案补件");
      const item = InsuranceCaseSchema.parse({ id: randomUUID(), policy: { id: policy.id, revision: policy.revision, policyNumber: policy.policyNumber,
        insurer: option.insurer, segmentId: option.segmentId, segmentTitle: option.segmentTitle },
        cargo: command.cargo.map(line => ({ ...line, title: option.cargo.find(row => row.lineId === line.lineId)!.title })),
        report: { operationId: command.operationId, revision: stamp.revision, userId: stamp.updatedBy, at: stamp.updatedAt,
          caseNumber: command.caseNumber, reportedAt: command.reportedAt, loss: command.loss, location: command.location, evidence: command.evidence },
        replies: [], supplements: [] });
      const value = IncidentSchema.parse({ ...incident, ...stamp, insuranceCases: [...(incident.insuranceCases ?? []), item] });
      await context.store.exceptions.save({ kind: "incident", value }, incident.revision);
      return this.workflow.result(context, order, enterpriseId, command.operationId, "report_insurance_case", [{ kind: "incident", value }]);
    });
  }

  supplement(principal: CorePrincipal, enterpriseId: string | null, id: string, input: unknown) {
    const command = SupplementInsuranceCase.parse(input);
    return this.workflow.change(principal, enterpriseId, enterpriseId ? "exceptions:manage" : "orders:self", "supplement_insurance_case", id, command, async context => {
      const { incident, order } = await this.source(context, enterpriseId, id, "exceptions:manage");
      expectPlanRevision(incident, command.expectedRevision);
      const stamp = this.workflow.stamp(context, order, incident.operatorEnterpriseId, incident);
      const value = IncidentSchema.parse({ ...incident, ...stamp }), item = entry(value, command.caseId);
      item.supplements.push({ source: enterpriseId ? "enterprise" : "customer", operationId: command.operationId, revision: stamp.revision,
        userId: stamp.updatedBy, at: stamp.updatedAt, material: command.material, evidence: command.evidence });
      await context.store.exceptions.save({ kind: "incident", value }, incident.revision);
      return this.workflow.result(context, order, enterpriseId, command.operationId, "supplement_insurance_case", [{ kind: "incident", value }]);
    });
  }

  reply(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) {
    const command = RecordInsuranceReply.parse(input);
    return this.workflow.change(principal, enterpriseId, "exceptions:confirm", "record_insurance_reply", id, command, async context => {
      const { incident, order } = await this.source(context, enterpriseId, id, "exceptions:confirm");
      expectPlanRevision(incident, command.expectedRevision);
      const stamp = this.workflow.stamp(context, order, incident.operatorEnterpriseId, incident);
      const value = IncidentSchema.parse({ ...incident, ...stamp }), item = entry(value, command.caseId);
      const { reply, documentReference } = command;
      if ("amount" in reply && reply.amount === "0.00") return planConflict("须填写原件上的正金额，拒赔请单独登记");
      if (!insuranceReplyOptions(item).includes(reply.kind)) return planConflict("请按原受理、定损、核准顺序登记保险人结论");
      if (item.replies.some(row => key(row.documentReference) === key(documentReference) && row.reply.kind === reply.kind))
        return planConflict("本案已记录该类原凭证，请核对原办理");
      const from = item.replies.at(-1)?.reply.respondedAt ?? item.report.reportedAt;
      if (Date.parse(reply.respondedAt) < Date.parse(from) || Date.parse(reply.respondedAt) > Date.parse(stamp.updatedAt)
        || reply.kind === "materials_requested" && reply.dueAt && Date.parse(reply.dueAt) < Date.parse(reply.respondedAt))
        return planConflict("请核对报案、历次回复和补件时限，实际回复时间不能在未来");
      item.replies.push({ operationId: command.operationId, revision: stamp.revision, userId: stamp.updatedBy, at: stamp.updatedAt,
        documentReference, evidence: command.evidence, reply });
      await context.store.exceptions.save({ kind: "incident", value }, incident.revision);
      return this.workflow.result(context, order, enterpriseId, command.operationId, "record_insurance_reply", [{ kind: "incident", value }]);
    });
  }
}

/** 收据只认可当次修订追加的一项事实。后续补件、撤保或定损不能替换原凭证。 */
export async function assertInsuranceCaseReceiptIn(context: ExceptionsContext, order: Order, receipt: StoredExceptionsReceipt) {
  const { action, actorEnterpriseId, records } = receipt;
  if (action !== "report_insurance_case" && action !== "supplement_insurance_case" && action !== "record_insurance_reply") return;
  const [ref] = records;
  if (records.length !== 1 || ref.kind !== "incident" || ref.state !== "open" || ref.revision < 2
    || (actorEnterpriseId === null ? action !== "supplement_insurance_case" || receipt.actorId !== receipt.requesterUserId : actorEnterpriseId !== receipt.enterpriseId))
    return exceptionDenied("原保险操作与本次异常办理入口不符");
  const row = await context.store.exceptions.version("incident", ref.id, ref.revision);
  const matches = row?.insuranceCases?.flatMap(item => {
    const step = action === "report_insurance_case" ? item.report : action === "supplement_insurance_case" ? item.supplements.at(-1) : item.replies.at(-1);
    return step?.operationId === receipt.operationId ? [{ item, step }] : [];
  });
  if (!row || matches?.length !== 1) return exceptionDenied("原保险收据缺少唯一的办理记录");
  const [{ item, step }] = matches;
  if (step.revision !== row.revision || row.updatedAt !== step.at || step.userId !== receipt.actorId || row.updatedBy !== step.userId
    || row.customerUserId !== receipt.requesterUserId || ("source" in step && step.source !== (actorEnterpriseId ? "enterprise" : "customer")))
    return exceptionDenied("原保险办理人与历史修订不符");
  const policy = await context.store.exceptions.version("policy", item.policy.id, item.policy.revision);
  if (!policy || !matchesReportedPolicy(order, row, item, policy))
    return exceptionDenied("原保险办理缺少当时的保单和运输段依据");
}
