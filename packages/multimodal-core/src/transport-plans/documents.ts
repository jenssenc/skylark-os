/** 本企业据实登记已签的联运单证。只沿合同唯一首接账，补充和换版都保留原件与复核修订。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../contracts";
import { activeOrderAllocations } from "../orders/contract-obligations";
import type { Order } from "../orders/contracts";
import { InvalidateTransportDocument, RegisterTransportDocument, ReviewTransportDocument, TransportDocumentSchema, TransportDocumentSource, TransportDocumentView,
  type CargoLine, type CargoMovement, type TransportDocument } from "./contracts";
import { expectPlanRevision, planDenied, type PlansWorkflow } from "./context";
import type { PlansContext } from "./ports";
import type { ProjectMovement } from "./project-contracts";
import { validateProjectPlan } from "./project-rules";
import type { MultimodalProjectPlansService } from "./project-service";
import { assertCargoAgainst, planConflict, quantity, sumQuantity, validatePlan } from "./rules";

type Batch = TransportDocumentSource["receipts"][number];
type Registered = Extract<TransportDocument, { state: "recorded" }>;
type Submission = ReturnType<typeof RegisterTransportDocument.parse>;
const same = (a: unknown, b: unknown) => requestFingerprint(a) === requestFingerprint(b);
const version = ({ id, revision }: { id: string; revision: number }) => ({ id, revision });

export function documentCargo(receipts: Batch[]): CargoLine[] {
  const lines = new Map<string, Batch[]>();
  for (const receipt of receipts) {
    const rows = lines.get(receipt.lineId) ?? [];
    rows.push(receipt);
    lines.set(receipt.lineId, rows);
  }
  return Array.from(lines, ([lineId, rows]) => ({ lineId, unit: rows[0].unit, quantity: quantity(sumQuantity(rows, row => row.quantity)) }));
}

/** 只用原首接操作、实物批次和计量凭据。装车、阶段接续、找回及退回均不增加签发量。 */
export async function signedReceiptBatchesIn(context: PlansContext, order: Order) {
  const repository = context.store.transportPlans, projectId = order.projectScope?.projectId;
  const movements: Array<CargoMovement | ProjectMovement> = projectId
    ? (await repository.projects.records(projectId, "movement")).filter(row => row.contractId === order.id)
    : await repository.records(order.id, "movement");
  if (order.payload.kind !== "transport" || !order.acceptedAt) return planConflict("缺少原运输合同及接受时间");
  if (movements.some(row => row.movementType === "receive_reversal"))
    return planConflict("首接存在撤回，请核准更正后的批次再登记签发");
  const cargo = order.payload.cargo, result: Batch[] = [], batches = new Set<string>();
  for (const row of movements) {
    if (row.movementType !== "receive") continue;
    const [line] = row.to;
    const source = cargo.find(item => item.lineId === line?.lineId && item.unit === line.unit);
    if (row.tenantId !== order.tenantId || ("projectId" in row ? row.projectId !== projectId || row.actorEnterpriseId !== order.enterpriseId
      : projectId || row.enterpriseId !== order.enterpriseId || row.orderId !== order.id)
      || row.to.length !== 1 || row.from.length || !source || batches.has(line.batchId) || row.reversedMovementId !== null
      || row.source.kind !== "receipt" || row.source.id !== row.id || row.source.revision !== row.revision || !row.measurement
      || Date.parse(row.occurredAt) < Date.parse(order.acceptedAt) || Date.parse(row.measurement.measuredAt) > Date.parse(row.occurredAt))
      return planConflict("单证缺少本企业原始、唯一且计量相符的实收批次");
    const saved = projectId ? await repository.projects.version("movement", row.id, row.revision)
      : await repository.version("movement", row.id, row.revision);
    const operation = projectId ? await repository.projects.operation(row.operationId) : await repository.operation(row.operationId);
    if (!saved || !same(saved, row) || operation.status !== "recorded") return planConflict("签发批次缺少原首接修订或原操作");
    const receipt = operation.receipt;
    if (receipt.tenantId !== order.tenantId || receipt.enterpriseId !== order.enterpriseId || receipt.operationId !== row.operationId
      || ("projectId" in receipt ? receipt.projectId !== projectId || receipt.action !== "receive_project_cargo"
        : receipt.orderId !== order.id || receipt.action !== "receive_cargo")
      || !receipt.records.some(item => item.kind === "movement" && item.id === row.id && item.revision === row.revision)
      || !receipt.records.some(item => item.kind === "batch" && item.id === line.batchId))
      return planConflict("单证批次与首接收据不一致");
    batches.add(line.batchId);
    result.push({ movementId: row.id, batchId: line.batchId, revision: row.revision, title: source.title,
      lineId: line.lineId, unit: line.unit, quantity: line.quantity, receivedAt: row.occurredAt, receiptReference: row.measurement.externalReference });
  }
  if (result.length) assertCargoAgainst(activeOrderAllocations(order), documentCargo(result));
  return result.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.movementId.localeCompare(b.movementId));
}

