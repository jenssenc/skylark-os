/** 公共工作能力管理页：原Core目录选择精确模板，企业只能分配和收紧；不创建或运行任务。 */
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Sparkles } from "lucide-react";
import { corePageText } from "@rental-os/core-contracts";
import { CoreAiCollaborationReferenceSchema, CoreAiPresetReferenceSchema, type CoreAiPresetReference, type CoreAiTenantConfiguration } from "@rental-os/core-contracts/ai";
import { useAdminRuntime, useAdminSession } from "../../runtime";
import { useCoreSession } from "../../core";
import { useLocale } from "../../app/locale";
import { PageHeading, QueryState, resolveAdminBrandName } from "../../shell";
import { ActionButton, Alert, Button, ConfirmAction, DataTableText, EmptyScene, Form, ListSection, Result, SaveButton, Select, Table, Tabs } from "../../components/ui";
import { UnsavedChangesGuard } from "../../components/UnsavedChangesGuard";
import { capabilityLocation, canManageAgentCapabilities, useAgentCapabilitiesApi, type TemplateEntry } from "./client";
import { CapabilityFields } from "./CapabilityFields";
import { ConfigurationDirectory } from "./ConfigurationDirectory";
import { readRecovery, recoveryKey } from "./recovery";
import { useAgentWorkspaceControls } from "../workbench/AgentResultWorkspace";
import { AgentCapabilityScope } from "../workbench/AgentCapabilityScope";
import { useAgentCapabilityDirectory } from "../workbench/agent-capability-context";
import { agentCapabilityKey, type AgentCapabilityPreset } from "../workbench/agent-capabilities";
import { useCapabilityEditor } from "./useCapabilityEditor";
import { CollaborationDirectory, CollaborationEditor, CollaborationRecoveryNotice } from "./CollaborationConfiguration";
import { collaborationRecoveryKey } from "./collaboration-recovery";
import styles from "./AgentCapabilities.module.css";

