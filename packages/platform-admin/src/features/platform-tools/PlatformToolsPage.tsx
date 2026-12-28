/** 原治理、文件和任务页签、表单及取号交互，原后台与公共页面消费同一组件。
 * 会话代次隔离缓存和响应，保存按钮与回车共用一次提交，取号沿真实服务端推进。 */
import type { GeneratePlatformNumberResult, PlatformNumberRule,
  SavePlatformNumberRuleRequest, CreateAsyncJobRequest,
  CreateFileAssetRequest, CreatePrintJobRequest, PlatformFilterPreset, SavePlatformFilterPresetRequest, PrintJobSummary
} from "@rental-os/platform-contracts";
import { Col, InputNumber, Row, Space, Typography } from "antd";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle, ArrowRight, Bell, BookOpen, Calendar, Cpu, FileBox, FileSpreadsheet, FileText,
  Filter, Hash, Info, ListFilter, Lock, LockKeyhole, Printer, Shield, SlidersHorizontal, Trash2, Workflow
} from "lucide-react";
import { useLocale } from "../../app/locale";
import { resolveAdminBrandName } from "../../app/branding";
import { canManagePublicResource } from "../../application-access";
import { useServerFormSync } from "../../app/useServerFormSync";
import { PageHeading } from "../../components/PageHeading";
import { QueryState } from "../../components/QueryState";
import { UnsavedChangesGuard } from "../../components/UnsavedChangesGuard";
import {
  App, Button, DataTableStatus, DataTableText, Drawer, EmptyScene, Form, Input, ListFilters, ListSection,
  Modal, RecordDetailStack, RecordFacts, Result, SaveButton, Select, Switch, Table, Tabs, useCompactList, useListFilter,
  type DataTableStatusTone, type RecordFact
} from "../../components/ui";
import type { BusinessTableProps } from "../../components/ui/Table";
import ui from "../../components/platform/PlatformConsole.module.css";
import { PlayCircleOutlined, PlusOutlined } from "../../components/ui/icons";
import { useAdminRuntime, useAdminSession } from "../../runtime";
import { usePlatformToolsApi } from "./client";
import { DictionaryWorkspace } from "./DictionaryWorkspace";
import { canReadSecurityBaseline } from "../platform-settings/platformSettingsAccess";
import { canManagePlatformDictionaries, canManagePlatformNumberRules, canManagePlatformTools,
  canManagePlatformInfrastructure, canManagePlatformFilterPresets } from "./platformToolsAccess";
import styles from "./PlatformTools.module.css";

type Editor = { code?: string };

