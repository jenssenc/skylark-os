/** 人工核实开票依据集中页。已知主体/金额读取原费用，缺失税务事实人工填写，保存追加原收据与版本。 */
import { useFinanceObserver, FinanceObserverNotice } from "../directory-shared";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import { Alert, Button, CorePage, Form, Input, QueryState, Select, UnsavedChangesGuard, useCoreForm, useCoreRequest, useCoreSession, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { DataTableMoney, FormSection, ListSection, RecordFacts, Table } from "@rental-os/platform-admin/ui";
import { ConfirmInvoiceBasis, InvoiceBasisPreparationSchema, InvoiceBasisHistorySchema, InvoiceId } from "../../src/invoices/contracts";
import { InvoiceQuotaReadSchema } from "../../src/invoices/quota-read-contracts";
import { InvoiceReceiptSchema } from "../../src/invoices/receipts";
import { enterpriseOperationFailure, useEnterpriseOperation } from "../operations";
import { ConfirmedChargeSelect } from "../settlements/charge-select";
import { invoiceChargeRequestDestination } from "./charge-flow";
import { at, destination, invoicePath, options, permit, useInvoiceNavigation } from "./shared";
type Values = z.infer<typeof ConfirmInvoiceBasis>;
type Submission = Pick<Values, "operationId" | "sourceFingerprint" | "expectedChargeRevision" | "expectedVersion">;
export function InvoiceBasisLaunch({ enterpriseId }: { enterpriseId: string }) {
  const [id, setId] = useState(""), { navigate } = useInvoiceNavigation();
  return <ListSection title="人工核实开票依据"><ConfirmedChargeSelect enterpriseId={enterpriseId} value={id || undefined} onChange={value => setId(value ?? "")} />
    <Button disabled={!InvoiceId.safeParse(id).success} onClick={() => navigate("invoice-basis", { enterpriseId, recordId: id })}>核对原费用与开票资料</Button></ListSection>;
}
export function InvoiceBasisPage() {
  return useFinanceObserver() ? <FinanceObserverNotice pageId="invoices-enterprise" /> : <EnterpriseInvoiceBasisPage />;
}
function EnterpriseInvoiceBasisPage() {
  const { params, can } = useInvoiceNavigation(), { queryKey } = useCoreRequest(), session = useCoreSession();
  if (!session.isCurrent("multimodal") || !session.data?.tenantId || !can("invoices:read"))
    return <Alert type="warning" title="当前身份不能读取开票依据，请核对任职及权限" />;
  return <InvoiceBasisEditor key={JSON.stringify([queryKey, session.data.subjectId, params.enterpriseId, params.recordId])}
    enterpriseId={params.enterpriseId} recordId={params.recordId} />;
}
function InvoiceBasisBalance({ basis, sourceFingerprint }: { basis: z.infer<typeof InvoiceBasisHistorySchema>[number]; sourceFingerprint: string }) {
  const { request, queryKey } = useCoreRequest();
  const { enterpriseId, chargeId, tenantId } = basis, incoming = basis.basis.direction === "incoming";
  const session = useCoreSession(), { can } = useInvoiceNavigation();
  const [state, setState] = useState<"idle" | "requested" | "checked">("idle");
  const readable = () => session.isCurrent("multimodal") && session.data?.tenantId === tenantId && can("invoices:read");
  const query = useQuery({ queryKey: [...queryKey, "invoice-basis-balance", enterpriseId, chargeId, basis.id, sourceFingerprint], enabled: false,
    queryFn: async ({ signal }) => {
      if (!readable()) throw new Error("当前身份不能读取原费用票据余额");
      const value = InvoiceQuotaReadSchema.parse(await request(invoicePath(enterpriseId, `quotas/${chargeId}`), { signal }));
      if (!readable() || value.chargeId !== chargeId) throw new Error("票据余额与当前身份或原费用不一致");
      return value;
    } });
  const check = async () => {
    if (!readable()) return;
    setState("requested");
    const result = await query.refetch();
    if (result.isSuccess && readable()) setState("checked");
  };
  if (!readable()) return null;
  const value = state === "checked" && query.isSuccess && !query.error && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const money = (amount: string) => <DataTableMoney formatted={`CNY ${amount}`} />;
  return <ListSection title={incoming ? "本费用来票余额" : "本费用开票余额"}>
    <Button disabled={query.isFetching} onClick={check}>核对当前票据余额</Button>
    {query.fetchStatus === "paused" && <Alert type="warning" title="当前读取已暂停" description="恢复连接后重新核对原费用。" />}
    {state !== "idle" && <QueryState loading={query.isFetching} error={query.error} onRetry={check}>{value && <RecordFacts items={[
      { key: "eligible", label: incoming ? "已核来票依据含税额" : "已核开票依据含税额", value: money(value.eligible.gross) },
      { key: "blue", label: "已匹配蓝票原额", value: money(value.blue.gross) }, { key: "red", label: "已匹配红票原额", value: money(value.red.gross) },
      { key: "net", label: "原未税余额", value: money(value.available.net) }, { key: "tax", label: "原税额余额", value: money(value.available.tax) },
      { key: "gross", label: "含税余额／负值差异", value: money(value.available.gross) },
      ...(!incoming ? [{ key: "held", label: "在途开票占用", value: money(value.reserved.gross) },
        { key: "limit", label: "扣除争议后新增蓝票含税上限", value: value.dispute ? money(value.dispute.availableGross) : "尚未核实" }] : []),
      ...(value.reasons.length ? [{ key: "reasons", label: "待核事项", value: value.reasons.join("；"), wide: true }] : [])
    ]} />}</QueryState>}
  </ListSection>;
}
function InvoiceBasisEditor({ enterpriseId, recordId }: { enterpriseId: string; recordId: string }) {
  const { request, queryKey } = useCoreRequest(), { can } = useInvoiceNavigation(), [form] = Form.useForm<Values>(), operation = useEnterpriseOperation(enterpriseId);
  const session = useCoreSession(), tenantId = session.data?.tenantId, [baseline, setBaseline] = useState<string>();
  const belongs = (row: z.infer<typeof InvoiceBasisHistorySchema>[number]) => row.tenantId === tenantId && row.enterpriseId === enterpriseId
    && row.chargeId === recordId && row.basis.tenantId === tenantId && row.basis.enterpriseId === enterpriseId && row.basis.chargeId === recordId
    && row.basis.sourceVersion === row.id && row.revision === 1;
  const query = useQuery({ queryKey: [...queryKey, "invoice-basis-preparation", enterpriseId, recordId], meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
    const value = InvoiceBasisPreparationSchema.parse(await request(invoicePath(enterpriseId, `basis/${recordId}/preparation`), { signal }));
    if (value.chargeId !== recordId || value.latest && !belongs(value.latest)) throw new Error("开票依据与本企业原费用不一致");
    return value;
  } });
  const history = useQuery({ queryKey: [...queryKey, "invoice-basis-history", enterpriseId, recordId], queryFn: async ({ signal }) => {
    const rows = InvoiceBasisHistorySchema.parse(await request(invoicePath(enterpriseId, `basis/${recordId}/history`), { signal }));
    if (!rows.every(belongs)) throw new Error("开票历史与本企业原费用不一致");
    return rows;
  } });
  const unavailable = !query.isSuccess || query.isPlaceholderData || query.fetchStatus !== "idle" || Boolean(query.error);
  const source = !unavailable && query.data ? JSON.stringify([query.data.sourceFingerprint, query.data.chargeRevision, query.data.latest?.id, query.data.latest?.version]) : undefined;
  const changed = Boolean(source && baseline && source !== baseline), receipt = operation.receipt;
  const [submitted, setSubmitted] = useState<Submission>();
  // 原操作定位按企业和页面保留，恢复时还要核对当前费用及本次提交的版本。
  const verified = (raw: unknown, expected?: Submission) => {
    const parsed = InvoiceReceiptSchema.safeParse(raw);
    if (!parsed.success || parsed.data.enterprise.tenantId !== tenantId || parsed.data.enterprise.id !== enterpriseId
      || parsed.data.invoice.kind !== "basis" || !belongs(parsed.data.invoice.value)) return;
    const saved = parsed.data.invoice.value;
    if (expected && (parsed.data.operationId !== expected.operationId || saved.sourceFingerprint !== expected.sourceFingerprint
      || saved.version !== expected.expectedVersion + 1 || saved.basis.chargeRevision !== expected.expectedChargeRevision)) return;
    return saved;
  };
  const recorded = receipt && verified(receipt, submitted);
  const blocked = !source || !baseline || changed || !operation.ready || operation.busy || operation.unknown || Boolean(receipt) || !can("invoices:review");
  const editor = useCoreForm({ form, permissions: permit("invoices:review"), disabled: blocked, onSave: async values => {
    if (blocked || !query.data || !session.isCurrent("multimodal") || !can("invoices:read")) throw new Error("请先重新核对原费用和税务依据");
    const tax = { ...values.tax, rate: values.tax?.rate || null }, header = { ...values.header, currency: "CNY", agencyEvidence: values.header?.agencyEvidence || null };
    for (const role of ["seller", "buyer"] as const) header[role] = { ...header[role], taxId: header[role]?.taxId || null, addressAndPhone: header[role]?.addressAndPhone || "", bankDetails: header[role]?.bankDetails || "" };
    const parsed = ConfirmInvoiceBasis.parse({ ...values, header, tax, operationId: crypto.randomUUID(), chargeId: recordId, expectedChargeRevision: query.data.chargeRevision,
      expectedVersion: query.data.latest?.version ?? 0, sourceFingerprint: query.data.sourceFingerprint });
    const { operationId, ...body } = parsed;
    setSubmitted({ operationId, sourceFingerprint: parsed.sourceFingerprint, expectedChargeRevision: parsed.expectedChargeRevision, expectedVersion: parsed.expectedVersion });
    const result = await operation.execute(invoicePath(enterpriseId, "verified-bases"), body, operationId);
    if (!verified(result, parsed)) throw new Error("返回的开票依据与本次核实版本不符，请核对原收据");
    return result;
  } });
  const locked = blocked || editor.busy;
  useEffect(() => {
    if (baseline || !source || !query.data) return;
    const data = query.data;
    // 上一版本只供历史核对；缺失的当前税务身份、票种、渠道不从旧配置或默认值推定。
    form.setFieldsValue({ serviceName: data.serviceName, unit: data.unit ?? undefined, quantity: data.quantity ?? undefined, eligible: data.amounts, tax: data.tax ?? undefined, priceBasis: data.priceBasis ?? undefined,
      header: { currency: "CNY", agencyEvidence: null, seller: { ...data.seller, taxpayerIdentity: data.sellerTaxpayerIdentity ?? undefined, addressAndPhone: "", bankDetails: "" },
        buyer: { ...data.buyer, addressAndPhone: "", bankDetails: "" } } }); editor.markClean(); setBaseline(source);
  }, [query.data, source, baseline]);
  const text = (name: (string | number)[], label: string, required = true, fixed = false) => <Form.Item name={name} label={label} rules={[{ required }]}><Input disabled={locked || fixed} /></Form.Item>;
  const select = (name: (string | number)[], label: string, choices: Record<string, string>, fixed = false) => <Form.Item name={name} label={label} rules={[{ required: true }]}><Select disabled={locked || fixed} options={options(choices)} /></Form.Item>;
  const actions: CoreAdminPageAction<Values>[] = [{ id: "back", kind: "navigate", label: "返回票据", slot: "navigation", to: destination("invoices-enterprise", { enterpriseId }) }];
  if (!operation.unknown && !receipt) actions.push({ id: "refresh", kind: "command", label: "刷新原费用", slot: "tools", intent: "refresh", permissions: permit("invoices:read"),
    disabled: editor.busy || operation.busy || query.isFetching, execute: () => query.refetch({ throwOnError: true }) });
  const confirmed = receipt ? recorded : query.data?.latest;
  const currentBasis = !unavailable && confirmed && confirmed.sourceFingerprint === query.data?.sourceFingerprint
    && confirmed.basis.chargeRevision === query.data.chargeRevision && (query.data.latest?.id === confirmed.id
      || submitted && recorded && (query.data.latest?.version ?? 0) === submitted.expectedVersion) ? confirmed : undefined;
  if (currentBasis?.basis.direction === "outgoing")
    actions.push({ id: "request-from-charge", kind: "navigate", label: "准备本费用开票申请", permissions: permit("invoices:prepare"),
      disabled: editor.busy || operation.busy || operation.unknown, to: invoiceChargeRequestDestination(enterpriseId, currentBasis.chargeId) });
  if (operation.unknown) actions.push({ id: "read-original", kind: "command", label: "核对原提交", disabled: operation.busy, execute: async () => {
    const result = await operation.reconcile();
    if (verified(result, submitted)) editor.markClean();
    return result;
  } });
  else if (changed && !receipt) actions.push({ id: "reload", kind: "command", label: "按最新依据重新填写", disabled: editor.busy || operation.busy,
    confirmation: { default: "放弃尚未保存的输入，按最新原费用和税务依据重新填写？" }, execute: async () => {
      await query.refetch({ throwOnError: true }); form.resetFields(); setBaseline(undefined);
    } });
  else if (!receipt) actions.push({ id: "confirm", kind: "command", label: "确认开票依据", emphasis: "primary", permissions: permit("invoices:review"), disabled: locked,
    confirmation: { default: "确认已按真实费用和税务资料核实全部开票依据？本次会保留不可变确认版本。" }, execute: async () => editor.submit(await form.validateFields()) });
  else actions.push({ id: "next", kind: "command", label: "重新核实后继版本", permissions: permit("invoices:review"), execute: async () => {
    await query.refetch({ throwOnError: true }); await history.refetch({ throwOnError: true });
    operation.prepareNext(); setSubmitted(undefined); setBaseline(undefined); form.resetFields();
  } });
  return <Form form={form} layout="vertical" {...editor.formProps}><UnsavedChangesGuard dirty={editor.dirty || operation.unknown} busy={editor.busy || operation.busy} />
    <CorePage<Values> title="人工核实开票依据" actions={actions}>
      {query.fetchStatus === "paused" && <Alert type="warning" title="原费用读取已暂停，恢复后请重新核对" />}
      {changed && !receipt && <Alert type="warning" title="原费用或开票版本已变化" description="当前输入已保留。核对最新费用后，可选择按最新依据重新填写。" />}
      <QueryState loading={query.fetchStatus === "fetching" || query.isPlaceholderData} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
        {!unavailable && query.data && <RecordFacts items={[{ key: "charge", label: "原实际费用", value: recordId }, { key: "amount", label: "当前实际价税", value: `未税 ${query.data.amounts.net}；税 ${query.data.amounts.tax}；含税 ${query.data.amounts.gross} 元` },
          { key: "version", label: "上次确认版本", value: query.data.latest?.version ?? "尚未确认" }]} />}
      </QueryState>
      {currentBasis && <InvoiceBasisBalance key={JSON.stringify([queryKey, currentBasis.sourceFingerprint, currentBasis.id])}
        basis={currentBasis} sourceFingerprint={currentBasis.sourceFingerprint} />}
      {receipt && (recorded ? <Alert type="success" title={`已核实本费用第 ${recorded.version} 版开票依据`} description={`原操作号 ${receipt.operationId}`} />
        : <Alert type="warning" title="原操作收据与当前费用不一致" description="请沿原操作核对所属费用，本页未确认本次保存。" />)}
      {operation.unknown && <Alert type="warning" title="本次提交结果待核" description={`保留原操作号 ${operation.operationId}，只核对原结果。`} />}
      {!receipt && Boolean(editor.error || operation.failure) && <Alert type="error" title="尚未确认保存成功" description={enterpriseOperationFailure(editor.error || operation.failure)} />}
      <FormSection title="已核实业务与税目">{text(["serviceName"], "实际服务名称")}{text(["unit"], "原计量单位", true, query.data?.unit !== null)}{text(["quantity"], "原计费量", true, query.data?.quantity !== null)}
        {text(["tax", "category"], "税收分类", true, Boolean(query.data?.tax))}{select(["tax", "treatment"], "计税属性", { standard: "普通计税", exempt: "免税", external_only: "特殊方式，人工核实" }, Boolean(query.data?.tax))}
        {text(["tax", "rate"], "税率小数（免税或特殊方式留空）", false, Boolean(query.data?.tax))}{select(["tax", "rounding"], "税额舍入", { half_up: "四舍五入", half_even: "五成双", up: "向上进位", down: "向下截取" }, Boolean(query.data?.tax))}
        {select(["priceBasis"], "原计价税基", { exclusive: "未税计价，加计税额", inclusive: "含税计价，反算未税额" }, Boolean(query.data?.priceBasis))}
        {text(["eligible", "net"], "本次已具备开票依据未税额（两位小数）")}{text(["eligible", "tax"], "税额（两位小数）")}{text(["eligible", "gross"], "含税额（两位小数）")}
      </FormSection>
      <FormSection title="实际票种与官方渠道">{select(["header", "invoiceType"], "票种", { digital_special: "数字化电子专用发票", digital_ordinary: "数字化电子普通发票", other_legal: "其他合法票种" })}
        {text(["header", "channel"], "已核实开票渠道")}{text(["header", "mergeBasis"], "渠道合并条件与依据")}{text(["header", "agencyEvidence"], "特殊代理关系核实依据", false)}
      </FormSection>
      {(["seller", "buyer"] as const).map(role => <FormSection key={role} title={role === "seller" ? "已核实销售方" : "已核实购买方"}>
        {select(["header", role, "kind"], "主体类型", { organization: "组织", individual: "个人" })}{text(["header", role, "legalName"], "税务主体名称")}
        {text(["header", role, "taxId"], "税务识别号", role === "seller")}{text(["header", role, "taxpayerIdentity"], "已核实纳税人身份", true, role === "seller" && Boolean(query.data?.sellerTaxpayerIdentity))}
        {text(["header", role, "addressAndPhone"], "地址与电话", false)}{text(["header", role, "bankDetails"], "开户行与账户", false)}
      </FormSection>)}
      <FormSection title="原始资料核实依据"><Form.Item name="evidence" label="核实资料与说明" rules={[{ required: true }, { max: 2000 }]}><Input.TextArea disabled={locked} maxLength={2000} /></Form.Item></FormSection>
      <ListSection title="不可变确认历史">{history.fetchStatus === "paused" && <Alert type="warning" title="历史读取已暂停" />}
        <QueryState loading={history.fetchStatus === "fetching" || history.isPlaceholderData} error={history.error} onRetry={() => history.refetch({ throwOnError: true })}>
        <Table rowKey="id" pagination={false} dataSource={history.isSuccess && !history.isPlaceholderData && history.fetchStatus === "idle" ? history.data : []} columns={[{ title: "版本", dataIndex: "version" }, { title: "确认时间", dataIndex: "createdAt", render: at },
          { title: "开票依据", key: "basis", render: (_, row) => <RecordFacts items={[{ key: "parties", label: "销购双方", value: `${row.basis.header.seller.legalName} → ${row.basis.header.buyer.legalName}` },
            { key: "price-basis", label: "原计价税基", value: row.basis.priceBasis === "inclusive" ? "含税计价" : row.basis.priceBasis === "exclusive" ? "未税计价" : "历史未保存，待核实" },
            { key: "taxpayers", label: "双方纳税身份", value: `${row.basis.header.seller.taxpayerIdentity} / ${row.basis.header.buyer.taxpayerIdentity}` },
            { key: "channel", label: "票种与渠道", value: `${row.basis.header.invoiceType} · ${row.basis.header.channel}` }, { key: "amount", label: "可开含税额", value: `${row.basis.eligible.gross} 元` }, { key: "evidence", label: "核实依据", value: row.basis.evidence }]} />}]} />
      </QueryState></ListSection>
    </CorePage></Form>;
}
