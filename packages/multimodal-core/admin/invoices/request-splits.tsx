/** 原申请分票先只读核对，再一次确认整体占用转换；未知结果只查原号，各子申请沿原票据办理。 */
import { useEffect, useRef, useState, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CoreAdminContribution } from "@rental-os/core-contracts";
import { Alert, Button, CorePage, Form, Input, ListSection, QueryState, Select, Table, UnsavedChangesGuard,
  useCoreForm, useCoreRequest, useCoreSession, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { DataTableMoney, FormSection, RecordDetailLayout, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import type { BillingTotals } from "../../src/billing/contracts";
import { add, exact, fromMoney, money, subtract } from "../../src/billing/decimal";
import { invoiceHeld, InvoiceId, type InvoiceRequest } from "../../src/invoices/contracts";
import { invoiceRequestReviewSource } from "./request-review";
import { useFinanceObserver } from "../directory-shared";
import { CommitInvoiceRequestSplit, InvoiceRequestSplitFamilyLookup, InvoiceRequestSplitLookup, InvoiceRequestSplitPreparation,
  InvoiceRequestSplitReceipt, PrepareInvoiceRequestSplit, type InvoiceRequestSplitPreparation as Preparation,
  type InvoiceRequestSplitReceipt as Receipt } from "../../src/invoices/request-splits/contracts";
import { useMultimodalOriginalOperation, transportOperationFailure } from "../transport-resources/operation";
import { at, destination, invoicePath, InvoiceStatus, permit, useInvoiceNavigation } from "./shared";

type LineValues = { chargeId?: string; net?: string; tax?: string; gross?: string };
type Values = { parts: Array<{ lines: LineValues[] }>; evidence?: string };
const pageId = "invoice-request-splits";
const amountPattern = /^(0|[1-9]\d{0,23})\.\d{2}$/;
const amount = (value: string) => <DataTableMoney formatted={`CNY ${value}`} />;
const selection = (value: Values) => PrepareInvoiceRequestSplit.parse({ parts: value.parts.map(part => ({ lines: part.lines.map(line => ({
  chargeId: line.chargeId, amounts: { net: line.net, tax: line.tax, gross: line.gross }, originalAllocationId: null
})) })) });

// 只汇总已填的分，不计算税额或代填尾差。表单未填齐时不展示余额。
function splitBalance(approved: BillingTotals, selected: BillingTotals[]) {
  const fields = (["net", "tax", "gross"] as const).map(field => {
    const used = selected.reduce((total, row) => add(total, fromMoney(row[field])), exact(0n));
    const limit = fromMoney(approved[field]), remaining = subtract(limit, used);
    return { assigned: money(used, "down"), balanced: remaining.numerator === 0n,
      remaining: remaining.numerator < 0n ? `超出 ${money(subtract(used, limit), "down")}` : money(remaining, "down") };
  });
  return { assigned: fields.map(item => item.assigned).join(" / "), remaining: fields.map(item => item.remaining).join(" / "),
    balanced: selected.length > 0 && fields.every(item => item.balanced) };
}
function splitRows(original: InvoiceRequest, parts?: Preparation["parts"]) {
  const allocations = parts?.flatMap(part => part.lines);
  return original.lines.map(line => {
    const selected = allocations?.filter(item => item.chargeId === line.chargeId).map(item => item.amounts);
    return { ...line, split: selected && splitBalance(line.amounts, selected) };
  });
}
function SplitLines({ original, parts, recorded }: { original: InvoiceRequest; parts?: Preparation["parts"]; recorded: boolean }) {
  const rows = splitRows(original, parts);
  return <ListSection title={recorded ? "拆分时逐行核准价税" : "原申请逐行分摊"}>
    <Alert type="info" title={parts ? `共 ${parts.length} 张子申请，金额依次为未税额、税额、含税额（元）` : "填齐每张申请的费用和价税后可逐行查看待分金额"}
      description={recorded ? "原申请已撤回，原占用在拆分时全部转给子申请。当前在途金额见各张子申请。" : "按未税额、税额、含税额分别核对。确认前仍由原申请占用额度。"} />
    <Table rowKey="chargeId" pagination={false} dataSource={rows} columns={[
      { title: "原费用", dataIndex: "chargeId" },
      { title: "服务与原数量", key: "basis", render: (_, row) => row.basis ? `${row.basis.serviceName} · ${row.basis.quantity} ${row.basis.unit}` : "原依据未记录" },
      { title: "税目与税率", key: "tax", render: (_, row) => row.basis
        ? `${row.basis.tax.category} · ${row.basis.tax.treatment === "exempt" ? "免税" : row.basis.tax.rate === null ? "外部核实" : "税率小数 " + row.basis.tax.rate}` : "原依据未记录" },
      { title: "原核准", key: "approved", render: (_, row) => [row.amounts.net, row.amounts.tax, row.amounts.gross].join(" / ") },
      { title: recorded ? "已拆分" : "本次已填", key: "assigned", render: (_, row) => row.split?.assigned ?? "待填齐" },
      { title: "待分或超额", key: "remaining", render: (_, row) => row.split?.remaining ?? "待填齐" }
    ]} />
  </ListSection>;
}

/** 子申请也能再次分票。只沿本次申请的直接来源取原核准额，不能把下一次拆分或本次改稿当作依据。 */
export function useInvoiceSplitOrigin(application?: InvoiceRequest) {
  const { request, queryKey } = useCoreRequest(), { can, navigate } = useInvoiceNavigation(), session = useCoreSession();
  const mayRead = () => session.isCurrent("multimodal") && can("invoices:read") && application?.tenantId === session.data?.tenantId;
  const required = Boolean(application?.purpose === "business" && application.colour === "blue" && application.revision >= 3);
  const query = useQuery({ queryKey: [...queryKey, "invoice-split-origin", application?.enterpriseId, application?.id, application?.revision],
    enabled: required && mayRead(), gcTime: 0, staleTime: 0, retry: false, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!application || !mayRead()) throw new Error("请重新读取当前企业的原申请");
      const { enterpriseId, id, tenantId } = application;
      const result = InvoiceRequestSplitFamilyLookup.parse(await request(invoicePath(enterpriseId, `requests/${id}/split`), { params: { relation: "origin" }, signal }));
      signal.throwIfAborted();
      if (!mayRead()) throw new Error("当前原分票读取权已变化");
      if (result.status === "absent") return null;
      const { receipt, current } = result.family, { original, parent, children, parentRequestId } = receipt;
      const index = children.findIndex(child => child.id === id), approved = children[index];
      if (receipt.enterpriseId !== enterpriseId || original.id !== parentRequestId || parent.id !== parentRequestId || parentRequestId === id
        || original.state !== "approved" || parent.state !== "withdrawn" || parent.revision !== original.revision + 1
        || !approved || approved.state !== "approved" || approved.colour !== "blue" || approved.purpose !== "business"
        || [original, parent, approved].some(row => row.tenantId !== tenantId || row.enterpriseId !== enterpriseId || row.counterpartyId !== application.counterpartyId)
        || new Set(children.map(row => row.id)).size !== children.length || current.length !== children.length + 1
        || JSON.stringify(current[index + 1]) !== JSON.stringify(application) || approved.revision > application.revision)
        throw new Error("原分票与当前子申请不一致，请刷新原申请核对");
      return { parentRequestId, approved };
    } });
  const ready = required && mayRead() && query.isSuccess && query.isFetchedAfterMount && !query.isPlaceholderData && query.fetchStatus === "idle";
  const origin = ready ? query.data : undefined;
  const notice = !required || !mayRead() ? null : query.fetchStatus === "paused" ? <Alert type="info" title="原分票读取暂停，恢复连接后请重新核对" />
    : <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {origin && <Button onClick={() => { if (mayRead()) navigate(pageId, { enterpriseId: origin.approved.enterpriseId, requestId: origin.parentRequestId }); }}>查看原分票与其他子申请</Button>}
    </QueryState>;
  return { ready: !required || ready, approved: origin?.approved, notice };
}

