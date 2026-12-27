/** 提交已有开票草稿只变成待企业审核；共用原额度算法与票据收据，不批准、不占额、不调用税务。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { MultimodalError } from "../contracts";
import { InvoiceId, InvoiceRequestSchema, type InvoiceRequest } from "./contracts";
import type { InvoiceAccess, InvoiceSources, InvoiceStore } from "./ports";
import { invoiceCustomerContextIn, type InvoiceContext, type InvoiceContextRunner } from "./context";
import { InvoiceCorrectionService } from "./corrections";
import { InvoiceRequestService } from "./requests";
import { decodeInvoiceResult, InvoiceReceiptSchema } from "./receipts";
import { assertInvoiceRequestOriginalScope } from "./documents";
import { InvoiceSubmissionMaterial, InvoiceSubmissionPreview, InvoiceSubmissionResult, PrepareInvoiceDraftSubmission, SubmitExistingInvoiceDraft } from "./submission-contracts";
export * from "./submission-contracts";
const denied = (): never => { throw new MultimodalError("denied", "当前身份无权提交该原开票申请"); };
const conflict = (message: string): never => { throw new MultimodalError("state_conflict", message); };
type SubmissionContext = InvoiceContext & { memberRevision?: number };
type SubmissionScope = Pick<SubmitExistingInvoiceDraft, "enterpriseId" | "customerId">;
export class InvoiceDraftSubmissionService {
  private readonly requests: InvoiceRequestService;
  constructor(private readonly runner: InvoiceContextRunner) {
    this.requests = new InvoiceRequestService(runner, new InvoiceCorrectionService(runner));
  }
  private async context(principal: CorePrincipal, store: InvoiceStore, access: InvoiceAccess, command: SubmissionScope, write: boolean): Promise<SubmissionContext> {
    if (principal.tenantId !== access.tenantId || principal.subjectId !== access.userId || !["client", "operator"].includes(principal.audience)) denied();
    if (principal.audience === "operator") {
      if (command.customerId !== null) denied();
      const context = await this.runner.context(store, access, command.enterpriseId); await this.runner.authorize(context, "invoices:prepare", write); return context;
    }
    if (!command.customerId) return denied();
    return invoiceCustomerContextIn(store, access, command.enterpriseId, command.customerId, true);
  }
  private async finish(principal: CorePrincipal, context: SubmissionContext, scope: SubmissionScope, write: boolean) {
    const current = await this.context(principal, context.store, context.access, scope, write);
    if (current.memberRevision !== context.memberRevision) return denied();
  }
  private async current(context: InvoiceContext, command: Pick<SubmitExistingInvoiceDraft, "requestId" | "customerId">): Promise<InvoiceRequest> {
    const value = await context.store.invoices.request(context.enterprise.id, command.requestId);
    if (!value || value.id !== command.requestId) return denied();
    await this.visible(context, value, command.customerId); return value;
  }
  /** 历史收据的每条原业务仍须复权，不能只核已被修订的当前申请行。 */
  private async visible(context: InvoiceContext, value: InvoiceRequest, customerId: string | null): Promise<void> {
    if (!value || value.tenantId !== context.access.tenantId || value.enterpriseId !== context.enterprise.id) return denied();
    assertInvoiceRequestOriginalScope(value, context.enterprise.id);
    if (!customerId) return this.runner.assertResultAccess(context, { kind: "request", value });
    if (value.purpose !== "business" || value.counterpartyId !== customerId) return denied();
    for (const line of value.lines) {
      const charge = await this.runner.charge(context, line.chargeId), basis = line.basis;
      if (charge.direction !== "receivable" || charge.counterpartyId !== customerId || !basis || line.rawOriginal
        || basis.tenantId !== context.access.tenantId || basis.enterpriseId !== context.enterprise.id || basis.chargeId !== line.chargeId
        || basis.direction !== "outgoing" || basis.counterpartyId !== customerId) return denied();
      const references = [charge.business, basis.business].filter((reference, index, all) => all.findIndex(item => item.kind === reference.kind && item.id === reference.id) === index);
      for (const business of references) {
        const fact: Awaited<ReturnType<InvoiceSources["customerBusiness"]>> = await this.runner.sources.customerBusiness?.(context.store, context.access, context.enterprise.id, customerId, business);
        if (!fact || fact.tenantId !== context.access.tenantId || fact.enterpriseId !== context.enterprise.id || fact.customerId !== customerId
          || fact.userId !== context.access.userId || fact.business.kind !== business.kind || fact.business.id !== business.id) return denied();
      }
    }
  }
  private expected(value: InvoiceRequest, command: SubmitExistingInvoiceDraft) {
    this.runner.expected(value, command.expectedRevision);
    if (value.state !== "draft" || requestFingerprint(value) !== command.draftHash) conflict("原开票草稿或预览已变化，请重新确认");
  }
  private result(command: SubmitExistingInvoiceDraft, value: InvoiceRequest): InvoiceSubmissionResult {
    return InvoiceSubmissionResult.parse({ operationId: command.operationId, enterpriseId: command.enterpriseId, customerId: command.customerId,
      requestId: value.id, revision: value.revision, state: value.state, sourceUpdatedAt: value.updatedAt, amounts: value.amounts, draftHash: command.draftHash,
      receiptReference: `multimodal:operation:${command.operationId}`, financialExecution: false });
  }
  private async beforeSubmit(context: InvoiceContext, command: SubmitExistingInvoiceDraft) {
    await this.runner.sources.changes?.beforeIn?.(context, {
      permission: command.customerId === null ? "invoices:prepare" : "invoices:self", action: `invoice-request-submit:${command.requestId}`,
      input: { operationId: command.operationId, expectedRevision: command.expectedRevision, decision: "submit", externalReference: null, evidence: command.evidence }
    });
  }
  async prepareIn(principal: CorePrincipal, store: InvoiceStore, access: InvoiceAccess, input: unknown) {
    const command = SubmitExistingInvoiceDraft.parse(input), context = await this.context(principal, store, access, command, true), value = await this.current(context, command);
    return this.preview(principal, context, command, value);
  }
  private async preview(principal: CorePrincipal, context: SubmissionContext, command: SubmitExistingInvoiceDraft, value: InvoiceRequest) {
    this.expected(value, command);
    await this.requests.revalidateIssuableIn(context, value);
    await this.finish(principal, context, command, true);
    const { id, revision, enterpriseId, counterpartyId, colour, purpose, header, lines, amounts, updatedAt } = value;
    return InvoiceSubmissionPreview.parse({ id, revision, enterpriseId, counterpartyId, colour, purpose, header,
      lines: lines.map(line => ({ chargeId: line.chargeId, amounts: line.amounts })), amounts, updatedAt, state: "draft", draftHash: command.draftHash });
  }
  material(principal: CorePrincipal, enterpriseId: string, customerId: string | null, requestId: string) {
    InvoiceId.parse(enterpriseId); InvoiceId.parse(requestId); if (customerId !== null) InvoiceId.parse(customerId);
    return this.runner.execution.run({ principal, permission: principal.audience === "client" ? "invoices:self" : "invoices:prepare", purpose: "business" }, async (store, access) => {
      const context = await this.context(principal, store, access, { enterpriseId, customerId }, true), value = await this.current(context, { customerId, requestId });
      if (value.state !== "draft") conflict("原申请已提交或办理，请读取原申请结果");
      await this.requests.revalidateIssuableIn(context, value);
      await this.finish(principal, context, { enterpriseId, customerId }, true);
      return InvoiceSubmissionMaterial.parse({ enterpriseId, customerId, preview: { id: value.id, revision: value.revision, enterpriseId,
        counterpartyId: value.counterpartyId, colour: value.colour, purpose: value.purpose, header: value.header,
        lines: value.lines.map(line => ({ chargeId: line.chargeId, amounts: line.amounts })), amounts: value.amounts, updatedAt: value.updatedAt, state: "draft", draftHash: requestFingerprint(value) } });
    });
  }
  prepare(principal: CorePrincipal, input: unknown) {
    const selection = PrepareInvoiceDraftSubmission.parse(input);
    return this.runner.execution.run({ principal, permission: principal.audience === "client" ? "invoices:self" : "invoices:prepare", purpose: "business" }, async (store, access) => {
      const context = await this.context(principal, store, access, selection, true), original = await this.current(context, selection);
      const command = SubmitExistingInvoiceDraft.parse({ ...selection, draftHash: requestFingerprint(original) });
      return { command, preview: await this.preview(principal, context, command, original) };
    });
  }
  async observeIn(principal: CorePrincipal, store: InvoiceStore, access: InvoiceAccess, input: unknown) {
    const command = SubmitExistingInvoiceDraft.parse(input), context = await this.context(principal, store, access, command, false);
    const previous = await store.receipt(command.operationId);
    if (!previous) return { status: "unavailable" as const };
    const fingerprint = requestFingerprint({ actorId: access.userId, audience: principal.audience, action: "invoice-existing-draft-submit", command });
    if (previous.actorId !== access.userId || previous.fingerprint !== fingerprint || !previous.invoice) throw new MultimodalError("operation_conflict", "原操作号属于其他请求");
    const result = decodeInvoiceResult(previous.invoice, access.tenantId, command.enterpriseId);
    if (result?.kind !== "request" || result.value.id !== command.requestId || result.value.state !== "submitted"
      || result.value.revision !== command.expectedRevision + 1) return conflict("原申请提交收据不一致");
    await this.current(context, command); await this.visible(context, result.value, command.customerId);
    await this.finish(principal, context, command, false);
    return { status: "recorded" as const, receipt: this.result(command, result.value) };
  }
  observe(principal: CorePrincipal, input: unknown) {
    const command = SubmitExistingInvoiceDraft.parse(input);
    return this.runner.execution.run({ principal, permission: principal.audience === "client" ? "invoices:self" : "invoices:prepare", purpose: "original_receipt" },
      (store, access) => this.observeIn(principal, store, access, command));
  }
  /** 普通人工与C05调用同一原事务动作；调用方须在本Native事务消费原批准，禁止另起事务。 */
  async submitIn(principal: CorePrincipal, store: InvoiceStore, access: InvoiceAccess, input: unknown): Promise<InvoiceSubmissionResult> {
    const command = SubmitExistingInvoiceDraft.parse(input), context = await this.context(principal, store, access, command, true);
    const fingerprint = requestFingerprint({ actorId: access.userId, audience: principal.audience, action: "invoice-existing-draft-submit", command });
    const previous = await store.receipt(command.operationId);
    if (previous) {
      if (previous.actorId !== access.userId || previous.fingerprint !== fingerprint || !previous.invoice) throw new MultimodalError("operation_conflict", "原操作号属于其他请求");
      const result = decodeInvoiceResult(previous.invoice, access.tenantId, command.enterpriseId);
      if (result?.kind !== "request" || result.value.id !== command.requestId || result.value.state !== "submitted"
        || result.value.revision !== command.expectedRevision + 1) return conflict("原申请提交收据不一致");
      await this.current(context, command); await this.visible(context, result.value, command.customerId);
      await this.finish(principal, context, command, true);
      return this.result(command, result.value);
    }
    if (!["active", "suspended"].includes(context.enterprise.state)) conflict("企业尚未开通申请办理");
    const value = await this.current(context, command); this.expected(value, command); await this.requests.revalidateIssuableIn(context, value);
    // 原号回读已在上方返回；只有本次新提交重核当前逐行争议，不改旧收据。
    await this.beforeSubmit(context, command);
    const submitted = InvoiceRequestSchema.parse({ ...value, ...this.runner.stamp(context, value), state: "submitted", resultEvidence: command.evidence });
    await store.invoices.saveRequest(submitted, value.revision);
    await store.saveReceipt({ ...InvoiceReceiptSchema.parse({ operationId: command.operationId, enterprise: context.enterprise, invoice: { kind: "request", value: submitted } }), actorId: access.userId, fingerprint });
    await this.visible(context, submitted, command.customerId);
    await this.finish(principal, context, command, true);
    return this.result(command, submitted);
  }
  submit(principal: CorePrincipal, input: unknown) {
    const command = SubmitExistingInvoiceDraft.parse(input);
    return this.runner.execution.run({ principal, permission: principal.audience === "client" ? "invoices:self" : "invoices:prepare", purpose: "business", write: true },
      (store, access) => this.submitIn(principal, store, access, command));
  }
}
