/** 原空间授权的数据和表单仅随 Rental 选装进入宿主。
 * 账号与空间权限仍由原 access 接口一次保存，Core 撤权后停止读取和旧回调。 */
import type { BusinessWorkspace, SaveSystemUserAccessRequest, WorkspaceMember } from "@rental-os/rental-core";
import type { SystemDataScope, SystemRoleRow, SystemUserRow } from "@rental-os/platform-contracts";
import { PublicOperationsAccountPage, type PublicUserBusinessAccess } from "@rental-os/platform-admin/access";
import { isTransientRefreshError, useAdminRuntime, useAdminSession } from "@rental-os/platform-admin/runtime";
import { useCoreSession } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { QueryState } from "@rental-os/platform-admin/shell";
import { Accordion, DataTableText, Empty, Form, FormSection, Select, Switch, Tooltip } from "@rental-os/platform-admin/ui";
import { Building2 } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Space, Tag, Typography } from "antd";
import { useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { OperatorInvitations } from "./OperatorInvitations";

const DATA_SCOPE_OPTIONS: Array<{ value: SystemDataScope; label: string; description: string }> = [
  { value: "all", label: "当前租户全部数据", description: "可查看当前租户内全部组织和空间数据" },
  { value: "organization", label: "所属组织", description: "仅所属组织及其业务范围" },
  { value: "store", label: "当前空间", description: "仅当前经营空间的数据" },
  { value: "own", label: "仅本人", description: "仅本人创建或被分配的数据" }
];

const SCOPE_LABELS: Record<string, string> = {
  operator: "租户级",
  car_shop: "业务组织",
  store: "经营空间",
  station: "履约点"
};

interface WorkspaceAccessRow {
  workspaceId: string;
  enabled: boolean;
  roleId?: string;
  dataScope?: SystemDataScope;
  locationScope: { mode: "all" | "selected"; locationIds: string[] };
  existed: boolean;
}

function sameLocations(left: WorkspaceAccessRow, right: WorkspaceAccessRow) {
  return left.locationScope.mode === right.locationScope.mode
    && JSON.stringify([...left.locationScope.locationIds].sort()) === JSON.stringify([...right.locationScope.locationIds].sort());
}

export function RentalOperationsAccountPage(props: Omit<ComponentProps<typeof PublicOperationsAccountPage>, "business">) {
  const core = useCoreSession(), runtime = useAdminRuntime(), session = useAdminSession();
  const owner = JSON.stringify([runtime.currentSessionEpoch(), session.user?.tenantId, session.user?.id]);
  const lastAllowed = useRef<string | null>(null);
  const allowed = core.canAccess("rental", []);
  const suspended = session.sessionVerified && lastAllowed.current === owner && isTransientRefreshError(core.error);
  useLayoutEffect(() => {
    if (!suspended) lastAllowed.current = allowed ? owner : null;
  }, [allowed, owner, suspended]);
  if (core.isPending || (core.error && !suspended)) return <QueryState loading={core.isPending} error={core.error} onRetry={core.refetch}>{null}</QueryState>;
  // 暂时不可读只保留原身份的内存草稿。旧回调仍随时核对实时目录，永久拒绝会卸载草稿。
  return allowed || suspended ? <RentalAccountContents key={owner} {...props}
    suspension={suspended ? { error: core.error, retry: () => core.refetch({ throwOnError: true }) } : undefined} assertCore={() => {
    if (!core.canAccess("rental", [])) throw new DOMException("原空间授权页面已失效", "AbortError");
  }} /> : <PublicOperationsAccountPage {...props} />;
}

/** 原未选 Core 的旧组合沿既有身份/Guard；已选组合只从上面的实时 Core 门禁进入。 */
export function OriginalRentalOperationsAccountPage(props: Omit<ComponentProps<typeof PublicOperationsAccountPage>, "business">) {
  return <RentalAccountContents {...props} />;
}

function RentalAccountContents({ assertCore, suspension, ...props }: Omit<ComponentProps<typeof PublicOperationsAccountPage>, "business"> & {
  assertCore?: () => void;
  suspension?: { error: unknown; retry(): Promise<unknown> };
}) {
  const runtime = useAdminRuntime(), session = useAdminSession(), { t } = useLocale(), queryClient = useQueryClient();
  const epoch = runtime.currentSessionEpoch(), key = ["rental-account-access", epoch] as const;
  const enabled = !suspension && session.sessionVerified && Boolean(session.user && !session.user.isSaasAdmin);
  const assertCurrent = () => {
    const live = runtime.getSession();
    if (runtime.currentSessionEpoch() !== epoch || !live.sessionVerified || !live.user || live.user.isSaasAdmin) throw new DOMException("原空间授权页面已失效", "AbortError");
    assertCore?.();
  };
  const workspaces = useQuery({ queryKey: [...key, "workspaces"], enabled,
    queryFn: ({ signal }) => { assertCurrent(); return runtime.request<BusinessWorkspace[]>("/platform/workspaces", { signal }); }, meta: { liveRefresh: false } });
  const ids = (workspaces.data ?? []).map(item => item.id).join(",");
  const members = useQuery({ queryKey: [...key, "members", ids], enabled: enabled && Boolean(workspaces.data),
    queryFn: ({ signal }) => Promise.all((workspaces.data ?? []).map(async workspace => {
      assertCurrent();
      return { workspaceId: workspace.id, members: await runtime.request<WorkspaceMember[]>("/platform/workspaces/" + encodeURIComponent(workspace.id) + "/members", { signal }) };
    })), meta: { liveRefresh: false } });
  const locations = useQuery({ queryKey: [...key, "fulfillment-locations", ids], enabled: enabled && Boolean(workspaces.data),
    queryFn: ({ signal }) => Promise.all((workspaces.data ?? []).map(async workspace => {
      assertCurrent();
      return { workspaceId: workspace.id, locations: await runtime.request<Array<{ id: string; name: string; code: string; status: string }>>("/platform/workspaces/" + encodeURIComponent(workspace.id) + "/fulfillment-locations", { signal }) };
    })), meta: { liveRefresh: false } });
  const [accessRows, setAccessRows] = useState<WorkspaceAccessRow[]>([]);
  const [expanded, setExpanded] = useState<string[]>([]);
  const originalAccess = useRef<WorkspaceAccessRow[]>([]);
  const liveAccess = useRef<WorkspaceAccessRow[]>([]);
  const workspaceMap = useMemo(() => new Map((workspaces.data ?? []).map(workspace => [workspace.id, workspace])), [workspaces.data]);
  const memberRows = useMemo(() => (members.data ?? []).flatMap(group => group.members), [members.data]);
  const locationsByWorkspace = useMemo(() => new Map((locations.data ?? []).map(group => [group.workspaceId, group.locations])), [locations.data]);
  const baseline = useRef<string | undefined>(undefined);
  const currentData = () => JSON.stringify([queryClient.getQueryData([...key, "workspaces"]), queryClient.getQueryData([...key, "members", ids]), queryClient.getQueryData([...key, "fulfillment-locations", ids])]);
  const error = workspaces.error ?? members.error ?? locations.error;
  const ready = enabled && Boolean(workspaces.data && members.data && locations.data && !error);
  function updateAccess(workspaceId: string, patch: Partial<WorkspaceAccessRow>) {
    assertCurrent();
    if (liveAccess.current !== accessRows) return;
    const next = accessRows.map(row => row.workspaceId === workspaceId ? { ...row, ...patch } : row);
    liveAccess.current = next;
    setAccessRows(next);
  }
  // 复合接口按空间逐项更新。核对与写入使用同一差异集，停用时保留原角色和范围。
  const changedAccess = accessRows.flatMap((draft, index) => {
    const original = originalAccess.current[index];
    if (!original || original === draft || workspaceMap.get(draft.workspaceId)?.status !== "active") return [];
    if (!draft.enabled) return original.enabled ? [{ original, row: { ...original, enabled: false } }] : [];
    if (original.enabled && draft.roleId === original.roleId && draft.dataScope === original.dataScope && sameLocations(draft, original)) return [];
    return [{ original, row: draft }];
  });
  const invalidLocation = (row: WorkspaceAccessRow) => row.enabled && row.locationScope.mode === "selected" && !row.locationScope.locationIds.length;
  const business: PublicUserBusinessAccess = {
    loading: workspaces.isLoading || members.isLoading || locations.isLoading,
    error: error ?? suspension?.error, suspended: Boolean(suspension), ready, assertCurrent,
    openEditor(user, defaultRoleId, roles) {
      assertCurrent();
      const roleMap = new Map(roles.map(role => [role.id, role]));
      baseline.current = currentData();
      const currentWorkspaces = queryClient.getQueryData<BusinessWorkspace[]>([...key, "workspaces"]) ?? [];
      const currentMembers = (queryClient.getQueryData<Array<{ workspaceId: string; members: WorkspaceMember[] }>>([...key, "members", ids]) ?? []).flatMap(group => group.members);
      const initial = currentWorkspaces.map<WorkspaceAccessRow>(workspace => {
        const member = currentMembers.find(item => item.workspaceId === workspace.id && item.userId === user?.id);
        // 历史成员的空角色 / 数据范围表示动态继承。只有新增授权才采用初始推荐值。
        const roleId = member ? member.roleId : user?.roleIds[0] ?? defaultRoleId;
        return { workspaceId: workspace.id, enabled: member?.isActive ?? false, roleId,
          dataScope: member ? member.dataScope : roleMap.get(roleId ?? "")?.dataScope ?? "store",
          locationScope: member?.locationScope ?? { mode: "all", locationIds: [] }, existed: Boolean(member) };
      });
      originalAccess.current = initial;
      liveAccess.current = initial;
      setExpanded(initial.length ? [initial[0].workspaceId] : []);
      setAccessRows(initial);
    },
    validateDraft() {
      const invalid = changedAccess.find(({ row }) => invalidLocation(row) || (!row.existed && !row.roleId));
      if (!invalid) return true;
      setExpanded([invalid.row.workspaceId]);
      return false;
    },
    reviewDraft(roles) {
      const changes = changedAccess.map(({ row, original }) => {
        const workspace = workspaceMap.get(row.workspaceId);
        const locations = locationsByWorkspace.get(row.workspaceId) ?? [];
        const originalValues: string[] = [], nextValues: string[] = [];
        const compare = (key: string, previous: string, next: string) => {
          originalValues.push(`${t(key)} · ${previous}`);
          nextValues.push(`${t(key)} · ${next}`);
        };
        const granted = row.enabled && !original.enabled;
        if (original.enabled !== row.enabled) compare("允许访问", t(original.enabled ? "是" : "否"), t(row.enabled ? "是" : "否"));
        if (granted || original.roleId !== row.roleId) {
          const label = (id?: string) => roles.find(role => role.id === id)?.name ?? id ?? t("沿用租户基础角色");
          compare("空间角色（操作权限）", original.existed ? label(original.roleId) : "—", label(row.roleId));
        }
        if (granted || original.dataScope !== row.dataScope) {
          const label = (value?: SystemDataScope) => t(value === "all" ? "当前空间全部数据"
            : DATA_SCOPE_OPTIONS.find(option => option.value === value)?.label ?? value ?? "沿用角色默认范围");
          compare("数据范围", original.existed ? label(original.dataScope) : "—", label(row.dataScope));
        }
        if (granted || !sameLocations(original, row)) {
          const label = (entry: WorkspaceAccessRow) => entry.locationScope.mode === "all" ? t("全部履约地点")
            : entry.locationScope.locationIds.map(id => locations.find(location => location.id === id)?.name ?? id).join("、") || t("尚未选择地点");
          compare("员工履约地点范围", original.existed ? label(original) : "—", label(row));
        }
        return { id: row.workspaceId, name: workspace?.name ?? row.workspaceId,
          before: originalValues.join("\n"), after: nextValues.join("\n") };
      });
      return { changes, isCurrent: () => liveAccess.current === accessRows,
        directoryCurrent: () => baseline.current === currentData() };
    },
    async saveUser(values, signal) {
      assertCurrent();
      if (!ready || baseline.current !== currentData() || liveAccess.current !== accessRows) throw new Error(t("请先读取并核对当前资料。"));
      const payload: SaveSystemUserAccessRequest = { ...values, workspaceAccesses: changedAccess.map(({ row, original }) => ({
        workspaceId: row.workspaceId, roleId: row.roleId, dataScope: row.dataScope, isActive: row.enabled,
        locationScope: row.existed && sameLocations(original, row) ? undefined : row.locationScope
      })) };
      const result = await runtime.request<SystemUserRow>(payload.id ? "/platform/users/" + encodeURIComponent(payload.id) + "/access" : "/platform/users/access",
        { method: payload.id ? "put" : "post", data: payload, signal, retryAuthentication: false });
      assertCurrent(); return result;
    },
    refresh: suspension?.retry ?? (() => queryClient.invalidateQueries({ queryKey: key }, { throwOnError: true })),
    renderAccess(record) {
      const accessible = memberRows.filter(member => member.userId === record.id && member.isActive);
      const names = accessible.map(member => workspaceMap.get(member.workspaceId)?.name ?? member.workspaceId);
      return names.length ? <Space size={6} style={{ maxWidth: "100%" }}><Building2 size={15} style={{ flexShrink: 0 }} aria-hidden="true" /><span style={{ overflowWrap: "anywhere" }}>{names[0]}</span>
        {names.length > 1 && <Tooltip title={names.join("、")}><Tag tabIndex={0} aria-label={names.join("、")} style={{ marginInlineEnd: 0, whiteSpace: "nowrap", flexShrink: 0 }}>+{names.length - 1}</Tag></Tooltip>}</Space>
        : <Typography.Text type="secondary">{t("未授权")}</Typography.Text>;
    },
    editorSection({ editing, currentUserId, activeRoles, roles, classNames }) {
      const roleMap = new Map(roles.map(role => [role.id, role]));
      return { key: "access", label: t("经营空间授权"), content: <FormSection title={t("经营空间授权")}
            description={t("新增空间授权时请选择角色。原有授权可沿用租户基础角色和角色默认范围。关闭后该账号将无法进入此空间。")}>
            {editing?.id === currentUserId && <p className={classNames.permissionSummary}>{t("当前登录账号的空间授权不可在此修改。")}</p>}
            <Accordion value={expanded} onValueChange={setExpanded} items={accessRows.map((row, index) => {
              const workspace = workspaceMap.get(row.workspaceId);
              const locked = editing?.id === currentUserId || workspace?.status !== "active";
              const disabled = !row.enabled || locked;
              const locations = (locationsByWorkspace.get(row.workspaceId) ?? []).filter(location => location.status === "enabled");
              return {
                key: row.workspaceId,
                title: <DataTableText primary={workspace?.name ?? row.workspaceId} secondary={workspace?.code} />,
                extra: <Space size={8}><span className={classNames.permissionSummary}>{t("允许访问")}</span><Switch aria-label={`${workspace?.name ?? row.workspaceId} · ${t("允许访问")}`} checked={row.enabled} disabled={locked} onChange={enabled => updateAccess(row.workspaceId, { enabled })} /></Space>,
                content: <div className={classNames.workspaceFields}>
                  <Form.Item label={t("空间角色（操作权限）")} htmlFor={`workspace-role-${row.workspaceId}`}
                    help={!disabled && !row.existed && !row.roleId ? t("请选择空间角色") : undefined}>
                    <Select id={`workspace-role-${row.workspaceId}`} disabled={disabled} value={row.roleId}
                      allowClear={row.existed && !originalAccess.current[index]?.roleId}
                      placeholder={t(row.existed ? "沿用租户基础角色" : "请选择空间角色")}
                      options={activeRoles.map(role => ({ value: role.id, label: `${role.name} · ${t(SCOPE_LABELS[role.scope] ?? role.scope)}` }))}
                      onChange={roleId => updateAccess(row.workspaceId, { roleId, dataScope: roleId && row.dataScope ? roleMap.get(roleId)?.dataScope : row.dataScope })} />
                  </Form.Item>
                  <Form.Item label={t("数据范围")} htmlFor={`workspace-scope-${row.workspaceId}`}>
                    <Select id={`workspace-scope-${row.workspaceId}`} disabled={disabled} value={row.dataScope}
                      allowClear={row.existed && !originalAccess.current[index]?.dataScope} placeholder={t("沿用角色默认范围")}
                      options={DATA_SCOPE_OPTIONS.map(({ value, label }) => ({ value, label: t(value === "all" ? "当前空间全部数据" : label) }))}
                      onChange={dataScope => updateAccess(row.workspaceId, { dataScope })} />
                  </Form.Item>
                  <Form.Item label={t("员工履约地点范围")} htmlFor={`workspace-locations-${row.workspaceId}`}>
                    <Select id={`workspace-locations-${row.workspaceId}`} disabled={disabled} value={row.locationScope.mode}
                      options={[{ value: "all", label: t("全部履约地点") }, { value: "selected", label: t("仅指定地点") }]}
                      onChange={(mode: "all" | "selected") => updateAccess(row.workspaceId, { locationScope: { mode, locationIds: mode === "all" ? [] : row.locationScope.locationIds } })} />
                  </Form.Item>
                  {row.locationScope.mode === "selected" && <Form.Item label={t("选择至少一个地点")} htmlFor={`workspace-location-ids-${row.workspaceId}`}
                    validateStatus={!disabled && invalidLocation(row) ? "error" : undefined}
                    help={!disabled && invalidLocation(row) ? t("选择至少一个地点") : undefined}>
                    <Select id={`workspace-location-ids-${row.workspaceId}`} mode="multiple" disabled={disabled} value={row.locationScope.locationIds}
                      options={locations.map(location => ({ value: location.id, label: `${location.name} · ${location.code}` }))}
                      onChange={locationIds => updateAccess(row.workspaceId, { locationScope: { mode: "selected", locationIds } })} />
                  </Form.Item>}
                </div>,
              };
            })} />
            {!accessRows.length && <Empty description={t("暂无经营空间")} />}
          </FormSection> };
    },
    invitations: input => <OperatorInvitations {...input} workspaces={workspaces.data ?? []} />,
  };
  return <PublicOperationsAccountPage {...props} business={business} />;
}
