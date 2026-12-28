/** 唯一CustomerWebsite字段与页面接线；材料只填原草稿，票据只打开当前匹配的准确文件。 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ClientError, clientErrorText, clientScopeKey, type ClientLifetime, type ClientScope } from "@rental-os/platform-client-contracts";
import type { ClientActionFieldContext, ClientPageSupplementContext, ClientShellProps, ClientEditorActivity } from "@rental-os/platform-client-web/customer";
import { AttachmentBrowserError, type AttachmentLocator, type AttachmentProof } from "@rental-os/multimodal-core/client-attachments";
import { CustomerInvoiceFileBasis, INVOICE_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-invoices";
import { PORTAL_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-portal";
import { CUSTOMER_COMMUNICATION_ROUTES } from "@rental-os/multimodal-core/client-communications";
import { CustomerCooperationAttachments, CustomerInvoiceAttachments, cooperationFileSelection, cooperationMaterialLine } from "./scenes";
import { CustomerAttachmentPanel } from "./panel";
import { verificationForm } from "@rental-os/multimodal-core/client-profile";
import { VerificationMaterials } from "../profile/verification-materials";
import { ATTACHMENT_CLIENT_ROUTES, selectedOriginal, taskEvidence } from "./routes";
import { customerAttachmentLocator, type CustomerAttachmentConnection, type CustomerAttachmentServices } from "./runtime";

const name = (routeId: string) => routeId.startsWith("multimodal.") ? routeId.slice("multimodal.".length) : routeId;
function connection(context: ClientPageSupplementContext, services: CustomerAttachmentServices, locator: AttachmentLocator): CustomerAttachmentConnection {
  const state = context.view.getSnapshot();
  if (state.generation !== context.generation || state.destination?.routeId !== context.routeId || state.session.status !== "authenticated") throw new ClientError("stale");
  return { view: context.view, routeId: context.routeId, generation: context.generation, request: context.request, locator, bridge: services.bridge,
    api: services.api(state.session.scope, locator), transfer: services.transfer, originals: services.originals?.(state.session.scope) };
}
function cooperationBasis(context: ClientActionFieldContext) {
  try {
    const value = JSON.parse(context.page.actionBasis ?? "null");
    if (!value || value.id !== context.request.params.id || !Number.isSafeInteger(value.revision) || value.revision < 1
      || !Array.isArray(value.materialNames) || value.materialNames.length > 100
      || value.materialNames.some((item: unknown) => typeof item !== "string" || !item || item.length > 200)
      || new Set(value.materialNames).size !== value.materialNames.length) return;
    return value as { id: string; revision: number; materialNames: string[] };
  } catch { return; }
}
/** 保留原文本，准确file引用只追加一次；已有材料说明不被文件说明覆盖。 */
export function appendCooperationFile(values: Readonly<Record<string, string>>, materialName: string, proof: AttachmentProof, caption: string, services: Pick<CustomerAttachmentServices, "bridge">) {
  const line = cooperationMaterialLine(services.bridge, materialName, proof, caption), previous = values.files ?? "";
  const files = previous.split("\n").some(value => value.trim() === line) ? previous : `${previous}${previous && !previous.endsWith("\n") ? "\n" : ""}${line}`;
  const original = values.materials ?? "", matches = original.split("\n").filter(value => value.trim().startsWith(`${materialName}：`));
  if (matches.length > 1) throw new AttachmentBrowserError("invalid", "材料名称重复，请先在材料字段中核对");
  const materials = matches.length ? original : `${original}${original && !original.endsWith("\n") ? "\n" : ""}${materialName}：${caption.trim()}`;
  return { files, materials };
}
function CooperationField({ context, services }: { context: ClientActionFieldContext; services: CustomerAttachmentServices }) {
  const current = useRef(context); current.current = context;
  const [activity, setActivity] = useState<ClientEditorActivity>({ dirty: false, busy: false }), id = useId();
  const report = useCallback((value: ClientEditorActivity) => { setActivity(value); current.current.onActivityChange(value); }, []);
  const basis = cooperationBasis(context), scene = name(context.routeId) === PORTAL_CLIENT_ROUTES.application ? "portal_application" : "portal_cooperation";
  const locator: AttachmentLocator | undefined = basis && { target: { scene, id: basis.id } };
  const attached = useMemo(() => locator && connection(context, services, locator), [services, context.view, context.generation, context.routeId,
    JSON.stringify(context.request), JSON.stringify(locator)]);
  return <section>
    <label htmlFor={id}>{context.field.label[context.locale]}<textarea id={id} name={context.field.name} value={context.values[context.field.name] ?? ""}
      maxLength={context.field.maxLength} required={context.field.required} disabled={context.disabled || activity.busy}
      onChange={event => context.setValue(event.target.value)} /></label>
    {attached && basis ? <CustomerCooperationAttachments connection={attached} locale={context.locale} disabled={context.disabled} materialNames={basis.materialNames}
      onActivityChange={report} onMaterial={async (value, life) => {
        life.assertCurrent(); const latest = current.current, permitted = cooperationBasis(latest);
        if (!permitted || !permitted.materialNames.includes(value.materialName) || permitted.id !== attached.locator.target.id) throw new ClientError("unavailable");
        latest.setFields(appendCooperationFile(latest.values, value.materialName, value.proof, value.reference.caption, services), life);
      }} /> : <p role="status">{context.locale === "en-US" ? "The original material requirements are unavailable." : "原材料要求暂不可用，请重新读取申请。"}</p>}
  </section>;
}