function formatFileSize(bytes?: number) {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function fileIconMeta(fileName: string, mimeType?: string) {
  const probe = `${fileName} ${mimeType ?? ""}`.toLowerCase();
  if (/\.(xlsx|xls|csv)$|spreadsheet|excel|csv/.test(probe)) return { Icon: FileSpreadsheet, tone: "success" as const };
  if (/\.(pdf|doc|docx|txt)$|pdf|word|text/.test(probe)) return { Icon: FileText, tone: undefined };
  return { Icon: FileBox, tone: "neutral" as const };
}

function resolveStatusTone(value?: string): { tone: DataTableStatusTone; variant: "soft" | "outline" } {
  const normalized = (value ?? "").toLowerCase();
  if (/done|complete|success|sent|delivered|active|ready|uploaded|registered|enabled/.test(normalized)) {
    return { tone: "success", variant: "soft" };
  }
  if (/pending|queued|waiting|scheduled|draft/.test(normalized)) {
    return { tone: "warning", variant: "soft" };
  }
  if (/running|processing|in_progress/.test(normalized)) {
    return { tone: "info", variant: "soft" };
  }
  if (/fail|error|rejected|cancel/.test(normalized)) {
    return { tone: "error", variant: "soft" };
  }
  return { tone: "neutral", variant: "soft" };
}

// 台账状态只按明确枚举解释，模拟发送、服务受理与实际送达分别呈现。
const recordStatuses = new Map<string, [string, DataTableStatusTone]>([
  ["active", ["有效", "success"]], ["deleted", ["已删除", "neutral"]], ["expired", ["已过期", "neutral"]],
  ["pending_upload", ["待上传", "warning"]], ["freeze_pending", ["冻结待核", "warning"]],
  ["queued", ["已排队", "info"]], ["running", ["执行中", "info"]], ["success", ["成功", "success"]],
  ["failed", ["失败", "error"]], ["skipped", ["已跳过", "neutral"]], ["cancelled", ["已取消", "neutral"]],
  ["sent", ["已受理", "info"]], ["delivery_pending", ["等待回执", "warning"]], ["delivered", ["已送达", "success"]],
  ["delivery_failed", ["送达失败", "error"]], ["delivery_uncertain", ["结果待核对", "warning"]],
  ["mock_success", ["模拟成功", "neutral"]], ["mock_failed", ["模拟失败", "error"]],
  ["simulated", ["模拟发送", "neutral"]], ["simulation_failed", ["模拟失败", "error"]]
]);
const channelLabels = new Map([["EMAIL", "邮件"], ["SMS", "短信"], ["APP", "APP 推送"]]);

type RecordListProps<T extends { id: string; status: string }> = {
  title: string;
  heading: string;
  empty: string;
  placeholder: string;
  rows: T[];
  fields: (row: T) => (string | undefined)[];
  sources: (row: T) => string[];
  channels?: boolean;
  identity: (row: T, compact?: boolean) => ReactNode;
  facts: (row: T) => RecordFact[];
  columns: NonNullable<BusinessTableProps<T>["columns"]>;
  actions?: (row: T) => ReactNode;
  toolbarAction?: ReactNode;
  notice: string;
  detailNotice?: (row: T) => string | undefined;
  refreshing: boolean;
  onRefresh: () => Promise<unknown>;
};

/** 仅在本次可见记录内筛选。侧窗只保留记录编号，刷新后从当前获权清单重取摘要。 */
function RecordList<T extends { id: string; status: string }>(props: RecordListProps<T>) {
  const { t } = useLocale();
  const { rows, sources, channels, identity, title } = props;
  const { compact, toggle } = useCompactList();
  const [source, setSource] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const selected = rows.find(row => row.id === selectedId);
  useEffect(() => { if (!selected) setSelectedId(undefined); }, [selected]);
  const filter = useListFilter(source ? rows.filter(row => sources(row).includes(source)) : rows,
    { fields: props.fields, status: row => row.status });
  const clear = () => { setSource(""); filter.clear(); };
  const filtered = Boolean(source || filter.status || filter.keyword.trim());
  const allSources = t(channels ? "全部渠道" : "全部来源");
  const sourceOptions = [...new Set(rows.flatMap(sources).filter(Boolean))].map(value => ({
    value, label: channels && channelLabels.has(value) ? t(channelLabels.get(value)!) : value
  }));
  const statusOptions = [...new Set(rows.map(row => row.status).filter(Boolean))].map(value => ({
    value, label: recordStatuses.get(value)?.[0] ?? value
  }));
  const status = (row: T) => {
    const known = recordStatuses.get(row.status);
    return <DataTableStatus variant="soft" tone={known?.[1] ?? "neutral"}>{known ? t(known[0]) : row.status || "—"}</DataTableStatus>;
  };
  const actions = (row: T) => <div className={styles.recordActions}>
    <Button type="link" disabled={props.refreshing} aria-label={`${t("查看详情")} · ${row.id}`} onClick={() => setSelectedId(row.id)}>{t("详情")}</Button>
    {props.actions?.(row)}
  </div>;
  return <>
    <Table<T> caption={t(title)} rowKey="id" onRefresh={props.onRefresh} refreshing={props.refreshing}
      dataSource={filter.rows} pagination={filter.pagination} fixedColumns={compact}
      toolbar={<>
        <ListFilters filter={filter} placeholder={props.placeholder} options={statusOptions} hasFilters={!!source} onClear={clear} />
        <Select aria-label={allSources} allowClear value={source} options={[{ value: "", label: allSources }, ...sourceOptions]}
          onChange={value => { setSource(value ?? ""); filter.pagination.onChange(1, filter.pagination.pageSize); }} />
      </>}
      toolbarAction={<>{toggle}{props.toolbarAction}</>}
      compactRow={compact ? row => <div className={styles.compactRecord}>
        {identity(row, true)}{status(row)}{actions(row)}
      </div> : undefined}
      locale={{ emptyText: <EmptyScene compact scene={filtered ? "search" : "empty"}
        title={t(filtered ? "本次读取的记录中没有匹配项" : props.empty)}
        action={filtered ? <Button onClick={clear}>{t("清除筛选")}</Button> : undefined} /> }}
      columns={[
        { title: t(props.heading), key: "record", render: (_, row) => identity(row) },
        ...props.columns,
        { title: t("状态"), dataIndex: "status", render: (_, row) => status(row) },
        { title: t("操作"), key: "actions", render: (_, row) => actions(row) }
      ]} />
    <p className={styles.footerNotice}><Info size={14} aria-hidden="true" /><span>{t(props.notice)}</span></p>
    <Drawer className={styles.recordDrawer} title={t(title)} open={!!selected} destroyOnHidden size={540} onClose={() => setSelectedId(undefined)}
      footer={<Button onClick={() => setSelectedId(undefined)}>{t("关闭")}</Button>}>
      {selected && <RecordDetailStack>
        <div className={styles.recordHeading}>{identity(selected)}{status(selected)}</div>
        <RecordFacts layout="rows" items={props.facts(selected)} />
        <p className={styles.footerNotice}><Info size={14} aria-hidden="true" /><span>{t(props.detailNotice?.(selected) ?? props.notice)}</span></p>
      </RecordDetailStack>}
    </Drawer>
  </>;
}

export function usePlatformToolsTabs() {
  const { t } = useLocale();
  const { message, modal } = App.useApp();
  const runtime = useAdminRuntime();
  const { user, tenant, sessionVerified } = useAdminSession();
  const api = usePlatformToolsApi();
  const queryClient = useQueryClient();
  const epoch = runtime.currentSessionEpoch();
  const numberFormId = useId();
  const canDictionary = sessionVerified && Boolean(user?.tenantId && user.id) && canManagePlatformDictionaries(user);
  const canNumber = sessionVerified && canManagePlatformNumberRules(user);
  const dictionaryOwner = JSON.stringify([epoch, user?.tenantId, user?.id]);
  const [dictionaryCount, setDictionaryCount] = useState<{ owner: string; total: number }>();
  const numbers = useQuery({ queryKey: ["platform-number-rules", epoch],
    queryFn: ({ signal }) => api.numberRules(signal), enabled: canNumber, meta: { liveRefresh: false } });
  const numberFilter = useListFilter(numbers.data, { fields: row => [row.name, row.code] });
  const [editor, setEditor] = useState<Editor>();
  const [open, setOpen] = useState(false);
  const [confirmGenerate, setConfirmGenerate] = useState<PlatformNumberRule>();
  const [numberDirty, setNumberDirty] = useState(false);
  const [discardNumber, setDiscardNumber] = useState(false);
  const [form] = Form.useForm<Record<string, unknown>>();
  const pending = useRef<Promise<PlatformNumberRule> | null>(null);
  const generating = useRef<Promise<GeneratePlatformNumberResult> | null>(null);
  const source = useMemo(() => {
    if (!editor) return undefined;
    return editor.code ? numbers.data?.find(row => row.code === editor.code)
      : { code: "", name: "", module: "platform", prefix: "", datePattern: "yyyyMMdd", sequenceLength: 6, resetCycle: "daily", enabled: true };
  }, [editor, numbers.data]);
  const numberDrawerOpen = open && canNumber;
  const isCurrent = useServerFormSync(form, numberDrawerOpen ? source : undefined, () => { if (source) form.setFieldsValue({ ...source }); }, `${epoch}:${open}:${editor?.code ?? "new"}`, numberDrawerOpen);

  useEffect(() => { setOpen(false); setEditor(undefined); setConfirmGenerate(undefined); setNumberDirty(false); }, [epoch]);

  function authorize() {
    const current = runtime.getSession();
    if (runtime.currentSessionEpoch() !== epoch || !current.sessionVerified
      || !canManagePlatformNumberRules(current.user))
      throw new Error(t("当前没有对应工具维护权限"));
    return current.user?.displayName ?? t("租户管理员");
  }

  async function refresh(key: string) {
    await queryClient.invalidateQueries({ queryKey: [key, epoch] }, { throwOnError: true });
  }

  const save = useMutation({
    mutationFn: async (values: Record<string, unknown>) => {
      if (!editor) throw new Error(t("请重新打开工具编辑器"));
      const operator = authorize();
      if (!isCurrent() || !source) throw new Error(t("服务端配置已变更，请重新打开本页核对后再保存"));
      // 原表单没有编辑当前流水的控件。省略该字段，让服务在锁内保留最新流水。
      return api.saveNumberRule({ ...values, code: editor.code ?? values.code, currentSequence: undefined, operator } as SavePlatformNumberRuleRequest);
    },
    onSuccess: async () => {
      if (runtime.currentSessionEpoch() !== epoch) return;
      setNumberDirty(false);
      setOpen(false);
      message.success(t("编号规则已保存"));
      try { await refresh("platform-number-rules"); }
      catch { message.warning(t("工具操作已成功，列表刷新失败，请重新读取。")); }
    },
    onError: () => { if (runtime.currentSessionEpoch() === epoch) message.error(t("编号规则保存失败")); }
  });

  useEffect(() => {
    if (!open && !save.isPending) {
      setEditor(undefined);
    }
  }, [open, save.isPending]);

  function submit(values: Record<string, unknown>) {
    if (pending.current) return pending.current;
    const request = save.mutateAsync(values);
    pending.current = request;
    void request.finally(() => { if (pending.current === request) pending.current = null; }).catch(() => undefined);
    return request;
  }

  const generate = useMutation({
    mutationFn: (code: string) => api.generateNumber(code, authorize()),
    onSuccess: async result => {
      if (runtime.currentSessionEpoch() !== epoch) return;
      setConfirmGenerate(undefined);
      modal.success({ title: t("编号生成成功"), content: <Typography.Text code copyable>{result.generatedNo}</Typography.Text> });
      try { await refresh("platform-number-rules"); }
      catch { message.warning(t("工具操作已成功，列表刷新失败，请重新读取。")); }
    },
    onError: () => { if (runtime.currentSessionEpoch() === epoch) message.error(t("编号生成失败")); }
  });

  function generateNumber(code: string) {
    if (generating.current) return generating.current;
    const request = generate.mutateAsync(code);
    generating.current = request;
    void request.finally(() => { if (generating.current === request) generating.current = null; }).catch(() => undefined);
    return request;
  }

  function edit(next: Editor) {
    save.reset();
    setNumberDirty(false);
    setDiscardNumber(false);
    setEditor(next);
    setOpen(true);
  }

  function closeNumberEditor() {
    if (save.isPending) return;
    if (numberDirty) {
      setDiscardNumber(true);
      return;
    }
    setOpen(false);
  }

  function discardNumberEditor() {
    setDiscardNumber(false);
    setNumberDirty(false);
    setOpen(false);
  }

  const brandName = resolveAdminBrandName(tenant, user);
  const items = [];
  if (canDictionary && user) items.push({ key: "dictionaries", label: dictionaryCount?.owner === dictionaryOwner
    ? `${t("数据字典")} ${dictionaryCount.total}` : t("数据字典"), children:
    <DictionaryWorkspace key={dictionaryOwner} user={user} ownerKey={dictionaryOwner} reportCount={setDictionaryCount} />
  });
  if (canNumber) items.push({ key: "numbers", label: `${t("编号规则")} ${numbers.data?.length ?? 0}`, children:
    <QueryState loading={numbers.isLoading} error={numbers.error} onRetry={() => numbers.refetch({ throwOnError: true })}>
      <Table<PlatformNumberRule>
        toolbar={<ListFilters filter={numberFilter} placeholder={t("规则名称或编码")} />}
        toolbarAction={<Button type="primary" icon={<PlusOutlined />} disabled={save.isPending || generate.isPending} onClick={() => edit({})}>{t("新增规则")}</Button>}
        toolbarNote={<span className={styles.toolbarHint} data-tone="warning"><AlertCircle size={14} aria-hidden="true" /><span>{t("生成操作会推进当前序号。")}</span></span>}
        locale={{ emptyText: <EmptyScene compact scene={numberFilter.keyword.trim() ? "search" : "empty"}
          title={t(numberFilter.keyword.trim() ? "没有匹配的编号规则" : "还没有编号规则")}
          action={numberFilter.keyword.trim() ? <Button onClick={numberFilter.clear}>{t("清除筛选")}</Button> : undefined} /> }}
        rowKey="code" onRefresh={() => numbers.refetch({ throwOnError: true })} loading={numbers.isLoading} refreshing={numbers.isFetching}
        dataSource={numberFilter.rows} pagination={numberFilter.pagination} columns={[
          {
            title: t("规则"),
            render: (_, record) => <div className={styles.identity}>
              <span className="uxd-symbol" data-tone={record.enabled ? undefined : "neutral"} aria-hidden="true"><Hash size={16} /></span>
              <DataTableText primary={record.name} secondary={record.code} />
            </div>
          },
          { title: t("前缀"), dataIndex: "prefix", render: value => value || "—" },
          { title: t("日期格式"), dataIndex: "datePattern", render: value => value || "—" },
          { title: t("当前序号"), dataIndex: "currentSequence", render: value => <span className={styles.sequenceNum}>{value}</span> },
          { title: t("示例"), dataIndex: "sample", render: value => value ? <span className={styles.sampleCode}>{value}</span> : "—" },
          {
            title: t("状态"),
            dataIndex: "enabled",
            render: value => <DataTableStatus variant="soft" tone={value ? "success" : "neutral"}>{value ? t("已启用") : t("已停用")}</DataTableStatus>
          },
          {
            title: t("操作"),
            render: (_, record) => <Space size={4}>
              <Button type="link" style={{ paddingInline: 4 }} disabled={save.isPending || generate.isPending} onClick={() => edit({ code: record.code })}>{t("编辑")}</Button>
              <Button type="link" style={{ paddingInline: 4 }} disabled={!record.enabled || save.isPending || generate.isPending}
                onClick={() => setConfirmGenerate(record)}>{t("生成")}</Button>
            </Space>
          }
        ]} />
    </QueryState>
  });

  const canEdit = canNumber;
  const overlay = <>
    {/* 编号、字典和任务共用同一路由，关闭的编辑器不能抢占活动草稿的导航保护。 */}
    {(open || save.isPending) && <UnsavedChangesGuard dirty={numberDirty && open && !save.isPending} busy={save.isPending} />}
    <Drawer
      presentation="side"
      title={editor?.code ? t("编辑编号规则") : t("新增编号规则")}
      headerDescription={`${brandName} / ${t("编号规则")}`}
      headerIcon={<span className="uxd-symbol" aria-hidden="true"><Hash size={18} /></span>}
      open={open && canEdit}
      size={560}
      destroyOnHidden
      keyboard={!save.isPending}
      maskClosable={!save.isPending}
      onClose={closeNumberEditor}
      footer={<div className={styles.drawerFooter}>
        <Button disabled={save.isPending} onClick={closeNumberEditor}>{t("取消")}</Button>
        <SaveButton form={form} formId={numberFormId} label={t("保存")} pending={save.isPending} disabled={!canEdit || !source} onSave={submit} />
      </div>}
    >
      <Form id={numberFormId} form={form} layout="vertical" disabled={!canEdit || save.isPending}
        onValuesChange={() => setNumberDirty(true)}
        onFinish={values => { void submit(values).catch(() => undefined); }}>
        {editor && <>
          <Row gutter={12}>
            <Col xs={24} sm={12}>
              <Form.Item name="code" label={t("规则编码")} rules={[{ required: true, whitespace: true, message: t("请填写规则编码") }]}>
                <Input disabled={Boolean(editor.code)} suffix={editor.code ? <LockKeyhole size={14} /> : undefined} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item name="name" label={t("规则名称")} rules={[{ required: true, whitespace: true, message: t("请填写规则名称") }]}>
                <Input />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="module" label={t("模块")}><Input /></Form.Item>
          <Row gutter={12}>
            <Col xs={24} sm={8}><Form.Item name="prefix" label={t("前缀")}><Input /></Form.Item></Col>
            <Col xs={24} sm={8}><Form.Item name="datePattern" label={t("日期格式")}><Select options={["yyyyMMdd", "yyyyMM", "yyMMdd", "none"].map(value => ({ value, label: value }))} /></Form.Item></Col>
            <Col xs={24} sm={8}><Form.Item name="sequenceLength" label={t("序号长度")}><InputNumber min={1} style={{ width: "100%" }} /></Form.Item></Col>
          </Row>
          <Form.Item name="resetCycle" label={t("重置周期")}><Select options={["daily", "monthly", "yearly", "never"].map(value => ({ value, label: value }))} /></Form.Item>
          <Form.Item name="enabled" label={t("启用")} valuePropName="checked"><Switch /></Form.Item>
        </>}
      </Form>
    </Drawer>

    <Modal open={discardNumber} title={t("放弃这次修改？")} okText={t("放弃并关闭")} cancelText={t("继续编辑")}
      onCancel={() => setDiscardNumber(false)} onOk={discardNumberEditor}>
      <p>{t("关闭后未保存的编号规则输入将丢失。")}</p>
    </Modal>

    <Modal
      open={Boolean(confirmGenerate)}
      width={460}
      closable={!generate.isPending}
      keyboard={!generate.isPending}
      maskClosable={!generate.isPending}
      onCancel={() => { if (!generate.isPending) setConfirmGenerate(undefined); }}
      title={confirmGenerate ? <span className={styles.confirmHeading}>
        <span className="uxd-symbol" data-tone="warning" aria-hidden="true"><Hash size={17} /></span>
        <span>{t("生成一个")}{confirmGenerate.name}{t("编号?")}</span>
      </span> : undefined}
      footer={<>
        <Button disabled={generate.isPending} onClick={() => setConfirmGenerate(undefined)}>{t("取消")}</Button>
        <Button type="primary" loading={generate.isPending} onClick={() => {
          if (confirmGenerate) void generateNumber(confirmGenerate.code).catch(() => undefined);
        }}>{t("确认生成")}</Button>
      </>}
    >
      {confirmGenerate && <div className={styles.confirmBody}>
        <p className={styles.confirmScope}>{brandName} · {t("仅限当前企业")}</p>
        <div className={styles.confirmSummary}>
          <div className={styles.confirmCell}>
            <span>{t("规则")}</span>
            <strong>{confirmGenerate.name}{confirmGenerate.prefix ? ` · ${confirmGenerate.prefix}` : ""}</strong>
          </div>
          <div className={styles.confirmCell}>
            <span>{t("当前序号")}</span>
            <strong>{confirmGenerate.currentSequence}</strong>
          </div>
        </div>
        <p className={styles.confirmHint}>{t("生成会推进序号，请以实际返回的编号为准。")}</p>
      </div>}
    </Modal>
  </>;
  return { items, overlay };
}


type ExtendedEditor = "preset" | "file" | "print" | "job";
type ToolAuthority = "preset" | "infrastructure";

/** 按原作用域等待一次实际调用。读回失败不能把已成功写入改报失败并诱发重发。 */
function useToolMutation<Values, Result>({ authority, mutationFn, success, failure, refresh, onSaved }: {
  authority: ToolAuthority;
  mutationFn: (values: Values, operator: string) => Promise<Result>;
  success: string | ((result: Result) => string);
  failure: string;
  refresh: readonly string[];
  onSaved?: () => void;
}) {
  const runtime = useAdminRuntime(), cache = useQueryClient();
  const { t } = useLocale(), { message } = App.useApp();
  const epoch = runtime.currentSessionEpoch();
  const active = useRef(true), pending = useRef<Promise<Result> | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const isCurrent = () => {
    const session = runtime.getSession();
    return active.current && runtime.currentSessionEpoch() === epoch && session.sessionVerified
      && (authority === "preset" ? canManagePlatformFilterPresets(session.user) : canManagePlatformInfrastructure(session.user));
  };
  const mutation = useMutation({
    retry: false,
    mutationFn: (values: Values) => {
      if (!isCurrent()) throw new DOMException("当前工具页面已失效", "AbortError");
      return mutationFn(values, runtime.getSession().user?.displayName ?? t("租户管理员"));
    },
    onSuccess: async result => {
      if (!isCurrent()) return;
      onSaved?.();
      message.success(t(typeof success === "function" ? success(result) : success));
      try { await Promise.all(refresh.map(key => cache.invalidateQueries({ queryKey: [key, epoch] }, { throwOnError: true }))); }
      catch { if (isCurrent()) message.warning(t("工具操作已成功，列表刷新失败，请重新读取。")); }
    },
    onError: error => {
      if (isCurrent() && !(error instanceof Error && error.name === "AbortError")) message.error(t(failure));
    }
  });
  const submit = (values: Values) => {
    if (pending.current) return pending.current;
    const request = mutation.mutateAsync(values);
    pending.current = request;
    void request.finally(() => { if (pending.current === request) pending.current = null; }).catch(() => undefined);
    return request;
  };
  return { ...mutation, submit };
}

function SaasPlatformToolsBoundary() {
  const { t } = useLocale();
  const navigate = useNavigate();
  const { user } = useAdminSession();
  const tenantTools = [
    { key: "dictionaries", title: "数据字典", desc: "按租户独立维护的业务枚举与选项项定义。", icon: BookOpen },
    { key: "numbers", title: "编号规则", desc: "订单、工单等单据前缀、日期格式与独立流水序号。", icon: Hash },
    { key: "presets", title: "筛选预设", desc: "各租户运营团队常用的自定义列表检索视图。", icon: Filter },
    { key: "files", title: "文件资产", desc: "租户业务附件元数据与所属对象存储提供方记录。", icon: FileBox },
    { key: "print", title: "打印任务", desc: "单据模板渲染与门店交接单打印作业队列。", icon: Printer },
    { key: "jobs", title: "异步任务与通知", desc: "租户域内的定时任务、执行队列与通知投递日志。", icon: Workflow },
  ] as const;
  const platformShortcuts = [
    { key: "system", title: "平台参数", desc: "全平台登录限流、密码策略与脱敏基线", path: "/platform/system", icon: SlidersHorizontal, visible: Boolean(user?.isSaasAdmin && canReadSecurityBaseline(user)) },
    { key: "calendars", title: "公共官方日历", desc: "登记跨租户引用的法定节假日来源与年度版本", path: "/platform/official-calendars", icon: Calendar, visible: canManagePublicResource(user, "saas", "system:calendar-source:manage") },
    { key: "core-packages", title: "Core 包管理", desc: "查看已注册 Core、版本兼容与部署候选包", path: "/platform/core-packages", icon: Cpu, visible: canManagePublicResource(user, "saas", "system:tenant:manage") },
    { key: "core-access", title: "租户 Core 授权", desc: "管理部署新业务准入与各租户 Core 开通状态", path: "/platform/core-access", icon: Shield, visible: canManagePublicResource(user, "saas", "system:tenant:manage") },
  ].filter(item => item.visible);
  return <div className={ui.root}>
    <section className={ui.heroCard} aria-label={t("平台工具访问边界")}>
      <div className={ui.heroTop}>
        <div className={ui.heroLead}>
          <span className={ui.heroIcon}><Lock size={18} strokeWidth={1.75} aria-hidden="true" /></span>
          <div className={ui.heroIdentity}>
            <div className={ui.heroTitleRow}>
              <h2 className={ui.heroTitle}>{t("这些工具暂不向平台账号开放")}</h2>
              <DataTableStatus variant="soft" tone="neutral">{t("租户域隔离")}</DataTableStatus>
            </div>
            <p className={ui.heroDesc}>{t("字典、编号规则、筛选预设、文件与任务仍属于租户工具。当前平台入口不会读取租户资料或执行工具操作。")}</p>
          </div>
        </div>
      </div>
    </section>

    <section className={ui.panelCard} aria-label={t("租户独立维护工具清单")}>
      <div className={ui.panelHeader}>
        <div className={ui.panelTitleBlock}>
          <div className={ui.panelTitleGroup}>
            <h3 className={ui.panelTitle}>{t("租户独立维护的工具范围")}</h3>
            <span className={ui.panelCount}>{tenantTools.length}</span>
          </div>
          <p className={ui.panelSubtitle}>{t("以下能力受多租户数据边界保护，需在对应租户空间内由获权运营人员操作。")}</p>
        </div>
      </div>
      <div className={ui.panelBody}>
        <div className={ui.toolGrid}>
          {tenantTools.map(item => {
            const Icon = item.icon;
            return <div key={item.key} className={ui.toolCard}>
              <div className={ui.toolCardTop}>
                <span className={ui.toolCardName}><Icon size={15} strokeWidth={1.75} aria-hidden="true" />{t(item.title)}</span>
                <DataTableStatus variant="soft" tone="neutral">{t("租户域")}</DataTableStatus>
              </div>
              <p className={ui.toolCardDesc}>{t(item.desc)}</p>
            </div>;
          })}
        </div>
      </div>
    </section>

    {platformShortcuts.length > 0 && <section className={ui.panelCard} aria-label={t("平台级治理入口")}>
      <div className={ui.panelHeader}>
        <div className={ui.panelTitleBlock}>
          <div className={ui.panelTitleGroup}>
            <h3 className={ui.panelTitle}>{t("平台级治理快捷入口")}</h3>
            <span className={ui.panelCount}>{platformShortcuts.length}</span>
          </div>
          <p className={ui.panelSubtitle}>{t("当前 SaaS 管理员账号可直接维护的跨租户平台级配置与核心治理项。")}</p>
        </div>
      </div>
      <div className={ui.panelBody}>
        <div className={ui.shortcutGrid}>
          {platformShortcuts.map(item => {
            const Icon = item.icon;
            return <button key={item.key} type="button" className={ui.shortcutCard} onClick={() => navigate(item.path)}>
              <div className={ui.shortcutHead}>
                <span className={ui.toolCardName}><Icon size={15} strokeWidth={1.75} aria-hidden="true" />{t(item.title)}</span>
                <ArrowRight size={14} className={ui.shortcutArrow} aria-hidden="true" />
              </div>
              <p className={ui.toolCardDesc}>{t(item.desc)}</p>
            </button>;
          })}
        </div>
      </div>
    </section>}
  </div>;
}

export function PlatformToolsPage() {
  const { t } = useLocale();
  const { user, tenant, sessionVerified } = useAdminSession();
  const runtime = useAdminRuntime();
  if (!sessionVerified) return <Result status="403" title="403" />;
  if (user?.isSaasAdmin) return <>
    <PageHeading title={t("平台工具与治理")} brandName={resolveAdminBrandName(tenant, user)} />
    <SaasPlatformToolsBoundary />
  </>;
  if (!canManagePlatformTools(user)) return <Result status="403" title="403" />;
  return <TenantToolsWorkspace key={runtime.currentSessionEpoch()} />;
}

function TenantToolsWorkspace() {
  const { t, locale } = useLocale();
  const { user, tenant } = useAdminSession();
  const runtime = useAdminRuntime(), platformOpsApi = usePlatformToolsApi();
  const epoch = runtime.currentSessionEpoch();
  const extendedFormId = useId();
  const canPresets = canManagePlatformFilterPresets(user);
  const canInfrastructure = canManagePlatformInfrastructure(user);
  const dictionaryNumbers = usePlatformToolsTabs();
  const [editor, setEditor] = useState<ExtendedEditor>();
  const [editingPreset, setEditingPreset] = useState<PlatformFilterPreset>();
  const [confirmDeletePreset, setConfirmDeletePreset] = useState<PlatformFilterPreset>();
  const [open, setOpen] = useState(false);
  const [pendingValues, setPendingValues] = useState<Record<string, unknown>>();
  const [extendedDirty, setExtendedDirty] = useState(false);
  const [discardExtended, setDiscardExtended] = useState(false);
  const [form] = Form.useForm<Record<string, unknown>>();
  const owner = useRef({ active: true, generation: 0 });
  const editorGeneration = owner.current.generation;
  useEffect(() => { owner.current.active = true; return () => { owner.current.active = false; }; }, []);
  const isCurrentEditor = () => owner.current.active && owner.current.generation === editorGeneration
    && runtime.currentSessionEpoch() === epoch;
  const presets = useQuery({ queryKey: ["platform-filter-presets", epoch], enabled: canPresets,
    queryFn: ({ signal }) => platformOpsApi.filterPresets({}, signal) });
  const presetScopes = useQuery({ queryKey: ["platform-filter-preset-scopes", epoch], enabled: canPresets,
    queryFn: ({ signal }) => platformOpsApi.filterPresetScopes(signal) });
  const presetFilter = useListFilter(presets.data, { fields: row => [row.name, row.scopeKey] });
  // 查询缓存、检索和详情共用摘要白名单。正文、执行参数和回执原文均留在原业务。
  const files = useQuery({ queryKey: ["files", epoch, "platform-tools"], enabled: canInfrastructure,
    queryFn: async ({ signal }) => (await platformOpsApi.fileAssets(signal)).map(({
      id, fileName, mimeType, sizeBytes, businessModule, businessType, businessId, uploadScene, storageProvider, status, createdAt
    }) => ({ id, fileName, mimeType, sizeBytes, businessModule, businessType, businessId, uploadScene, storageProvider, status, createdAt })) });
  const printJobs = useQuery({ queryKey: ["print-jobs", epoch], enabled: canInfrastructure,
    queryFn: ({ signal }) => platformOpsApi.printJobs(signal) });
  const notifications = useQuery({ queryKey: ["notification-logs", epoch, "platform-tools"], enabled: canInfrastructure,
    queryFn: async ({ signal }) => (await platformOpsApi.notificationLogs(signal)).map(({
      id, templateCode, businessType, businessId, targetMasked, channels, provider, status, sentAt, createdAt
    }) => ({ id, templateCode, businessType, businessId, targetMasked, channels, provider, status, sentAt, createdAt })) });
  const jobs = useQuery({ queryKey: ["async-jobs", epoch, "platform-tools"], enabled: canInfrastructure,
    queryFn: async ({ signal }) => (await platformOpsApi.asyncJobs(signal)).map(({
      id, jobType, businessType, businessId, status, attempt, maxAttempts, scheduledAt, startedAt, finishedAt, createdAt, updatedAt
    }) => ({ id, jobType, businessType, businessId, status, attempt, maxAttempts, scheduledAt, startedAt, finishedAt, createdAt, updatedAt })) });
  const dateTime = (stamp?: string) => stamp && Number.isFinite(Date.parse(stamp)) ? new Date(stamp).toLocaleString(locale) : "—";
  const channelsText = (values: string[]) => values.map(value => channelLabels.has(value) ? t(channelLabels.get(value)!) : value).join(" / ") || "—";
  const closeEditor = () => {
    if (!isCurrentEditor() || saving.current) return;
    if (extendedDirty) {
      setDiscardExtended(true);
      return;
    }
    owner.current.generation += 1;
    setOpen(false);
  };
  const savedEditor = () => { setExtendedDirty(false); setDiscardExtended(false); owner.current.generation += 1; setOpen(false); };
  const savePreset = useToolMutation({ authority: "preset",
    mutationFn: (values: SavePlatformFilterPresetRequest & { filtersText?: string }, operator) =>
      platformOpsApi.saveFilterPreset({ ...values, id: editingPreset?.id, filters: JSON.parse(values.filtersText || "{}"), operator }),
    success: "筛选预设已保存", failure: "筛选预设保存失败，请检查 JSON", refresh: ["platform-filter-presets"], onSaved: savedEditor });
  const presetDefault = useToolMutation({ authority: "preset", mutationFn: (id: string, operator) => platformOpsApi.setFilterPresetDefault(id, operator),
    success: "默认预设已更新", failure: "默认预设更新失败", refresh: ["platform-filter-presets"] });
  const presetDelete = useToolMutation({ authority: "preset", mutationFn: (id: string, operator) => platformOpsApi.deleteFilterPreset(id, operator),
    success: "预设已删除", failure: "系统预设不能删除", refresh: ["platform-filter-presets"], onSaved: () => setConfirmDeletePreset(undefined) });
  const createFile = useToolMutation({ authority: "infrastructure", mutationFn: (values: CreateFileAssetRequest, operator) => platformOpsApi.createFileAsset({ ...values, uploadedBy: operator }),
    success: "文件资产记录已创建", failure: "文件资产创建失败", refresh: ["files"], onSaved: savedEditor });
  const createPrint = useToolMutation({ authority: "infrastructure", mutationFn: (values: CreatePrintJobRequest, operator) => platformOpsApi.createPrintJob({ ...values, operator }),
    success: "打印任务已创建", failure: "打印任务创建失败", refresh: ["print-jobs"], onSaved: savedEditor });
  const createJob = useToolMutation({ authority: "infrastructure", mutationFn: (values: CreateAsyncJobRequest, operator) => platformOpsApi.createAsyncJob({ ...values, operator }),
    success: "异步任务已创建", failure: "异步任务创建失败", refresh: ["async-jobs"], onSaved: savedEditor });
  const runJob = useToolMutation({ authority: "infrastructure", mutationFn: (id: string) => platformOpsApi.runJob(id),
    success: "任务已执行", failure: "任务执行失败", refresh: ["async-jobs"] });
  const runDue = useToolMutation({ authority: "infrastructure", mutationFn: (_: void) => platformOpsApi.runDueJobs(),
    success: result => result.message, failure: "到期任务执行失败", refresh: ["async-jobs"] });
  const saving = useRef<Promise<unknown> | null>(null);
  const busy = savePreset.isPending || createFile.isPending || createPrint.isPending || createJob.isPending;

  useEffect(() => {
    if (!open && !saving.current) {
      setEditor(undefined);
      setEditingPreset(undefined);
      setPendingValues(undefined);
      setExtendedDirty(false);
      setDiscardExtended(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !pendingValues) return;
    form.resetFields();
    form.setFieldsValue(pendingValues);
  }, [open, pendingValues, form]);

  function saveEditor(values: Record<string, unknown>): Promise<unknown> {
    if (!isCurrentEditor() || !open) return Promise.reject(new DOMException("当前工具表单已失效", "AbortError"));
    if (saving.current) return saving.current;
    let request: Promise<unknown>;
    if (editor === "preset") request = savePreset.submit(values as unknown as SavePlatformFilterPresetRequest & { filtersText?: string });
    else if (editor === "file") request = createFile.submit(values as unknown as CreateFileAssetRequest);
    else if (editor === "print") request = createPrint.submit(values as unknown as CreatePrintJobRequest);
    else if (editor === "job") request = createJob.submit(values as unknown as CreateAsyncJobRequest);
    else return Promise.reject(new Error(t("请重新打开工具编辑器")));
    saving.current = request;
    void request.finally(() => { if (saving.current === request) saving.current = null; }).catch(() => undefined);
    return request;
  }
  type Validation = typeof form.validateFields;
  const validate: Validation = async (...args: Parameters<Validation> | [options?: Parameters<Validation>[1]]) => {
    if (!isCurrentEditor()) throw new DOMException("当前工具表单已失效", "AbortError");
    const values = await form.validateFields(...args as Parameters<Validation>);
    if (!isCurrentEditor()) throw new DOMException("当前工具表单已失效", "AbortError");
    return values;
  };
  const boundForm = useMemo(() => ({ ...form, validateFields: validate }), [form, epoch, editorGeneration]);
  function openEditor(kind: ExtendedEditor, values: Record<string, unknown>, preset?: PlatformFilterPreset) {
    if (!isCurrentEditor() || saving.current) return;
    owner.current.generation += 1;
    setExtendedDirty(false);
    setDiscardExtended(false);
    setPendingValues(values);
    setEditingPreset(preset); setEditor(kind); setOpen(true);
  }
  function editPreset(record?: PlatformFilterPreset) {
    openEditor("preset", record ? { ...record, filtersText: JSON.stringify(record.filters, null, 2) }
      : { scopeKey: presetScopes.data?.[0], name: "", description: "", filtersText: "{}", isDefault: false }, record);
  }

  const brandName = resolveAdminBrandName(tenant, user);
  const drawerMeta = editor === "preset"
    ? {
      title: editingPreset ? t("编辑筛选预设") : t("新增筛选预设"),
      description: `${user?.displayName ?? brandName} · ${editingPreset?.isSystem ? t("系统预设") : t("个人预设")}`,
      icon: <span className="uxd-symbol" aria-hidden="true"><ListFilter size={18} /></span>,
    }
    : editor === "file"
      ? {
        title: t("登记文件资产"),
        description: `${brandName} / ${t("文件资产")}`,
        icon: <span className="uxd-symbol" aria-hidden="true"><FileBox size={18} /></span>,
      }
      : editor === "print"
        ? {
          title: t("新建打印任务"),
          description: `${brandName} / ${t("打印任务")}`,
          icon: <span className="uxd-symbol" aria-hidden="true"><Printer size={18} /></span>,
        }
        : {
          title: t("新建异步任务"),
          description: `${brandName} / ${t("异步任务")}`,
          icon: <span className="uxd-symbol" aria-hidden="true"><Workflow size={18} /></span>,
        };

  const isDialogEditor = editor === "print" || editor === "job";
  const drawerSaveButton = <SaveButton form={boundForm} formId={extendedFormId} label={t("保存")} pending={busy} onSave={saveEditor} />;

  return <>
    <PageHeading title={t("平台工具与治理")} brandName={brandName} />
    <ListSection><Tabs className="standalone-tabs uxd-section-tabs" items={[
      ...dictionaryNumbers.items,
      ...(canPresets ? [{
        key: "presets",
        label: `${t("筛选预设")} ${presets.data?.length ?? 0}`,
        children: <QueryState loading={presets.isLoading || presetScopes.isLoading} error={presets.error || presetScopes.error}
          onRetry={() => Promise.all([presets.refetch({ throwOnError: true }), presetScopes.refetch({ throwOnError: true })])}>
          <Table<PlatformFilterPreset>
            toolbar={<ListFilters filter={presetFilter} placeholder="预设名称或范围" />}
            toolbarAction={<Button type="primary" icon={<PlusOutlined />} disabled={busy} onClick={() => editPreset()}>{t("新增预设")}</Button>}
            locale={{ emptyText: <EmptyScene compact scene={presetFilter.keyword.trim() ? "search" : "empty"}
              title={t(presetFilter.keyword.trim() ? "没有匹配的筛选预设" : "还没有筛选预设")}
              action={presetFilter.keyword.trim() ? <Button onClick={presetFilter.clear}>{t("清除筛选")}</Button> : undefined} /> }}
            rowKey="id" onRefresh={() => presets.refetch()} loading={presets.isLoading} refreshing={presets.isFetching}
            dataSource={presetFilter.rows} pagination={presetFilter.pagination}
            columns={[
              {
                title: t("预设"),
                render: (_, record) => <div className={styles.identity}>
                  <span className="uxd-symbol" data-tone={record.isDefault ? undefined : "neutral"} aria-hidden="true"><ListFilter size={16} /></span>
                  <DataTableText primary={record.name} secondary={record.isSystem ? t("系统预设") : t("个人预设")} />
                </div>
              },
              { title: t("作用域"), dataIndex: "scopeKey" },
              {
                title: t("默认"),
                dataIndex: "isDefault",
                render: value => value ? <DataTableStatus variant="soft" tone="success">{t("默认")}</DataTableStatus> : "—"
              },
              { title: t("更新人"), dataIndex: "updatedBy", render: value => value || "—" },
              {
                title: t("操作"),
                render: (_, record) => <Space size={4}>
                  <Button type="link" style={{ paddingInline: 4 }} disabled={busy} onClick={() => editPreset(record)}>{t("编辑")}</Button>
                  {!record.isDefault && <Button type="link" style={{ paddingInline: 4 }} disabled={presetDefault.isPending || presetDelete.isPending}
                    onClick={() => { void presetDefault.submit(record.id).catch(() => undefined); }}>{t("设默认")}</Button>}
                  {!record.isSystem && <Button type="link" style={{ paddingInline: 4 }} danger disabled={presetDefault.isPending || presetDelete.isPending}
                    onClick={() => setConfirmDeletePreset(record)}>{t("删除")}</Button>}
                </Space>
              }
            ]} />
          <p className={styles.footerNotice}><Info size={14} aria-hidden="true" /><span>{t("筛选预设只影响列表条件，不扩大可见范围。")}</span></p>
        </QueryState>
      }] : []),
      ...(canInfrastructure ? [{
        key: "infra",
        label: t("文件与任务"),
        children: <Tabs className="uxd-section-tabs" items={[
          {
            key: "files",
            label: files.data && !files.error ? `${t("文件资产")} ${files.data.length}` : t("文件资产"),
            children: <QueryState loading={files.isPending} error={files.error} onRetry={() => files.refetch({ throwOnError: true })}>
              <RecordList title="文件记录" heading="文件" empty="还没有文件资产记录" placeholder="文件名或记录编号"
                rows={files.data ?? []} refreshing={files.isFetching} onRefresh={() => files.refetch()}
                fields={row => [row.fileName, row.id, row.businessId, row.businessModule, row.businessType, row.uploadScene]}
                sources={row => [row.businessModule]}
                toolbarAction={<Button type="primary" icon={<PlusOutlined />} disabled={busy}
                  onClick={() => openEditor("file", { businessModule: "rental-os", businessType: "general", fileName: "", mimeType: "application/pdf", sizeBytes: 0, uploadScene: "manual" })}>{t("新增文件")}</Button>}
                notice="此处仅显示已获权的文件记录，文件内容由原业务管理。"
                identity={(row, compact) => {
                  const { Icon, tone } = fileIconMeta(row.fileName, row.mimeType);
                  return <div className={styles.identity}>
                    <span className="uxd-symbol" data-tone={tone} aria-hidden="true"><Icon size={16} /></span>
                    <DataTableText primary={row.fileName} secondary={compact ? `${row.businessModule} · ${formatFileSize(row.sizeBytes)}` : row.id} />
                  </div>;
                }}
                columns={[
                  { title: t("所属模块"), render: (_, row) => `${row.businessModule} / ${row.businessType}` },
                  { title: t("类型"), dataIndex: "mimeType" },
                  { title: t("大小"), dataIndex: "sizeBytes", render: value => formatFileSize(value) },
                  { title: t("存储"), dataIndex: "storageProvider" }
                ]}
                facts={row => [
                  { key: "module", label: "业务模块", value: row.businessModule },
                  { key: "type", label: "业务类型", value: row.businessType },
                  { key: "business", label: "业务 ID", value: row.businessId },
                  { key: "scene", label: "上传场景", value: row.uploadScene },
                  { key: "mime", label: "MIME 类型", value: row.mimeType },
                  { key: "size", label: "大小", value: formatFileSize(row.sizeBytes) },
                  { key: "storage", label: "存储", value: row.storageProvider },
                  { key: "created", label: "创建时间", value: dateTime(row.createdAt) }
                ]} />
            </QueryState>
          },
          {
            key: "print",
            label: `${t("打印任务")} ${printJobs.data?.length ?? 0}`,
            children: <QueryState loading={printJobs.isLoading} error={printJobs.error} onRetry={() => printJobs.refetch({ throwOnError: true })}>
              <Table<PrintJobSummary>
                toolbarAction={<Button type="primary" icon={<PlusOutlined />} disabled={busy}
                  onClick={() => openEditor("print", { documentType: "rental_contract", templateCode: "default", businessType: "rental_order", businessId: "" })}>{t("新建打印任务")}</Button>}
                toolbarNote={<span className={styles.toolbarHint}><Info size={14} aria-hidden="true" /><span>{t("打印结果取决于当前 mock/reserved 提供方。")}</span></span>}
                locale={{ emptyText: <EmptyScene compact scene="empty" title={t("还没有打印任务")} /> }}
                rowKey="id" onRefresh={() => printJobs.refetch()} loading={printJobs.isLoading} refreshing={printJobs.isFetching}
                dataSource={printJobs.data ?? []}
                columns={[
                  {
                    title: t("任务"),
                    render: (_, record) => <div className={styles.identity}>
                      <span className="uxd-symbol" data-tone="neutral" aria-hidden="true"><Printer size={16} /></span>
                      <DataTableText primary={record.documentNo} secondary={record.documentType} />
                    </div>
                  },
                  { title: t("模板"), dataIndex: "templateCode" },
                  {
                    title: t("状态"),
                    dataIndex: "status",
                    render: value => {
                      const statusMeta = resolveStatusTone(value);
                      return <DataTableStatus variant={statusMeta.variant} tone={statusMeta.tone}>{value}</DataTableStatus>;
                    }
                  },
                  { title: t("创建时间"), dataIndex: "createdAt" }
                ]} />
            </QueryState>
          },
          {
            key: "jobs",
            label: jobs.data && !jobs.error ? `${t("处理记录")} ${jobs.data.length}` : t("处理记录"),
            children: <QueryState loading={jobs.isPending} error={jobs.error} onRetry={() => jobs.refetch({ throwOnError: true })}>
              <RecordList title="处理记录" heading="任务" empty="还没有异步任务" placeholder="任务类型或记录编号"
                rows={jobs.data ?? []} refreshing={jobs.isFetching} onRefresh={() => jobs.refetch()}
                fields={row => [row.id, row.jobType, row.businessId, row.businessType]}
                sources={row => row.businessType ? [row.businessType] : []}
                toolbarAction={<>
                  <Button icon={<PlayCircleOutlined />} loading={runDue.isPending} disabled={runJob.isPending}
                    onClick={() => { void runDue.submit(undefined).catch(() => undefined); }}>{t("执行到期任务")}</Button>
                  <Button type="primary" icon={<PlusOutlined />} disabled={busy}
                    onClick={() => openEditor("job", { jobType: "manual_job", businessType: "platform", businessId: "", scheduledAt: "" })}>{t("新建任务")}</Button>
                </>}
                notice="排入计划不表示任务已经执行。"
                detailNotice={() => "涉及原始资料时，请由发起人在原业务中核对。"}
                identity={row => <div className={styles.identity}>
                  <span className="uxd-symbol" data-tone={row.status === "running" ? undefined : "neutral"} aria-hidden="true"><Workflow size={16} /></span>
                  <DataTableText primary={row.jobType} secondary={row.id} />
                </div>}
                columns={[
                  { title: t("来源"), render: (_, row) => <DataTableText primary={row.businessType ?? "—"} secondary={row.businessId} /> },
                  { title: t("计划时间"), dataIndex: "scheduledAt", render: value => value ? dateTime(value) : t("立即") },
                  { title: t("更新时间"), dataIndex: "updatedAt", render: dateTime }
                ]}
                actions={row => <Button type="link" disabled={row.status === "running" || runJob.isPending || runDue.isPending}
                  onClick={() => { void runJob.submit(row.id).catch(() => undefined); }}>{t("执行")}</Button>}
                facts={row => [
                  { key: "type", label: "业务类型", value: row.businessType },
                  { key: "business", label: "业务 ID", value: row.businessId },
                  { key: "attempt", label: "尝试次数", value: row.attempt },
                  { key: "max", label: "最多尝试", value: row.maxAttempts },
                  { key: "created", label: "创建时间", value: dateTime(row.createdAt) },
                  { key: "scheduled", label: "计划时间", value: row.scheduledAt ? dateTime(row.scheduledAt) : t("立即") },
                  { key: "started", label: "开始时间", value: dateTime(row.startedAt) },
                  { key: "finished", label: "结束时间", value: dateTime(row.finishedAt) },
                  { key: "updated", label: "更新时间", value: dateTime(row.updatedAt) }
                ]} />
            </QueryState>
          },
          {
            key: "notifications",
            label: notifications.data && !notifications.error ? `${t("通知投递")} ${notifications.data.length}` : t("通知投递"),
            children: <QueryState loading={notifications.isPending} error={notifications.error} onRetry={() => notifications.refetch({ throwOnError: true })}>
              <RecordList title="投递详情" heading="通知事项" empty="还没有通知投递记录" placeholder="通知模板或记录编号"
                rows={notifications.data ?? []} refreshing={notifications.isFetching} onRefresh={() => notifications.refetch()}
                fields={row => [row.id, row.templateCode, row.businessType, row.businessId]}
                sources={row => row.channels} channels
                notice="通知送达后，阅读和办理情况请在原业务中核对。"
                detailNotice={row => ["delivery_uncertain", "delivery_pending"].includes(row.status)
                  ? "请按原投递编号核对渠道回执，避免重复提醒。" : undefined}
                identity={row => <div className={styles.identity}>
                  <span className="uxd-symbol" data-tone="neutral" aria-hidden="true"><Bell size={16} /></span>
                  <DataTableText primary={row.templateCode ?? row.businessType} secondary={row.id} />
                </div>}
                columns={[
                  { title: t("接收方"), dataIndex: "targetMasked", render: value => value || "—" },
                  { title: t("渠道"), dataIndex: "channels", render: channelsText },
                  { title: t("提供方"), dataIndex: "provider" },
                  { title: t("创建时间"), dataIndex: "createdAt", render: dateTime }
                ]}
                facts={row => [
                  { key: "target", label: "接收方", value: row.targetMasked || "—" },
                  { key: "channels", label: "渠道", value: channelsText(row.channels) },
                  { key: "provider", label: "提供方", value: row.provider },
                  { key: "type", label: "业务类型", value: row.businessType },
                  { key: "business", label: "业务 ID", value: row.businessId },
                  { key: "created", label: "创建时间", value: dateTime(row.createdAt) },
                  { key: "sent", label: "发送时间", value: dateTime(row.sentAt) }
                ]} />
            </QueryState>
          }
        ]} />
      }] : []),
    ]} /></ListSection>

    {dictionaryNumbers.overlay}

    {(open || busy) && <UnsavedChangesGuard dirty={extendedDirty && open && !busy} busy={busy} />}

    <Drawer
      presentation={isDialogEditor ? "dialog" : "side"}
      title={drawerMeta.title}
      headerDescription={drawerMeta.description}
      headerIcon={drawerMeta.icon}
      open={open}
      size={560}
      destroyOnHidden
      keyboard={!busy}
      maskClosable={!busy}
      onClose={closeEditor}
      extra={isDialogEditor ? drawerSaveButton : undefined}
      footer={isDialogEditor ? undefined : <div className={styles.drawerFooter}>
        <Button disabled={busy} onClick={closeEditor}>{t("取消")}</Button>
        {drawerSaveButton}
      </div>}
    >
      <Form id={extendedFormId} form={form} layout="vertical" disabled={busy}
        onValuesChange={() => setExtendedDirty(true)} onSubmitCapture={event => {
        event.preventDefault();
        event.stopPropagation();
        void boundForm.validateFields().then(saveEditor).catch(() => undefined);
      }}>
        {editor === "preset" && <>
          <Form.Item name="scopeKey" label={t("作用域")} rules={[{ required: true, message: t("请选择作用域") }]}>
            <Select loading={presetScopes.isFetching} options={(presetScopes.data ?? []).map((value) => ({ value, label: value }))} />
          </Form.Item>
          <Form.Item name="name" label={t("预设名称")} rules={[{ required: true, whitespace: true, message: t("请填写预设名称") }]}>
            <Input placeholder={t("例如：待处理、最近通知")} />
          </Form.Item>
          <Form.Item name="description" label={t("说明")}>
            <Input placeholder={t("选填")} />
          </Form.Item>
          <Form.Item name="filtersText" label={t("筛选条件 · JSON")} className={styles.monoArea}>
            <Input.TextArea rows={7} />
          </Form.Item>
          <div className={styles.switchRow}>
            <span className={styles.switchLabel}>{t("设为默认")}</span>
            <Form.Item name="isDefault" valuePropName="checked" noStyle><Switch /></Form.Item>
          </div>
          <p className={styles.inlineHint}><Info size={14} aria-hidden="true" /><span>{t("应用范围仍受原列表权限限制。")}</span></p>
        </>}
        {editor === "file" && <>
          <p className={styles.inlineHint}><Info size={14} aria-hidden="true" /><span>{t("这里登记文件元数据，真实上传仍取决于文件提供方。")}</span></p>
          <Row gutter={12}>
            <Col xs={24} sm={12}><Form.Item name="businessModule" label={t("业务模块")}><Input /></Form.Item></Col>
            <Col xs={24} sm={12}><Form.Item name="businessType" label={t("业务类型")}><Input /></Form.Item></Col>
          </Row>
          <Form.Item name="businessId" label={t("业务 ID")}><Input /></Form.Item>
          <Form.Item name="fileName" label={t("文件名")} rules={[{ required: true, whitespace: true, message: t("请填写文件名") }]}><Input /></Form.Item>
          <Row gutter={12}>
            <Col xs={24} sm={12}><Form.Item name="mimeType" label={t("MIME 类型")}><Input /></Form.Item></Col>
            <Col xs={24} sm={12}><Form.Item name="sizeBytes" label={t("大小")}><InputNumber min={0} style={{ width: "100%" }} /></Form.Item></Col>
          </Row>
          <Form.Item name="uploadScene" label={t("上传场景")}><Input /></Form.Item>
        </>}
        {editor === "print" && <>
          <Form.Item name="documentType" label={t("文档类型")}><Select options={["pickup_sheet", "return_sheet", "rental_contract", "invoice"].map((value) => ({ value, label: value }))} /></Form.Item>
          <Form.Item name="templateCode" label={t("模板编码")}><Input /></Form.Item>
          <Row gutter={12}>
            <Col xs={24} sm={12}><Form.Item name="businessType" label={t("业务类型")}><Input /></Form.Item></Col>
            <Col xs={24} sm={12}><Form.Item name="businessId" label={t("业务 ID")}><Input /></Form.Item></Col>
          </Row>
        </>}
        {editor === "job" && <>
          <Form.Item name="jobType" label={t("任务类型")}><Input /></Form.Item>
          <Row gutter={12}>
            <Col xs={24} sm={12}><Form.Item name="businessType" label={t("业务类型")}><Input /></Form.Item></Col>
            <Col xs={24} sm={12}><Form.Item name="businessId" label={t("业务 ID")}><Input /></Form.Item></Col>
          </Row>
          <Form.Item name="scheduledAt" label={t("计划时间")}><Input placeholder={t("ISO 时间，留空立即执行")} /></Form.Item>
        </>}
      </Form>
    </Drawer>

    <Modal open={discardExtended} title={t("放弃这次修改？")} okText={t("放弃并关闭")} cancelText={t("继续编辑")}
      onCancel={() => setDiscardExtended(false)} onOk={() => {
        setDiscardExtended(false);
        setExtendedDirty(false);
        owner.current.generation += 1;
        setOpen(false);
      }}>
      <p>{t("关闭后未保存的工具输入将丢失。")}</p>
    </Modal>

    <Modal
      open={Boolean(confirmDeletePreset)}
      width={440}
      closable={!presetDelete.isPending}
      keyboard={!presetDelete.isPending}
      maskClosable={!presetDelete.isPending}
      onCancel={() => { if (!presetDelete.isPending) setConfirmDeletePreset(undefined); }}
      title={confirmDeletePreset ? <span className={styles.confirmHeading}>
        <span className="uxd-symbol" data-tone="danger" aria-hidden="true"><Trash2 size={17} /></span>
        <span>{t("删除「")}{confirmDeletePreset.name}{t("」预设?")}</span>
      </span> : undefined}
      footer={<>
        <Button disabled={presetDelete.isPending} onClick={() => setConfirmDeletePreset(undefined)}>{t("取消")}</Button>
        <Button type="primary" danger loading={presetDelete.isPending} onClick={() => {
          if (confirmDeletePreset) void presetDelete.submit(confirmDeletePreset.id).catch(() => undefined);
        }}>{t("删除预设")}</Button>
      </>}
    >
      {confirmDeletePreset && <div className={styles.confirmBody}>
        <div className={styles.confirmCard}>
          <span className="uxd-symbol" data-tone="neutral" aria-hidden="true"><ListFilter size={16} /></span>
          <div className={styles.confirmCardText}>
            <strong>{confirmDeletePreset.scopeKey}</strong>
            <span>{confirmDeletePreset.updatedBy || user?.displayName || brandName} · {t("个人预设")}</span>
          </div>
        </div>
        <p className={styles.confirmHint}>{t("只会删除保存的筛选条件，原列表数据不受影响。")}</p>
      </div>}
    </Modal>
  </>;
}
