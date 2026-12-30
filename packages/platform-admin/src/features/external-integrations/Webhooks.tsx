/** Webhook配置、运输和业务回执分别呈现；unknown只提供原结果查询，不给重复业务执行按钮。 */
import { useSearchParams } from "react-router-dom";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownLeft, ArrowUpRight, GitBranch, Plus } from "lucide-react";
import { WebhookConnectionDefinitionSchema, WebhookIdSchema, webhookEventSource, type WebhookConnectionDefinition, type WebhookSubscription } from "@rental-os/core-contracts/external-webhooks";
import type { WebhookOverview, WebhookDeliverySummary, WebhookReceiptSummary } from "@rental-os/platform-contracts/external-webhooks";
import { ActionButton, Alert, Button, ConfirmAction, DataTableStatus, DataTableText, EmptyScene, Form, FormSection, Input, SaveButton, Segmented, Select, Table, useCompactList } from "../../components/ui";
import { QueryState } from "../../shell";
import { useLocale } from "../../app/locale";
import { useAdminRuntime } from "../../runtime";
import { UnsavedChangesGuard } from "../../components/UnsavedChangesGuard";
import { lookupDelivery, stateTone, useWebhookLabels, WebhookRecord } from "./WebhookRecord";
import { canManageExternalIntegrations, type WebhookRow, useExternalIntegrationsApi } from "./client";
import { CommandError, EditorBack, NumericField, OnceSecret, Pager, useExternalCommand, useExternalText } from "./shared";
import styles from "./ExternalIntegrations.module.css";

type HookForm = Omit<WebhookConnectionDefinition, "connectorId" | "connectorVersion" | "subscriptions"> & {
  connector: string; subscriptions: { event: string; fields: string[] }[] };
