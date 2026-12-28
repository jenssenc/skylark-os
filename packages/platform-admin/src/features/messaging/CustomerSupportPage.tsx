/** 客服邮件采用本地 UIArc Inbox / Support conversation 原布局样式，宿主仅读取原邮件事实。
 * 同步为显式只读IMAP操作；首期不提供模拟回复、派工或关闭结果。 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileSpreadsheet, FileText, Mail, Paperclip, SlidersHorizontal } from "lucide-react";
import { useLocale } from "../../app/locale";
import { resolveAdminBrandName } from "../../app/branding";
import { PageHeading } from "../../components/PageHeading";
import { QueryState } from "../../components/QueryState";
import { ActionButton, Alert, App, Button, EmptyScene, Pagination, SearchField, Result } from "../../components/ui";
import { ContentTransition } from "../../components/workspace/ContentTransition";
import { useAdminRuntime, useAdminSession } from "../../runtime";
import { useTenantSupportApi } from "./client";
import { hasTenantMessagingPermission } from "./messagingAccess";
import type { TenantMessagingPageProps } from "./TenantDispatchPage";
import { useNavigate } from "react-router-dom";
import inbox from "./support-source/inbox/classes.json";
import thread from "./support-source/conversation/classes.json";
import inboxCss from "./support-source/inbox/original.css?inline";
import conversationCss from "./support-source/conversation/original.css?inline";
import styles from "./Support.module.css";

const AVATAR_TONES = ["accent", "amber", "violet", "success", "sky", "neutral"] as const;

function senderTone(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

function formatAttachmentSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

function attachmentTone(name: string, contentType?: string) {
  const value = `${name} ${contentType ?? ""}`.toLowerCase();
  if (/\.pdf$|pdf/.test(value)) return { tone: "danger" as const, Icon: FileText };
  if (/\.(xlsx|xls|csv)$|spreadsheet|excel|csv/.test(value)) return { tone: "success" as const, Icon: FileSpreadsheet };
  return { tone: "accent" as const, Icon: FileText };
}

function formatMailTime(iso: string, locale: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  return sameDay
    ? date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

function accessDenied(error: unknown) {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === 401 || status === 403;
}

export function CustomerSupportPage(props: TenantMessagingPageProps) {
  const { tenant, user, sessionVerified } = useAdminSession();
  const runtime = useAdminRuntime();
  if (!sessionVerified || !tenant?.tenantId || !user || user.tenantId !== tenant.tenantId
    || !hasTenantMessagingPermission(user, "system:integration:manage")) return <Result status="403" title="403" />;
  const scope = JSON.stringify([runtime.currentSessionEpoch(), tenant.tenantId, user.id, user.tenantMembership]);
  return <SupportWorkspace key={scope} scope={scope} {...props} />;
}

function SupportWorkspace({ renderHeader, scope }: TenantMessagingPageProps & { scope: string }) {
  const { t, locale } = useLocale(), navigate = useNavigate(), cache = useQueryClient(), { message } = App.useApp();
  const { tenant, user } = useAdminSession();
  const runtime = useAdminRuntime();
  const api = useTenantSupportApi();
  const epoch = runtime.currentSessionEpoch();
  const isCurrent = () => runtime.currentSessionEpoch() === epoch && runtime.getSession().sessionVerified
    && hasTenantMessagingPermission(runtime.getSession().user, "system:integration:manage");
  const [keyword, setKeyword] = useState(""), [search, setSearch] = useState(""), [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string>();
  const [revoked, setRevoked] = useState(false);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => { const timer = setTimeout(() => { setSearch(keyword); setPage(1); }, 250); return () => clearTimeout(timer); }, [keyword]);
  const emails = useQuery({ queryKey: ["tenant-support", scope, "list", search, page],
    enabled: !revoked, retry: false, gcTime: 0,
    queryFn: ({ signal }) => api.emails({ search, page, pageSize: 30 }, signal) });
  const rows = emails.data?.rows ?? [], activeId = selected && rows.some(row => row.id === selected) ? selected : rows[0]?.id;
  const detail = useQuery({ queryKey: ["tenant-support", scope, "detail", activeId],
    enabled: !revoked && !accessDenied(emails.error) && Boolean(activeId), retry: false, gcTime: 0,
    queryFn: ({ signal }) => api.detail(activeId!, signal) });
  const sync = useMutation({ mutationFn: () => {
    if (!isCurrent()) throw new Error(t("当前没有邮箱管理权限"));
    return api.sync();
  }, onSuccess: async result => {
    if (!isCurrent()) return;
    if (!result.quarantined && !result.hasMore) message.success(t("邮箱同步完成"));
    try { await cache.invalidateQueries({ queryKey: ["tenant-support", scope, "list"] }, { throwOnError: true }); }
    catch (error) { if (isCurrent() && !accessDenied(error)) message.warning(t("邮件已同步，列表刷新失败，请重新读取。")); }
  }, onError: (error: { response?: { data?: { message?: string } }; message?: string }) => {
    if (isCurrent() && !accessDenied(error)) message.error(error.response?.data?.message ?? error.message ?? t("邮箱同步失败"));
  } });
  // 任一读取或同步拒绝后撤下整个邮箱。清缓存后仍需保持遮断，直到重新核权。
  const denied = accessDenied(emails.error) || accessDenied(detail.error) || accessDenied(sync.error);
  useEffect(() => {
    if (!denied) return;
    setRevoked(true);
    setSelected(undefined);
    cache.removeQueries({ queryKey: ["tenant-support", scope] });
  }, [cache, denied, scope]);
  if (revoked || denied) return <Result status="403" title={t("当前没有邮箱管理权限")} />;
  const batch = sync.data;
  const chooseWithKeyboard = (event: KeyboardEvent, index: number) => {
    if (!["ArrowDown", "ArrowUp", "j", "k"].includes(event.key)) return;
    event.preventDefault(); const offset = ["ArrowDown", "j"].includes(event.key) ? 1 : -1;
    const next = rows[(index + offset + rows.length) % rows.length];
    if (next) { setSelected(next.id); rowButtons.current.get(next.id)?.focus({ preventScroll: true }); }
  };
  const current = detail.data?.id === activeId ? detail.data : undefined;
  const storageError = (emails.error as { response?: { data?: { message?: string } } } | undefined)?.response?.data?.message;
  const heading = { title: t("客服中心"), description: t("邮件客诉"), toolsPlacement: "view" as const,
    view: <span className={styles.sectionTab}><strong>{t("客诉邮件")}</strong><em>{emails.data?.total ?? 0}</em></span>,
    tools: <>
      <Button icon={<SlidersHorizontal size={14} />} onClick={() => navigate("/tenant/integrations")}>{t("邮箱配置")}</Button>
      <ActionButton label={t("同步邮件")} intent="refresh" variant="primary" pending={sync.isPending} disabled={!emails.data?.receiverConfigured}
        onAction={() => sync.mutateAsync()} />
    </> };
  return <>
    {renderHeader ? renderHeader(heading) : <PageHeading {...heading} brandName={resolveAdminBrandName(tenant, user)} />}
    {batch && (batch.quarantined > 0 || batch.hasMore) && <Alert type={batch.quarantined ? "warning" : "info"} showIcon
      title={locale === "en-US"
        ? `Synced ${batch.imported} emails${batch.quarantined ? `, ${batch.quarantined} could not be read` : ""}`
        : `已同步 ${batch.imported} 封邮件${batch.quarantined ? `，另有 ${batch.quarantined} 封无法读取` : ""}`}
      description={[new Date(batch.syncedAt).toLocaleString(locale),
        batch.quarantined > 0 && t("部分邮件超出读取限制或格式异常，请到原邮箱查看。已同步的邮件仍可阅读。"),
        batch.hasMore && t("还有待同步的邮件，可继续同步。")].filter(Boolean).join(" ")} />}
    {emails.data && !emails.data.receiverConfigured && <Alert type="info" showIcon title={t("尚未启用客服邮箱接收")}
      description={t("请在第三方服务的邮箱配置中填写 IMAP 服务器与收件文件夹，启用接收并测试连接。已有邮件仍可查看。")} />}
    {storageError ? <Alert type="error" showIcon title={storageError} /> : <QueryState loading={emails.isLoading} error={emails.error}
      onRetry={() => emails.refetch({ throwOnError: true })}>
      <div className="tenant-support-source">
        <style>{`@scope (.tenant-support-source) { ${inboxCss}\n${conversationCss} }`}</style>
      <section className={`${inbox.page} ${styles.workspace}`} aria-label={t("客诉邮件")}>
        <div className={styles.listColumn}>
          <div className={styles.searchWrap}>
            <SearchField label={t("查找客诉邮件")} placeholder={t("发件人或邮件主题")} value={keyword} onValueChange={setKeyword} />
          </div>
          <div className={styles.listMeta}>
            <span className={styles.listHeading}>{t("客诉邮件")} <em>{emails.data?.total ?? 0}</em></span>
            {emails.data?.lastSyncedAt && <span>{t("上次同步")} {new Date(emails.data.lastSyncedAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}</span>}
          </div>
          <div className={`${inbox.scroller} ${styles.mailList}`}>
            <ul className={styles.mailRows}>{rows.map((row, index) => <li className={styles.mailItem} key={row.id}>
              <button ref={node => { if (node) rowButtons.current.set(row.id, node); else rowButtons.current.delete(row.id); }}
                type="button" className={styles.row} aria-current={activeId === row.id ? "true" : undefined}
                onClick={() => setSelected(row.id)} onKeyDown={event => chooseWithKeyboard(event, index)}>
                <span className={styles.avatar} data-tone={senderTone(row.senderEmail || row.senderName)}>
                  {(row.senderName || row.senderEmail || "?").slice(0, 1)}
                </span>
                <span className={styles.rowMain}>
                  <span className={styles.rowTop}>
                    <span className={styles.rowSubject}>{row.subject || t("无主题")}</span>
                    <span className={styles.rowTime}>{formatMailTime(row.receivedAt, locale)}</span>
                  </span>
                  <span className={styles.rowSub}>
                    <span className={styles.rowSender}>{row.senderName} · {row.senderEmail}</span>
                    {row.attachmentCount > 0 && <span className={styles.rowAttach}><Paperclip size={11} aria-hidden="true" />{row.attachmentCount}</span>}
                  </span>
                  {row.preview && <span className={styles.rowPreview}>{row.preview}</span>}
                </span>
              </button>
            </li>)}</ul>
            {!rows.length && <div className={styles.emptyList}><EmptyScene compact scene={search.trim() ? "search" : "empty"} title={t(search.trim() ? "没有匹配的客诉邮件" : "暂无客诉邮件")} action={search.trim() ? <Button onClick={() => setKeyword("")}>{t("清除筛选")}</Button> : undefined} /></div>}
          </div>
          {(emails.data?.total ?? 0) > 30 && <div className={styles.pagination}><Pagination current={page} pageSize={30} total={emails.data?.total ?? 0} onChange={setPage} /></div>}
        </div>
        <div className={`${thread.page} ${styles.threadColumn}`}>
          <QueryState loading={detail.isLoading} error={detail.error} onRetry={() => detail.refetch({ throwOnError: true })}>
            {current ? <ContentTransition value={current.id} className={styles.threadContent}>
              <div className={styles.detailShell}>
                <header className={styles.detailSenderBar}>
                  <div className={styles.detailSender}>
                    <span className={`${styles.avatar} ${styles.avatarLg}`} data-tone={senderTone(current.senderEmail || current.senderName)}>
                      {(current.senderName || current.senderEmail || "?").slice(0, 1)}
                    </span>
                    <div className={styles.detailSenderText}>
                      <strong>{current.senderName}</strong>
                      <span>{current.senderEmail}</span>
                    </div>
                  </div>
                  <time className={styles.detailTime}>{new Date(current.receivedAt).toLocaleString(locale)}</time>
                </header>
                <div className={styles.detailScroll}>
                  <h2 className={styles.detailSubject}>{current.subject}</h2>
                  <dl className={styles.detailMeta}>
                    <div><dt>{t("收件人")}</dt><dd>{current.recipient}</dd></div>
                    {current.messageId && <div><dt>{t("邮件编号")}</dt><dd>{current.messageId}</dd></div>}
                  </dl>
                  <div className={styles.detailBody}>{current.bodyText || t("无正文")}</div>
                  {current.attachments.length > 0 && <section className={styles.attachSection} aria-label={t("附件")}>
                    <h3 className={styles.attachHeading}><Paperclip size={14} aria-hidden="true" /><span>{t("附件")}</span><em>{current.attachments.length}</em></h3>
                    <ul className={styles.attachments}>{current.attachments.map((file, index) => {
                      const iconMeta = attachmentTone(file.name, file.contentType);
                      const FileIcon = iconMeta.Icon;
                      return <li key={index} className={styles.attachCard}>
                        <span className={styles.attachIcon} data-tone={iconMeta.tone}><FileIcon size={16} aria-hidden="true" /></span>
                        <span className={styles.attachInfo}>
                          <strong>{file.name}</strong>
                          <small>{formatAttachmentSize(file.size)}{file.contentType ? ` · ${file.contentType}` : ""}</small>
                        </span>
                      </li>;
                    })}</ul>
                  </section>}
                  <p className={styles.note}><Mail size={13} aria-hidden="true" /><span>{t("这里只展示附件信息，请在原邮箱查看文件或回复。")}</span></p>
                </div>
              </div>
            </ContentTransition> : <div className={styles.emptyDetail}><EmptyScene compact scene="empty" title={t("选择一封邮件查看内容")} /></div>}
          </QueryState>
        </div>
      </section>
      </div>
    </QueryState>}
  </>;
}
