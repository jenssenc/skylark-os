/** 原管理页的协作配置切片；目录和配置不创建Task，不读取其他成员的业务正文。 */
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { corePageText } from "@rental-os/core-contracts";
import type { CoreAiCollaborationReference } from "@rental-os/core-contracts/ai";
import { coreAiCollaborationConfigurationKey, type CoreAiCollaborationDirectoryEntry } from "@rental-os/core-contracts/ai/collaboration-configuration";
import { useAdminRuntime } from "../../runtime";
import { useLocale } from "../../app/locale";
import { QueryState } from "../../shell";
import { ActionButton, Alert, Button, ConfirmAction, DataTableText, EmptyScene, Form, ListSection, SaveButton, Table } from "../../components/ui";
import { UnsavedChangesGuard } from "../../components/UnsavedChangesGuard";
import { collaborationLocation, useAgentCapabilitiesApi } from "./client";
import { CollaborationFields } from "./CollaborationFields";
import { readCollaborationRecovery } from "./collaboration-recovery";
import { useCollaborationEditor } from "./useCollaborationEditor";
import styles from "./AgentCapabilities.module.css";

function useText() { const { locale } = useLocale(); return (zh: string, en: string) => locale === "en-US" ? en : zh; }
export function CollaborationRecoveryNotice({ journalKey }: { journalKey: string }) {
  const stored = readCollaborationRecovery(journalKey), navigate = useNavigate(), text = useText();
  return stored.corrupt ? <Alert type="error" title={text("协作原操作定位不可读取，当前不能保存。", "Collaboration recovery information is unreadable. Saving is blocked.")} />
    : stored.original ? <Alert type="warning" title={text("有一次协作配置保存等待核对。", "A collaboration configuration save needs reconciliation.")}
      action={<Button onClick={() => navigate(collaborationLocation(stored.original!.reference))}>{text("查看原操作", "Open original operation")}</Button>} /> : null;
}
export function CollaborationDirectory({ coreId }: { coreId: string }) {
  const api = useAgentCapabilitiesApi(), runtime = useAdminRuntime(), navigate = useNavigate(), text = useText(), { locale } = useLocale();
  const query = useQuery({ queryKey: ["agent-collaboration-templates", runtime.currentSessionEpoch(), coreId],
    queryFn: ({ signal }) => api.collaborationTemplates(coreId, signal), retry: false, gcTime: 0,
    meta: { liveRefresh: false }, refetchOnWindowFocus: false });
  return <>
    <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch()}>
      <ListSection title={text("已装配协作模板", "Installed collaboration templates")}>
        <p className={styles.note}>{text("模板和岗位按准确版本装配。配置与分配只收紧可用范围，执行仍逐笔核权、审批和预算。", "Templates and roles use exact installed versions. Configuration narrows availability; every action still checks access, approvals and budget.")}</p>
        <Table<CoreAiCollaborationDirectoryEntry> rowKey={row => coreAiCollaborationConfigurationKey(row.reference)} dataSource={query.data ?? []}
          pagination={false} onRefresh={() => query.refetch()} refreshing={query.isFetching} columns={[
            { title: text("模板", "Template"), key: "name", render: (_, row) => <DataTableText primary={corePageText(row.template.title, locale)}
              secondary={row.reference.id + " · v" + row.reference.version} /> },
            { title: text("岗位与状态", "Roles and availability"), key: "roles", render: (_, row) => row.status === "missing_provider"
              ? text("缺少提供方：", "Missing providers: ") + row.missingCoreIds.join("、")
              : <DataTableText primary={row.nodes.map(node => corePageText(node.title, locale)).join(" · ")}
                secondary={row.configurationSupported ? text("可配置 · 不代表执行授权", "Configurable · No execution grant") : text("宿主未接原协作配置服务", "Original collaboration settings are not connected")} /> },
            { title: text("操作", "Actions"), key: "actions", render: (_, row) => <Button type="link" onClick={() => navigate(collaborationLocation(row.reference))}>
              {text("核对配置", "Inspect configuration")}</Button> },
          ]} locale={{ emptyText: <EmptyScene compact scene="empty" title={text("此业务应用没有已登记协作模板。单助手与人工入口仍可按原权使用。", "No collaboration templates are registered. Single-assistant and manual entries retain their original access.")} /> }} />
      </ListSection>
    </QueryState>
  </>;
}
export function CollaborationEditor({ reference, journalKey }: { reference: CoreAiCollaborationReference; journalKey: string }) {
  const state = useCollaborationEditor(reference, journalKey), navigate = useNavigate(), text = useText(), { locale } = useLocale();
  const { basis, form, recovery } = state, pending = recovery.original, locked = state.busy || Boolean(pending) || recovery.corrupt;
  const sameOriginal = pending && coreAiCollaborationConfigurationKey(pending.reference) === coreAiCollaborationConfigurationKey(reference);
  return <div className={styles.stack}>
    <UnsavedChangesGuard dirty={state.dirty} busy={state.busy} />
    <ListSection title={(basis?.template ? corePageText(basis.template.template.title, locale) : reference.id) + " · v" + reference.version}>
      <div className={styles.actions}>
        {state.dirty ? <ConfirmAction label={text("重新读取", "Reload")} confirmLabel={text("放弃草稿并读取", "Discard draft and reload")} disabled={state.busy} onConfirm={state.refresh} />
          : <ActionButton variant="secondary" label={text("重新读取", "Reload")} disabled={state.busy} onAction={state.refresh} />}
        <span className={styles.note}>{basis?.configuration ? text("当前修订 ", "Current revision ") + basis.configuration.revision + " · "
          + (basis.configuration.enabled ? text("已启用", "Enabled") : text("已停用", "Disabled"))
          : basis ? text("未取得已有配置，默认不启用。", "No existing configuration was verified. Disabled by default.") : text("配置尚未核定", "Configuration is unconfirmed")}</span>
      </div>
      <p className={styles.note}>{text("原批准、业务收据和费用结清分别核验。停用或换版后，原任务仍按当次读权查回。", "Approvals, business receipts and cost settlement are verified separately. Original tasks remain readable with current access after disabling or upgrades.")}</p>
    </ListSection>
    {state.error && <Alert type="error" title={state.error} />}
    {basis && !basis.editable && <Alert type="info" title={text("准确模板、提供方或原配置服务当前不可用，已停止新的配置保存。", "The exact template, provider or original settings service is unavailable. New configuration saves are stopped.")}
      description={text("已核定的原配置和收据仍可按当前管理权限读取；已有启用配置可沿原修订停用。", "Verified original settings and receipts remain readable with current management access. An enabled original configuration can be disabled at its existing revision.")} />}
    {state.receipt && <Alert type="success" title={text("已核回原配置收据", "Original configuration receipt verified")} description={state.receipt} />}
    {recovery.corrupt && <Alert type="error" title={text("原操作定位不可读取，保存已停止。", "Recovery information is unreadable. Saving stopped.")} />}
    {pending && <Alert type="warning" title={text("保存结果待核，不能再次保存。", "Save outcome unconfirmed. Further saves are blocked.")}
      action={sameOriginal ? <ActionButton variant="secondary" label={text("核对原保存结果", "Check original save")} disabled={state.busy} onAction={state.reconcile} />
        : <Button onClick={() => navigate(collaborationLocation(pending.reference))}>{text("打开待核对配置", "Open pending configuration")}</Button>} />}
    {basis?.template && basis.editable && <Form form={form} layout="vertical" disabled={locked} onValuesChange={() => state.setDirty(true)}
      onFinish={values => { void state.save(values).catch(() => undefined); }}>
      <CollaborationFields template={basis.template} users={basis.users} roles={basis.roles} current={basis.configuration} />
      <div className={styles.actions}><SaveButton form={form} label={text("保存协作配置", "Save collaboration settings")}
        disabled={locked || !state.dirty} onSave={state.save} /></div>
    </Form>}
    {basis?.configuration?.enabled && <ListSection title={text("停止新协作", "Stop new collaborations")}>
      <p className={styles.note}>{text("沿原修订停用，保留原分配、限制、在途责任和历史收据。", "Disable at the original revision. Assignments, limits, in-flight responsibilities and receipts remain.")}</p>
      <ConfirmAction label={text("停用此模板", "Disable template")} confirmLabel={text("确认停用", "Confirm disable")} disabled={locked}
        onConfirm={() => state.save(form.getFieldsValue(true), true)} />
    </ListSection>}
  </div>;
}