async function originalVersionsIn(context: PlansContext, current: TransportDocument) {
  const rows = [current];
  for (let revision = current.revision - 1; revision > 0; revision--) {
    const item = await context.store.transportPlans.version("document", current.id, revision);
    if (!item || item.tenantId !== current.tenantId || item.enterpriseId !== current.enterpriseId || item.orderId !== current.orderId
      || item.id !== current.id || item.revision !== revision) return planConflict("单证历史修订缺失或不属于原合同");
    rows.push(item);
  }
  return rows;
}

/** 退补只退本次登记。已核实的上版仍占用原批次，复核通过后才采用新版。 */
export async function recordedDocumentIn(context: PlansContext, document: TransportDocument): Promise<Registered | undefined> {
  if (document.state === "draft" || document.state === "invalidated") return;
  const repository = context.store.transportPlans;
  const revision = document.state === "recorded" ? document.revision : document.registration.previousRevision;
  if (!revision) return;
  const record = await repository.version("document", document.id, revision);
  if (record?.state === "invalidated" && record.orderId === document.orderId && record.enterpriseId === document.enterpriseId
    && record.tenantId === document.tenantId && record.id === document.id && record.revision === revision && revision < document.revision) return;
  if (!record || record.state !== "recorded" || record.id !== document.id || record.revision !== revision || revision > document.revision
    || record.tenantId !== document.tenantId || record.enterpriseId !== document.enterpriseId || record.orderId !== document.orderId
    || record.review.reviewedBy === record.registration.submittedBy || document.state === "recorded" && !same(document, record))
    return planConflict("单证缺少准确的已复核原版本");
  const pending = await repository.version("document", record.id, record.revision - 1);
  if (!pending || pending.state !== "pending_review" || !same(pending.registration, record.registration)
    || !same(pending.receivedCargo, record.receivedCargo) || !same(pending.receiptMovementIds, record.receiptMovementIds))
    return planConflict("单证复核与原登记内容不一致");
  for (const item of [pending, record]) {
    const confirmed = item.state === "recorded";
    const operationId = confirmed ? item.review.operationId : item.registration.operationId;
    const original = await repository.operation(operationId);
    if (original.status !== "recorded" || original.receipt.operationId !== operationId || original.receipt.actorId !== item.updatedBy
      || original.receipt.tenantId !== record.tenantId || item.updatedBy !== (item.state === "recorded" ? item.review.reviewedBy : item.registration.submittedBy)
      || original.receipt.action !== (confirmed ? "review_transport_document" : "register_transport_document")
      || original.receipt.enterpriseId !== record.enterpriseId || original.receipt.orderId !== record.orderId
      || !original.receipt.records.some(row => row.kind === "document" && row.id === record.id && row.revision === item.revision && row.state === item.state))
      return planConflict("单证签发登记或独立复核缺少原操作收据");
  }
  return record;
}