export function InvoiceRequestSplitPage() {
  const { params, can } = useInvoiceNavigation(), { queryKey } = useCoreRequest(), session = useCoreSession();
  if (!session.data || !session.isCurrent("multimodal") || !can("invoices:read"))
    return <Alert type="warning" title="当前无法读取原申请及分票关系，请核对岗位和读取权限" />;
  return <SplitEditor key={JSON.stringify([queryKey, params])} />;
}
function SplitEditor() {
  const { params, navigate, can } = useInvoiceNavigation(), enterpriseId = InvoiceId.parse(params.enterpriseId),
    requestId = InvoiceId.parse(params.requestId), { request, queryKey } = useCoreRequest();
  const session = useCoreSession(), tenantId = session.data?.tenantId, observer = useFinanceObserver();
  const readable = !!tenantId && session.isCurrent("multimodal") && can("invoices:read");
  const writable = readable && !observer && can("invoices:prepare") && can("invoices:review");
  const [form] = Form.useForm<Values>(), [prepared, setPrepared] = useState<Preparation>(), [preparedInput, setPreparedInput] = useState<string>();
  const [preparing, setPreparing] = useState(false), [prepareError, setPrepareError] = useState<unknown>();
  const generation = useRef(0), lifetime = useRef(new AbortController()), previewInFlight = useRef(false);
  useEffect(() => {
    const controller = new AbortController(); lifetime.current = controller; ++generation.current; previewInFlight.current = false;
    setPrepared(undefined); setPreparedInput(undefined); setPreparing(false); setPrepareError(undefined);
    return () => { controller.abort(); ++generation.current; };
  }, [request, writable]);
  const path = invoicePath(enterpriseId, `requests/${requestId}`);
  const checkedReceipt = (input: unknown) => {
    if (!tenantId || !session.isCurrent("multimodal") || !can("invoices:read")) throw new DOMException("当前原申请读取权已变化", "AbortError");
    const receipt = InvoiceRequestSplitReceipt.parse(input), { original, parent, children } = receipt;
    const chargeIds = new Set(original.lines.map(line => line.chargeId));
    if (receipt.enterpriseId !== enterpriseId || receipt.parentRequestId !== requestId || original.id !== requestId || parent.id !== requestId
      || original.state !== "approved" || children.some(child => child.state !== "approved" || JSON.stringify(child.header) !== JSON.stringify(original.header)
        || !splitBalance(child.amounts, child.lines.map(line => line.amounts)).balanced)
      || chargeIds.size !== original.lines.length || children.some(child => child.lines.some(line => !chargeIds.has(line.chargeId)))
      || splitRows(original, children).some(row => !row.split?.balanced)
      || !splitBalance(original.amounts, children.map(child => child.amounts)).balanced
      || parent.state !== "withdrawn" || parent.revision !== original.revision + 1
      || new Set([requestId, ...children.map(child => child.id)]).size !== children.length + 1
      || [original, parent, ...children].some(row => row.tenantId !== tenantId || row.enterpriseId !== enterpriseId
        || row.counterpartyId !== original.counterpartyId || row.purpose !== "business" || row.colour !== "blue"))
      throw new Error("返回的分票收据与原申请或销购双方不一致");
    return receipt;
  };
  const operation = useMultimodalOriginalOperation<Receipt>({ module: "invoice-request-splits", receipt: checkedReceipt,
    lookup(input) { const value = InvoiceRequestSplitLookup.parse(input); return value.status === "recorded" ? value : { status: "unavailable" }; },
    identity: value => ({ tenantId: value.parent.tenantId, enterpriseId: value.enterpriseId, id: value.parentRequestId, subjectId: value.parent.updatedBy }),
    recovery: { lookup: (originalRequest, operationId) => originalRequest(invoicePath(enterpriseId, `request-splits/operations/${operationId}`)) }
  }, requestId, enterpriseId);
  // 已拆分时只用同一次读取的父子版本。确认或原号查回后换查询键，不能把旧的“未拆分”与新收据拼起来。
  const recordedId = operation.receipt?.operationId;
  const query = useQuery({ queryKey: [...queryKey, "invoice-split-family", enterpriseId, requestId, recordedId], enabled: readable,
    gcTime: 0, staleTime: 0, refetchOnMount: "always", refetchOnWindowFocus: false, retry: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const lookup = InvoiceRequestSplitFamilyLookup.parse(await request(`${path}/split`, { signal }));
      signal.throwIfAborted();
      if (lookup.status === "recorded") {
        const { current } = lookup.family, receipt = checkedReceipt(lookup.family.receipt), saved = [receipt.parent, ...receipt.children];
        if (recordedId && (receipt.operationId !== recordedId || JSON.stringify(receipt) !== JSON.stringify(operation.receipt))
          || current.length !== saved.length || current.some((row, index) =>
          row.tenantId !== tenantId || row.enterpriseId !== enterpriseId || row.id !== saved[index].id || row.revision < saved[index].revision
          || row.counterpartyId !== saved[index].counterpartyId)) throw new Error("当前分票关系与原收据不一致，请重新核对");
        return { original: current[0], family: lookup.family };
      }
      if (recordedId) throw new Error("已取得原收据，当前未读到分票关系，请刷新核对");
      const raw = await request(path, { signal });
      signal.throwIfAborted();
      if (!tenantId || !session.isCurrent("multimodal") || !can("invoices:read")) throw new Error("当前原申请读取权已变化");
      return { original: invoiceRequestReviewSource(raw, { tenantId, enterpriseId, requestId }), family: undefined };
    } });
  const parts = Form.useWatch("parts", form) as Values["parts"] | undefined;
  const current = readable && query.isSuccess && query.isFetchedAfterMount && !query.isPlaceholderData && query.fetchStatus === "idle";
  const value = current ? query.data?.original : undefined, currentFamily = current ? query.data?.family : undefined;
  const receipt = currentFamily?.receipt;
  let input: ReturnType<typeof selection> | undefined;
  try { if (parts) input = selection({ parts }); } catch { /* 未填写完整的分摊不能作为已核对方案。 */ }
  const changed = Boolean(prepared && (!input || JSON.stringify(input) !== preparedInput || prepared.expectedRevision !== value?.revision));
  const eligible = Boolean(value && value.purpose === "business" && value.colour === "blue" && value.state === "approved"
    && !value.externalOperationId && !value.externalReference && !value.documentId && !currentFamily && !recordedId);
  const locked = !current || !writable || !eligible || preparing || operation.busy || !operation.ready || operation.unknown || Boolean(receipt);
  const editor = useCoreForm({ form, permissions: permit("invoices:review"), disabled: locked || !prepared || changed,
    onSave: async values => {
      const selected = selection(values);
      if (locked || !session.isCurrent("multimodal") || !can("invoices:prepare") || !can("invoices:review") || !prepared || changed || JSON.stringify(selected) !== preparedInput || prepared.original.id !== requestId)
        throw new Error("原申请或分摊已变化，请保留输入并重新核对");
      const command = CommitInvoiceRequestSplit.omit({ operationId: true }).parse({ ...selected, expectedRevision: prepared.expectedRevision,
        sourceFingerprint: prepared.sourceFingerprint, evidence: values.evidence });
      try { return await operation.execute(`${path}/split`, command); }
      finally { setPrepared(undefined); setPreparedInput(undefined); }
    } });
  const touch = () => editor.formProps.onValuesChange?.({}, form.getFieldsValue(true));
  const prepare = async () => {
    if (locked || previewInFlight.current) throw new Error("请先读取可办理的原申请及当前分票关系");
    const opening = generation.current, signal = lifetime.current.signal;
    previewInFlight.current = true; setPreparing(true); setPrepareError(undefined); setPrepared(undefined); setPreparedInput(undefined);
    try {
      await form.validateFields(["parts"], { recursive: true });
      signal.throwIfAborted();
      const selected = selection(form.getFieldsValue(true));
      const result = InvoiceRequestSplitPreparation.parse(await request(`${path}/split/prepare`, { method: "post", data: selected, signal, retryAuthentication: false }));
      signal.throwIfAborted();
      if (opening !== generation.current || !session.isCurrent("multimodal") || !can("invoices:read") || !can("invoices:prepare") || !can("invoices:review"))
        throw new DOMException("原页面范围或分票权限已变化", "AbortError");
      if (result.enterpriseId !== enterpriseId || result.parentRequestId !== requestId || JSON.stringify(result.original) !== JSON.stringify(value)
        || result.expectedRevision !== value?.revision || JSON.stringify({ parts: result.parts }) !== JSON.stringify(selected))
        throw new Error("返回的原申请或分摊与本次核对不一致");
      const charges = new Set(result.original.lines.map(line => line.chargeId));
      if (result.quotas.some(({ quota, transferQuota, dispute }) => !charges.delete(quota.chargeId)
        || quota.chargeId !== transferQuota.chargeId || quota.chargeId !== dispute.chargeId) || charges.size)
        throw new Error("分票额度不对应本次原费用，请重新核对");
      setPrepared(result); setPreparedInput(JSON.stringify(selected));
    } catch (error) { if (opening === generation.current && !signal.aborted) setPrepareError(error); throw error; }
    finally { if (opening === generation.current) { previewInFlight.current = false; setPreparing(false); } }
  };
  const refresh = async () => {
    setPrepared(undefined); setPreparedInput(undefined); setPrepareError(undefined);
    return query.refetch({ throwOnError: true });
  };
  const actions: CoreAdminPageAction<Values>[] = [
    { id: "back", kind: "navigate", label: "返回原申请", slot: "navigation", to: destination("invoice-detail", { enterpriseId, kind: "requests", recordId: requestId }) },
    { id: "refresh", kind: "command", label: "刷新原申请与分票", slot: "tools", intent: "refresh", disabled: preparing || operation.busy || editor.busy, execute: refresh }
  ];
  if (operation.unknown) actions.push({ id: "reconcile", kind: "command", label: "核对本次原结果", permissions: permit("invoices:read"),
    disabled: !readable || !operation.ready || operation.busy,
    execute: async () => { const result = await operation.reconcile(); editor.markClean(); return result; } });
  else if (!receipt && !recordedId && eligible && writable) actions.push({ id: "prepare", kind: "command", label: "核对分票价税与额度", disabled: locked, permissions: permit("invoices:read"), execute: prepare },
    { id: "split", kind: "save", label: "确认整体拆分申请", disabled: locked || !prepared || changed, permissions: permit("invoices:review"), form, onSave: editor.submit });
  const lineCount = (parts ?? []).reduce((count, part) => count + (part?.lines?.length ?? 0), 0);
  const choices = value?.lines.map(line => ({ value: line.chargeId, label: `${line.basis?.serviceName ?? "原费用"} · ${line.chargeId}` })) ?? [];
  return <>
    <UnsavedChangesGuard dirty={editor.dirty || operation.unknown} busy={editor.busy || preparing || operation.busy} />
    <RecordDetailLayout title="原申请分票" onBack={() => navigate("invoice-detail", { enterpriseId, kind: "requests", recordId: requestId })}
      header={<CorePage actions={actions}>{null}</CorePage>}>
      <QueryState loading={query.fetchStatus !== "paused" && (query.isPending || query.isFetching)} error={query.error} onRetry={refresh}>{null}</QueryState>
      {!recordedId && Boolean(prepareError || operation.failure || editor.error) && <Alert type="error" title="本次分票尚未确认成功"
        description={transportOperationFailure(prepareError || operation.failure || editor.error)} />}
      {query.fetchStatus === "paused" && <Alert type="info" title="原申请读取已暂停，恢复连接后请重新核对" />}
      {recordedId && !receipt && <Alert type="info" title="原申请已拆分"
        description={query.isFetching ? "正在核对父子申请的当前版本。" : "已取得原收据，请刷新核对父子申请的当前版本。"} />}
      {operation.unknown && <Alert type="warning" title="本次结果待核" description={`保留原操作号 ${operation.operationId}，只核对原结果。`} />}
      {eligible && !writable && !operation.unknown && <Alert type="info" title="当前分票办理权限不完整" description="整体拆分须有本企业当前申请准备和财务审核权限。" />}
      {value && !eligible && !receipt && <Alert type="info" title="此原申请当前不能分票" description="只有已审核且尚未外发、未关联真实票据的业务蓝票申请可以拆分。" />}
      <RecordDetailStack>
        {value && <ListSection title="原申请与审核金额"><RecordFacts items={[
          { key: "request", label: "原申请", value: `${value.id} · 修订 ${value.revision}` }, { key: "state", label: "当前状态", value: <InvoiceStatus state={value.state} /> },
          { key: "seller", label: "销售方", value: value.header.seller.legalName }, { key: "buyer", label: "购买方", value: value.header.buyer.legalName },
          { key: "type", label: "票种", value: { digital_special: "数字化电子专用发票", digital_ordinary: "数字化电子普通发票", other_legal: "其他合法票种" }[value.header.invoiceType] },
          { key: "channel", label: "开票渠道", value: value.header.channel },
          { key: "net", label: "原未税额", value: amount(value.amounts.net) }, { key: "tax", label: "原税额", value: amount(value.amounts.tax) },
          { key: "gross", label: "原含税额", value: amount(value.amounts.gross) },
          { key: "held", label: "原申请当前在途含税额", value: invoiceHeld(value) ? amount(value.amounts.gross) : "本申请未占用" }
        ]} /></ListSection>}
        {receipt ? <SplitLines original={receipt.original} parts={receipt.children} recorded />
          : eligible && value && writable ? <SplitLines original={value} parts={input?.parts} recorded={false} /> : null}
        {!receipt && !recordedId && eligible && writable && <Form form={form} layout="vertical" initialValues={{ parts: [{ lines: [{}] }, { lines: [{}] }] }} {...editor.formProps}>
          <Alert type="info" title="按每张票填写明确分摊" description="逐费用的未税额、税额和含税额合计须等于原审核金额。确认后原申请撤回，占用完整转到子申请；发票仍分别办理外部开具和真实登记。" />
          <Form.List name="parts">{(partFields, partActions) => <>
            {partFields.map(part => <FormSection key={part.key} title={`第${part.name + 1}张票的申请`}>
              <Form.List name={[part.name, "lines"]}>{(lineFields, lineActions) => <>
                <Table rowKey="key" pagination={false} dataSource={lineFields} columns={[
                  { title: "原费用", key: "charge", render: (_, row) => <Form.Item name={[row.name, "chargeId"]} rules={[{ required: true, message: "选择原审核费用" }]}>
                    <Select disabled={locked} options={choices} aria-label={`第${part.name + 1}张票第${row.name + 1}行原费用`} /></Form.Item> },
                  ...([['net', '未税额'], ['tax', '税额'], ['gross', '含税额']] as const).map(([field, label]) => ({ title: `${label}（元）`, key: field,
                    render: (_: unknown, row: { name: number }) => <Form.Item name={[row.name, field]} rules={[{ required: true }, { pattern: amountPattern, message: "填写两位小数的实际金额" }]}>
                      <Input disabled={locked} inputMode="decimal" maxLength={27} placeholder="填写实际分摊" aria-label={`第${part.name + 1}张票第${row.name + 1}行${label}`} /></Form.Item> })),
                  { title: "操作", key: "action", render: (_, row) => <Button disabled={locked || lineFields.length <= 1}
                    onClick={() => { lineActions.remove(row.name); touch(); }}>移除此行</Button> }
                ]} />
                <Button disabled={locked || lineFields.length >= 100 || lineCount >= 200} onClick={() => { lineActions.add({}); touch(); }}>添加原费用行</Button>
              </>}</Form.List>
              <Button disabled={locked || partFields.length <= 2} onClick={() => { partActions.remove(part.name); touch(); }}>移除此张申请</Button>
            </FormSection>)}
            <Button disabled={locked || partFields.length >= 100 || lineCount >= 200} onClick={() => { partActions.add({ lines: [{}] }); touch(); }}>添加一张票的申请</Button>
          </>}</Form.List>
          <FormSection title="整体拆分确认依据"><Form.Item name="evidence" label="本次分票说明" rules={[{ required: true }, { max: 2000 }]}>
            <Input.TextArea disabled={locked} maxLength={2000} /></Form.Item></FormSection>
          {changed && <Alert type="warning" title="原申请或分摊已变化" description="当前输入已保留，重新核对价税与额度后再确认。" />}
          {prepared && current && !changed && <ListSection title="服务端核对的原占用与无争议上限">
            <Table rowKey={row => row.quota.chargeId} pagination={false} dataSource={prepared.quotas} columns={[
              { title: "原费用", key: "charge", render: (_, row) => row.quota.chargeId },
              { title: "当前全部申请占用", key: "held", render: (_, row) => amount(row.quota.reserved.gross) },
              { title: "扣除原申请后的价税额度", key: "amounts", render: (_, row) => `未税 ${row.transferQuota.available.net}；税额 ${row.transferQuota.available.tax}；含税 ${row.transferQuota.available.gross}` },
              { title: "当前无争议含税上限", key: "dispute", render: (_, row) => amount(row.dispute.availableGross) }
            ]} /><Alert type="info" title="原申请占用由全部子申请接续，本次不额外释放或增加占用" />
          </ListSection>}
        </Form>}
        {receipt && <ListSection title="已记录的整体分票结果">
          <Alert type="success" title="原申请已整体拆分" description={`记录于 ${at(receipt.recordedAt)}。下表列拆分时的审核金额。已外发待核的子申请仍保留占用，请沿原申请核对结果。`} />
          <Table rowKey="id" pagination={false} dataSource={receipt.children} columns={[
            { title: "子申请", dataIndex: "id" },
            { title: "销售方与购买方", key: "parties", render: (_, row) => row.header.seller.legalName + " → " + row.header.buyer.legalName },
            { title: "原费用分配（未税 / 税额 / 含税）", key: "allocation", render: (_, row) => row.lines.map(line =>
              `${line.chargeId} · ${line.amounts.net} / ${line.amounts.tax} / ${line.amounts.gross}`).join("；") },
            { title: "拆分时未税额", key: "net", render: (_, row) => amount(row.amounts.net) },
            { title: "拆分时税额", key: "tax", render: (_, row) => amount(row.amounts.tax) }, { title: "拆分时含税额", key: "gross", render: (_, row) => amount(row.amounts.gross) },
            { title: "操作", key: "action", render: (_, row) => <Button onClick={() => navigate("invoice-detail", { enterpriseId, kind: "requests", recordId: row.id })}>查看子申请办理</Button> }
          ]} />
          {currentFamily && <Table rowKey="id" pagination={false} dataSource={currentFamily.current.slice(1)} columns={[
            { title: "子申请当前状态", dataIndex: "state", render: state => <InvoiceStatus state={state} /> }, { title: "子申请", dataIndex: "id" },
            { title: "当前申请含税额", key: "gross", render: (_, row) => amount(row.amounts.gross) },
            { title: "本申请在途含税额", key: "reserved", render: (_, row) => invoiceHeld(row) ? amount(row.amounts.gross) : "本申请未占用" },
            { title: "原外发操作号", key: "external", render: (_, row) => row.externalOperationId ?? "未记录" },
            { title: "当前版本", dataIndex: "revision" }, { title: "当前版本更新", dataIndex: "updatedAt", render: at }
          ]} />}
        </ListSection>}
      </RecordDetailStack>
    </RecordDetailLayout>
  </>;
}
export function invoiceRequestSplitPages(): CoreAdminContribution<ComponentType>["pages"] {
  return [{ id: pageId, path: "/enterprises/:enterpriseId/invoices/requests/:requestId/split", title: "原申请分票", parent: "invoices-enterprise",
    permissions: permit("invoices:read"), component: InvoiceRequestSplitPage }];
}
export const createPages = invoiceRequestSplitPages;
/** 导航消费已读原申请；能进入关系页不授予新的准备、审核或外部开具权。 */
export function invoiceRequestSplitAction(enterpriseId: string, request: InvoiceRequest): CoreAdminPageAction<unknown> | undefined {
  if (request.enterpriseId !== enterpriseId || request.purpose !== "business" || request.colour !== "blue") return undefined;
  return { id: "invoice-request-split", kind: "navigate", label: "分票办理与关联", permissions: permit("invoices:read"),
    to: destination(pageId, { enterpriseId, requestId: request.id }) };
}
