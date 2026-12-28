/** 原CustomerWebsite文件字段。复用Core浏览器服务和原Shell控件，不创建QueryClient或业务账。 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ClientError, clientErrorText, type ClientLifetime, type ClientLocale } from "@rental-os/platform-client-contracts";
import { AttachmentBrowserError, type AttachmentBrowser, type AttachmentOriginalReference, type AttachmentProof } from "@rental-os/multimodal-core/client-attachments";
import { createCustomerAttachmentBrowser, type CustomerAttachmentConnection } from "./runtime";
export interface CustomerAttachmentPanelProps {
  connection: CustomerAttachmentConnection;
  title?: string;
  locale?: ClientLocale;
  disabled?: boolean;
  readOnly?: boolean;
  /** 已关闭工单可选用原件、核原上传，重开以前不受理新上传。 */
  existingOnly?: boolean;
  /** 同页已核对的单份原件。缺少证明时，详情不能回退为整页文件。 */
  selectedFile?: AttachmentProof;
  onSelect?: (proof: AttachmentProof, life: ClientLifetime) => Promise<void>;
  onActivityChange(activity: { dirty: boolean; busy: boolean }): void;
}
export function CustomerAttachmentPanel({ connection, ...props }: CustomerAttachmentPanelProps) {
  const state = useSyncExternalStore(connection.view.subscribe, connection.view.getSnapshot, connection.view.getSnapshot);
  if (props.readOnly && state.page.status !== "ready") return null;
  if (state.session.status !== "authenticated" || state.sessionBusy || state.session.scope.principal.audience !== "client" || state.generation !== connection.generation || state.destination?.routeId !== connection.routeId) return null;
  return <CurrentPanel key={JSON.stringify([state.generation, connection.locator])} connection={connection} {...props} />;
}
function CurrentPanel({ connection, ...props }: CustomerAttachmentPanelProps) {
  const consumer = useMemo(() => createCustomerAttachmentBrowser(connection), [connection.bridge, connection.view, connection.routeId,
    JSON.stringify(connection.request), JSON.stringify(connection.locator), connection.api, connection.transfer, connection.originals]);
  useLayoutEffect(() => { consumer.activate(); return () => consumer.dispose(); }, [consumer]);
  return <Files key={JSON.stringify([consumer.browser.key, props.selectedFile])} {...props} browser={consumer.browser} downloadOriginal={consumer.downloadOriginal}
    readOnly={props.readOnly || !["portal_application", "portal_cooperation", "support_case"].includes(connection.locator.target.scene)} />;
}
type Live = () => boolean;
function Files({ browser, downloadOriginal, title, locale = "zh-CN", disabled, readOnly, existingOnly, selectedFile, onSelect, onActivityChange }:
  Omit<CustomerAttachmentPanelProps, "connection"> & { browser: AttachmentBrowser; downloadOriginal: ReturnType<typeof createCustomerAttachmentBrowser>["downloadOriginal"] }) {
  const prefix = useId(), input = useRef<HTMLInputElement>(null), alive = useRef(false), locked = useRef(false), attempt = useRef(0);
  const callback = useRef(onActivityChange), disabledRef = useRef(disabled); callback.current = onActivityChange; disabledRef.current = disabled;
  const [file, setFile] = useState<File>(), [fileId, setFileId] = useState(selectedFile?.fileId ?? ""), [sessionId, setSessionId] = useState("");
  const [proof, setProof] = useState<AttachmentProof | undefined>(selectedFile), [original, setOriginal] = useState<AttachmentOriginalReference>();
  const [resolved, setResolved] = useState<{ key: string; status: "completed" | "failed" }>();
  const confirmed = original && resolved?.key === original.uploadKey ? resolved.status : undefined;
  const [ready, setReady] = useState(Boolean(readOnly)), [busy, setBusy] = useState(false), [adopted, setAdopted] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [page, setPage] = useState<Awaited<ReturnType<AttachmentBrowser["list"]>>>(), [offset, setOffset] = useState(0), [loading, setLoading] = useState(false);
  const dirty = Boolean(file || original || !readOnly && (fileId && fileId !== proof?.fileId || sessionId || onSelect && proof && !adopted));
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const t = (cn: string, en: string) => locale === "en-US" ? en : cn;
  useEffect(() => { callback.current({ dirty, busy }); }, [dirty, busy]);
  useLayoutEffect(() => { alive.current = true; return () => {
    alive.current = false; attempt.current++; locked.current = false; callback.current({ dirty: false, busy: false });
  }; }, []);
  const run = async (work: (live: Live) => Promise<void>) => {
    if (disabledRef.current || locked.current || !alive.current) return;
    const token = ++attempt.current, live = () => alive.current && attempt.current === token;
    locked.current = true; setBusy(true); setError(""); setNotice(""); callback.current({ dirty: dirtyRef.current, busy: true });
    try { await work(live); }
    catch (failure) {
      if (!live()) return;
      if (failure instanceof ClientError && ["denied", "anonymous", "stale"].includes(failure.code)) {
        setPage(undefined); setProof(undefined); setReady(false); setResolved(undefined);
      }
      setError(failure instanceof ClientError && failure.code === "denied"
        ? t("当前身份无法办理这项文件操作。请核对原业务和文件权限，再重新读取。", "Check access to this record and file, then read it again.")
        : failure instanceof AttachmentBrowserError ? failure.message : failure instanceof ClientError ? clientErrorText(failure.code, locale)
        : t("文件办理未完成，输入已保留。请重读原结果或核对当前权限。", "The file action did not finish. Your input is retained; read the original result or check access."));
    }
    finally { if (live()) { locked.current = false; setBusy(false); callback.current({ dirty: dirtyRef.current, busy: false }); } }
  };
  const pending = async (live: Live) => {
    setReady(false);
    const value = await browser.pending();
    if (live()) { setOriginal(value); setReady(true); }
  };
  const clearSelection = () => { setProof(undefined); setFileId(""); setAdopted(false); setNotice(""); setError(""); };
  const show = (value: AttachmentProof, live: Live) => { if (live()) { setProof(value); setFileId(value.fileId); setAdopted(false); } };
  const uploadState = (status: string) => status === "completed" ? t("原文件已归档。", "The original file is archived.")
    : status === "failed" ? t("原上传已确认失败。", "The original upload has failed.")
    : t("原上传仍待核，请按原编号查询。", "The original upload is still unresolved. Check the same upload again.");
  // 手填查询只用于查阅。只有原上传返回的确定结果才能结束相应定位，释放时 Core 还会再次复核。
  const observeOriginal = (value: Awaited<ReturnType<AttachmentBrowser["recover"]>>, live: Live) => {
    if (!live()) return;
    setOriginal(value.reference);
    setResolved(value.status === "completed" || value.status === "failed" ? { key: value.reference.uploadKey, status: value.status } : undefined);
    if (value.status === "completed" && value.proof) {
      show(value.proof, live);
      setFile(undefined);
      if (input.current) input.current.value = "";
    }
  };
  const list = async (live: Live) => {
    if (!browser.capabilities.list) return; setLoading(true); setPage(undefined);
    try { const value = await browser.list(offset, 10); if (live()) setPage(value); }
    finally { if (live()) setLoading(false); }
  };
  const readFiles = async (live: Live) => {
    // 拒绝后重读也须核对同一对象的原上传定位。列表恢复不能清除未决上传或恢复旧下载证明。
    try { await list(live); } finally { if (live() && !readOnly) await pending(live); }
  };
  useEffect(() => {
    if (disabled || selectedFile) return;
    void run(readFiles);
  }, [browser, offset, disabled, selectedFile, readOnly]);
  const inspect = (id: string) => run(async live => {
    clearSelection(); setSessionId(""); setFileId(id);
    show(await browser.inspect(id), live);
  });
  const download = (value: AttachmentProof) => run(async live => {
    try {
      await downloadOriginal(value);
      if (live()) setNotice(t("已向浏览器请求下载，请在浏览器中核对结果。若未打开，请检查弹窗设置后重新申请。",
        "Download requested. Check your browser for the result. If nothing opens, check pop-up settings and request again."));
    } catch (error) {
      if (!live()) return;
      if (error instanceof ClientError && ["denied", "anonymous", "stale"].includes(error.code)) throw error;
      setError(t("未能核实当前原件或下载权限。可重新申请，若原件已变更请返回原业务重新选择。",
        "Could not verify this version or download access. Retry or select the file again from the original record."));
    }
  });
  const blocked = disabled || busy;
  return <section aria-labelledby={`${prefix}-title`} aria-busy={busy}>
    <h2 id={`${prefix}-title`}>{title ?? t("原文件附件", "Original attachments")}</h2>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {!selectedFile && !page && !loading && !busy && browser.capabilities.list &&
      <button type="button" disabled={blocked} onClick={() => { void run(readFiles); }}>{t("重新读取可见文件", "Read available files again")}</button>}
    {loading ? <p role="status">{t("正在读取原文件…", "Reading original files…")}</p> : page && <>
      <ul className="zc-items">{page.rows.map(row => <li key={row.id}><div><strong>{row.fileName}</strong><p>{row.mimeType} · {row.sizeBytes} {t("字节", "bytes")}</p>
        <div className="zc-controls"><button type="button" disabled={blocked} onClick={() => { void inspect(row.id); }}>{t("核对文件", "Inspect file")}</button>
        </div></div></li>)}</ul>
      {!page.rows.length && <p>{t("暂无可读文件。", "No readable files.")}</p>}
      <div className="zc-controls"><button type="button" disabled={blocked || offset === 0} onClick={() => setOffset(Math.max(0, offset - 10))}>{t("上一页", "Previous")}</button>
        <button type="button" disabled={blocked || offset + 10 >= page.total} onClick={() => setOffset(offset + 10)}>{t("下一页", "Next")}</button>
        <button type="button" disabled={blocked} onClick={() => { void run(list); }}>{t("刷新文件", "Refresh files")}</button></div>
    </>}
    {!readOnly && <>
      <label htmlFor={`${prefix}-file`}>{t("已有原文件标识", "Existing original file ID")}<input id={`${prefix}-file`} value={fileId} maxLength={191} disabled={blocked}
        onChange={event => { clearSelection(); setSessionId(""); setFileId(event.target.value); }} /></label>
      <div className="zc-controls"><button type="button" disabled={blocked || !fileId || !browser.capabilities.inspect} onClick={() => { void inspect(fileId); }}>{t("核对原文件", "Inspect original")}</button>
      </div>
    </>}
    {proof && <><p>{proof.fileName} · {proof.sizeBytes} {t("字节", "bytes")}<br />{t("版本", "Version")} {proof.version}<br />SHA-256 {proof.sha256}</p>
      {browser.capabilities.download ? <button type="button" disabled={blocked} onClick={() => { void download(proof); }}>
        {t("核权并下载原件", "Verify and download original")}</button> : <p role="status">{t("原件下载服务暂未接入。", "Downloads are unavailable.")}</p>}
      {onSelect && !readOnly && <button type="button" disabled={blocked || adopted} onClick={() => { void run(async live => {
        await browser.select(proof, onSelect); if (live()) { setAdopted(true); setFile(undefined); if (input.current) input.current.value = ""; setNotice(t("原件已选入本次填写，请核对后提交。", "The file is selected. Review and submit to save its reference.")); }
      }); }}>{t("选入当前材料", "Select for this material")}</button>}</>}
    {!readOnly && !existingOnly && <>
      <label htmlFor={`${prefix}-upload`}>{t("选择材料文件", "Choose a material file")}<input ref={input} id={`${prefix}-upload`} type="file"
        accept={browser.target.scene === "support_case" ? "image/jpeg,image/png,image/webp,application/pdf" : "application/pdf"}
        disabled={blocked || !ready || !!original || !browser.capabilities.upload}
        onChange={event => { clearSelection(); setSessionId(""); setFile(event.target.files?.[0]); }} /></label>
      <p>{browser.target.scene === "support_case"
        ? t("支持 JPEG、PNG、WebP 或 PDF，最大 20 MiB。上传后核对文件，再选入本次回复。", "JPEG, PNG, WebP, or PDF up to 20 MiB. After upload, inspect and select the file.")
        : t("支持 PDF，最大 20 MiB。上传后核对文件，再选入当前材料。", "PDF files up to 20 MiB. After upload, inspect the file and select it for this material.")}</p>
      <button type="button" disabled={blocked || !file || !ready || !!original || !browser.capabilities.upload} onClick={() => { void run(async live => {
        if (!file) return;
        const allowed = browser.target.scene === "support_case"
          ? ["image/jpeg", "image/png", "image/webp", "application/pdf"] : ["application/pdf"];
        if (!allowed.includes(file.type)) throw new AttachmentBrowserError("invalid", browser.target.scene === "support_case"
          ? t("请选择 JPEG、PNG、WebP 或 PDF 证据文件。", "Choose a JPEG, PNG, WebP, or PDF file.")
          : t("请选择 PDF 材料文件。", "Choose a PDF material file."));
        clearSelection(); setSessionId(""); setReady(false); setResolved(undefined);
        try { observeOriginal(await browser.upload(file), live); }
        finally { if (live()) await pending(live); }
      }); }}>{t("上传并归档", "Upload and archive")}</button>
      {!browser.capabilities.upload && <p role="status">{t("当前上传服务或原定位存储不可用。", "Upload or original reference storage is unavailable.")}</p>}
    </>}
    {!readOnly && <>
      {!ready && <button type="button" disabled={blocked} onClick={() => { void run(pending); }}>{t("读取原上传定位", "Read original upload reference")}</button>}
      {original && <div><p role="status">{uploadState(confirmed ?? "unknown")}</p>
        <button type="button" disabled={blocked} onClick={() => { void run(async live => {
          clearSelection(); setSessionId(""); setResolved(undefined);
          observeOriginal(await browser.recover(original), live);
        }); }}>{t("读取原上传", "Read original upload")}</button>
        {confirmed && <button type="button" disabled={blocked} onClick={() => { void run(async live => {
          await browser.releaseOriginal(original);
          if (live()) { setOriginal(undefined); setResolved(undefined); setReady(true); }
        }); }}>{t("结束已确认上传的跟进", "Finish tracking a confirmed upload")}</button>}
      </div>}
      <label htmlFor={`${prefix}-session`}>{t("另查原上传编号", "Look up another upload ID")}<input id={`${prefix}-session`} value={sessionId} maxLength={191} disabled={blocked}
        onChange={event => { clearSelection(); setSessionId(event.target.value); }} /></label>
      <button type="button" disabled={blocked || !sessionId || !browser.capabilities.recover} onClick={() => { void run(async live => {
        clearSelection();
        const value = await browser.readSession(sessionId);
        if (value.proof) show(value.proof, live);
        if (live()) setNotice(uploadState(value.status));
      }); }}>{t("核对原上传编号", "Inspect original upload")}</button>
    </>}
  </section>;
}