function linkedCarriage(source: TransportDocumentSource, receipts: Batch[], command: Pick<Submission, "waybillIds" | "originalIds">) {
  const cargo = new Set(receipts.map(row => row.lineId));
  const bills = new Set(command.waybillIds), originals = new Set(command.originalIds), matched = new Set<string>();
  const carriage = source.carriage.filter(row => bills.has(row.id) && row.lines.some(id => cargo.has(id))).map(row => {
    const linked = row.originals.filter(doc => originals.has(doc.id) && doc.lines.some(id => cargo.has(id)));
    for (const doc of linked) matched.add(doc.id);
    return { ...version(row), originals: linked.map(version) };
  });
  if (bills.size !== command.waybillIds.length || originals.size !== command.originalIds.length
    || carriage.length !== bills.size || matched.size !== originals.size) return planConflict("关联运单或原单未获权、重复或不属于所选本合同运单");
  return carriage;
}

export class TransportDocuments {
  constructor(private readonly workflow: PlansWorkflow, private readonly projects: MultimodalProjectPlansService) {}

  isExpired(original: Registered) {
    const until = original.registration.validUntil;
    return !!until && Date.parse(until) < this.workflow.clock().getTime();
  }

  async assertFileIn(context: PlansContext, original: Registered) {
    const file = original.registration.originalFile;
    if (!file) return;
    const verify = this.workflow.dependencies.verifySignedFileIn;
    if (!verify) return planConflict("单证原件暂时无法按原文件版本核验");
    await verify(context, original, file, "read");
  }

  private async planIn(context: PlansContext, order: Order) {
    const repository = context.store.transportPlans;
    if (order.projectScope) {
      const { projectId } = order.projectScope;
      if (order.projectScope.mode !== "SINGLE_LEAD") return planConflict("分段直签请按各自合同登记承运原单和交接记录");
      const { project, orders, coordinates } = await this.projects.workflow.authority(context, order.enterpriseId, projectId);
      if (!coordinates) return planConflict("当前合同已无可用主承运范围，请核对原始签发历史");
      if (project.mode !== "SINGLE_LEAD" || !orders.some(row => same(row, order))) return planDenied("当前企业不是本项目原主承运人");
      const plans = (await repository.projects.records(projectId, "plan")).filter(row => row.state === "confirmed");
      if (plans.length !== 1 || !plans[0].bindings.some(row => row.orderId === order.id)) return planConflict("须先确认本合同当前共同计划");
      const [plan] = plans, saved = await repository.projects.version("plan", plan.id, plan.revision);
      if (!saved || !same(saved, plan)) return planConflict("共同计划原修订不一致");
      validateProjectPlan(plan, project, orders);
      await this.projects.workflow.effective(context, order, order.enterpriseId);
      return plan;
    }
    const plans = (await repository.records(order.id, "plan")).filter(row => row.state === "confirmed");
    if (plans.length !== 1) return planConflict("须先确认本合同当前运输计划");
    const [plan] = plans, saved = await repository.version("plan", plan.id, plan.revision);
    if (!saved || !same(plan, saved)) return planConflict("运输计划原修订不一致");
    validatePlan(plan, order);
    await this.workflow.effective(context, order.enterpriseId, order.id);
    return plan;
  }

  private async documentsIn(context: PlansContext, enterpriseId: string, orderId: string) {
    await this.workflow.enterprise(context, enterpriseId, "plans:read");
    const order = await context.store.orders.get("order", orderId);
    if (!order || order.id !== orderId || order.enterpriseId !== enterpriseId || order.tenantId !== context.access.tenantId || order.kind !== "transport")
      return planDenied("本企业不可读取该运输合同的单证");
    const documents = await context.store.transportPlans.records(orderId, "document");
    if (documents.some(row => row.enterpriseId !== enterpriseId || row.tenantId !== order.tenantId || row.orderId !== orderId))
      return planDenied("单证列表越出本企业原合同");
    return documents;
  }