function useText() { const { locale } = useLocale(); return (zh: string, en: string) => locale === "en-US" ? en : zh; }
function RecoveryNotice({ journalKey }: { journalKey: string }) {
  const pending = readRecovery(journalKey), navigate = useNavigate(), text = useText();
  return pending.corrupt ? <Alert type="error" title={text("本机原操作定位不可读取，请先处理浏览器存储问题，暂不能保存配置。", "Local recovery information is unreadable. Resolve browser storage before saving configuration.")} />
    : pending.original ? <Alert type="warning" title={text("有一次配置保存等待核对。", "A configuration save needs reconciliation.")}
      action={<Button onClick={() => navigate(capabilityLocation(pending.original!))}>{text("查看原操作", "Open original operation")}</Button>} /> : null;
}
function TemplateDirectory({ coreId }: { coreId: string }) {
  const api = useAgentCapabilitiesApi(), runtime = useAdminRuntime(), navigate = useNavigate(), text = useText(), { locale } = useLocale();
  const query = useQuery({ queryKey: ["agent-capability-templates", runtime.currentSessionEpoch(), coreId],
    queryFn: ({ signal }) => api.templates(coreId, signal), meta: { liveRefresh: false }, refetchOnWindowFocus: false });
  const label = (value: TemplateEntry["template"]["title"]) => corePageText(value, locale);
  return <>
    <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch()}>
      <ListSection title={text("标准工作能力", "Standard capabilities")}>
        <Table<TemplateEntry> rowKey={row => `${row.template.id}@${row.template.version}`} dataSource={query.data ?? []} pagination={false}
          onRefresh={() => query.refetch()} refreshing={query.isFetching} columns={[
            { title: text("能力", "Capability"), key: "name", render: (_, row) => <div className={styles.identity}><span className="uxd-symbol" aria-hidden="true"><Sparkles size={16} /></span><DataTableText primary={label(row.template.title)} secondary={label(row.template.description)} /></div> },
            { title: text("模板版本", "Template version"), key: "version", render: (_, row) => `v${row.template.version}` },
            { title: text("操作", "Actions"), key: "actions", render: (_, row) => <Button type="link" style={{ paddingInline: 0 }} onClick={() => navigate(capabilityLocation({
              coreId, presetId: row.template.id, templateVersion: row.template.version,
            }))}>{text("配置", "Configure")}</Button> },
          ]} locale={{ emptyText: <EmptyScene compact scene="empty" title={text("此业务应用没有已登记的标准工作能力。", "This application has no registered standard capabilities.")} /> }} />
      </ListSection>
    </QueryState>
  </>;
}
/** 仅原配置证明停用。成员目录不返回未分配、无权或已失效的技能，也不说明是哪一种。 */
function MemberScope({ configuration }: { configuration?: CoreAiTenantConfiguration }) {
  const directory = useAgentCapabilityDirectory(), text = useText();
  if (configuration && !configuration.enabled) return <p className={styles.note}>{text(
    "此配置已停用，不再接受新交办。原任务的结果仍按当前权限核对。",
    "This configuration is disabled for new work. Original results remain subject to current access.")}</p>;
  const sameSkill = (skill: AgentCapabilityPreset) => skill.coreId === configuration?.coreId && skill.id === configuration.presetId
    && skill.configuration?.templateVersion === configuration.templateVersion;
  const match = configuration && directory.data.find(skill => sameSkill(skill) && directory.isCurrent(skill));
  if (configuration && match?.configuration && match.tools?.length) {
    if (match.configuration.configurationRevision !== configuration.revision || match.configuration.templateDigest !== configuration.templateDigest)
      return <p className={styles.note} role="status">{text("本人技能与所读配置版本不一致，请重新核对。", "Your skill and the saved configuration differ. Check the latest versions.")}</p>;
    return <div className={styles.scope}><strong>{text("本人当前范围 · 办理时仍须核权", "Your current scope · Access is checked on each request")}</strong>
      <AgentCapabilityScope skill={match} /></div>;
  }
  const state = directory.availability(configuration?.coreId, configuration && sameSkill).state;
  const message = state === "inactive" ? text("当前未接入本人技能目录。", "Your skill directory is not connected.")
    : state === "loading" ? text("正在读取本人技能…", "Loading your skills…")
    : state === "denied" ? text("当前账号无权读取此技能目录。", "This account cannot read the skill directory.")
    : state === "unavailable" ? text("此业务的技能目录不可用，请核对业务应用和版本。", "Skill directory unavailable. Check the application and version.")
    : state === "failed" ? text("暂时无法核实技能目录或业务范围。", "Could not verify the skill directory or business scope.")
    : state === "preview" ? text("当前仅可预览，不能办理业务。", "Preview only. Business actions are unavailable.")
    : text("本人暂无对应技能。请核对启用状态、人员分配与业务权限。", "No matching skill is available to you. Check activation, assignments and business permissions.");
  return <div className={styles.actions}><span className={styles.note} role="status">{message}</span>
    {state === "failed" && <ActionButton variant="secondary" label={text("重新核对技能", "Retry skills")}
      onAction={() => directory.retryFailed(configuration?.coreId)} />}</div>;
}
function CapabilityEditor({ reference, journalKey }: { reference: CoreAiPresetReference; journalKey: string }) {
  const state = useCapabilityEditor(reference, journalKey), text = useText(), navigate = useNavigate(), { locale } = useLocale();
  const { basis, form, recovery } = state, pending = recovery.original;
  const template = basis?.template?.template;
  const label = template ? corePageText(template.title, locale) : reference.presetId;
  const locked = state.busy || !state.ready || recovery.corrupt || Boolean(pending);
  const sameOriginal = pending?.coreId === reference.coreId && pending?.presetId === reference.presetId && pending?.templateVersion === reference.templateVersion;
  return <div className={styles.stack}>
    <UnsavedChangesGuard dirty={state.dirty} busy={state.busy} />
    <ListSection title={`${label} · v${reference.templateVersion}`}>
      <div className={styles.actions}>
        {state.dirty ? <ConfirmAction label={text("重新读取", "Reload")} confirmLabel={text("放弃草稿并读取", "Discard draft and reload")}
          disabled={state.busy} onConfirm={state.refresh} />
          : <ActionButton label={text("重新读取", "Reload")} variant="secondary" disabled={state.busy} onAction={state.refresh} />}
        <span className={styles.note}>{basis?.current
          ? text(`当前修订 ${basis.current.revision} · ${basis.current.enabled ? "已启用" : "已停用"}`, `Revision ${basis.current.revision} · ${basis.current.enabled ? "Enabled" : "Disabled"}`)
          : state.ready ? text("未读取到已有配置 · 默认不启用", "No configuration returned · Disabled by default")
            : state.busy ? text("正在读取配置", "Reading configuration") : text("配置尚未就绪", "Configuration unavailable")}</span>
      </div>
      {state.ready && !state.busy && !pending && basis?.current && <MemberScope configuration={basis.current} />}
    </ListSection>
    {state.error && <Alert type="error" title={state.error} />}
    {state.receipt && <Alert type="success" title={text("已取得原保存收据。", "The original save receipt has been verified.")}
      description={state.receipt} />}
    {recovery.corrupt && <Alert type="error" title={text("原操作定位不可读取。修复浏览器存储后重新打开，当前不能保存。", "Recovery information is unreadable. Resolve browser storage and reopen; saving is blocked.")} />}
    {pending && <Alert type="warning" title={text("保存结果待核，已停止新的保存。", "Save outcome unconfirmed. Further saves are blocked.")}
      description={pending.operationId} action={sameOriginal
        ? <ActionButton label={text("核对原保存结果", "Check original save")} variant="secondary" disabled={state.busy} onAction={state.reconcile} />
        : <Button onClick={() => navigate(capabilityLocation(pending))}>{text("打开待核对配置", "Open pending configuration")}</Button>} />}
    {template && basis && !basis.templateUnavailable && <Form form={form} layout="vertical" disabled={locked || !basis.editable}
      onValuesChange={() => state.setDirty(true)} onFinish={values => { void state.save(values).catch(() => undefined); }}>
      <CapabilityFields template={template} tools={basis.template!.capabilities} current={basis.current} users={basis.users} roles={basis.roles} disabled={locked || !basis.editable} />
      <div className={styles.actions}><SaveButton form={form} label={text("保存配置", "Save configuration")} disabled={locked || !basis.editable || !state.dirty} onSave={state.save} /></div>
    </Form>}
    {basis?.current?.enabled && <ListSection title={text("停止使用", "Stop new work")}>
      <p className={styles.note}>{text("停用保留当前分配和限制，阻止新的使用；已发出的操作仍按原编号核对。", "Disabling retains assignments and restrictions and stops new work. Existing operations remain subject to original-result checks.")}</p>
      <ConfirmAction label={text("停用此能力", "Disable capability")}
        confirmLabel={state.dirty ? text("放弃草稿并停用", "Discard draft and disable") : text("确认停用", "Confirm disable")} disabled={locked}
        onConfirm={() => state.save(form.getFieldsValue(true), true)} />
    </ListSection>}
  </div>;
}
function RoleDirectory({ manageable, open }: { manageable(coreId: string): boolean; open(reference: CoreAiPresetReference): void }) {
  const { assistants = [], businessNames } = useAgentWorkspaceControls(), directory = useAgentCapabilityDirectory();
  const { locale } = useLocale(), text = useText();
  const groups = assistants.map(role => ({ role, skills: role.skills.filter(skill => directory.isCurrent(skill)) }))
    .filter(group => group.skills.length);
  if (!groups.length) return <MemberScope />;
  return <div className={styles.stack}>
    <p className={styles.note}>{text("这里只显示本人当前技能的动作上限。每次办理仍须核对业务权限、对象、审批和预算。停用或未分配给本人的技能请在“已有配置”核对。",
      "These are the limits of your current skills. Each request still depends on access, the record, approvals and budget. See Existing configurations for disabled or unassigned skills.")}</p>
    {directory.partial && <Alert type="warning" title={text("部分业务的技能或范围暂时无法核实。", "Some skills or business scopes could not be verified.")}
      action={<ActionButton variant="secondary" label={text("重新核对技能", "Retry skills")} onAction={() => directory.retryFailed()} />} />}
    {groups.map(({ role, skills }) => <ListSection key={role.id} title={role.name}>
      {role.skills.length === skills.length && <p className={styles.note}>{role.description}</p>}
      {skills.map(skill => {
        const { coreId, id: presetId, configuration } = skill;
        return <div key={agentCapabilityKey(skill)} className={styles.scope}>
          <div className={styles.actions}>
            <strong>{corePageText(skill.title, locale)}</strong>
            <span className={styles.note}>{businessNames?.[coreId] ?? coreId} · {presetId}</span>
            {configuration && manageable(coreId)
              ? <Button onClick={() => {
                if (directory.isCurrent(skill) && manageable(coreId)) open({ coreId, presetId, templateVersion: configuration.templateVersion });
              }}>{text("查看配置", "View configuration")}</Button>
              : <span>{configuration ? text("当前不可管理", "Not manageable") : text("仅预览", "Preview only")}</span>}
          </div>
          <AgentCapabilityScope skill={skill} />
        </div>;
      })}
    </ListSection>)}
  </div>;
}
function CapabilityManagement({ journalKey, collaborationJournalKey }: { journalKey: string; collaborationJournalKey: string }) {
  const context = useCoreSession(), [params, setParams] = useSearchParams(), text = useText();
  const coreId = params.get("core") ?? "";
  const reference = CoreAiPresetReferenceSchema.safeParse({ coreId, presetId: params.get("preset"), templateVersion: params.get("version") });
  const detailed = params.has("preset") || params.has("version");
  const cores = context.error ? [] : context.data?.assignable ?? [];
  const runtime = useAdminRuntime();
  const manageable = (id: string) => context.isCurrent(id) && canManageAgentCapabilities(runtime.getSession().user)
    && cores.some(core => core.id === id);
  const templates = params.get("view") === "templates";
  const roles = params.get("view") === "roles";
  const collaborations = params.get("view") === "collaborations";
  if (params.has("collaboration")) {
    const selected = CoreAiCollaborationReferenceSchema.safeParse({ coreId, id: params.get("collaboration"),
      version: params.get("version"), digest: params.get("digest") });
    return <div className={styles.stack}>
      <div className={styles.actions}><Button onClick={() => setParams({ view: "collaborations", core: coreId })}>{text("返回协作模板", "Back to collaboration templates")}</Button></div>
      {selected.success ? <CollaborationEditor key={JSON.stringify(selected.data)} reference={selected.data} journalKey={collaborationJournalKey} />
        : <Result status="error" title={text("协作模板链接无效", "Invalid collaboration template link")} />}
    </div>;
  }
  if (detailed) return <div className={styles.stack}>
    <div className={styles.actions}><Button onClick={() => setParams({})}>{text("返回能力列表", "Back to capabilities")}</Button></div>
    {reference.success ? <CapabilityEditor key={JSON.stringify(reference.data)} reference={reference.data} journalKey={journalKey} />
      : <Result status="error" title={text("工作能力链接无效", "Invalid capability link")} />}
  </div>;
  return <div className={styles.stack}>
    <RecoveryNotice journalKey={journalKey} />
    <CollaborationRecoveryNotice journalKey={collaborationJournalKey} />
    <Tabs className="uxd-section-tabs" activeKey={collaborations ? "collaborations" : roles ? "roles" : templates ? "templates" : "configurations"} destroyOnHidden
      onChange={view => setParams(view === "templates" || view === "collaborations" ? { view, ...(coreId ? { core: coreId } : {}) } : view === "roles" ? { view } : {})}
      items={[
        { key: "roles", label: text("岗位助手", "Assistants"), children: <RoleDirectory manageable={manageable}
          open={({ coreId, presetId, templateVersion }) => setParams({ core: coreId, preset: presetId, version: templateVersion })} /> },
        { key: "configurations", label: text("已有配置", "Existing configurations"),
          children: <ConfigurationDirectory names={new Map(cores.map(core => [core.id, core.name]))} onOpenTemplates={() => setParams({ view: "templates", ...(cores[0]?.id ? { core: cores[0].id } : {}) })} /> },
        { key: "collaborations", label: text("协作模板", "Collaboration templates"), children: <div className={styles.stack}>
          <div className={styles.selector}>
            <label htmlFor="agent-collaboration-core">{text("业务应用", "Business application")}</label>
            <Select id="agent-collaboration-core" value={coreId || undefined} placeholder={text("选择业务应用", "Choose an application")}
              loading={context.isPending} options={cores.map(core => ({ value: core.id, label: core.name }))}
              onChange={value => setParams({ view: "collaborations", core: value })} />
          </div>
          <QueryState loading={context.isPending} error={context.error} onRetry={() => context.refetch()}>
            {coreId && manageable(coreId) ? <CollaborationDirectory key={coreId} coreId={coreId} />
              : <EmptyScene compact scene="empty" title={text("选择当前可管理的业务应用。", "Choose an application you can currently manage.")} />}
          </QueryState>
        </div> },
        { key: "templates", label: text("标准模板", "Standard templates"), children: <div className={styles.stack}>
          <div className={styles.selector}>
            <label htmlFor="agent-capability-core">{text("业务应用", "Business application")}</label>
            <Select id="agent-capability-core" aria-label={text("业务应用", "Business application")} value={coreId || undefined}
              placeholder={text("选择业务应用", "Choose an application")} loading={context.isPending}
              options={cores.map(core => ({ value: core.id, label: core.name }))} onChange={value => setParams({ view: "templates", core: value })} />
          </div>
          <QueryState loading={context.isPending} error={context.error} onRetry={() => context.refetch()}>
            {coreId && cores.some(core => core.id === coreId) ? <TemplateDirectory key={coreId} coreId={coreId} />
              : <EmptyScene compact scene="empty" title={!cores.length
                ? text("当前没有可管理的业务应用。", "There are no applications you can manage.")
                : text("选择业务应用，查看其标准工作能力。", "Choose an application to view its standard capabilities.")} />}
          </QueryState>
        </div> },
      ]} />
  </div>;
}
export function AgentCapabilitiesPage() {
  const { user, tenant, sessionVerified } = useAdminSession(), runtime = useAdminRuntime(), text = useText();
  if (!sessionVerified || !canManageAgentCapabilities(user) || !tenant?.tenantId || !user)
    return <Result status="403" title="403" />;
  return <><PageHeading title={text("工作能力管理", "Work capability management")} brandName={resolveAdminBrandName(tenant, user)} />
    <CapabilityManagement key={JSON.stringify([runtime.currentSessionEpoch(), tenant.tenantId, user.id])} journalKey={recoveryKey(tenant.tenantId, user.id)}
      collaborationJournalKey={collaborationRecoveryKey(tenant.tenantId, user.id)} />
  </>;
}
