/** 原运营账号列表和编辑侧窗的公共呈现。空间权限由所选 Core 的真实适配供给，
 * 公共账号、状态及密码仍使用原服务端接口；按钮与回车共享一次保存。 */
import type { SaveSystemUserRequest, SystemRoleRow, SystemUserRow } from "@rental-os/platform-contracts";
import { RoleScope } from "@rental-os/platform-contracts";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Col, Row, Typography } from "antd";
import { KeyRound, LockKeyhole, Mail, Pencil, UserCog } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useLocale } from "../../app/locale";
import { formSnapshotFingerprint } from "../../forms";
import { ADMIN_DEFAULT_USER_AVATAR } from "../../app/userAvatar";
import { QueryState } from "../../components/QueryState";
import { UnsavedChangesGuard } from "../../components/UnsavedChangesGuard";
import { SettingsWorkspace, type SettingsSection } from "../../components/settings/SettingsWorkspace";
import { ActionButton, Alert, App, Button, CardFacts, ConfirmAction, CopyButton, DataTableRowActions, DataTableStatus, DataTableText, Drawer, Form, FormSection,
  Input, ListFilters, ListSection, Modal, RecordFacts, Result, SaveButton, Select, Switch, Table, useListFilter } from "../../components/ui";
import { PlusOutlined } from "../../components/ui/icons";
import { useAdminRuntime, useAdminSession } from "../../runtime";
import { ManagementPageHeading, type ManagementHeading } from "./management-adapter";
import { usePublicManagementApi } from "./management-client";
import { useManagementLifetime } from "./management-lifetime";
import { isFixedRole, rolePermissionCodes } from "./permission-matrix-model";
import accessStyles from "./TenantAccess.module.css";
import { PublicMemberInvitations } from "./PublicMemberInvitations";

type AccountForm = Omit<SaveSystemUserRequest, "roleIds"> & { roleId?: string };
// 单选器只显示原首个角色。只改资料或空间授权时，保留历史账号的完整角色关系。
function accountRoleIds(values: AccountForm, original?: SystemUserRow) {
  if (original && !original.isPlatformAdmin && !values.isPlatformAdmin && original.roleIds[0] === values.roleId)
    return [...original.roleIds];
  return values.roleId ? [values.roleId] : [];
}
type EditorPreparation = { user?: SystemUserRow; error?: unknown };
type AccessDraft = {
  changes: { id: string; name: string; before: string; after: string }[];
  isCurrent(): boolean;
  directoryCurrent(): boolean;
};
type AccountReview = {
  user: SystemUserRow;
  isActive: boolean;
  draft?: AccountForm;
  profileVersion?: string;
  directoryVersion?: string;
  access?: AccessDraft;
};
type Readback = { id: string; tenantId: string; reason: "changed" | "rejected" | "unknown"; checked?: boolean };
const scopeLabels = { all: "当前租户全部数据", organization: "所属组织", store: "当前空间", own: "仅本人" };
class AccountChanged extends Error {}
class DraftChanged extends Error {}
function responseStatus(error: unknown) {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}
function accessDenied(error: unknown) {
  const status = responseStatus(error);
  return status === 401 || status === 403;
}
function listPhone(phone?: string) {
  if (!phone) return "—";
  const regular = /^(\+?86[- ]?)?(1\d{2})\d{4}(\d{4})$/.exec(phone.trim());
  if (regular) return `${regular[1] ?? ""}${regular[2]}****${regular[3]}`;
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 7 ? `****${digits.slice(-4)}` : "****";
}
export interface PublicUserBusinessAccess {
  loading: boolean;
  error: unknown;
  suspended?: boolean;
  ready: boolean;
  assertCurrent(): void;
  openEditor(user: SystemUserRow | undefined, defaultRoleId: string | undefined, roles: SystemRoleRow[]): void;
  reviewDraft?(roles: SystemRoleRow[]): AccessDraft;
  validateDraft?(): boolean;
  saveUser(values: SaveSystemUserRequest, signal: AbortSignal): Promise<SystemUserRow>;
  refresh(): Promise<unknown>;
  renderAccess(user: SystemUserRow): ReactNode;
  editorSection(context: { editing?: SystemUserRow; currentUserId?: string; activeRoles: SystemRoleRow[]; roles: SystemRoleRow[]; classNames: { permissionSummary: string; workspaceFields: string } }): SettingsSection;
  invitations(props: { open: boolean; onClose(): void; roles: SystemRoleRow[] }): ReactNode;
}

const accountSearch = {
  fields: (row: SystemUserRow) => [row.account, row.displayName, row.phone, row.organizationName],
  status: (row: SystemUserRow) => row.isActive ? "active" : "disabled"
};

type AccountPageProps = {
  Heading?: ManagementHeading; business?: PublicUserBusinessAccess; routeEdit?: boolean; routeAction?: boolean;
};

export function PublicOperationsAccountPage(props: AccountPageProps) {
  const runtime = useAdminRuntime(), { user } = useAdminSession();
  return <AccountDirectory key={JSON.stringify([runtime.currentSessionEpoch(), user?.tenantId, user?.id])} {...props} />;
}