  async sourceIn(context: PlansContext, enterpriseId: string, orderId: string, documentId?: string) {
    const order = await this.workflow.contract(context, enterpriseId, orderId);
    const plan = await this.planIn(context, order);
    if (!plan.confirmedAt || order.payload.kind !== "transport" || !order.acceptedQuote || !order.acceptedAt)
      return planConflict("缺少合同接受或计划确认凭据");
    const original = await context.store.orders.version("order", order.id, order.revision);
    if (!original || !same(order, original)) return planConflict("签发合同缺少当前不可变修订");
    const documents = await this.documentsIn(context, enterpriseId, orderId);
    const held = new Set<string>();
    for (const other of documents) {
      if (other.id === documentId || other.state === "draft") continue;
      const previous = await recordedDocumentIn(context, other);
      for (const id of previous?.receiptMovementIds ?? []) held.add(id);
      if (other.state === "pending_review") for (const id of other.receiptMovementIds) held.add(id);
    }
    const receipts = (await signedReceiptBatchesIn(context, order)).filter(row => !held.has(row.movementId));
    const carriage = await this.workflow.dependencies.documentCarriageIn?.(context, enterpriseId, orderId) ?? [];
    const facts = { orderRevision: order.revision, projectId: order.projectScope?.projectId ?? null, issuerLegalName: order.acceptedQuote.seller.legalName,
      planId: plan.id, planRevision: plan.revision, planVersion: plan.version, confirmedAt: plan.confirmedAt,
      origin: order.payload.origin.address, destination: order.payload.destination.address, receipts, carriage };
    return TransportDocumentSource.parse({ ...facts, sourceVersion: requestFingerprint({ enterpriseId, orderId, documentId: documentId ?? null, facts }) });
  }

  read(principal: CorePrincipal, enterpriseId: string, orderId: string, documentId?: string) {
    return this.workflow.execution.run({ principal, permission: "plans:read", purpose: "business" }, async (store, access) => {
      const context = this.workflow.context(principal, { store, access });
      const documents = await this.documentsIn(context, enterpriseId, orderId);
      const selected = documents.find(row => row.id === documentId);
      if (documentId && !selected) return planDenied("所选单证不属于本合同");
      const history = selected ? await originalVersionsIn(context, selected) : [];
      let source: TransportDocumentSource | null = null, reason: string | null = null;
      try { source = await this.sourceIn(context, enterpriseId, orderId, documentId); }
      catch (error) {
        if (!(error instanceof MultimodalError) || error.code !== "state_conflict") throw error;
        reason = error.message;
      }
      await this.workflow.enterprise(context, enterpriseId, "plans:read");
      return TransportDocumentView.parse({ tenantId: access.tenantId, enterpriseId, orderId, documents, history, source, reason });
    });
  }

  private async requireNumberIn(context: PlansContext, document: TransportDocument, number: string) {
    const repository = context.store.transportPlans;
    if (!repository.documentNumberInUse) return planConflict("暂时无法核实本企业已登记的原件号");
    if (await repository.documentNumberInUse(document.enterpriseId, document.id, number))
      return planConflict("本企业另一份单证已使用该签发号，请从原登记办理补充或换版");
  }

