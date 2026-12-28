/** 企业启用只汇总当前授权读口。业务就绪属于查看人的当前范围，成员分配不证明本人已办理。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Boxes, Building2, ClipboardCheck, ListChecks, RefreshCw, UserRoundCheck } from "lucide-react";
import { coreNavigationEntries, matchesCoreScope } from "@rental-os/core-contracts";
import type { PlatformTenantSummary, SystemUserRow } from "@rental-os/platform-contracts";
import { useLocale } from "../../app/locale";
import { canReadTenantSetup } from "../../application-access";
import { usePlatformApplication } from "../../application-context";
import { ActionButton, Button, DataTableStatus, Drawer, Progress, RecordFacts, Result, Select, Steps, Tabs, useCompactList } from "../../components/ui";
import { useCoreManagementApi, useCoreSession } from "../../core";
import { readCoreNavigationPreference } from "../../core/shell-navigation";
import { useMemberCoreScope } from "../../core/useCoreScope";
import { useAdminSession } from "../../runtime";
import { PageHeading, QueryState } from "../../shell";
import { useAgentWorkspaceControls } from "../workbench/AgentResultWorkspace";
import { canReadOrganizations, PLATFORM_SETTINGS_ROUTES } from "./platformSettingsAccess";
import styles from "./TenantSetupPage.module.css";

export function TenantSetupPage() {
  const { user, tenant, sessionVerified } = useAdminSession();
  if (!sessionVerified || !tenant || !user || user.tenantId !== tenant.tenantId || !canReadTenantSetup(user))
    return <Result status="403" title="403" />;
  return <Checklist key={JSON.stringify([tenant.tenantId, user.id])} tenantId={tenant.tenantId} userId={user.id}
    showOrganizations={canReadOrganizations(user)} />;
}

function Checklist({ tenantId, userId, showOrganizations }: { tenantId: string; userId: string; showOrganizations: boolean }) {
  const { locale, t } = useLocale(), en = locale === "en-US";
  const { session, brandName, pages, getCoreContainer } = usePlatformApplication();
  const directory = useCoreSession(), api = useCoreManagementApi();
  const { narrow } = useCompactList();
  const epoch = session.currentSessionEpoch();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { businessNames } = useAgentWorkspaceControls();
  const [requirementsOpen, setRequirementsOpen] = useState(false);
  const [preferred] = useState(() => {
    try {
      return readCoreNavigationPreference(window.sessionStorage, JSON.stringify(["platform-core-navigation", tenantId, userId])).coreId;
    } catch { return undefined; }
  });
  const memberId = params.get("target") ?? userId;
  const businessId = params.get("core");
  const select = (key: "target" | "core", value: string) => {
    const next = new URLSearchParams(params);
    next.set(key, value);
    setParams(next, { replace: true });
  };
  const canManage = directory.data?.canManageMembers === true;
  const profile = useQuery({ queryKey: ["public-settings", epoch, "/platform/tenant"],
    queryFn: ({ signal }) => session.runtime.request<PlatformTenantSummary>("/platform/tenant", { signal }) });
  const members = useQuery({ queryKey: ["public-core-access-directory", epoch, "tenant", "members"],
    queryFn: ({ signal }) => session.runtime.request<SystemUserRow[]>("/platform/users", { signal }),
    enabled: canManage, meta: { liveRefresh: false } });
  const people = (canManage && members.isSuccess ? members.data : []).filter(row => row.tenantId === tenantId && !row.isSaasAdmin);
  const person = people.find(row => row.id === memberId);
  const choices = directory.data?.assignable ?? [];
  // 偏好只影响初始选择。带入已失权的成员或业务时，不静默改查另一人或另一业务。
  const entries = pages && directory.data ? coreNavigationEntries(pages, directory.data, locale) : [];
  const initial = entries.find(item => item.coreId === preferred) ?? entries[0];
  const core = businessId !== null ? choices.find(row => row.id === businessId)
    : choices.find(row => row.id === initial?.coreId) ?? choices[0];
  const service = directory.data?.cores.find(row => row.core.id === core?.id);
  const entry = pages && core && directory.canAccess(core.id, [])
    ? entries.find(item => item.coreId === core.id
      && !pages.get(item.key)?.definition.workEntry && !pages.get(item.key)?.definition.purpose) : undefined;
  const page = entry && pages?.get(entry.key);
  const container = page && getCoreContainer?.(page.coreId, page.definition.id);
  const checkScope = Boolean(page && core && matchesCoreScope(core.scope, container));
  const scope = useMemberCoreScope(directory, checkScope && core ? core.id : "", container);
  const access = useQuery({
    queryKey: ["platform-core-access", epoch, tenantId, userId, "member", person?.id, core?.id],
    enabled: Boolean(person && core), meta: { liveRefresh: false },
    queryFn: ({ signal }) => {
      if (!core || !person) throw Error("Missing assignment selection");
      return api.memberAssignment({ userId: person.id, coreId: core.id }, signal);
    }
  });
  const assignment = access.isSuccess && access.data.status === "recorded" ? access.data.assignment : undefined;
  const matched = assignment?.tenantId === tenantId && assignment.userId === person?.id && assignment.coreId === core?.id;
  const profileReady = profile.data?.tenantId === tenantId && profile.data.tenantStatus === "active" && Boolean(profile.data.tenantName.trim());
  const ready = checkScope && scope.ready;
  const assigned = Boolean(person?.isActive && person.roleIds.length && matched && assignment?.state === "assigned");
  const refreshing = directory.isFetching || profile.isFetching || members.isFetching || scope.isFetching || access.isFetching;
  const reload = async () => {
    const latest = await directory.refetch({ throwOnError: true });
    await Promise.all([profile.refetch({ throwOnError: true }),
      latest.data?.canManageMembers && members.refetch({ throwOnError: true }),
      checkScope && core && directory.canAccess(core.id, []) && scope.refetch({ throwOnError: true }),
      latest.data?.canManageMembers && core && latest.data.assignable.some(item => item.id === core.id) && person
        && access.refetch({ throwOnError: true })]);
  };
  const steps = [
    { title: en ? "Enterprise profile" : "企业资料", done: profileReady },
    { title: en ? "Business readiness" : "业务准备", done: ready },
    { title: en ? "Role assignment" : "分配岗位", done: assigned },
    { title: en ? "First transaction" : "首次办理", done: false }
  ];
  const completed = steps.filter(item => item.done).length;
  const waiting = en ? "Needs review" : "待核对";
  const confirmed = en ? "Verified" : "已核对";
  const scopeNote = !core ? (en ? "No business selected" : "尚未选定业务")
    : service?.admission.state === "stopped" ? (en ? "New work has been paused." : "此业务已暂停受理新工作。")
    : service?.admission.state === "unknown" ? (en ? "Availability could not be verified." : "暂时无法核对业务可用性。")
    : !checkScope ? (en ? "Select an accessible business and workspace to check your scope." : "请切换到本人有权进入的业务和空间后核对。")
    : scope.isPending ? t("加载中") : scope.data?.status === "unbound" ? (en ? "Workspace not linked yet." : "当前业务范围尚未绑定。")
    : scope.data?.status === "bound" && scope.data.readiness.status === "configuration_required"
      ? scope.data.readiness.missing.map(item => item.message).join(en ? ", " : "、")
      : ready ? (en ? "Your current business scope is ready." : "你当前的业务范围已就绪。")
      : (en ? "Readiness could not be verified. Check the workspace and refresh." : "尚未核实就绪状态，请核对所在空间后刷新。");
  const memberPath = person ? "/tenant/accounts?memberId=" + encodeURIComponent(person.id) : "/tenant/accounts";
  const assignmentPath = person && core ? "/settings/member-cores?" + new URLSearchParams({ target: person.id, core: core.id }) : undefined;
  const rolePath = person ? "/settings/users/" + encodeURIComponent(person.id) : undefined;
  const memberAccess = !person || !core ? waiting : access.isPending ? t("加载中")
    : access.error ? (en ? "Unable to verify. Refresh to try again." : "分配读取失败，请刷新核对。")
    : !matched ? (en ? "Assignment unconfirmed" : "业务分配待核对")
    : assignment?.state === "assigned" ? (en ? "Business assigned" : "业务已分配") : (en ? "Assignment revoked" : "业务分配已撤回");
  const activeBusiness = core && (businessNames?.[core.id] ?? core.name);
  const otherChoices = choices.filter(item => item.id !== core?.id);
  const viewConditions = <Button icon={<ListChecks size={16} />} onClick={() => setRequirementsOpen(true)}>
    {en ? "View requirements" : "查看准备条件"}
  </Button>;
  const profileName = profile.data?.tenantId === tenantId ? profile.data.tenantName : "";
  const error = directory.error ?? profile.error ?? (canManage && members.error);
  return <div className={styles.page}>
    <PageHeading title={t("启用清单")} brandName={brandName} />
    {!narrow && <Tabs className="uxd-section-tabs" activeKey="/settings/tenant-setup" onChange={path => navigate(path)} items={[
      { key: "/settings/tenant", label: steps[0].title },
      ...(showOrganizations
        ? [{ key: PLATFORM_SETTINGS_ROUTES.organizations.path, label: t("组织管理") }] : []),
      { key: "/settings/tenant-setup", label: t("启用清单") }
    ]} />}
    <QueryState loading={directory.isPending || profile.isPending || canManage && members.isPending} error={error}
      hasData={false} onRetry={reload}>
      {!canManage || !profileName ? <Result status="403" title="403" /> : <>
        <header className={styles.header}>
          <span className="uxd-symbol" aria-hidden="true"><Building2 size={18} /></span>
          <div><h2>{profileName}</h2><span>{completed} / 4 {en ? "verified" : "已核对"}</span></div>
          <ActionButton icon={<RefreshCw size={15} />} variant="secondary" label={t("刷新")} disabled={refreshing} onAction={reload} />
        </header>
        {narrow ? <Progress percent={completed * 25} showInfo={false} /> : <Steps current={steps.findIndex(item => !item.done)}
          items={steps.map(item => ({ title: item.title, description: item.done ? confirmed : waiting }))} />}
        {!choices.length ? <Result icon={<Boxes />} title={en ? "No business enabled yet" : "企业还没有启用业务"}
          subTitle={en ? "Confirm the service version and enterprise access before assigning members." : "请先核对服务版本和企业使用权，再安排成员分配。"}
          extra={viewConditions} /> : <>
        <div className={styles.filters}>
          <div><span>{en ? "Business" : "业务"}</span>
            <Select<string> aria-label={en ? "Business" : "业务"} value={core?.id} onChange={value => select("core", value)}
              placeholder={en ? "Select business" : "选择业务"} options={choices.map(item => ({ value: item.id, label: businessNames?.[item.id] ?? item.name }))} />
          </div>
          <div><span>{en ? "Member" : "成员"}</span>
            <Select<string> aria-label={en ? "Member" : "成员"} showSearch={{ optionFilterProp: "label" }} disabled={!people.length}
              placeholder={en ? "Select member" : "选择成员"} value={person?.id} onChange={value => select("target", value)}
              options={people.map(item => ({ value: item.id, label: item.displayName + " · " + item.account }))} />
          </div>
        </div>
        <h3>{en ? "Next steps" : "接下来要做的事"}</h3>
        <div className={styles.row}>
          <span className="uxd-symbol" aria-hidden="true"><Building2 size={18} /></span>
          <div><strong>{steps[0].title}</strong><p>{profileName}</p></div>
          <DataTableStatus variant="soft" tone={profileReady ? "success" : "warning"}>{profileReady ? confirmed : waiting}</DataTableStatus>
          <Link to="/settings/tenant">{en ? "View profile" : "查看资料"}</Link>
        </div>
        <div className={styles.row}>
          <span className="uxd-symbol" aria-hidden="true"><Boxes size={18} /></span>
          <div><strong>{steps[1].title}</strong><p>{scopeNote}</p></div>
          <DataTableStatus variant="soft" tone={ready ? "success" : "warning"}>{ready ? confirmed : waiting}</DataTableStatus>
          {viewConditions}
        </div>
        <div className={styles.row}>
          <span className="uxd-symbol" data-tone="violet" aria-hidden="true"><UserRoundCheck size={18} /></span>
          <div><strong>{steps[2].title}</strong>
            <p>{[person?.organizationName, person?.roleNames.join(en ? ", " : "、") || (en ? "No role confirmed" : "岗位待核对")].filter(Boolean).join(" · ")}</p>
            {person && !person.isActive && <p>{en ? "Account disabled" : "账号已停用"}</p>}
            {person && core && <p>{memberAccess}</p>}
          </div>
          <DataTableStatus variant="soft" tone={assigned ? "success" : "warning"}>{assigned ? (en ? "Assigned" : "已分配") : waiting}</DataTableStatus>
          <div className={styles.links}>
            {rolePath && <Link to={rolePath}>{en ? "Check role" : "核对岗位"}</Link>}
            {assignmentPath && <Link to={assignmentPath}>{en ? "Check access" : "核对分配"}</Link>}
          </div>
        </div>
        <div className={styles.row}>
          <span className="uxd-symbol" data-tone="jade" aria-hidden="true"><ClipboardCheck size={18} /></span>
          <div><strong>{steps[3].title}</strong><p>{en ? "Check the member’s first receipt in the original business." : "请在原业务核对成员本人首次办理的回执。"}</p></div>
          <DataTableStatus variant="soft" tone="neutral">{waiting}</DataTableStatus>
          {person?.id === userId && ready && assigned && entry ? <Link to={entry.path}>{entry.label}</Link>
            : person && <Link to={memberPath}>{en ? "View member" : "查看成员"}</Link>}
        </div>
        </>}
        <Drawer open={requirementsOpen} title={en ? "Business requirements" : "业务准备条件"} destroyOnHidden size={560}
          headerIcon={<ListChecks size={18} />} headerDescription={profileName} onClose={() => setRequirementsOpen(false)}
          footer={<div className={styles.links}>
            <Button onClick={() => setRequirementsOpen(false)}>{en ? "Back" : "返回"}</Button>
            {assignmentPath && <Button type="primary" onClick={() => navigate(assignmentPath)}>{en ? "Check access" : "核对分配"}</Button>}
          </div>}>
          <section className={styles.requirements}>
            <h3>{activeBusiness ?? steps[1].title}</h3>
            <RecordFacts layout="rows" items={[
              { key: "version", label: en ? "Registered version" : "登记版本", value: core?.version ?? waiting },
              { key: "grant", label: en ? "Enterprise access" : "企业使用权", value: core ? (en ? "Enabled" : "已开通") : waiting },
              { key: "scope", label: en ? "My current scope" : "我的业务范围", value: scopeNote },
              { key: "member", label: en ? "Member" : "成员", value: person?.displayName ?? waiting },
              { key: "assignment", label: en ? "Member access" : "成员访问权", value: memberAccess },
              { key: "roles", label: en ? "Base roles" : "租户基础角色", value: person?.roleNames.join(en ? ", " : "、") || waiting }
            ]} />
            {entry && checkScope && <Link to={entry.path}>{entry.label}</Link>}
            {otherChoices.length > 0 && <><h3>{en ? "Other enabled businesses" : "其他已开通业务"}</h3>
              <RecordFacts layout="rows" items={otherChoices.map(item => ({ key: item.id, label: businessNames?.[item.id] ?? item.name, value: item.version }))} />
            </>}
          </section>
        </Drawer>
      </>}
    </QueryState>
  </div>;
}
