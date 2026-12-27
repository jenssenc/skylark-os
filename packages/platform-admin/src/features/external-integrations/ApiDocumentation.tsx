/** 当前宿主接口资料沿原请求／会话读取；只浏览和复制合同，不代发业务请求或取得凭据。 */
import { Activity, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, BookOpen, Dot } from "lucide-react";
import { SERVICE_IDENTITIES_PERMISSION } from "@rental-os/platform-contracts/service-identities";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { Alert, Button, Collapse, CopyButton, DataTableStatus, DataTableText, Input, ListFilterItem, ListSection, RecordDetailLayout, RecordFacts, Select, Table, useCompactList } from "../../components/ui";
import { QueryState } from "../../shell";
import { useAdminRuntime } from "../../runtime";
import { canManageExternalIntegrations } from "./client";
import { useExternalText } from "./shared";
import { apiObject, apiStrings, apiText, documentedOperations, operationDocument, readHostApiDocument, resolveApiObject,
  type ApiObject, type DocumentedOperation, type HostApiDocument } from "./api-document";
import styles from "./ExternalIntegrations.module.css";

function JsonDocument({ value, label }: { value: unknown; label: string }) {
  return <pre className={styles.document} tabIndex={0} aria-label={label}>{JSON.stringify(value, null, 2)}</pre>;
}
function useDocumentLabels() {
  const text = useExternalText();
  return {
    audience: (entry: DocumentedOperation) => ({ service: text("服务凭据", "Service credential"), operator: text("管理会话", "Operator session"),
      client: text("客户会话", "Client session"), public: text("公开入口", "Public entry"), protocol_entry: text("协议入口", "Protocol entry"),
      unspecified: text("按接口身份合同", "See identity contract") }[entry.audience] ?? entry.audience),
    state: (entry: DocumentedOperation) => entry.unavailable ? text("宿主标记不可用", "Unavailable on this host")
      : entry.incomplete ? text("文档有缺项", "Incomplete schema") : text("调用时核权", "Authorization required at call time")
  };
}
function MethodBadge({ method }: { method: string }) {
  const tone = method === "GET" ? "success" : method === "DELETE" ? "error" : "info";
  return <DataTableStatus variant="soft" tone={tone} icon={Dot}>{method}</DataTableStatus>;
}