  register(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) {
    const command = RegisterTransportDocument.parse(input), { workflow } = this;
    return workflow.change(principal, enterpriseId, "plans:manage", "register_transport_document", id, command, false, async context => {
      const current = await workflow.get(context, "document", id);
      if (current.enterpriseId !== enterpriseId) return planDenied("只能登记本企业联运单证");
      expectPlanRevision(current, command.expectedRevision);
      if (current.state === "pending_review") return planConflict("请先复核或退回待核原件");
      const previous = await recordedDocumentIn(context, current);
      const priorRevision = current.state === "invalidated" ? current.revision
        : current.state === "returned" ? current.registration.previousRevision : previous?.revision ?? null;
      const revoked = !previous && priorRevision ? await context.store.transportPlans.version("document", id, priorRevision) : undefined;
      if (priorRevision && !previous && revoked?.state !== "invalidated") return planConflict("前次原件失效修订待核");
      if (revoked?.state === "invalidated") {
        if (command.purpose !== "replacement" || command.originalReference === revoked.registration.originalReference
          || Date.parse(command.issuedAt) < Date.parse(revoked.invalidation.occurredAt)
          || command.originalFile && command.originalFile.sha256 === revoked.registration.originalFile?.sha256)
          return planConflict("失效单证须用失效后的新签发凭据换版");
      } else if (!!previous !== (command.purpose !== "initial")) return planConflict("请按原件当前核验状态选择首次登记、补充或换版");
      const source = await this.sourceIn(context, enterpriseId, current.orderId, current.id);
      if (source.sourceVersion !== command.sourceVersion) throw new MultimodalError("revision_conflict", "合同、运输计划或可签发批次已变化，请重新核对");
      const selected = new Set(command.movementIds);
      const receipts = source.receipts.filter(row => selected.has(row.movementId));
      if (selected.size !== command.movementIds.length || selected.size !== receipts.length)
        return planConflict("本次须逐项选择原合同尚未被其他单证占用的实收批次");
      const issuedAt = Date.parse(command.issuedAt);
      if (command.validUntil && Date.parse(command.validUntil) <= issuedAt)
        return planConflict("单证有效期截止须晚于实际签发时间");
      if (issuedAt > workflow.clock().getTime() || issuedAt < Date.parse(source.confirmedAt) || receipts.some(row => Date.parse(row.receivedAt) > issuedAt))
        return planConflict("签发时间须在计划确认及所选批次实收后，且不能在未来");
      if (previous) {
        if (command.purpose === "supplement" && previous.registration.validUntil && issuedAt > Date.parse(previous.registration.validUntil))
          return planConflict("原件在补充签发时已过有效期，请依据新签发原件办理换版");
        if (issuedAt < Date.parse(previous.registration.issuedAt) || previous.registration.originalReference === command.originalReference)
          return planConflict("须提供不早于原签发的本次新凭据");
        if (command.purpose === "supplement" && (previous.receiptMovementIds.some(key => !selected.has(key)) || selected.size <= previous.receiptMovementIds.length))
          return planConflict("补充版须保留原已签批次并增加后续实收批次");
      }
      const carriage = linkedCarriage(source, receipts, command);
      await this.requireNumberIn(context, current, command.number);
      if (command.originalFile) {
        if (!workflow.dependencies.verifySignedFileIn) return planConflict("当前宿主未接通联运单证原件核验");
        if (previous?.registration.originalFile?.sha256 === command.originalFile.sha256) return planConflict("本次补充或换版须另附新签发的原件");
        await workflow.dependencies.verifySignedFileIn(context, current, command.originalFile, "register");
      }
      const stamp = workflow.stamp(context, enterpriseId, current.orderId, current);
      const next = TransportDocumentSchema.parse({ ...stamp, state: "pending_review", planId: source.planId, planRevision: source.planRevision,
        issuerLegalName: source.issuerLegalName, proposedNumber: current.proposedNumber, receivedCargo: documentCargo(receipts),
        receiptMovementIds: receipts.map(row => row.movementId), signatureConnection: "not_connected", evidence: command.evidence,
        registration: { operationId: command.operationId, submittedAt: stamp.updatedAt, submittedBy: stamp.updatedBy, sourceVersion: command.sourceVersion,
          purpose: command.purpose, number: command.number, originalReference: command.originalReference, method: command.method,
          ...(command.originalFile ? { originalFile: command.originalFile } : {}),
          ...(command.validUntil ? { validUntil: command.validUntil } : {}),
          signedBy: command.signedBy, issuedAt: command.issuedAt, evidence: command.evidence, previousRevision: priorRevision,
          orderRevision: source.orderRevision, planVersion: source.planVersion, projectId: source.projectId, origin: source.origin,
          destination: source.destination, receipts, carriage } });
      await context.store.transportPlans.save({ kind: "document", value: next }, command.expectedRevision);
      return workflow.result(context, command.operationId, "register_transport_document", enterpriseId, [{ kind: "document", value: next }]);
    });
  }

