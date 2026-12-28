/** 沿原客户/企业Guard的已有草稿提交；路径主体须与正文一致，原customer.receipt负责客户恢复。 */
import { z } from "zod";
import { InvoiceId } from "./contracts";
import { InvoiceSubmissionMaterial, InvoiceSubmissionPreview, InvoiceSubmissionResult, PrepareInvoiceDraftSubmission, SubmitExistingInvoiceDraft } from "./submission-contracts";
const scope = z.object({ enterpriseId: InvoiceId }).strict(), customer = scope.extend({ customerId: InvoiceId }), record = { recordId: InvoiceId };
const base = { purpose: "business", startsNewBusiness: false } as const, own = { ...base, audience: "client", permission: "invoices:self" } as const;
const prepared = z.object({ command: SubmitExistingInvoiceDraft, preview: InvoiceSubmissionPreview }).strict();
export const INVOICE_SUBMISSION_HTTP = {
  invoiceDraftMaterial: { ...base, method: "GET", path: "enterprises/:enterpriseId/invoices/request-drafts/:recordId", permission: "invoices:prepare", params: scope.extend(record), response: InvoiceSubmissionMaterial as typeof InvoiceSubmissionMaterial },
  prepareInvoiceDraftSubmission: { ...base, method: "POST", path: "enterprises/:enterpriseId/invoices/request-draft-submissions/preview", permission: "invoices:prepare", params: scope, body: PrepareInvoiceDraftSubmission, response: prepared as typeof prepared },
  submitInvoiceDraft: { ...base, method: "POST", path: "enterprises/:enterpriseId/invoices/request-draft-submissions", permission: "invoices:prepare", params: scope, body: SubmitExistingInvoiceDraft, response: InvoiceSubmissionResult as typeof InvoiceSubmissionResult },
  customerInvoiceDraftMaterial: { ...own, method: "GET", path: "enterprises/:enterpriseId/customers/:customerId/invoices/request-drafts/:recordId", params: customer.extend(record), response: InvoiceSubmissionMaterial as typeof InvoiceSubmissionMaterial },
  prepareCustomerInvoiceDraftSubmission: { ...own, method: "POST", path: "enterprises/:enterpriseId/customers/:customerId/invoices/request-draft-submissions/preview", params: customer, body: PrepareInvoiceDraftSubmission, response: prepared as typeof prepared },
  submitCustomerInvoiceDraft: { ...own, method: "POST", path: "enterprises/:enterpriseId/customers/:customerId/invoices/request-draft-submissions", params: customer, body: SubmitExistingInvoiceDraft, response: InvoiceSubmissionResult as typeof InvoiceSubmissionResult }
} as const;