function OperationDetails({ document, entry, onBack }: { document: HostApiDocument; entry: DocumentedOperation; onBack: () => void }) {
  const text = useExternalText(), labels = useDocumentLabels(), op = entry.operation;
  const { compact, toggle } = useCompactList();
  const requiredLabel = (required: boolean) => required ? text("必填", "Required") : text("可选", "Optional");
  const material = useMemo(() => operationDocument(document, entry), [document, entry]);
  const parameters = new Map<string, ApiObject>();
  for (const values of [entry.pathItem.parameters, op.parameters]) if (Array.isArray(values)) for (const value of values) {
    const parameter = resolveApiObject(document, value);
    if (parameter) parameters.set(`${apiText(parameter.in)}:${apiText(parameter.name)}`, parameter);
  }
  const body = resolveApiObject(document, op.requestBody), content = apiObject(body?.content);
  const schema = resolveApiObject(document, apiObject(content?.["application/json"])?.schema);
  const required = apiStrings(schema?.required);
  const fields = Object.entries(apiObject(schema?.properties) ?? {}).map(([name, value]) => {
    const field = resolveApiObject(document, value);
    return { name, required: required.includes(name), type: apiText(field?.type) || text("见完整定义", "See full definition"),
      description: apiText(field?.description), definition: value };
  });
  const authority = Object.fromEntries(Object.entries(op).filter(([key]) => key.startsWith("x-")));
  const responses = Object.entries(apiObject(op.responses) ?? {}).map(([status, value]) => ({ status,
    description: apiText(resolveApiObject(document, value)?.description) || text("见响应定义", "See response definition") }));
  const permissions = apiStrings(op["x-permissions"]);
  const rawMaterial = JSON.stringify(material.document, null, 2);
  const prefix = useId();
  const [active, setActive] = useState("identity");
  const [expanded, setExpanded] = useState<string[]>([]);
  const sections = [
    { key: "identity", title: text("调用身份", "Calling identity"), label: text("认证、权限与宿主声明", "Authentication, permissions and host declarations"),
      value: { security: op.security ?? document.security, ...authority } },
    { key: "request", title: text("请求定义", "Request"), label: text("完整请求定义", "Full request definition"),
      value: { parameters: entry.pathItem.parameters, operationParameters: op.parameters, requestBody: op.requestBody } },
    { key: "response", title: text("响应与失败处理", "Responses and recovery"), label: text("完整响应定义", "Full response definition"), value: op.responses },
    { key: "definitions", title: text("引用定义", "Referenced definitions"), label: text("引用定义", "Referenced definitions"), value: material.document.components ?? {} }
  ];
  const outline = text("页面目录", "On this page");
  const sectionContent: Record<string, ReactNode> = {
    identity: <>
      <ListSection title={sections[0].title}>
        <RecordFacts layout="rows" items={[
          { key: "identity", label: text("身份", "Identity"), value: labels.audience(entry) },
          ...(permissions.length ? [{ key: "permissions", label: text("访问要求", "Permissions"), value: permissions.map(code =>
            code === SERVICE_IDENTITIES_PERMISSION ? text("当前企业的集成管理权限", "Manage integrations in this tenant") : code).join(" · ") }] : []),
          { key: "state", label: text("文档状态", "Document status"), value: labels.state(entry) }
        ]} />
        {apiText(op.description) && <p className={styles.value}>{apiText(op.description)}</p>}
      </ListSection>
      {(entry.unavailable || entry.incomplete) && <Alert type="warning" title={text("此接口尚不能仅凭文档完成接入", "This document is not sufficient to integrate this operation")}
        description={text("先处理宿主不可用或 schema 缺项；调用仍须满足当前部署、身份、Core、对象和字段权限。", "Resolve host availability or schema gaps first; current deployment, identity, Core, object and field checks still apply.")} />}
      {entry.category === "service" && <Alert type="info" title={text("使用独立服务凭据", "Use a separate service credential")}
        description={text("请求携带 Authorization: Bearer <服务令牌> 和 X-Zelo-Tenant。租户标识只用于定位；还须匹配服务范围、负责人当前权限及对象字段。令牌只在创建或轮换时显示一次。", "Send Authorization: Bearer <service token> and X-Zelo-Tenant. The tenant header only locates the tenant; service scope, current owner authority and object fields are still checked. Tokens are shown once at creation or rotation.")} />}
    </>,
    request: <>
      {parameters.size > 0 && <ListSection title={text("路径、查询与请求头", "Path, query and headers")}><Table rowKey={row => `${row.in}:${row.name}`} pagination={false}
        dataSource={[...parameters.values()]} fixedColumns={compact}
        compactRow={compact ? row => <div className={styles.compactRow}>
          <strong>{apiText(row.name)}</strong>
          <span className={styles.note}>{apiText(row.in)} · {requiredLabel(row.required === true)}</span>
          <code className={styles.value}>{JSON.stringify(row.schema ?? row.content)}</code>
        </div> : undefined} columns={[
          { title: text("参数", "Parameter"), render: (_, row) => apiText(row.name) },
          { title: text("位置", "Location"), render: (_, row) => apiText(row.in) },
          { title: text("必填", "Required"), render: (_, row) => row.required === true ? text("是", "Yes") : text("否", "No") },
          { title: text("定义", "Definition"), render: (_, row) => <code className={styles.value}>{JSON.stringify(row.schema ?? row.content)}</code> }
        ]} /></ListSection>}
      {fields.length > 0 && <ListSection title={text("JSON 请求字段", "JSON request fields")}><Table rowKey="name" dataSource={fields} pagination={false}
        fixedColumns={compact} compactRow={compact ? row => <div className={styles.compactRow}>
          <strong>{row.name}</strong>
          <span className={styles.note}>{row.type} · {requiredLabel(row.required)}</span>
          {row.description && <p className={styles.value}>{row.description}</p>}
          <code className={styles.value}>{JSON.stringify(row.definition)}</code>
        </div> : undefined} columns={[
        { title: text("字段", "Field"), dataIndex: "name" }, { title: text("类型", "Type"), dataIndex: "type" },
        { title: text("必填", "Required"), render: (_, row) => row.required ? text("是", "Yes") : text("否", "No") },
        { title: text("说明与约束", "Description and constraints"), render: (_, row) => <>{row.description && <p className={styles.value}>{row.description}</p>}<code className={styles.value}>{JSON.stringify(row.definition)}</code></> }
      ]} /></ListSection>}
    </>,
    response: (
      <ListSection title={text("响应与失败处理", "Responses and recovery")}><p className={styles.note}>{text(
        "保留原操作号、requestId 和原收据引用。超时、取消或 5xx 不证明业务未执行；先在所属业务入口核对原结果，不换键重发。",
        "Keep the original operation ID, requestId and receipt reference. A timeout, cancellation or 5xx does not prove the action did not run; reconcile through the original business entry before any further action.")}</p>
        <Table rowKey="status" dataSource={responses} pagination={false} fixedColumns={compact}
          compactRow={compact ? row => <div className={styles.compactRow}>
            <strong>{row.status}</strong><span>{row.description}</span>
          </div> : undefined} columns={[
          { title: text("状态码", "Status"), dataIndex: "status" }, { title: text("原合同说明", "Contract description"), dataIndex: "description" }
        ]} /></ListSection>
    ),
    definitions: material.unresolved.length > 0 && <Alert type="warning" title={text("引用定义不完整，暂不可复制完整合同", "Unresolved definitions prevent copying a complete contract")}
      description={material.unresolved.join(" · ")} />
  };
  return <RecordDetailLayout title={entry.summary} onBack={onBack} header={<div className={styles.rowHead}>
    <Button type="text" icon={<ArrowLeft size={16} />} onClick={onBack}>{text("返回接口目录", "Back to API directory")}</Button>
    <div className={styles.actions}>
      {toggle}
      <CopyButton value={rawMaterial} label={text("复制接口合同", "Copy API contract")} iconOnly={false} disabled={material.unresolved.length > 0} />
    </div>
  </div>}>
    <div className={styles.contractHead}><MethodBadge method={entry.method} /><h2>{entry.path}</h2></div>
    {entry.summary !== entry.path && <p className={styles.note}>{entry.summary}</p>}
    <div className={styles.contractBody}>
      <nav className={styles.contractNav} aria-label={outline}>
        <h3><BookOpen size={16} aria-hidden="true" />{outline}</h3>
        <div className={styles.contractNavLinks}>
          {sections.map(({ key, title }) => <Button key={key} type={active === key ? "link" : "text"}
            aria-controls={prefix + key} aria-current={active === key ? "location" : undefined}
            onClick={event => {
              const section = event.currentTarget.ownerDocument.getElementById(prefix + key);
              setActive(key);
              if (key !== "identity" && !expanded.includes(key)) setExpanded([...expanded, key]);
              section?.focus({ preventScroll: true });
              section?.scrollIntoView({ block: "start", inline: "nearest" });
            }}>{title}</Button>)}
        </div>
      </nav>
      <div className={styles.stack}>
        {sections.map(({ key, title, label, value }) => (
          <section key={key} id={prefix + key} tabIndex={-1} aria-label={title} className={styles.contractAnchor}
            onFocus={() => setActive(key)}>
            {sectionContent[key]}
            <Collapse activeKey={expanded.includes(key) ? [key] : []} onChange={keys => {
              setActive(key);
              setExpanded(current => [...current.filter(value => value !== key), ...keys]);
            }} items={[{ key, label, children: <JsonDocument label={label} value={value} /> }]} />
          </section>
        ))}
      </div>
    </div>
  </RecordDetailLayout>;
}