async function inPage<T>(context: ClientPageSupplementContext, slot: string, work: (scope: ClientScope, life: ClientLifetime) => Promise<T>) {
  const { view, generation, routeId } = context, owner = clientScopeKey(view.runtime.scope());
  const current = () => { const state = view.getSnapshot(); return !state.sessionBusy && state.page.status === "ready" && state.generation === generation && state.destination?.routeId === routeId
    && state.session.status === "authenticated" && clientScopeKey(state.session.scope) === owner; };
  if (!current()) throw new ClientError("stale");
  const stopView = view.subscribe(() => { if (!current()) view.runtime.cancel(slot); });
  try { const value = await view.runtime.withAccess(routeId, "page", slot, async (scope, base) => {
    const life: ClientLifetime = { current: () => base.current() && current(), assertCurrent() { base.assertCurrent(); if (!current()) throw new ClientError("stale"); },
      onCancel(listener) { const stopBase = base.onCancel(listener), stopView = view.subscribe(() => { if (!current()) listener(); });
        if (!current()) listener(); return () => { stopBase(); stopView(); }; } };
    life.assertCurrent(); const result = await work(scope, life); life.assertCurrent(); return result;
  }, undefined, { request: context.request });
    if (!current()) throw new ClientError("stale"); return value;
  } finally { stopView(); }
}
export async function resolveCustomerInvoiceFile(context: ClientPageSupplementContext, services: CustomerAttachmentServices, slot: string) {
  const basis = CustomerInvoiceFileBasis.parse(JSON.parse(context.page.actionBasis ?? "null")), params = context.request.params;
  if (basis.enterpriseId !== params.enterpriseId || basis.customerId !== params.customerId || basis.bookId !== params.id
    || basis.attachment.attachmentId !== params.attachmentId || !basis.attachmentTargets?.length) throw new ClientError("unavailable");
  return inPage(context, slot, async (scope, life) => {
    const visited = new Set<string>();
    for (const target of basis.attachmentTargets!) {
      if (target.enterpriseId !== basis.enterpriseId || target.scene === "invoice_book" && target.id !== basis.bookId) throw new ClientError("denied");
      const key = services.bridge.targetKey(target); if (visited.has(key)) continue; visited.add(key);
      const locator = { target, selection: { invoiceBookId: basis.bookId } }, api = services.api(scope, locator);
      if (!api.inspect) throw new ClientError("unavailable");
      let raw: AttachmentProof;
      try { raw = await api.inspect({ ...locator, fileId: basis.attachment.attachmentId }, life); }
      catch (error) {
        life.assertCurrent(); const status = (error as { response?: { status?: number } })?.response?.status;
        if (error instanceof ClientError && error.code === "denied" || status === 403 || status === 404) continue;
        throw error;
      }
      life.assertCurrent(); const proof = services.bridge.proof(raw, basis.attachment.attachmentId);
      if (proof.fileName !== basis.attachment.fileName || proof.sha256 !== basis.attachment.sha256) throw new ClientError("unavailable");
      return { locator, proof };
    }
    throw new ClientError("unavailable");
  });
}
function InvoiceFile({ context, services }: { context: ClientPageSupplementContext; services: CustomerAttachmentServices }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof resolveCustomerInvoiceFile>>>(), [error, setError] = useState(false), [retry, setRetry] = useState(0);
  const callback = useRef(context.onActivityChange); callback.current = context.onActivityChange;
  const slot = `invoice-file:${context.generation}:${context.routeId}`, selected = Boolean(context.request.params.attachmentId);
  useEffect(() => {
    if (context.disabled || !selected) return;
    let active = true; setError(false); setResult(undefined); callback.current({ dirty: false, busy: true });
    void resolveCustomerInvoiceFile(context, services, slot).then(value => { if (active) setResult(value); })
      .catch(() => { if (active) setError(true); }).finally(() => { if (active) callback.current({ dirty: false, busy: false }); });
    return () => { active = false; context.view.runtime.cancel(slot); callback.current({ dirty: false, busy: false }); };
  }, [services, context.view, context.generation, context.routeId, JSON.stringify(context.request), context.page.actionBasis, context.disabled, retry]);
  const attached = useMemo(() => result && connection(context, services, result.locator), [services, context.view, context.generation, context.routeId,
    JSON.stringify(context.request), JSON.stringify(result?.locator)]);
  if (!selected) return <p role="status">{context.locale === "en-US" ? "Choose an original invoice file above." : "请在上方选择要查看的原票文件。"}</p>;
  if (result && attached) return <CustomerInvoiceAttachments connection={attached} selectedFile={result.proof} locale={context.locale} disabled={context.disabled} onActivityChange={context.onActivityChange} />;
  return <section><p role={error ? "alert" : "status"}>{error ? clientErrorText("unavailable", context.locale) : context.locale === "en-US" ? "Checking the original invoice file…" : "正在核对原票文件…"}</p>
    {error && <button type="button" disabled={context.disabled} onClick={() => setRetry(value => value + 1)}>{context.locale === "en-US" ? "Read again" : "重新读取原文件"}</button>}</section>;
}
function OriginalFile({ context, services }: { context: ClientPageSupplementContext; services: CustomerAttachmentServices }) {
  const locator = customerAttachmentLocator(context.request, services.bridge);
  const attached = useMemo(() => connection(context, services, locator), [services, context.view, context.generation, context.routeId, JSON.stringify(context.request)]);
  const proof = selectedOriginal(context.page);
  if (!proof || proof.fileId !== context.request.params.fileId) return <p role="alert">无法核对本页原件，请返回原业务重新选择。</p>;
  return <CustomerAttachmentPanel connection={attached} selectedFile={proof} readOnly title="原件下载" locale={context.locale}
    disabled={context.disabled} onActivityChange={context.onActivityChange} />;
}
function TaskFiles({ context, services }: { context: ClientActionFieldContext; services: CustomerAttachmentServices }) {
  const current = useRef(context); current.current = context;
  const [caption, setCaption] = useState("");
  const [activity, setActivity] = useState<ClientEditorActivity>({ dirty: false, busy: false });
  const busy = activity.busy;
  useEffect(() => {
    current.current.onActivityChange({ dirty: activity.dirty || !!caption, busy });
  }, [activity.dirty, busy, caption]);
  const basis = taskEvidence(context.page, context.request);
  const attached = useMemo(() => basis && connection(context, services, { target: { scene: "portal_cooperation", id: basis.id } }),
    [services, context.view, context.generation, context.routeId, context.page.actionBasis, JSON.stringify(context.request)]);
  if (!attached || !basis) return <p role="status">无法核对本次实施任务及原证明文件，请返回合作申请重新读取。</p>;
  return <section className="mm-form-stack">
    <p>本版已保留 {basis.progress.files.length} 份原件。请按本次实施或培训内容选入新增证明。</p>
    <label>新增文件说明<input value={caption} maxLength={300} disabled={context.disabled || busy} onChange={event => setCaption(event.target.value)} /></label>
    <CustomerAttachmentPanel connection={attached} locale={context.locale} disabled={context.disabled} title="实施任务证明文件"
      onActivityChange={value => { setActivity(value); current.current.onActivityChange({ dirty: value.dirty || !!caption, busy: value.busy }); }}
      onSelect={async (proof, life) => {
        life.assertCurrent();
        const latest = current.current, allowed = taskEvidence(latest.page, latest.request);
        if (!allowed || allowed.id !== basis.id || allowed.taskId !== basis.taskId || allowed.revision !== basis.revision) throw new ClientError("stale");
        const { reference } = cooperationFileSelection(services.bridge, proof, caption);
        if (reference.kind !== "document" || /[|\r\n]/u.test(caption)) throw new AttachmentBrowserError("invalid", "请选择 PDF，文件说明不能含竖线或换行。");
        const extra = (latest.values.files ?? "").split("\n").map(line => line.trim()).filter(Boolean);
        if (allowed.progress.files.some(file => file.fileId === reference.fileId) || extra.some(line => line.split(" | ")[0] === reference.fileId))
          throw new AttachmentBrowserError("invalid", "这份文件已经选入本任务。");
        const files = [...extra, [reference.fileId, reference.version, reference.caption].join(" | ")].join("\n");
        if (allowed.progress.files.length + extra.length >= 20 || files.length > (latest.field.maxLength ?? 6000))
          throw new AttachmentBrowserError("invalid", "任务证据最多 20 份，请核对追加内容和说明长度。");
        latest.setFields({ files }, life); setCaption("");
      }} />
    <label>{context.field.label[context.locale]}<textarea name="files" value={context.values.files ?? ""} disabled={context.disabled || busy}
      maxLength={context.field.maxLength} onChange={event => context.setValue(event.target.value)} /></label>
  </section>;
}
function supportAttachmentBasis(context: ClientActionFieldContext) {
  try {
    const value = JSON.parse(context.page.actionBasis ?? "null");
    if (!value || value.id !== context.request.params.id || !Number.isSafeInteger(value.revision) || value.revision < 1
      || value.action !== context.action.id || value.attachmentsStatus !== "available") return;
    return value as { id: string; revision: number; attachmentsStatus: "available" };
  } catch { return; }
}
export function appendSupportAttachment(values: Readonly<Record<string, string>>, proof: AttachmentProof, services: Pick<CustomerAttachmentServices, "bridge">) {
  const verified = services.bridge.proof(proof);
  const existing = (values.attachments ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (existing.includes(verified.fileId)) return { attachments: existing.join("\n") };
  if (existing.length >= 10) throw new AttachmentBrowserError("invalid", "单次回复最多附带 10 个原文件");
  return { attachments: [...existing, verified.fileId].join("\n") };
}
function SupportAttachmentField({ context, services }: { context: ClientActionFieldContext; services: CustomerAttachmentServices }) {
  const current = useRef(context); current.current = context;
  const [activity, setActivity] = useState<ClientEditorActivity>({ dirty: false, busy: false }), id = useId();
  const report = useCallback((value: ClientEditorActivity) => { setActivity(value); current.current.onActivityChange(value); }, []);
  const basis = supportAttachmentBasis(context);
  const locator: AttachmentLocator | undefined = basis && { target: { scene: "support_case", id: basis.id } };
  const attached = useMemo(() => locator && connection(context, services, locator), [services, context.view, context.generation, context.routeId,
    JSON.stringify(context.request), JSON.stringify(locator)]);
  const reopening = context.action.id === "reopen";
  if (!attached || !basis) return <p role="status">{context.locale === "en-US" ? "Support attachments are currently unavailable." : "本工单暂不能核对附件，可继续填写说明。"}</p>;
  return <section>
    <label htmlFor={id}>{context.field.label[context.locale]}<textarea id={id} name={context.field.name} value={context.values[context.field.name] ?? ""}
      maxLength={context.field.maxLength} required={context.field.required} disabled={context.disabled || activity.busy}
      onChange={event => context.setValue(event.target.value)} /></label>
    {reopening && <p>重开时可选用本工单已归档的原件。新证据请在重开成功后通过补充说明上传。</p>}
    <CustomerAttachmentPanel connection={attached} existingOnly={reopening} title={context.locale === "en-US" ? "Support case evidence" : "本工单证据附件"}
      locale={context.locale} disabled={context.disabled} onActivityChange={report} onSelect={async (proof, life) => {
        life.assertCurrent(); const latest = current.current, permitted = supportAttachmentBasis(latest);
        if (!permitted || permitted.id !== attached.locator.target.id) throw new ClientError("unavailable");
        latest.setFields(appendSupportAttachment(latest.values, proof, services), life);
      }} />
  </section>;
}
export function createCustomerAttachmentSlots(services: CustomerAttachmentServices): Pick<ClientShellProps, "renderActionField" | "renderPageSupplement"> {
  return { renderActionField(context) {
    if (name(context.routeId) === verificationForm && context.action.id === "submit-verification" && context.field.name === "documents") {
      return services.verification
        ? <VerificationMaterials key={JSON.stringify([context.generation, context.page.actionBasis])}
            context={context} verification={services.verification} inPage={inPage} />
        : <p role="status">认证材料上传暂不可用。</p>;
    }
    if (context.field.name === "files" && name(context.routeId) === PORTAL_CLIENT_ROUTES.task && context.action.id === "progress-cooperation")
      return <TaskFiles context={context} services={services} />;
    if (context.field.name === "files" && (name(context.routeId) === PORTAL_CLIENT_ROUTES.application && context.action.id === "submit-cooperation"
      || name(context.routeId) === PORTAL_CLIENT_ROUTES.cooperation && context.action.id === "supplement-cooperation")) return <CooperationField context={context} services={services} />;
    if (context.field.name === "attachments" && (name(context.routeId) === CUSTOMER_COMMUNICATION_ROUTES.reply && context.action.id === "reply"
      || name(context.routeId) === CUSTOMER_COMMUNICATION_ROUTES.reopen && context.action.id === "reopen")) return <SupportAttachmentField context={context} services={services} />;
    return undefined;
  }, renderPageSupplement(context) {
    if (name(context.routeId) === INVOICE_CLIENT_ROUTES.book) return <InvoiceFile key={JSON.stringify([context.generation, context.request.params.attachmentId, context.page.actionBasis])} context={context} services={services} />;
    if (context.routeId === ATTACHMENT_CLIENT_ROUTES.file) return <OriginalFile context={context} services={services} />;
    return undefined;
  } };
}