function AccountDirectory({ Heading = ManagementPageHeading, business, routeEdit = false, routeAction = false }: AccountPageProps) {
  const { message, modal } = App.useApp(), { t } = useLocale();
  const queryClient = useQueryClient(), api = usePublicManagementApi();
  const life = useManagementLifetime("tenant", "system:user:manage");
  const { user: currentUser } = useAdminSession(), currentUserId = currentUser?.id;
  const key = ["public-management", life.epoch] as const;
  const [drawerOpen, setDrawerOpen] = useState(false), [invitationOpen, setInvitationOpen] = useState(false);
  const [preparing, setPreparing] = useState<EditorPreparation>();
  const preparation = useRef<EditorPreparation | undefined>(undefined);
  // The account projection already carries both display labels. Only the
  // editor and an installed host adapter need the underlying directories.
  const readEditorOptions = Boolean(business || routeEdit || drawerOpen);
  const organizationOptions = queryOptions({ queryKey: [...key, "organizations"], queryFn: ({ signal }) => api.organizations(signal), meta: { liveRefresh: false } });
  const roleOptions = queryOptions({ queryKey: [...key, "roles"], queryFn: ({ signal }) => api.roles(signal), meta: { liveRefresh: false } });
  const organizations = useQuery({ ...organizationOptions, enabled: readEditorOptions });
  const roles = useQuery({ ...roleOptions, enabled: readEditorOptions });
  const users = useQuery({ queryKey: [...key, "users"], queryFn: ({ signal }) => api.users(signal), meta: { liveRefresh: false } });
  const accountFilter = useListFilter(users.data, accountSearch);
  const accountFormId = useId();
  const [form] = Form.useForm<AccountForm>();
  const [editing, setEditing] = useState<SystemUserRow>();
  const [pendingValues, setPendingValues] = useState<Partial<AccountForm> | null>(null);
  const [failed, setFailed] = useState(false);
  const [profileDirty, setProfileDirty] = useState(false);
  const [editorSection, setEditorSection] = useState("profile");
  const [discardOpen, setDiscardOpen] = useState(false);
  const [returnToList, setReturnToList] = useState(false);
  const [review, setReview] = useState<AccountReview>();
  const [readback, setReadback] = useState<Readback>();
  const [reading, setReading] = useState(false);
  const [search, setSearch] = useSearchParams();
  const memberId = routeEdit || routeAction ? null : search.get("memberId");
  const needsRead = useRef(false);
  const pending = useRef<Promise<SystemUserRow> | null>(null);
  const baseline = useRef<string | undefined>(undefined);
  const draftBaseline = useRef("");
  const routeOpened = useRef<string | undefined>(undefined), navigate = useNavigate(), { id } = useParams();
  const activeRoles = useMemo(() => (roles.data ?? []).filter(role => role.isActive), [roles.data]);
  const editorError = organizations.error ?? users.error ?? roles.error ?? business?.error;
  const denied = [organizations.error, users.error, roles.error, business?.error, preparing?.error].some(accessDenied);
  const ready = Boolean(organizations.data && users.data && roles.data && !editorError && (!business || business.ready));
  const listLoading = users.isLoading || Boolean(business && (organizations.isLoading || roles.isLoading || business.loading));
  const listError = business ? editorError : users.error;
  const listReady = business ? ready : Boolean(users.data && !listError);
  const accessDraft = drawerOpen ? business?.reviewDraft?.(roles.data ?? []) : undefined;
  const dirty = profileDirty || Boolean(accessDraft?.changes.length);
  const profileVersion = () => formSnapshotFingerprint(form.getFieldsValue(true));
  const directoryVersion = () => formSnapshotFingerprint([roles.data, organizations.data]);
  function matchesReview(request: AccountReview) {
    return request.user.id === editing?.id && request.profileVersion === profileVersion()
      && (!request.access || request.access.isCurrent());
  }
  const member = listReady && memberId ? users.data?.find(row => row.id === memberId && row.tenantId === currentUser?.tenantId) : undefined;
  const readbackAccount = listReady && readback ? users.data?.find(row => row.id === readback.id && row.tenantId === readback.tenantId) : undefined;
  const current = () => { const signal = life.current(); business?.assertCurrent(); return signal; };
  function showMember(target?: SystemUserRow) {
    current();
    const next = new URLSearchParams(search);
    if (target) next.set("memberId", target.id); else next.delete("memberId");
    setSearch(next, { replace: true });
  }
  const memberFacts = (row: SystemUserRow) => <RecordFacts layout="rows" items={[
    { key: "name", label: "姓名", value: row.displayName },
    { key: "account", label: "登录账号", value: row.account },
    { key: "status", label: "账号状态", value: <DataTableStatus variant="soft" tone={row.isActive ? "success" : "neutral"}>{t(row.isActive ? "已启用" : "已停用")}</DataTableStatus> },
    { key: "phone", label: "手机", value: listPhone(row.phone) },
    { key: "organization", label: "归属组织", value: row.organizationName ?? t("未分配") },
    { key: "roles", label: "租户基础角色", value: row.roleNames.join("、") || t("未分配") },
    { key: "admin", label: "租户管理员", value: t(row.isPlatformAdmin ? "是" : "否") },
    { key: "scope", label: "数据范围", value: t(scopeLabels[row.dataScope] ?? row.dataScope) },
    ...(business ? [{ key: "access", label: "可访问空间", value: business.renderAccess(row) }] : [])
  ]} />;
  const retryEditorDirectories = () => Promise.all([
    readEditorOptions && roles.isError ? roles.refetch({ throwOnError: true }) : undefined,
    readEditorOptions && organizations.isError ? organizations.refetch({ throwOnError: true }) : undefined,
  ]);
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: [...key, "users"] }, { throwOnError: true }),
      queryClient.invalidateQueries({ queryKey: ["public-core-access-directory", life.epoch] }, { throwOnError: true }),
      retryEditorDirectories(),
      business?.refresh(),
    ]);
  };
  const refreshAfter = async () => {
    try { await refresh(); } catch { if (life.isCurrent()) message.warning(t("变更已记录，请返回目录重新读取当前状态。")); }
  };
  // 当前账号接口只提供目录读取。再次读取用于核对目标与当前状态，不能证明某一次请求已经提交。
  async function checkOriginal(target: SystemUserRow, checkRoles: boolean) {
    current();
    if (target.tenantId !== currentUser?.tenantId || target.id === currentUserId && !checkRoles) throw new AccountChanged();
    const [directory, latestRoles, latestOrganizations] = await Promise.all([
      users.refetch({ throwOnError: true }),
      checkRoles ? roles.refetch({ throwOnError: true }) : undefined,
      checkRoles ? organizations.refetch({ throwOnError: true }) : undefined,
      checkRoles ? business?.refresh() : undefined,
    ]).catch(error => {
      if (accessDenied(error)) throw error;
      throw new AccountChanged();
    });
    current();
    const live = directory.data?.find(row => row.id === target.id && row.tenantId === target.tenantId);
    if (!live || formSnapshotFingerprint(live) !== formSnapshotFingerprint(target)
      || latestRoles && formSnapshotFingerprint(latestRoles.data) !== formSnapshotFingerprint(roles.data)
      || latestOrganizations && formSnapshotFingerprint(latestOrganizations.data) !== formSnapshotFingerprint(organizations.data)) throw new AccountChanged();
  }
  function requestReadback(target: SystemUserRow, error: unknown) {
    if (!life.isCurrent()) return;
    const status = responseStatus(error);
    const rejected = status && [400, 401, 403, 404, 422].includes(status);
    setReadback({ id: target.id, tenantId: target.tenantId, reason: error instanceof AccountChanged ? "changed" : rejected ? "rejected" : "unknown" });
    setReview(undefined);
    needsRead.current = true;
  }
  async function readCurrentAccount() {
    if (!readback || reading) return;
    current(); setReading(true);
    try {
      await Promise.all([
        users.refetch({ throwOnError: true }), business?.refresh(),
        retryEditorDirectories(),
      ]);
      current();
      setReadback(previous => previous === readback ? { ...previous, checked: true } : previous);
    } catch (error) {
      if (life.isCurrent()) message.error(t("当前授权读取失败，请重新核对。"));
      throw error;
    } finally {
      if (life.isCurrent()) setReading(false);
    }
  }
  const save = useMutation({
    mutationFn: async (values: SaveSystemUserRequest) => {
      const signal = current();
      const original = editing && queryClient.getQueryData<SystemUserRow[]>([...key, "users"])?.find(row => row.id === editing.id);
      if (!ready || failed || editing && (!original || formSnapshotFingerprint(original) !== baseline.current))
        throw new AccountChanged(t("请先读取并核对当前资料。"));
      if (editing && editing.id === currentUserId && !values.isActive) throw new AccountChanged();
      if (editing) {
        if (!review?.draft || !matchesReview(review)) throw new DraftChanged();
        if (review.directoryVersion !== directoryVersion()) throw new AccountChanged();
        await checkOriginal(editing, true);
        // 目录回读期间表单与业务适配器均可能更新。只允许用户刚核过的同一版草稿通过。
        if (!matchesReview(review)) throw new DraftChanged();
        if (review.access && !review.access.directoryCurrent()) throw new AccountChanged();
      }
      const payload = { ...values, id: editing?.id };
      const result = await (business ? business.saveUser(payload, signal) : api.saveUser(payload, signal));
      current();
      if (editing && (result.id !== editing.id || result.tenantId !== editing.tenantId || result.isActive !== payload.isActive))
        throw new Error(t("请先读取并核对当前资料。"));
      return result;
    },
    onSuccess: async saved => {
      current();
      setReview(undefined);
      setReadback(previous => previous?.id === saved.id ? undefined : previous);
      setProfileDirty(false);
      setDrawerOpen(false);
      if (saved.temporaryPassword) {
        modal.success({ title: t("运营账号已创建"), content: <><Typography.Paragraph>{t("请将以下临时密码安全交给账号持有人，首次登录必须修改。")}</Typography.Paragraph><Typography.Text code>{saved.temporaryPassword}</Typography.Text><CopyButton value={saved.temporaryPassword} /></> });
      } else message.success(t(business ? "运营账号与空间权限已保存" : "运营账号已保存"));
      await refreshAfter();
      if (routeEdit && life.isCurrent()) setReturnToList(true);
    },
    onError: failure => {
      if (!life.isCurrent() || failure instanceof DOMException && failure.name === "AbortError") return;
      if (failure instanceof DraftChanged) {
        setReview(undefined);
        message.warning(t("授权草稿已变化，请重新核对后保存。"));
        return;
      }
      const status = responseStatus(failure);
      if (status === 400 || status === 422) {
        setReview(undefined);
        message.error(t(business ? "保存失败，请检查基础角色、空间角色和账号唯一性" : "保存失败，请检查基础角色和账号唯一性"));
        return;
      }
      needsRead.current = true; setFailed(true);
      if (editing) requestReadback(editing, failure);
      else message.error(t(business ? "保存失败，请检查基础角色、空间角色和账号唯一性" : "保存失败，请检查基础角色和账号唯一性"));
    },
  });
  function validAccess() {
    if (business?.validateDraft?.() !== false) return true;
    setEditorSection("access");
    setReview(undefined);
    message.warning(t("请检查空间角色和履约地点。"));
    return false;
  }
  function submit(values: AccountForm) {
    if (pending.current) return pending.current;
    if (!validAccess()) return Promise.reject(new DraftChanged());
    const { roleId: _selectedRole, ...rest } = values;
    const operation = save.mutateAsync({ ...rest, roleIds: accountRoleIds(values, editing) }).finally(() => {
      if (pending.current === operation) pending.current = null;
    });
    pending.current = operation; return operation;
  }
  const toggleStatus = useMutation({
    mutationFn: async ({ user, isActive }: AccountReview) => {
      await checkOriginal(user, false);
      const result = await api.setUserStatus(user.id, isActive, current());
      current();
      if (result.tenantId !== user.tenantId || result.id !== user.id || result.isActive !== isActive)
        throw new Error(t("请先读取并核对当前资料。"));
      return result;
    },
    onSuccess: async saved => {
      current(); setReview(undefined);
      setReadback(previous => previous?.id === saved.id ? undefined : previous);
      message.success(t("账号状态已更新")); await refreshAfter();
    },
    onError: (error, request) => requestReadback(request.user, error),
  });
  function prepareSave(values: AccountForm) {
    if (pending.current || review || failed || !ready || !drawerOpen) return;
    current();
    if (editing && !validAccess()) return;
    if (editing) setReview({ user: editing, isActive: values.isActive, draft: { ...values },
      profileVersion: profileVersion(), directoryVersion: directoryVersion(), access: accessDraft });
    else void submit(values).catch(() => undefined);
  }
  function confirmChange(request: AccountReview) {
    if (pending.current) return pending.current;
    current();
    if (!listReady || request !== review) return Promise.reject(new AccountChanged());
    if (request.draft) {
      if (!matchesReview(request)) {
        setReview(undefined);
        message.warning(t("授权草稿已变化，请重新核对后保存。"));
        return Promise.reject(new DraftChanged());
      }
      return submit(request.draft);
    }
    const operation = toggleStatus.mutateAsync(request).finally(() => {
      if (pending.current === operation) pending.current = null;
    });
    pending.current = operation;
    return operation;
  }
  const resetPassword = useMutation({
    mutationFn: (userId: string) => api.resetUserPassword(userId, current()),
    onSuccess: result => { current(); modal.success({ title: t("密码已重置"), content: <><Typography.Paragraph>{t(result.message)}</Typography.Paragraph><Typography.Text code>{result.temporaryPassword}</Typography.Text><CopyButton value={result.temporaryPassword} /></> }); },
    onError: () => { if (life.isCurrent()) message.error(t("密码重置失败")); },
  });
  async function openEditor(user?: SystemUserRow) {
    if (!listReady || pending.current || preparation.current || !life.isCurrent()) return;
    const attempt: EditorPreparation = { user };
    const stillOpening = () => preparation.current === attempt && life.isCurrent();
    preparation.current = attempt;
    setPreparing(attempt);
    try {
      current();
      const selectedRoles = business ? roles.data ?? [] : (await Promise.all([
        queryClient.fetchQuery(organizationOptions), queryClient.fetchQuery(roleOptions),
      ]))[1];
      if (!stillOpening()) return;
      current();
      const requireFreshRead = needsRead.current;
      if (requireFreshRead) {
        await users.refetch({ throwOnError: true });
        if (!stillOpening()) return;
        await business?.refresh();
        if (!stillOpening()) return;
        current();
      }
      if (user) {
        const requestedId = user.id;
        user = queryClient.getQueryData<SystemUserRow[]>([...key, "users"])?.find(row => row.id === requestedId);
        if (!user) throw new Error(t("请先读取并核对当前资料。"));
      }
      if (requireFreshRead) needsRead.current = false;
      const availableRoles = selectedRoles.filter(role => role.isActive);
      const defaultRoleId = availableRoles.find(role => role.scope === RoleScope.Store && !role.fixedAllPermissions)?.id
        ?? availableRoles.find(role => !role.fixedAllPermissions)?.id ?? availableRoles[0]?.id;
      business?.openEditor(user, defaultRoleId, selectedRoles);
      setEditorSection("profile");
      setEditing(user); setFailed(false); baseline.current = user && formSnapshotFingerprint(user);
      setPendingValues(user ? { id: user.id, account: user.account, displayName: user.displayName, phone: user.phone,
        organizationId: user.organizationId, roleId: user.roleIds[0], isPlatformAdmin: user.isPlatformAdmin, isActive: user.isActive }
        : { account: "", displayName: "", roleId: defaultRoleId, isPlatformAdmin: false, isActive: true });
      setProfileDirty(false);
      setDrawerOpen(true); setPreparing(undefined);
    } catch (error) {
      if (stillOpening()) setPreparing({ ...attempt, error: error || new Error(t("请先读取并核对当前资料。")) });
    } finally {
      if (preparation.current === attempt) preparation.current = undefined;
    }
  }
  useEffect(() => {
    if (!drawerOpen) {
      setPendingValues(null);
      return;
    }
    if (!pendingValues) return;
    form.resetFields();
    form.setFieldsValue(pendingValues);
    draftBaseline.current = formSnapshotFingerprint(form.getFieldsValue(true));
    setPendingValues(null);
  }, [drawerOpen, pendingValues, form]);
  // 先让当前草稿保护器释锁，再从深链接返回列表，避免确认放弃后再被路由拦截。
  useEffect(() => {
    if (returnToList && !drawerOpen && !preparing && !save.isPending) {
      setReturnToList(false);
      navigate("/tenant/accounts");
    }
  }, [returnToList, drawerOpen, preparing, save.isPending, navigate]);
  function finishEditing() {
    if (pending.current) return;
    preparation.current = undefined;
    setPreparing(undefined);
    setProfileDirty(false);
    setDiscardOpen(false);
    setDrawerOpen(false);
    if (routeEdit) setReturnToList(true);
  }
  function closeEditor() {
    if (pending.current || review) return;
    if (drawerOpen && dirty) setDiscardOpen(true);
    else finishEditing();
  }
  function confirmReset(user: SystemUserRow) {
    current();
    modal.confirm({ title: t("重置") + " " + user.account + " " + t("的密码？"), content: t("重置后原登录会话失效，并生成一次性临时密码。"),
      onOk: () => resetPassword.mutateAsync(user.id) });
  }
  function describeChanges({ user, draft, isActive }: AccountReview) {
    const changes: { label: string; before: string; after: string }[] = [];
    const add = (label: string, before: string, after: string) => changes.push({ label, before, after });
    if (user.isActive !== isActive) add("账号状态", t(user.isActive ? "已启用" : "已停用"), t(isActive ? "已启用" : "已停用"));
    if (!draft) return changes;
    if (draft.displayName.trim() !== user.displayName) add("姓名", user.displayName, draft.displayName.trim());
    if (draft.phone !== undefined && draft.phone !== user.phone) add("手机", listPhone(user.phone), listPhone(draft.phone));
    if (draft.organizationId && draft.organizationId !== user.organizationId) {
      const organization = organizations.data?.find(row => row.id === draft.organizationId);
      add("归属组织", user.organizationName || t("未分配"), organization?.name ?? draft.organizationId);
    }
    if (Boolean(draft.isPlatformAdmin) !== user.isPlatformAdmin)
      add("租户管理员", t(user.isPlatformAdmin ? "是" : "否"), t(draft.isPlatformAdmin ? "是" : "否"));
    // 服务端按管理员标志选择固定角色，普通账号沿提交时的完整角色清单核对。
    const nextRoles = draft.isPlatformAdmin ? [activeRoles.find(item => item.code === "TENANT_ADMIN")]
      : accountRoleIds(draft, user).map(id => activeRoles.find(item => item.id === id && item.code !== "TENANT_ADMIN"));
    if (user.roleIds.length !== nextRoles.length || nextRoles.some((role, index) => role?.id !== user.roleIds[index])) {
      add("租户基础角色", user.roleNames.join("、") || t("未分配"), nextRoles.map(role => role?.name ?? t("待核对")).join("、") || t("未分配"));
      // 仅对照两份原角色定义。多角色和固定全权角色不从成员投影倒推具体权限。
      const role = nextRoles.length === 1 && nextRoles[0];
      const original = user.roleIds.length === 1 && activeRoles.find(item => item.id === user.roleIds[0]);
      if (original && role) {
        if (role.dataScope !== original.dataScope)
          add("默认数据范围", t(scopeLabels[original.dataScope]), t(scopeLabels[role.dataScope]));
        if (!isFixedRole(original) && !isFixedRole(role)) {
          const before = new Set(rolePermissionCodes(original)), after = new Set(rolePermissionCodes(role));
          const removed = [...before].filter(code => !after.has(code));
          const added = [...after].filter(code => !before.has(code));
          if (removed.length || added.length) add("角色权限差异",
            removed.length ? `${t("移除")} ${removed.join("、")}` : "—", added.length ? `${t("新增")} ${added.join("、")}` : "—");
        }
      }
    }
    return changes;
  }
  const changes = review ? describeChanges(review) : [];
  const disabling = review?.user.isActive && !review.isActive;
  const submitting = save.isPending || toggleStatus.isPending;
  const readbackPanel = readback && <section className={accessStyles.readback} aria-label={t("核对当前授权")}>
    {readbackAccount && !readback.checked && <DataTableText primary={readbackAccount.displayName} secondary={readbackAccount.account} />}
    <Alert type={readback.checked ? "info" : "warning"} showIcon title={t(readback.checked ? "当前授权" : readback.reason === "changed"
      ? "提交前未能核实原资料，请重新核对。" : readback.reason === "rejected" ? "操作未获受理，请核对当前授权。" : "未能确认提交结果，请核对当前授权。")}
      description={readback.checked ? t("此处显示重新读取的账号资料，原操作结果以服务端记录为准。") : t("核对只读取该账号的当前状态和授权。")}
      action={<ActionButton variant="secondary" label={t("核对当前授权")} onAction={readCurrentAccount} pending={reading} />} />
    {readback.checked && (readbackAccount ? memberFacts(readbackAccount) : <p>{t("当前目录中无法查看此成员。")}</p>)}
    {readback.checked && readbackAccount && drawerOpen && failed && <ConfirmAction label={t("按最新资料重新编辑")}
      prompt={t("放弃未保存的授权修改？")} onConfirm={async () => { await openEditor(readbackAccount); }} />}
    {readback.checked && !drawerOpen && <Button onClick={() => setReadback(undefined)}>{t("关闭")}</Button>}
  </section>;
  useEffect(() => {
    if ((!routeEdit && !routeAction) || !listReady) return;
    const target = id ?? "new";
    if (routeOpened.current === target) return;
    const row = id ? users.data?.find(item => item.id === id) : undefined;
    if (id && !row) return;
    routeOpened.current = target;
    if (routeAction && row) confirmReset(row); else openEditor(row);
  }, [routeEdit, routeAction, id, listReady, users.data]);
  // 目录复读可能在确认框打开后被拒绝。立即撤下整个编辑器，恢复授权后须重新打开该成员。
  useEffect(() => {
    if (!denied) return;
    preparation.current = undefined;
    needsRead.current = true;
    setDrawerOpen(false);
    setDiscardOpen(false);
    setInvitationOpen(false);
    setReview(undefined);
    setEditing(undefined);
    setPendingValues(null);
    setPreparing(undefined);
    setReadback(undefined);
  }, [denied]);
  if (denied) return <Result status="403" title={t("当前无权查看此内容。")} />;
  // 目录短暂断线时卸下受保护的视图，表单实例和离开保护仍属于同一个账号页面。
  if (business?.suspended) return <>
    <QueryState loading={false} error={business.error} onRetry={business.refresh}>{null}</QueryState>
    <UnsavedChangesGuard dirty={drawerOpen && dirty} busy={save.isPending} />
  </>;
  if ((routeEdit || routeAction) && id && users.data && !users.data.some(row => row.id === id)) return <Result status="404" title="404" />;

  return <>
    <Heading title={t("运营账号")} toolsPlacement="view" view={<div className={accessStyles.accountSummary}><strong>{t("运营账号")}</strong>
      {listReady && <><span>{t("账号")} {accountFilter.rows.length}</span><span>{t("已启用")} {accountFilter.rows.filter(row => row.isActive).length}</span></>}</div>}
      tools={<><Button icon={<Mail size={16} aria-hidden="true" />} onClick={() => setInvitationOpen(true)}>{t("邀请运营用户")}</Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => openEditor()}>{t("新增运营账号")}</Button></>}
      note={{ title: t("权限分为两层"), description: t("角色决定可以执行哪些操作；数据范围决定在获准操作内可以看哪些数据。经营空间访问权单独授予，不能只靠隐藏菜单代替。") }} />
    {business ? business.invitations({ open: invitationOpen, onClose: () => setInvitationOpen(false), roles: roles.data ?? [] })
      : <PublicMemberInvitations open={invitationOpen} onClose={() => setInvitationOpen(false)} />}
    {!drawerOpen && readbackPanel}
    <QueryState loading={listLoading} error={listError} onRetry={refresh}>
      <ListSection controls={<ListFilters filter={accountFilter} placeholder="账号、姓名或手机号" options={[{ value: "active", label: "已启用" }, { value: "disabled", label: "已停用" }]} />}>
        <Table<SystemUserRow> toolbarNote={false} rowKey="id" onRefresh={refresh} loading={users.isLoading} refreshing={users.isFetching} dataSource={accountFilter.rows} pagination={accountFilter.pagination}
          cardView={{ preferCardsOnPhone: true, title: row => row.displayName, subtitle: row => row.account,
            status: row => <DataTableStatus variant="soft" tone={row.isActive ? "success" : "neutral"}>{t(row.isActive ? "已启用" : "已停用")}</DataTableStatus>,
            body: row => <CardFacts items={[{ label: t("手机"), value: listPhone(row.phone) }, { label: t("归属组织"), value: row.organizationName || t("未分配") },
              { label: t("租户基础角色"), value: row.roleNames.join("、") || t("未分配"), fullWidth: true },
              ...(business ? [{ label: t("可访问空间"), value: business.renderAccess(row), fullWidth: true }] : [])]} />,
            actions: (row, close) => <><Button onClick={() => close(() => showMember(row))}>{t("成员详情")}</Button>
              <Button onClick={() => close(() => openEditor(row))}>{t("编辑授权")}</Button>
              <Button onClick={() => close(() => confirmReset(row))}>{t("重置密码")}</Button></>,
          }} scroll={{ x: "max-content" }} columns={[
          { title: t("账号"), width: 220, render: (_, record) => <span className={accessStyles.accountIdentity}>
            {record.id === currentUserId ? <img alt="" src={ADMIN_DEFAULT_USER_AVATAR} /> : <span aria-hidden="true">{Array.from(record.displayName || record.account)[0]}</span>}
            <DataTableText primary={<span className={accessStyles.accountNameRow}><span>{record.displayName}</span>{record.id === currentUserId && <small>{t("我")}</small>}</span>} secondary={record.account} /></span> },
          { title: t("手机"), dataIndex: "phone", width: 120, render: listPhone },
          { title: t("归属组织"), dataIndex: "organizationName", width: 180, render: value => value || t("未分配") },
          { title: t("租户基础角色"), dataIndex: "roleNames", width: 140, render: (values: string[]) => values.join("、") || t("未分配") },
          ...(business ? [{ title: t("可访问空间"), width: 210, render: (_: unknown, record: SystemUserRow) => business.renderAccess(record) }] : []),
          { title: t("启用"), width: 88, render: (_, record) => <span className={accessStyles.enabled}>
            <Switch aria-label={`${record.displayName} · ${t("启用")}`} checked={record.isActive}
              disabled={record.id === currentUserId || submitting || users.isFetching || (readback?.id === record.id && !readback.checked)}
              loading={toggleStatus.isPending && review?.user.id === record.id} onChange={isActive => setReview({ user: record, isActive })} />
            {record.id === currentUserId && <LockKeyhole size={14} aria-hidden="true" />}</span> },
          { title: t("操作"), fixed: "right", render: (_, record) => <DataTableRowActions primary={{ id: "edit", label: t("编辑授权"), presentation: "link", icon: Pencil, onSelect: () => openEditor(record) }}
            details={() => showMember(record)} detailLabel={t("成员详情")} menuLabel={record.account + " · " + t("更多操作")} actions={[
              { id: "member", label: t("成员详情"), icon: UserCog, onSelect: () => showMember(record) },
              { id: "reset", label: t("重置密码"), icon: KeyRound, onSelect: () => confirmReset(record) }
            ]} /> },
        ]} />
      </ListSection>
    </QueryState>
    <Drawer title={t("成员详情")} open={memberId !== null && listReady && !drawerOpen && !preparing} destroyOnHidden size={540}
      className={accessStyles.accountDrawer} onClose={() => showMember()} footer={<div className={accessStyles.drawerFooter}>
        <Button onClick={() => showMember()}>{t("关闭")}</Button>
        {member && <Button type="primary" onClick={() => { showMember(); void openEditor(member); }}>{t("编辑授权")}</Button>}
      </div>}>
      {member ? memberFacts(member) : <Alert type="warning" showIcon title={t("当前目录中无法查看此成员。")} />}
    </Drawer>
    <Drawer
      className={accessStyles.accountDrawer}
      headerIcon={<span className="uxd-symbol" aria-hidden="true"><UserCog size={19} /></span>}
      headerDescription={(preparing ? preparing.user : editing)?.account ?? t("运营账号")}
      title={(preparing ? preparing.user : editing) ? t("编辑运营账号") : t("新增运营账号")}
      open={drawerOpen || Boolean(preparing)}
      size="large"
      destroyOnHidden
      keyboard={!save.isPending}
      maskClosable={!save.isPending}
      onClose={closeEditor}
      footer={<div className={accessStyles.drawerFooter}>
        <Button disabled={save.isPending} onClick={closeEditor}>{t("取消")}</Button>
        {editing ? <Button type="primary" htmlType="submit" form={accountFormId} disabled={failed || !ready || Boolean(preparing) || submitting}>{t("核对并保存")}</Button>
          : <SaveButton label={t(business ? "保存账号与空间权限" : "保存账号")} form={form} formId={accountFormId} pending={save.isPending} disabled={failed || !ready || Boolean(preparing)} onSave={submit} />}
      </div>}>
      {preparing ? <QueryState loading={!preparing.error} error={preparing.error}
        onRetry={() => openEditor(preparing.user)}>{null}</QueryState> : <>
        {editing && readback?.id === editing.id && readbackPanel}
        {dirty && <div className={accessStyles.dirtyBadge} role="status"><i aria-hidden="true" /><span>{t("有未保存的更改")}</span></div>}
      <Form<AccountForm> id={accountFormId} form={form} layout="vertical"
        onValuesChange={() => setProfileDirty(profileVersion() !== draftBaseline.current)}
        onFinishFailed={() => setEditorSection("profile")} onFinish={prepareSave}>
        <SettingsWorkspace variant="tabs" value={editorSection} onChange={setEditorSection} sections={[
          { key: "profile", label: t("账号资料"), content: <FormSection title={t("账号资料")}>
            <Row gutter={16}>
              <Col xs={24} sm={12}><Form.Item name="displayName" label={t("姓名")} rules={[{ required: true, message: t("请输入姓名") }]}><Input /></Form.Item></Col>
              <Col xs={24} sm={12}><Form.Item name="account" label={t("登录账号")} rules={[{ required: true, message: t("请输入登录账号") }]}><Input disabled={Boolean(editing)} /></Form.Item></Col>
              <Col xs={24} sm={12}><Form.Item name="phone" label={t("手机号")}><Input /></Form.Item></Col>
              <Col xs={24} sm={12}><Form.Item name="organizationId" label={t("归属组织")}><Select allowClear options={(organizations.data ?? []).filter(item => item.status === "enabled").map(item => ({ value: item.id, label: item.name }))} /></Form.Item></Col>
              <Col xs={24} sm={12}><Form.Item name="roleId" label={t("租户基础角色")}
                extra={editing && editing.roleIds.length > 1 && !editing.isPlatformAdmin
                  ? <>{editing.roleNames.join("、")} · {t("保留当前选择会沿用全部原角色，改选后只保留所选角色。")}</> : undefined}
                rules={[{ required: true, message: t("请选择基础角色") }]}><Select options={activeRoles.map(role => ({ value: role.id, label: role.name }))} /></Form.Item></Col>
              <Col xs={12} sm={6}><Form.Item name="isActive" label={t("账号启用")} valuePropName="checked"><Switch disabled={editing?.id === currentUserId} /></Form.Item></Col>
              <Col xs={12} sm={6}><Form.Item name="isPlatformAdmin" label={t("租户管理员")} valuePropName="checked"><Switch disabled={editing?.id === currentUserId} /></Form.Item></Col>
            </Row>
          </FormSection> },
          ...(business ? [business.editorSection({ editing, currentUserId, activeRoles, roles: roles.data ?? [], classNames: { permissionSummary: accessStyles.permissionSummary, workspaceFields: accessStyles.workspaceFields } })] : []),
        ]} />
      </Form>
      </>}
    </Drawer>
    <UnsavedChangesGuard dirty={drawerOpen && dirty} busy={save.isPending} />
    <Modal open={discardOpen} title={t("放弃未保存的授权修改？")} destroyOnHidden
      onCancel={() => setDiscardOpen(false)} onOk={finishEditing} okButtonProps={{ danger: true }}
      okText={t("放弃修改")} cancelText={t("继续编辑")}>
      {t("放弃后，原授权保持不变。")}
    </Modal>
    <Modal title={t(disabling ? "停用账号前核对" : review?.draft ? "核对授权调整" : "启用账号前核对")}
      open={!!review} destroyOnHidden width={540} keyboard={!submitting} maskClosable={!submitting}
      onCancel={() => { if (!pending.current) setReview(undefined); }}
      footer={review && <div className={accessStyles.drawerFooter}>
        <Button disabled={submitting} onClick={() => setReview(undefined)}>{t(review.draft ? "继续编辑" : "取消")}</Button>
        <ActionButton danger={disabling} label={t(disabling ? "确认停用" : review.draft ? "确认保存" : "确认启用")}
          pending={submitting} disabled={!listReady || Boolean(review.draft && (!ready || failed))} onAction={() => confirmChange(review)} />
      </div>}>
      {review && listReady && <div className={accessStyles.reviewPanel}>
        <DataTableText primary={review.user.displayName} secondary={review.user.account} />
        {!!changes.length && <table className={accessStyles.accountChanges}>
          <thead><tr><th scope="col">{t("调整项")}</th><th scope="col">{t("调整前")}</th><th scope="col">{t("调整后")}</th></tr></thead>
          <tbody>{changes.map(item => <tr key={item.label}>
            <th scope="row">{t(item.label)}</th><td>{item.before}</td><td>{item.after}</td>
          </tr>)}</tbody>
        </table>}
        {!!review.access?.changes.length && <table className={accessStyles.accountChanges}>
          <thead><tr><th scope="col">{t("经营空间")}</th><th scope="col">{t("调整前")}</th><th scope="col">{t("调整后")}</th></tr></thead>
          <tbody>{review.access.changes.map(item => <tr key={item.id}>
            <th scope="row">{item.name}</th><td>{item.before}</td><td>{item.after}</td>
          </tr>)}</tbody>
        </table>}
        {!changes.length && !review.access?.changes.length && <p className={accessStyles.reviewFooterHint}>{t("账号资料和基础授权与原记录一致。")}</p>}
        {review.draft && review.user.organizationId && !review.draft.organizationId &&
          <p className={accessStyles.reviewFooterHint}>{t("归属组织留空时沿用原组织。")}</p>}
        {review.draft && business && !review.access && <p className={accessStyles.reviewFooterHint}>{t("经营空间授权将按编辑页的选择一并保存。")}</p>}
        {disabling && <Alert type="warning" showIcon title={t("停用后，该成员将无法使用此账号登录。")}
          description={t("现有登录会话将失效，请单独核对该成员负责的工作和资料。")} />}
      </div>}
    </Modal>
  </>;
}