const eventKey = (event: WebhookSubscription) => `${webhookEventSource(event)}:${event.type}:${event.version}`;
function WebhookEditor({ row, overview, onSaved, onClose }: { row?: WebhookRow; overview: WebhookOverview<WebhookConnectionDefinition>;
  onSaved(secret: { id: string; value: string }): Promise<void>; onClose(): void }) {
  const text = useExternalText(), api = useExternalIntegrationsApi(), command = useExternalCommand();
  const [form] = Form.useForm<HookForm>(), [dirty, setDirty] = useState(false);
  const direction = Form.useWatch("direction", form) ?? row?.definition.direction ?? "outbound", selected = Form.useWatch("connector", form);
  const connector = overview.connectors.find(value => `${value.id}:${value.version}` === selected), events = connector?.events ?? [];
  const d = row?.definition;
  const initial: Partial<HookForm> = { ...d, connector: d ? `${d.connectorId}:${d.connectorVersion}` : undefined,
    direction: d?.direction ?? "outbound", maxAttempts: d?.maxAttempts ?? 3, backoffSeconds: d?.backoffSeconds ?? 30,
    lifetimeSeconds: d?.lifetimeSeconds ?? 86400, subscriptions: d?.subscriptions.map(event => ({ event: eventKey(event), fields: event.fields })) ?? [] };
  const save = (values: HookForm) => command.run(() => {
    const selectedConnector = overview.connectors.find(value => `${value.id}:${value.version}` === values.connector);
    const definition = WebhookConnectionDefinitionSchema.parse({ name: values.name, serviceId: values.serviceId,
      connectorId: selectedConnector?.id, connectorVersion: selectedConnector?.version, direction: values.direction,
      target: values.direction === "outbound" ? values.target : null, sourceConnectionId: values.direction === "inbound" ? values.sourceConnectionId : null,
      sourceVersion: values.direction === "inbound" ? values.sourceVersion : null,
      maxAttempts: values.maxAttempts, backoffSeconds: values.backoffSeconds, lifetimeSeconds: values.lifetimeSeconds,
      subscriptions: values.direction === "inbound" ? [] : values.subscriptions.map(selection => {
        const event = selectedConnector?.events.find(value => eventKey(value) === selection.event);
        return { ...event, fields: selection.fields ?? [] };
      }) });
    return api.saveWebhook(definition, row);
  }, async result => { setDirty(false); await onSaved({ id: result.signingKey.id, value: result.signingKey.secret }); });
  return <div className={styles.stack}><UnsavedChangesGuard dirty={dirty} busy={command.busy} /><CommandError value={command.error} />
    <p className={styles.note}>{text("保存产生新版本并停用连接。旧积压保留原目标，启用前请完成接收方的密钥配置。", "Saving creates a disabled version. Existing backlog retains its original target. Configure the recipient's signing key before enabling.")}</p>
    <Form name="external-webhook" form={form} layout="vertical" initialValues={initial} disabled={command.locked}
      onValuesChange={() => setDirty(true)} onFinish={values => { void save(values).catch(() => undefined); }} scrollToFirstError>
      <div className={styles.grid}><Form.Item name="name" label={text("连接名称", "Connection name")} rules={[{ required: true }]}><Input maxLength={100} /></Form.Item>
        <Form.Item name="direction" label={text("方向", "Direction")}><Select disabled={Boolean(row)} options={[{ value: "outbound", label: text("发送事件", "Send events") }, { value: "inbound", label: text("接收事件", "Receive events") }]}
          onChange={() => form.setFieldsValue({ connector: undefined, subscriptions: [] })} /></Form.Item>
        <Form.Item name="serviceId" label={text("服务身份编号", "Service identity ID")} rules={[{ required: true }]}
          extra={text("须是本租户有效服务身份，其范围仍由Core逐次核验。", "Use an active tenant service identity. The Core rechecks its scope for each operation.")}><Input maxLength={36} /></Form.Item>
        <Form.Item name="connector" label={text("已装配连接器", "Installed connector")} rules={[{ required: true }]}><Select
          options={overview.connectors.filter(value => value[direction]).map(value => ({ value: `${value.id}:${value.version}`, label: `${value.id} v${value.version}` }))}
          onChange={() => form.setFieldValue("subscriptions", [])} /></Form.Item></div>
      {direction === "outbound" ? <><Form.Item name="target" label={text("受控接收地址", "Trusted receiver URL")} rules={[{ required: true, type: "url" }]}
        extra={text("默认仅公开HTTPS，拒绝跳转、URL凭据和查询参数。", "Public HTTPS only by default. Redirects, URL credentials and query parameters are rejected.")}><Input type="url" /></Form.Item>
        <FormSection title={text("订阅事件与字段", "Subscribed events and fields")}><Form.List name="subscriptions" rules={[{ validator: async (_, value) => {
          if (!value?.length || value.length > 20) throw new Error(text("请选择1至20项事件", "Select 1–20 events"));
        } }]}>{(fields, { add, remove }, meta) => <>{fields.map(field => <section key={field.key} className={styles.scope}>
          <Form.Item name={[field.name, "event"]} label={text("来源事件", "Source event")} rules={[{ required: true }]}><Select
            options={events.map(event => ({ value: eventKey(event), label: `${webhookEventSource(event)} · ${event.type} v${event.version}` }))}
            onChange={() => form.setFieldValue(["subscriptions", field.name, "fields"], [])} /></Form.Item>
          <Form.Item noStyle shouldUpdate>{() => <Form.Item name={[field.name, "fields"]} label={text("发送字段", "Fields to send")}><Select mode="multiple"
            options={(events.find(event => eventKey(event) === form.getFieldValue(["subscriptions", field.name, "event"]))?.fields ?? []).map(value => ({ value, label: value }))} /></Form.Item>}</Form.Item>
          <Button onClick={() => { remove(field.name); setDirty(true); }}>{text("移除事件", "Remove event")}</Button>
        </section>)}<Form.ErrorList errors={meta.errors} /><Button disabled={!events.length || fields.length >= 20} onClick={() => { add({ fields: [] }); setDirty(true); }}>{text("添加事件", "Add event")}</Button></>}</Form.List></FormSection></>
        : <div className={styles.grid}><Form.Item name="sourceConnectionId" label={text("发送方连接编号", "Sender connection ID")} rules={[{ required: true }]}><Input maxLength={36} /></Form.Item>
          <NumericField name="sourceVersion" label={text("发送方目标版本", "Sender target version")} min={1} max={1000} /></div>}
      <FormSection title={text("投递边界", "Delivery limits")}><div className={styles.grid}>
        <NumericField name="maxAttempts" label={text("确定未发送时最多尝试", "Maximum attempts when proven unsent")} min={1} max={5} />
        <NumericField name="backoffSeconds" label={text("初始退避（秒）", "Initial backoff (seconds)")} min={1} max={3600} />
        <NumericField name="lifetimeSeconds" label={text("事件接收时效（秒）", "Event acceptance window (seconds)")} min={60} max={604800} />
      </div></FormSection><div className={styles.actions}><SaveButton form={form} label={text("保存连接", "Save connection")} pending={command.busy} disabled={command.uncertain} onSave={save} />
        <EditorBack dirty={dirty} busy={command.busy} onClose={onClose} /></div>
    </Form></div>;
}
function KeyEditor({ row, onSaved, onClose }: { row: WebhookRow; onSaved(secret?: { id: string; value: string }): Promise<void>; onClose(): void }) {
  const api = useExternalIntegrationsApi(), text = useExternalText(), command = useExternalCommand();
  const [form] = Form.useForm<{ overlapSeconds: number; id: string; secret: string }>(), inbound = row.definition.direction === "inbound";
  const [dirty, setDirty] = useState(false);
  const save = (values: { overlapSeconds: number; id: string; secret: string }) => inbound
    ? command.run(() => api.importWebhookKey(row, values.overlapSeconds, { id: values.id, secret: values.secret }), async () => {
      setDirty(false); form.resetFields(); await onSaved();
    })
    : command.run(() => api.rotateWebhook(row, values.overlapSeconds), async result => {
      setDirty(false); await onSaved({ id: result.key.id, value: result.key.secret });
    });
  return <div className={styles.stack}><UnsavedChangesGuard dirty={dirty} busy={command.busy} /><CommandError value={command.error} /><p>{row.definition.name}</p>
    <Form name="external-webhook-key" form={form} layout="vertical" initialValues={{ overlapSeconds: 0 }} disabled={command.locked}
      onValuesChange={() => setDirty(true)}
      onFinish={values => { void save(values).catch(() => undefined); }}>
      <NumericField name="overlapSeconds" label={text("旧密钥过渡（秒）", "Old signing key overlap (seconds)")} min={0} max={600} />
      {inbound && <><Form.Item name="id" label={text("发送方密钥编号", "Sender signing key ID")} rules={[{ required: true, len: 36 }]}><Input /></Form.Item>
        <Form.Item name="secret" label={text("发送方签名密钥", "Sender signing secret")} rules={[{ required: true, len: 43 }]}><Input.Password autoComplete="new-password" /></Form.Item></>}
      <div className={styles.actions}><SaveButton form={form} label={text(inbound ? "导入签名密钥" : "轮换签名密钥", inbound ? "Import signing key" : "Rotate signing key")}
        pending={command.busy} disabled={command.uncertain} onSave={save} /><EditorBack dirty={dirty} busy={command.busy} onClose={onClose} /></div>
    </Form></div>;
}
export function Webhooks() {
  const text = useExternalText(), api = useExternalIntegrationsApi(), runtime = useAdminRuntime(), command = useExternalCommand();
  const { narrow, compact, toggle } = useCompactList();
  const { locale } = useLocale();
  const receiptLookup = useExternalCommand(true, "read_original_result");
  const [lookupId, setLookupId] = useState<string>();
  const [search, setSearch] = useSearchParams(), { state } = useWebhookLabels();
  const views = search.getAll("view"), sections = search.getAll("section"), records = search.getAll("record");
  const view = sections[0] ?? "connections", recordId = records[0]?.toLowerCase();
  const valid = views.length <= 1 && sections.length <= 1 && ["connections", "deliveries", "receipts"].includes(view)
    && records.length <= 1 && (!records.length || views[0] === "webhooks" && view !== "connections" && WebhookIdSchema.safeParse(recordId).success);
  const [editor, setEditor] = useState<WebhookRow | "new">(), [keyEditor, setKeyEditor] = useState<WebhookRow>();
  const [secret, setSecret] = useState<{ id: string; value: string }>(), [cursors, setCursors] = useState<Record<string, string[]>>({});
  const cursor = cursors[view]?.at(-1), epoch = runtime.currentSessionEpoch();
  const overview = useQuery({ queryKey: ["external", epoch, "webhooks"], queryFn: ({ signal }) => api.webhooks(signal), enabled: valid && !recordId, refetchOnWindowFocus: false, meta: { liveRefresh: false } });
  const deliveries = useQuery({ queryKey: ["external", epoch, "deliveries", cursor], queryFn: ({ signal }) => api.deliveries(signal, cursor), enabled: valid && !recordId && view === "deliveries", refetchOnWindowFocus: false, meta: { liveRefresh: false } });
  const receipts = useQuery({ queryKey: ["external", epoch, "receipts", cursor], queryFn: ({ signal }) => api.receipts(signal, cursor), enabled: valid && !recordId && view === "receipts", refetchOnWindowFocus: false, meta: { liveRefresh: false } });
  const refresh = async () => {
    const reads: Promise<unknown>[] = [overview.refetch({ throwOnError: true })];
    if (view === "deliveries") reads.push(deliveries.refetch({ throwOnError: true }));
    if (view === "receipts") reads.push(receipts.refetch({ throwOnError: true }));
    await Promise.all(reads);
  };
  const saved = async (issued?: { id: string; value: string }) => { setEditor(undefined); setKeyEditor(undefined); setSecret(issued); await refresh(); };
  const locate = (section: string, id?: string) => {
    const session = runtime.getSession();
    if (runtime.currentSessionEpoch() !== epoch || !session.sessionVerified || !canManageExternalIntegrations(session.user)) return;
    setSecret(undefined);
    setSearch({ view: "webhooks", section, ...(id ? { record: id } : {}) });
  };
  if (!valid) return <div className={styles.stack}><Alert type="warning" title={text("Webhook 记录地址无效", "Invalid Webhook record reference")} />
    <Button onClick={() => locate("connections")}>{text("返回连接配置", "Back to connections")}</Button></div>;
  if (editor && overview.data) return <WebhookEditor row={editor === "new" ? undefined : editor} overview={overview.data} onSaved={saved} onClose={() => setEditor(undefined)} />;
  if (keyEditor) return <KeyEditor row={keyEditor} onSaved={saved} onClose={() => setKeyEditor(undefined)} />;
  const list = view === "deliveries" ? deliveries : receipts;
  // 连接可在投递后改名，旧版本只显示原连接编号。
  const targetName = (row: WebhookDeliverySummary | WebhookReceiptSummary) => {
    const match = overview.isSuccess && overview.data.items.find(item => item.id === row.connectionId && item.version === row.targetVersion);
    return match ? match.definition.name : row.connectionId;
  };
  const receivedTime = new Intl.DateTimeFormat(locale, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const receivedAt = (row: WebhookReceiptSummary) => <time dateTime={row.receivedAt} title={row.receivedAt}>{receivedTime.format(new Date(row.receivedAt))}</time>;
  const receiptStatus = (row: WebhookReceiptSummary) => {
    const status = row.state === "accepted" ? "pending" : row.state;
    return <DataTableStatus variant="soft" tone={stateTone(status)}>{state(status)}</DataTableStatus>;
  };
  // 核对只读取该投递的原回执。超时可按同一编号重查，不能解除推进投递或编辑连接的写入锁。
  const lookupDisabled = command.busy || receiptLookup.busy || !deliveries.isSuccess || deliveries.isFetching;
  const readReceipt = (row: WebhookDeliverySummary) => receiptLookup.run(async () => {
    if (lookupDisabled || row.recovery !== "read_original_result") throw new Error("receipt_lookup_unavailable");
    setLookupId(row.id);
    await lookupDelivery(api, row.id);
  }, async () => { await deliveries.refetch({ throwOnError: true }); });
  const connectionName = (row: WebhookRow) => {
    const inbound = row.definition.direction === "inbound";
    return <div className={styles.identityCell}>
      <span className="uxd-symbol" data-tone={row.enabled ? (inbound ? "jade" : undefined) : "violet"} aria-hidden="true">
        {inbound ? <ArrowDownLeft size={16} /> : <ArrowUpRight size={16} />}
      </span>
      <DataTableText primary={row.definition.name} secondary={`${row.id} · v${row.version}`} />
    </div>;
  };
  const direction = (row: WebhookRow) => text(row.definition.direction === "inbound" ? "入站" : "出站", row.definition.direction);
  const connectionState = (row: WebhookRow) => <DataTableStatus variant="soft" tone={row.enabled ? "success" : "neutral"}>
    {text(row.enabled ? "已启用" : "已停用", row.enabled ? "Enabled" : "Disabled")}
  </DataTableStatus>;
  const connectionActions = (row: WebhookRow) => <div className={styles.actions}>
    <Button type="link" style={{ paddingInline: 4 }} disabled={command.locked || !overview.isSuccess}
      onClick={() => { setSecret(undefined); setEditor(row); }}>{text("查看与编辑", "View and edit")}</Button>
    <Button type="link" style={{ paddingInline: 4 }} disabled={command.locked || !overview.isSuccess}
      onClick={() => { setSecret(undefined); setKeyEditor(row); }}>{text("签名密钥", "Signing key")}</Button>
    <ConfirmAction tone={row.enabled ? "danger" : "neutral"} disabled={command.locked || !overview.isSuccess}
      label={text(row.enabled ? "停用" : "启用", row.enabled ? "Disable" : "Enable")}
      onConfirm={() => command.run(() => api.enableWebhook(row, !row.enabled), refresh)} />
  </div>;
  const deliveryActions = (row: WebhookDeliverySummary) => <div className={styles.actions}>
    <Button type="link" size="small" style={{ paddingInline: 4 }} disabled={lookupDisabled} onClick={() => locate("deliveries", row.id)}>
      {text("查看详情", "Details")}
    </Button>
    {row.recovery === "read_original_result" && <ActionButton variant="secondary"
      label={text("查询原结果", "Read original result")} successLabel={text("已查到回执", "Receipt found")} disabled={lookupDisabled} onAction={() => readReceipt(row)} />}
    {lookupId === row.id && !recordId && <CommandError value={receiptLookup.error} />}
  </div>;
  const receiptAction = (row: WebhookReceiptSummary) => <div className={styles.actions}>
    <Button type="link" size="small" style={{ paddingInline: 4 }} disabled={command.busy || !receipts.isSuccess || receipts.isFetching}
      onClick={() => locate("receipts", row.id)}>{text("查看详情", "Details")}</Button>
    {["accepted", "unknown"].includes(row.state)
    && <ConfirmAction tone="neutral" disabled={command.locked || !receipts.isSuccess || receipts.isFetching}
      doneLabel={text("已收到处理状态", "Status received")}
      label={text(row.recovery === "read_original_result" ? "核对原结果" : "处理已接收报文", row.recovery === "read_original_result" ? "Read original result" : "Process received message")}
      onConfirm={() => command.run(() => api.processWebhook(row.id), refresh)} />}
  </div>;
  return <div className={styles.stack}><CommandError value={command.error} />{secret && <OnceSecret {...secret} onClose={() => setSecret(undefined)} />}
    <div className={styles.sectionBar}>
      <Segmented aria-label="Webhook" value={view} onChange={value => locate(String(value))}
        options={[
          { value: "connections", label: text("连接配置", "Connections") },
          { value: "deliveries", label: text("出站投递", "Outbound deliveries") },
          { value: "receipts", label: text("入站回执", "Inbound receipts") },
        ]} />
      <div className={styles.actions}>
        <ActionButton variant="secondary" label={text("刷新原记录", "Refresh original records")} onAction={refresh} />
        {view === "deliveries" && <ConfirmAction tone="neutral" label={text("推进一轮投递", "Advance one delivery cycle")} disabled={command.locked || lookupDisabled} onConfirm={() => command.run(api.advanceWebhooks, refresh)} />}
        {view === "connections" && <Button type="primary" icon={<Plus size={15} />} disabled={command.locked || !overview.isSuccess || !overview.data.connectors.length} onClick={() => { setSecret(undefined); setEditor("new"); }}>{text("新建连接", "New connection")}</Button>}
      </div>
    </div>
    {view === "connections" ? <QueryState loading={overview.isPending} error={overview.error} onRetry={refresh}>
      {!overview.data?.connectors.length && <Alert type="info" title={text("当前宿主未装配Webhook连接器", "No Webhook connector is installed")} />}
      <Table<WebhookRow> rowKey="id" dataSource={overview.data?.items ?? []} pagination={false}
        onRefresh={refresh} refreshing={overview.isFetching}
        locale={{ emptyText: <EmptyScene compact scene="empty" title={text("还没有 Webhook 连接", "No Webhook connections")} /> }}
        toolbarAction={toggle} fixedColumns={compact} compactRow={compact ? row => <div className={styles.compactRow}>
          {connectionName(row)}
          <div className={styles.rowHead}>{direction(row)}{connectionState(row)}</div>
          {connectionActions(row)}
        </div> : undefined}
        columns={[
          { title: text("连接", "Connection"), render: (_, row) => connectionName(row) },
          { title: text("方向", "Direction"), render: (_, row) => direction(row) },
          { title: text("状态", "Status"), render: (_, row) => connectionState(row) },
          { title: text("操作", "Actions"), render: (_, row) => connectionActions(row) }
        ]} />
      <section className={styles.policyCard} aria-label={text("编辑连接会产生新版本并停用连接", "Editing creates a new disabled version")}>
        <div className={styles.policyCardHead}>
          <GitBranch size={16} aria-hidden="true" />
          <span>{text("编辑连接会产生新版本并停用连接", "Editing creates a new disabled version")}</span>
        </div>
        <p>{text("旧积压仍指向原来版本的目标。启用前，请先完成接收方密钥配置。", "Existing backlog keeps its original target. Configure the recipient signing key before enabling.")}</p>
      </section>
      <div>
        <button type="button" className={styles.inlineLink} onClick={() => locate("deliveries")}>
          <span>{text("查看出站投递", "View outbound deliveries")}</span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </div>
    </QueryState> : <QueryState loading={list.isPending} error={list.error} transitionKey={view} onRetry={refresh}>
      <p className={styles.note}>{text("已接收表示报文已持久保存，业务完成以原结果为准。结果待核时只查询原键。", "Accepted means durable receipt. Business completion comes from the original result. Unknown outcomes are queried by their original key.")}</p>
      {view === "deliveries" ? <Table<WebhookDeliverySummary> rowKey="id" dataSource={deliveries.data?.items ?? []} pagination={false}
        onRefresh={refresh} refreshing={deliveries.isFetching}
        locale={{ emptyText: text("暂无出站投递", "No outbound deliveries") }}
        toolbarAction={toggle} fixedColumns={compact} compactRow={compact ? row => <div className={styles.compactRow}>
          <div className={styles.rowHead}>
            <strong>{row.id}</strong>
            <DataTableStatus variant="soft" tone={stateTone(row.state)}>{state(row.state)}</DataTableStatus>
          </div>
          <span className={styles.note}>{targetName(row)} · v{row.targetVersion} · {text("尝试", "Attempts")} {row.attempt}</span>
          <div className={styles.rowHead}>
            <span>{text("业务结果", "Business result")}</span>
            <DataTableStatus variant="soft" tone={stateTone(row.business)}>{state(row.business)}</DataTableStatus>
          </div>
          {deliveryActions(row)}
        </div> : undefined} columns={[
        { title: text("投递编号", "Delivery ID"), dataIndex: "id", render: (_, row) => <DataTableText primary={row.id} secondary={targetName(row)} /> },
        { title: text("目标版本", "Target version"), dataIndex: "targetVersion", render: (_, row) => `v${row.targetVersion}` },
        { title: text("运输状态", "Transport"), render: (_, row) => <DataTableStatus variant="soft" tone={stateTone(row.state)}>{state(row.state)}</DataTableStatus> },
        { title: text("业务结果", "Business result"), render: (_, row) => <DataTableStatus variant="soft" tone={stateTone(row.business)}>{state(row.business)}</DataTableStatus> },
        { title: text("尝试", "Attempts"), dataIndex: "attempt" },
        {
          title: text("操作", "Actions"),
          render: (_, row) => deliveryActions(row),
        }
      ]} /> : <Table<WebhookReceiptSummary> rowKey="id" dataSource={receipts.data?.items ?? []} pagination={false}
        onRefresh={refresh} refreshing={receipts.isFetching}
        locale={{ emptyText: text("暂无入站回执", "No inbound receipts") }}
        toolbarAction={toggle} fixedColumns={compact} compactRow={compact ? row => <div className={styles.compactRow}>
          <strong>{row.id}</strong>
          <div className={styles.rowHead}>
            {receivedAt(row)}{receiptStatus(row)}
          </div>
          <div className={styles.rowHead}>
            <span>{targetName(row)} · v{row.targetVersion}</span>{receiptAction(row)}
          </div>
        </div> : undefined} columns={[
        { title: text("回执编号", "Receipt ID"), dataIndex: "id" },
        { title: text("连接", "Connection"), dataIndex: "connectionId", render: (_, row) => targetName(row) },
        { title: text("业务状态", "Business state"), dataIndex: "state", render: (_, row) => receiptStatus(row) },
        { title: text("接收时间", "Received"), dataIndex: "receivedAt", render: (_, row) => receivedAt(row) },
        { title: text("操作", "Actions"), render: (_, row) => receiptAction(row) }
      ]} />}
      <Pager next={list.data?.nextCursor} previous={Boolean(cursor)} onPrevious={() => setCursors(value => ({ ...value, [view]: value[view]?.slice(0, -1) ?? [] }))}
        onNext={() => { if (list.data?.nextCursor) setCursors(value => ({ ...value, [view]: [...(value[view] ?? []), list.data!.nextCursor!] })); }} />
    </QueryState>}
    {recordId && (view === "deliveries" || view === "receipts") && <WebhookRecord key={`${view}:${recordId}`}
      kind={view} id={recordId} narrow={narrow} onClose={() => locate(view)} />}
  </div>;
}