  invalidate(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) {
    const command = InvalidateTransportDocument.parse(input), { workflow } = this;
    return workflow.change(principal, enterpriseId, "plans:confirm", "invalidate_transport_document", id, command, false, async context => {
      const current = await workflow.get(context, "document", id);
      if (current.enterpriseId !== enterpriseId) return planDenied("只能核实本企业签发单证的失效依据");
      expectPlanRevision(current, command.expectedRevision);
      if (current.state === "pending_review") return planConflict("换版正在复核，请先处理待核登记");
      await this.documentsIn(context, enterpriseId, current.orderId);
      const original = await recordedDocumentIn(context, current);
      if (!original || original.revision !== command.originalRevision) return planConflict("当前已核实版本已变化，请重新读取");
      if (Date.parse(command.occurredAt) < Date.parse(original.registration.issuedAt) || Date.parse(command.occurredAt) > workflow.clock().getTime())
        return planConflict("失效时间不能早于本版签发或晚于当前时间");
      const stamp = workflow.stamp(context, enterpriseId, current.orderId, current);
      const next = TransportDocumentSchema.parse({ ...original, ...stamp, state: "invalidated", invalidation: {
        operationId: command.operationId, originalRevision: original.revision, actor: stamp.updatedBy, occurredAt: command.occurredAt,
        recordedAt: stamp.updatedAt, evidence: command.evidence } });
      await context.store.transportPlans.save({ kind: "document", value: next }, command.expectedRevision);
      return workflow.result(context, command.operationId, "invalidate_transport_document", enterpriseId, [{ kind: "document", value: next }]);
    });
  }

  review(principal: CorePrincipal, enterpriseId: string, id: string, input: unknown) {
    const command = ReviewTransportDocument.parse(input), { workflow } = this;
    return workflow.change(principal, enterpriseId, "plans:confirm", "review_transport_document", id, command, false, async context => {
      const current = await workflow.get(context, "document", id);
      if (current.enterpriseId !== enterpriseId) return planDenied("只能复核本企业联运单证");
      expectPlanRevision(current, command.expectedRevision);
      if (current.state !== "pending_review") return planConflict("仅可复核本次待核原件");
      const signed = current.registration;
      if (signed.submittedBy === context.access.userId) return planDenied("签发代录人不能复核本次原件");
      await this.documentsIn(context, enterpriseId, current.orderId);
      const operation = await context.store.transportPlans.operation(signed.operationId);
      if (operation.status !== "recorded" || operation.receipt.actorId !== signed.submittedBy || operation.receipt.enterpriseId !== enterpriseId
        || operation.receipt.orderId !== current.orderId || operation.receipt.action !== "register_transport_document"
        || !operation.receipt.records.some(row => row.kind === "document" && row.id === id && row.revision === current.revision && row.state === current.state))
        return planConflict("缺少本版签发登记的原收据");
      if (command.decision === "accept") {
        const source = await this.sourceIn(context, enterpriseId, current.orderId, id);
        const selected = new Set(current.receiptMovementIds), receipts = source.receipts.filter(row => selected.has(row.movementId));
        const carriage = linkedCarriage(source, receipts, { waybillIds: signed.carriage.map(row => row.id),
          originalIds: [...new Set(signed.carriage.flatMap(row => row.originals.map(original => original.id)))] });
        if (source.orderRevision !== signed.orderRevision || source.planId !== current.planId || source.planRevision !== current.planRevision
          || source.issuerLegalName !== current.issuerLegalName || !same(signed.receipts, receipts) || !same(documentCargo(receipts), current.receivedCargo)
          || !same(signed.carriage, carriage)) return planConflict("原合同、实收批次或关联运单已变化，请退回补正");
        await this.requireNumberIn(context, current, signed.number);
        if (signed.originalFile) {
          if (!workflow.dependencies.verifySignedFileIn) return planConflict("无法核实原件有效版本，请保留待核登记");
          await workflow.dependencies.verifySignedFileIn(context, current, signed.originalFile, "review");
        }
      }
      const stamp = workflow.stamp(context, enterpriseId, current.orderId, current);
      const next = TransportDocumentSchema.parse({ ...current, ...stamp, state: command.decision === "accept" ? "recorded" : "returned",
        review: { operationId: command.operationId, reviewedBy: stamp.updatedBy, reviewedAt: stamp.updatedAt, evidence: command.evidence } });
      await context.store.transportPlans.save({ kind: "document", value: next }, command.expectedRevision);
      return workflow.result(context, command.operationId, "review_transport_document", enterpriseId, [{ kind: "document", value: next }]);
    });
  }
}
