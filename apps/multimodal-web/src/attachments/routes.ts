/** 正式Client只读贡献：当前对象文件/准确冻结证明/原session。二进制上传用可嵌入组件，不塞入文本动作。 */
import { ClientError, type ClientContribution, type ClientItem, type ClientLifetime, type ClientPageData, type ClientPageRequest, type ClientScope } from "@rental-os/platform-client-contracts";
import type { AttachmentBrowserApi, AttachmentLocator, AttachmentProof } from "@rental-os/multimodal-core/client-attachments";
import { createPortalClientPort, PORTAL_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-portal";
import { CooperationTask, PortalCooperation, PortalReference } from "@rental-os/multimodal-core/portal-contracts";
import { EXCEPTIONS_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-exceptions";
import { CUSTOMER_COMMUNICATION_ROUTES } from "@rental-os/multimodal-core/client-communications";
import type { AttachmentClientBridge } from "./bridge";
import { attachmentClientParams, customerAttachmentLocator } from "./runtime";
export const ATTACHMENT_CLIENT_ROUTES = { list: "multimodal.attachment-files", file: "multimodal.attachment-file", session: "multimodal.attachment-upload" } as const;
// 选中依据随本次页面传递，不能从地址栏重建摘要或据此授予文件权限。
const original = Symbol("attachment-proof");
export function selectedOriginal(page: ClientPageData) {
  return (page as ClientPageData & { [original]?: AttachmentProof })[original];
}
const taskSource = PortalReference.extend({ taskId: CooperationTask.shape.id,
  progress: CooperationTask.pick({ completionEvidence: true, delayReason: true, files: true }) });
export function taskEvidence(page: ClientPageData, request: ClientPageRequest) {
  try {
    const value = taskSource.parse(JSON.parse(page.actionBasis ?? "null"));
    if (value.id === request.params.id && value.taskId === request.params.taskId) return value;
  } catch { return; }
}
const requested = Symbol("requested-materials");
export function originalMaterials(page: ClientPageData) {
  return (page as ClientPageData & { [requested]?: PortalCooperation["materials"] })[requested] ?? [];
}
/** 机会材料与合作办理文件使用两个登记对象。机会下架后仍以原申请逐文件核权。 */
export function cooperationFiles(http: Parameters<typeof createPortalClientPort>[0]): ReturnType<typeof createPortalClientPort>["cooperation"] {
  return async (request, scope, life) => {
    let record: PortalCooperation | undefined;
    const port = createPortalClientPort({ async request(path, options, active) {
      const raw = await http.request(path, options, active);
      active.assertCurrent();
      if (options.method === "get" && path === "/my/portal/records/cooperation/" + request.params.id) record = PortalCooperation.parse(raw);
      return raw;
    } });
    const page = await port.cooperation(request, scope, life);
    life.assertCurrent();
    if (!record || record.id !== request.params.id || record.tenantId !== scope.principal.tenantId || record.requesterUserId !== scope.principal.subjectId)
      throw new ClientError("denied");
    const items = [...page.items];
    const materials = record.materials.some(row => row.files.length > 0);
    if (materials) items.push({ id: "application-files", title: "查看原申请材料", detail: "按本申请核对提交时在合作机会下上传的文件。",
      destination: { routeId: ATTACHMENT_CLIENT_ROUTES.list, params: attachmentClientParams({
        target: { scene: "portal_application", id: record.opportunity.id }, selection: { cooperationId: record.id } }) } });
    if (materials || record.agreement?.evidence.length || record.tasks.some(row => row.files.length > 0))
      items.push({ id: "cooperation-files", title: "查看合作办理附件", detail: "按原申请核对补件、协议及实施任务的可读原件。",
        destination: { routeId: ATTACHMENT_CLIENT_ROUTES.list, params: attachmentClientParams({ target: { scene: "portal_cooperation", id: record.id } }) } });
    const names = new Set(record.requestedMaterials);
    return { ...page, items, [requested]: record.materials.filter(row => names.has(row.name)) };
  };
}
function businessBack(locator: AttachmentLocator): ClientItem[] {
  const { target, selection } = locator;
  if (target.scene === "delivery_receipt") return [{ id: "receipt-source", title: "返回本批签收详情",
    destination: { routeId: EXCEPTIONS_CLIENT_ROUTES.record, params: { kind: "delivery", id: target.id } } }];
  if (target.scene === "support_case") return [{ id: "support-source", title: "返回原工单", destination: { routeId: CUSTOMER_COMMUNICATION_ROUTES.detail, params: { id: target.id } } }];
  const id = target.scene === "portal_cooperation" ? target.id : selection?.cooperationId;
  return id ? [{ id: "cooperation-source", title: "返回原合作申请", destination: { routeId: PORTAL_CLIENT_ROUTES.cooperation, params: { id } } }] : [];
}
export interface AttachmentClientSource {
  /** 只消费原客户HTTP，禁止传运营HTTP或按enterpriseId构造主体。 */
  api(scope: ClientScope, locator: AttachmentLocator): AttachmentBrowserApi;
}
const text = (cn: string, en: string) => ({ "zh-CN": cn, "en-US": en });
const facts = (proof: AttachmentProof): ClientItem[] => [
  { id: "file", title: proof.fileName, detail: proof.fileId }, { id: "version", title: "冻结版本", detail: proof.version },
  { id: "hash", title: "原摘要 SHA-256", detail: proof.sha256 }, { id: "type", title: "文件类型与字节数", detail: `${proof.mimeType} / ${proof.sizeBytes}` }
];
export function attachmentClientRoutes(source: AttachmentClientSource, bridge: AttachmentClientBridge): ClientContribution["routes"] {
  const consumer = (scope: ClientScope, locator: AttachmentLocator, life: ClientLifetime) => {
    if (scope.principal.audience !== "client") throw new ClientError("denied");
    return bridge.createBrowser({ locator, api: source.api(scope, locator), boundary: { key: JSON.stringify([scope, locator]), async run(_task, work) {
      life.assertCurrent(); const value = await work(life); life.assertCurrent(); return value;
    } } });
  };
  return [
    { id: ATTACHMENT_CLIENT_ROUTES.list, label: text("当前对象附件", "Object attachments"), navigation: false,
      async load(request, scope, life) {
        const locator = customerAttachmentLocator(request, bridge), offset = request.params.offset ? Number(request.params.offset) : 0;
        const value = await consumer(scope, locator, life).list(offset, 10), params = attachmentClientParams(locator);
        return { title: "当前对象附件", description: "选择文件后核对原版本和摘要，再申请下载。", emptyText: "暂无可读原文件。",
          items: [...value.rows.map(row => ({ id: row.id, title: row.fileName, detail: `${row.mimeType} / ${row.sizeBytes} 字节`,
            destination: { routeId: ATTACHMENT_CLIENT_ROUTES.file, params: { ...params, fileId: row.id, offset: String(offset) } } })),
            ...(!value.rows.length ? [{ id: "empty", title: "本页暂无可读原文件" }] : []), ...businessBack(locator),
            ...(offset > 0 ? [{ id: "previous", title: "上一页", destination: { routeId: ATTACHMENT_CLIENT_ROUTES.list, params: { ...params, offset: String(Math.max(0, offset - 10)) } } }] : []),
            ...(offset + 10 < value.total ? [{ id: "next", title: "下一页", destination: { routeId: ATTACHMENT_CLIENT_ROUTES.list, params: { ...params, offset: String(offset + 10) } } }] : [])] };
      } },
    { id: ATTACHMENT_CLIENT_ROUTES.file, label: text("原文件证明", "Original file proof"), navigation: false,
      async load(request, scope, life) { const locator = customerAttachmentLocator(request, bridge), proof = await consumer(scope, locator, life).inspect(request.params.fileId);
        const offset = Number(request.params.offset);
        const previous = Number.isSafeInteger(offset) && offset >= 0 && offset <= 1000000 ? [{ id: "source-page", title: "返回原附件列表",
          destination: { routeId: ATTACHMENT_CLIENT_ROUTES.list, params: { ...attachmentClientParams(locator), offset: String(offset) } } }] : [];
        return { title: "原文件证明", description: "下载前会再次核对当前权限和原版本。临时下载地址过期后请从本页重新申请。",
          emptyText: "", items: [...facts(proof), ...previous, ...businessBack(locator)], [original]: Object.freeze(proof) }; } },
    { id: ATTACHMENT_CLIENT_ROUTES.session, label: text("原上传状态", "Original upload status"), navigation: false,
      async load(request, scope, life) { const locator = customerAttachmentLocator(request, bridge), observed = await consumer(scope, locator, life).readSession(request.params.sessionId);
        const states: Record<string, string> = { pending_upload: "原上传待核", freeze_pending: "原文件冻结中", completed: "原文件已归档", failed: "原上传确定失败" };
        return { title: "原上传状态", description: "只读取原 session，未重传或创建新上传。", emptyText: "", items: [
          { id: "session", title: "原 session", detail: observed.sessionId, status: states[observed.status] ?? "原结果待核" },
          ...(observed.proof ? facts(observed.proof) : [{ id: "file", title: "待核原文件", detail: observed.fileId }])] }; } }
  ];
}