export function ApiDocumentation({ onOpenServices }: { onOpenServices?: () => void }) {
  const runtime = useAdminRuntime(), text = useExternalText(), labels = useDocumentLabels(), [search, setSearch] = useSearchParams();
  const [query, setQuery] = useState(""), [category, setCategory] = useState("all"), [method, setMethod] = useState("all");
  const { compact, toggle } = useCompactList();
  const epoch = runtime.currentSessionEpoch();
  const document = useQuery({ queryKey: ["external", epoch, "openapi"], refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const active = AbortSignal.any([signal, runtime.currentSessionSignal()]);
      const current = () => !active.aborted && runtime.currentSessionEpoch() === epoch && runtime.getSession().sessionVerified
        && canManageExternalIntegrations(runtime.getSession().user);
      if (!current()) throw new DOMException("接口资料请求已失效", "AbortError");
      const result = await runtime.request<unknown>("/openapi.json", { signal: active, responseFormat: "raw-json" });
      if (!current()) throw new DOMException("接口资料响应已失效", "AbortError");
      return readHostApiDocument(result);
    } });
  const entries = useMemo(() => document.data ? documentedOperations(document.data) : [], [document.data]);
  const references = search.getAll("operation"), reference = references[0];
  const selected = references.length === 1 ? entries.find(entry => entry.id === reference) : undefined;
  const lastTrigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!references.length && lastTrigger.current) {
      lastTrigger.current.focus();
      lastTrigger.current = null;
    }
  }, [references.length]);
  const select = (id?: string) => {
    const session = runtime.getSession();
    if (runtime.currentSessionEpoch() !== epoch || !session.sessionVerified || !canManageExternalIntegrations(session.user)) return;
    const next = new URLSearchParams(search);
    if (id) next.set("operation", id);
    else next.delete("operation");
    setSearch(next);
  };
  const viewContract = (entry: DocumentedOperation) => <Button type="link" onClick={event => {
    lastTrigger.current = event.currentTarget;
    select(entry.id);
  }}>{text("查看合同", "View contract")}</Button>;
  const status = (entry: DocumentedOperation) => <DataTableStatus variant="soft"
    tone={entry.unavailable || entry.incomplete ? "warning" : "neutral"}>{labels.state(entry)}</DataTableStatus>;
  const normalized = query.trim().toLocaleLowerCase();
  const filtered = entries.filter(entry => (category === "all" || entry.category === category) && (method === "all" || entry.method === method)
    && `${entry.id} ${entry.summary} ${entry.group} ${apiText(entry.operation.operationId)}`.toLocaleLowerCase().includes(normalized));
  return <QueryState loading={document.isPending} error={document.error} onRetry={() => document.refetch({ throwOnError: true })}>
    {document.data && <div className={styles.stack}>
      {references.length > 0 && (selected ? <OperationDetails key={selected.id} document={document.data} entry={selected} onBack={() => select()} />
        : <Alert type="warning" title={text("当前文档中找不到该接口", "This operation is not in the current document")}
          action={<Button onClick={() => select()}>{text("返回接口目录", "Back to API directory")}</Button>} />)}
      <Activity mode={references.length ? "hidden" : "visible"}>
        <ListSection title={text("接口目录", "API directory")} controls={<>
          <ListFilterItem kind="search" width="search" label={text("搜索接口", "Search APIs")}><Input aria-label={text("搜索接口", "Search APIs")}
            placeholder={text("名称、路径或操作标识", "Name, path or operation ID")} value={query} onChange={event => setQuery(event.target.value)} allowClear /></ListFilterItem>
          <ListFilterItem label={text("调用身份", "Calling identity")} active={category !== "all"}><Select aria-label={text("调用身份", "Calling identity")} value={category} onChange={setCategory} options={[
            { value: "all", label: text("全部身份", "All identities") }, { value: "service", label: text("服务凭据", "Service credentials") },
            { value: "public", label: text("公开入口", "Public entries") }, { value: "other", label: text("其他身份", "Other identities") }
          ]} /></ListFilterItem>
          <ListFilterItem label={text("HTTP 方法", "HTTP method")} active={method !== "all"}><Select aria-label={text("HTTP 方法", "HTTP method")} value={method} onChange={setMethod}
            options={[{ value: "all", label: text("全部方法", "All methods") }, ...[...new Set(entries.map(entry => entry.method))].map(value => ({ value, label: value }))]} /></ListFilterItem>
        </>}><Table<DocumentedOperation> rowKey="id" dataSource={filtered} pagination={{ defaultPageSize: 20, showSizeChanger: true }}
          toolbarAction={toggle} fixedColumns={compact} compactRow={compact ? entry => <div className={styles.compactRow}>
            <div className={styles.actions}><MethodBadge method={entry.method} /><strong>{entry.summary}</strong></div>
            <span className={styles.note}>{entry.path}</span>
            <div className={styles.rowHead}>
              <span>{labels.audience(entry)}</span>{status(entry)}
              {viewContract(entry)}
            </div>
          </div> : undefined}
          refreshing={document.isFetching} onRefresh={() => document.refetch({ throwOnError: true })}
          locale={{ emptyText: category === "service" && !entries.some(entry => entry.category === "service")
            ? text("当前宿主未声明服务凭据接口", "This host declares no service credential endpoints") : text("没有符合条件的接口", "No matching operations") }} columns={[
            { title: text("方法", "Method"), dataIndex: "method", render: (_, entry) => <MethodBadge method={entry.method} /> },
            { title: text("接口", "Operation"), render: (_, entry) => <DataTableText primary={entry.summary} secondary={entry.path === entry.summary ? undefined : entry.path} /> },
            { title: text("调用身份", "Calling identity"), render: (_, entry) => labels.audience(entry) },
            { title: text("状态", "State"), render: (_, entry) => status(entry) },
            { title: text("操作", "Actions"), render: (_, entry) => viewContract(entry) }
          ]} /></ListSection>
        <section className={styles.policyCard}>
          <div className={styles.policyCardHead}><BookOpen size={16} aria-hidden="true" />{text("文档只提供接口说明", "API reference only")}</div>
          <p>{text("接口来自当前宿主的 OpenAPI 声明。调用时仍需核对身份、部署、对象与字段权限。这里不获取服务凭据，也不代发业务请求。", "This host’s OpenAPI document describes operations. Requests still require identity, deployment, object and field checks. This page neither retrieves credentials nor sends business requests.")}</p>
        </section>
        {onOpenServices && <div><Button type="link" onClick={onOpenServices}>
          {text("管理服务身份", "Manage service identities")}<ArrowUpRight size={14} aria-hidden="true" />
        </Button></div>}
      </Activity>
    </div>}
  </QueryState>;
}
