/** 文件动作准入沿原本人页面和同会话文件权威；原上传观察不以当前页面仍可写为前提。 */
import { ClientError, type ClientAccessRequest, type ClientLifetime, type ClientPageData, type ClientPageRequest, type ClientScope } from "@rental-os/platform-client-contracts";
import { CustomerInvoiceFileBasis, INVOICE_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-invoices";
import { PORTAL_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-portal";
import { CUSTOMER_COMMUNICATION_ROUTES as support } from "@rental-os/multimodal-core/client-communications";
import { attachmentFileId } from "@rental-os/multimodal-core/client-attachments";
import { ATTACHMENT_CLIENT_ACTIONS, customerAttachmentLocator, type CustomerAttachmentServices } from "./runtime";
import { ATTACHMENT_CLIENT_ROUTES, taskEvidence } from "./routes";

const actions = new Set<string>(Object.values(ATTACHMENT_CLIENT_ACTIONS));
export const isAttachmentAction = (action?: string) => !!action && actions.has(action);

export function createCustomerAttachmentAccess(source: CustomerAttachmentServices,
  readPage: (routeId: string, request: ClientPageRequest, scope: ClientScope, life: ClientLifetime) => Promise<ClientPageData>) {
  const routes = new Set<string>(Object.values(ATTACHMENT_CLIENT_ROUTES));
  const embedded = new Set<string>([PORTAL_CLIENT_ROUTES.application, PORTAL_CLIENT_ROUTES.cooperation, PORTAL_CLIENT_ROUTES.task, INVOICE_CLIENT_ROUTES.book, support.reply, support.reopen]);
  return async (request: ClientAccessRequest, life: ClientLifetime): Promise<"allowed" | undefined> => {
    const dedicated = routes.has(request.routeId), fileAction = isAttachmentAction(request.actionId);
    if (!dedicated && !fileAction) return;
    if (!request.request || !dedicated && !embedded.has(request.routeId))
      throw new ClientError("denied");
    life.assertCurrent();
    const page = request.request, locator = customerAttachmentLocator(page, source.bridge), portal = locator.target.scene.startsWith("portal_");
    const response = request.routeId === support.reply ? "reply" : request.routeId === support.reopen ? "reopen" : undefined;
    const customerCase = locator.target.scene === "support_case";
    if (response && (!customerCase || locator.target.id !== page.params.id || locator.selection)) throw new ClientError("denied");
    if (dedicated && fileAction && (request.routeId !== ATTACHMENT_CLIENT_ROUTES.file || request.actionId !== ATTACHMENT_CLIENT_ACTIONS.download))
      throw new ClientError("denied");
    if (request.actionId && !actions.has(request.actionId)) throw new ClientError("denied");
    if (!dedicated && (request.routeId === PORTAL_CLIENT_ROUTES.application && (locator.target.scene !== "portal_application" || locator.target.id !== page.params.id || locator.selection)
      || (request.routeId === PORTAL_CLIENT_ROUTES.cooperation || request.routeId === PORTAL_CLIENT_ROUTES.task) && (locator.target.scene !== "portal_cooperation" || locator.target.id !== page.params.id
        || locator.selection?.cooperationId && locator.selection.cooperationId !== page.params.id)
      || request.routeId === INVOICE_CLIENT_ROUTES.book && (portal || locator.selection?.invoiceBookId !== page.params.id))) throw new ClientError("denied");
    const action = request.actionId;
    if (action === ATTACHMENT_CLIENT_ACTIONS.upload && (dedicated || !(portal || response === "reply"))) throw new ClientError("denied");
    if (action === ATTACHMENT_CLIENT_ACTIONS.recover && !(portal || response)) throw new ClientError("denied");
    const api = source.api(request.scope, locator);
    if (action === ATTACHMENT_CLIENT_ACTIONS.recover && request.purpose === "original_receipt") {
      const ref = request.reference, sessionId = page.params.sessionId, uploadKey = page.params.uploadKey;
      if (!!sessionId === !!uploadKey || !ref || ref.coreId !== "multimodal" || ref.routeId !== request.routeId || ref.actionId !== action
        || ref.targetId !== source.bridge.targetKey(locator.target) || ref.operationKey !== (sessionId || uploadKey)) throw new ClientError("denied");
      if (sessionId && api.readUpload) await api.readUpload({ target: locator.target, sessionId }, life);
      else if (!sessionId && uploadKey && api.readUploadKey) await api.readUploadKey({ target: locator.target, idempotencyKey: uploadKey }, life);
      else throw new ClientError("unavailable");
      life.assertCurrent(); return "allowed";
    }
    if (request.purpose !== (action === ATTACHMENT_CLIENT_ACTIONS.upload || action === ATTACHMENT_CLIENT_ACTIONS.download ? "action" : "page")) throw new ClientError("denied");
    if (!dedicated) {
      const current = await readPage(request.routeId, page, request.scope, life);
      if (portal) {
        const task = request.routeId === PORTAL_CLIENT_ROUTES.task;
        const required = task ? "progress-cooperation" : request.routeId === PORTAL_CLIENT_ROUTES.application ? "submit-cooperation" : "supplement-cooperation";
        if (task && !taskEvidence(current, page) || action === ATTACHMENT_CLIENT_ACTIONS.upload && !current.availableActionIds?.includes(required))
          throw new ClientError("denied");
      }
      if (response) {
        const basis = JSON.parse(current.actionBasis ?? "null");
        if (!basis || basis.id !== locator.target.id || basis.action !== response || basis.attachmentsStatus !== "available"
          || current.availableActionIds?.includes(response) === false) throw new ClientError("denied");
      }
      if (request.routeId === INVOICE_CLIENT_ROUTES.book) {
        if (action !== ATTACHMENT_CLIENT_ACTIONS.download) throw new ClientError("denied");
        const basis = CustomerInvoiceFileBasis.parse(JSON.parse(current.actionBasis ?? "null"));
        if (basis.enterpriseId !== page.params.enterpriseId || basis.customerId !== page.params.customerId || basis.bookId !== page.params.id
          || basis.attachment.attachmentId !== page.params.attachmentId || locator.selection?.invoiceBookId !== basis.bookId
          || !basis.attachmentTargets?.some(target => source.bridge.targetKey(target) === source.bridge.targetKey(locator.target))) throw new ClientError("denied");
        // 票据原件逐份匹配，不能用同一企业或同一文件夹的列表可读性替代原票核验。
        if (!api.inspect || !api.download) throw new ClientError("unavailable");
        const fileId = attachmentFileId(basis.attachment.attachmentId);
        const proof = source.bridge.proof(await api.inspect({ ...locator, fileId }, life), fileId);
        life.assertCurrent();
        if (proof.fileName !== basis.attachment.fileName || proof.sha256 !== basis.attachment.sha256) throw new ClientError("denied");
        return "allowed";
      }
    }
    if (action === ATTACHMENT_CLIENT_ACTIONS.upload && (!api.createUpload || !api.completeUpload)) throw new ClientError("unavailable");
    if (action === ATTACHMENT_CLIENT_ACTIONS.download && !api.download || action === ATTACHMENT_CLIENT_ACTIONS.inspect && !api.inspect) throw new ClientError("unavailable");
    if (request.routeId === ATTACHMENT_CLIENT_ROUTES.session && !action) {
      if (!(portal || customerCase) || !api.readUpload || !page.params.sessionId) throw new ClientError("denied");
      await api.readUpload({ target: locator.target, sessionId: page.params.sessionId }, life);
    } else if (request.routeId === ATTACHMENT_CLIENT_ROUTES.file) {
      if (!api.inspect || !page.params.fileId) throw new ClientError("denied");
      const fileId = attachmentFileId(page.params.fileId);
      source.bridge.proof(await api.inspect({ ...locator, fileId }, life), fileId);
    } else {
      if (!api.list) throw new ClientError("unavailable");
      // 窄范围读取只核当前对象准入；实际file/version仍由本次inspect/download逐文件核对。
      await api.list({ ...locator, offset: 0, limit: 1 }, life);
    }
    life.assertCurrent(); return "allowed";
  };
}
