/** 同一原合同内办理联运单证。只选择服务端已核首接与可见原单，签发登记和另一人复核分别留原操作。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, CorePage, Form, Input, ListSection, QueryState, Select, Table, UnsavedChangesGuard,
  useCoreForm, useCoreRequest, useCoreSession, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { FormSection, RecordFacts } from "@rental-os/platform-admin/ui";
import { useMultimodalOriginalOperation } from "../transport-resources/operation";
import { InvalidateTransportDocument, PlansReceiptLookup, PlansReceiptSchema, RegisterTransportDocument, ReviewTransportDocument, SaveTransportDocumentDraft, TransportDocumentView,
  type TransportDocument, type TransportDocumentSource } from "../../src/transport-plans/contracts";
import { useEnterpriseWorkAccess } from "../directory-shared";
import { AdminAttachmentField, useOriginalAttachmentConnection, type AttachmentActivity } from "../attachments";
import type { AttachmentProof } from "../../src/attachments/contracts";
import { columnRole, RowAction, ShortCode, shortAt } from "../list-ui";
import { at, dateField, destination, noteField, permit, planStates, planUnit, PlansFeedback, textField,
  usePlansNavigation } from "./shared";

type Fields = Record<string, unknown>;
const purposes = { initial: "首次登记", supplement: "补充实收批次", replacement: "换版" };
const numberOf = (row: TransportDocument) => row.state === "draft" ? row.proposedNumber || "待拟单号" : row.registration.number;
const amountOf = (row: TransportDocument) => row.receivedCargo.map(line => `${line.quantity} ${planUnit(line.unit)}`).join("、") || "尚未实收";

function IssuedOriginal({ row, source }: { row: Exclude<TransportDocument, { state: "draft" }>; source?: TransportDocumentSource | null }) {
  const signed = row.registration, { can, navigate } = usePlansNavigation();
  return <ListSection title={`${signed.number} · ${planStates[row.state]}`}>
    <RecordFacts items={[
      { key: "issuer", label: "签发企业", value: row.issuerLegalName },
      { key: "route", label: "运输区间", value: `${signed.origin} → ${signed.destination}` },
      { key: "plan", label: "签发计划", value: `第 ${signed.planVersion} 版 · 修订 ${row.planRevision}` },
      { key: "purpose", label: "本次登记", value: purposes[signed.purpose] },
      { key: "previous", label: "依据修订", value: signed.previousRevision ?? "首次签发" },
      { key: "signed", label: "实际签发人", value: signed.signedBy },
      { key: "time", label: "签发时间", value: at(signed.issuedAt) },
      { key: "expiry", label: "原件有效期截止", value: signed.validUntil ? at(signed.validUntil) : "未注明" },
      { key: "original", label: signed.method === "paper" ? "纸质原件档案号" : "外部电子原件号", value: signed.originalReference },
      { key: "proof", label: "签署凭证", value: signed.evidence, wide: true },
      { key: "file", label: "本版原件", value: signed.originalFile ? `${signed.originalFile.fileName} · ${at(signed.originalFile.version)}` : "按原件档案号核对" },
      { key: "actor", label: "登记人", value: <ShortCode value={signed.submittedBy} /> },
      { key: "registered", label: "登记时间", value: at(signed.submittedAt) },
      { key: "reviewer", label: "复核人", value: row.state === "pending_review" ? "待另一人核验" : <ShortCode value={row.review.reviewedBy} /> },
      { key: "reviewed", label: "复核时间", value: row.state === "pending_review" ? "—" : at(row.review.reviewedAt) },
      { key: "decision", label: "核验意见", value: row.state === "pending_review" ? "待核实原件及各批数量" : row.review.evidence, wide: true }
    ]} />
    {row.state === "invalidated" && <Alert type="warning" title={`原修订 ${row.invalidation.originalRevision} 已于 ${at(row.invalidation.occurredAt)} 失效`}
      description={row.invalidation.evidence} />}
    <Table rowKey="movementId" dataSource={signed.receipts} pagination={{ pageSize: 10 }} columns={[
      { title: "实收批次", key: "batch", ...columnRole.primary(150), render: (_, item) => <ShortCode value={item.batchId} /> },
      { title: "货物", dataIndex: "title" },
      { title: "实收数量", key: "amount", render: (_, item) => `${item.quantity} ${planUnit(item.unit)}` },
      { title: "首接时间", dataIndex: "receivedAt", render: at },
      { title: "计量凭证", dataIndex: "receiptReference" }
    ]} />
    {!!signed.carriage.length && <Table rowKey="id" dataSource={signed.carriage} pagination={{ pageSize: 10 }} columns={[
      { title: "关联运单", key: "bill", render: (_, bill) => source?.carriage.find(item => item.id === bill.id)?.number ?? <ShortCode value={bill.id} /> },
      { title: "登记时运单修订", dataIndex: "revision" },
      { title: "本方承运原单", key: "originals", render: (_, bill) => bill.originals.map(item => {
        const original = source?.carriage.find(row => row.id === bill.id)?.originals.find(doc => doc.id === item.id && doc.revision === item.revision);
        return original ? original.number : item.id;
      }).join("、") || "未关联" },
      { title: "操作", ...columnRole.actions(106), render: (_, bill) => can("waybills:read") && <RowAction onClick={() =>
        navigate("waybills-detail", { enterpriseId: row.enterpriseId, kind: "waybill", recordId: bill.id })}>查看运单</RowAction> }
    ]} />}
  </ListSection>;
}

function SignatureFields({ source, issued, disabled }: { source: TransportDocumentSource; issued?: TransportDocument; disabled: boolean }) {
  const form = Form.useFormInstance(), bills: string[] | undefined = Form.useWatch("waybillIds", form);
  const movementIds: string[] | undefined = Form.useWatch("movementIds", form);
  const lines = new Set(source.receipts.filter(row => movementIds?.includes(row.movementId)).map(row => row.lineId));
  const matches = (row: { lines: string[] }) => row.lines.some(id => lines.has(id));
  const choices = source.carriage.filter(matches);
  const originals = new Map(choices.filter(row => bills?.includes(row.id)).flatMap(row => row.originals.filter(matches).map(item => [item.id, item] as const)));
  return <FormSection title={issued ? "补充或换版登记" : "登记已签原件"}>
    {issued && <Form.Item name="purpose" label="登记事项" rules={[{ required: true }]}>
      <Select disabled={disabled} options={[{ value: "supplement", label: purposes.supplement, disabled: issued.state === "invalidated" }, { value: "replacement", label: purposes.replacement }]} />
    </Form.Item>}
    <Form.Item name="movementIds" label="本版包含的实收批次" rules={[{ required: true, type: "array", min: 1 }]}
      extra={issued?.state === "invalidated" ? "原件已失效，请按新签发凭据选择本版实收批次。" : issued ? "补充时请保留上版批次，再选入后续实收批次。" : undefined}>
      <Select mode="multiple" disabled={disabled} optionFilterProp="label" onChange={() => form.setFieldsValue({ waybillIds: [], originalIds: [] })}
        options={source.receipts.map(batch => ({ value: batch.movementId,
        label: `${batch.title} · ${batch.quantity} ${planUnit(batch.unit)} · ${batch.receiptReference} · ${shortAt(batch.receivedAt)}` }))} />
    </Form.Item>
    <Form.Item name="waybillIds" label="关联本合同运单">
      <Select mode="multiple" disabled={disabled || !choices.length} optionFilterProp="label" options={choices.map(row => ({ value: row.id, label: row.number }))}
        onChange={() => form.setFieldValue("originalIds", [])} />
    </Form.Item>
    <Form.Item name="originalIds" label="对应承运原单">
      <Select mode="multiple" disabled={disabled || !originals.size} optionFilterProp="label" options={[...originals.values()].map(doc => ({
        value: doc.id, label: `${doc.number} · ${doc.issuer} · ${shortAt(doc.issuedAt)}` }))} />
    </Form.Item>
    {textField(["number"], "实际签发单证号", 160, disabled)}
    {textField(["signedBy"], "实际签发人", 160, disabled)}
    {dateField(["issuedAt"], "签发时间", disabled)}
    {dateField(["validUntil"], "原件有效期截止（有载明时填写）", disabled, false)}
    <Form.Item name="method" label="签章来源" rules={[{ required: true }]}>
      <Select disabled={disabled} options={[{ value: "paper", label: "纸质签署" }, { value: "external_electronic", label: "外部电子签署" }]} />
    </Form.Item>
    {textField(["originalReference"], "原件档案号或外部签署凭据号", 160, disabled)}
    {noteField(["evidence"], "实际签署依据及本次说明", disabled)}
  </FormSection>;
}

function OriginalFiles({ current, onChange, busy, select }: { current: TransportDocument; busy: boolean;
  onChange(value: AttachmentActivity): void; select?: (proof: AttachmentProof) => void }) {
  const target = { scene: "transport_document" as const, id: current.id, enterpriseId: current.enterpriseId };
  const connection = useOriginalAttachmentConnection(target);
  return <AdminAttachmentField title="单证原件" locator={{ target }} connection={connection} disabled={busy} readOnly={!select}
    onActivityChange={onChange} onSelect={select ? async (proof, life) => { life.assertCurrent(); select(proof); } : undefined} />;
}

export function TransportDocumentsPage() {
  const { params } = usePlansNavigation(), { queryKey } = useCoreRequest();
  return <Documents key={JSON.stringify([queryKey, params])} />;
}

function Documents() {
  const { params, can, navigate } = usePlansNavigation(), { enterpriseId, orderId, recordId } = params;
  const { request, queryKey } = useCoreRequest(), session = useCoreSession(), [form] = Form.useForm<Fields>();
  const documentId = recordId === "new" ? undefined : recordId, tenantId = session.data?.tenantId;
  const { canPlan } = useEnterpriseWorkAccess(enterpriseId, "dispatch");
  const operation = useMultimodalOriginalOperation({ module: "transport-plans", receipt: PlansReceiptSchema.parse, lookup: PlansReceiptLookup.parse,
    identity: receipt => ({ tenantId: receipt.tenantId, enterpriseId: receipt.enterpriseId,
      id: receipt.orderId === orderId && receipt.records[0]?.kind === "document" ? documentId ? receipt.records[0].id : orderId : "" })
  }, documentId ?? orderId, enterpriseId);
  const [historyRevision, setHistoryRevision] = useState<number>();
  const [invalidating, setInvalidating] = useState(false);
  const [attachment, setAttachment] = useState<AttachmentActivity>({ dirty: false, busy: false });
  const [file, setFile] = useState<{ revision: number; proof: AttachmentProof }>();
  const [search, setSearch] = useState("");
  const readable = !!tenantId && session.isCurrent("multimodal") && can("plans:read");
  const prefix = `/enterprises/${enterpriseId}`;
  const query = useQuery({ queryKey: [...queryKey, "through-documents", enterpriseId, orderId, recordId], enabled: readable,
    meta: { liveRefresh: false }, refetchOnMount: "always", refetchOnWindowFocus: false, queryFn: async ({ signal }) => {
      const view = TransportDocumentView.parse(await request(`${prefix}/transport-orders/${orderId}/through-documents`,
        { signal, params: documentId ? { documentId } : {} }));
      if (view.tenantId !== tenantId || view.enterpriseId !== enterpriseId || view.orderId !== orderId
        || [...view.documents, ...view.history].some(row => row.orderId !== orderId || row.enterpriseId !== enterpriseId || row.tenantId !== tenantId)
        || view.history.some(row => row.id !== documentId) || documentId && (!view.history.length
          || view.history[0].revision !== view.documents.find(row => row.id === documentId)?.revision))
        throw new Error("单证返回的合同或修订不一致，请重新进入原合同");
      return view;
    } });
  const data = readable && query.isSuccess && !query.isPlaceholderData ? query.data : undefined;
  const source = data?.source, current = data?.history[0];
  const issued = data?.history.find(row => row.state === "recorded" || row.state === "invalidated");
  const reviewing = current?.state === "pending_review", permission = reviewing || invalidating ? "plans:confirm" : "plans:manage";
  const originalFile = file && current && file.revision === current.revision ? file.proof : undefined;
  const self = reviewing && current.registration.submittedBy === session.data?.subjectId;
  const selectedHistory = data?.history.find(row => row.revision === historyRevision) ?? current;
  const previewingHistory = selectedHistory?.revision !== current?.revision;
  const selectedDecision = Form.useWatch("decision", form);
  const writable = canPlan && can(permission) && !self && !previewingHistory && !!data;
  const canSubmit = invalidating ? issued?.state === "recorded" && !reviewing : reviewing ? selectedDecision === "return" || !!source
    : !!source && (!documentId || source.receipts.length > 0);
  const unavailable = !writable || !query.isSuccess || query.fetchStatus !== "idle" || !operation.ready || operation.busy || operation.unknown
    || !!operation.receipt || attachment.busy;
  const editor = useCoreForm({ form, permissions: permit(permission), disabled: unavailable || !canSubmit || attachment.dirty, onSave: async values => {
    if (unavailable || !canSubmit || !session.isCurrent("multimodal") || !can(permission)) throw new Error("请重新核对原合同、单证版本与办理权限");
    const operationId = crypto.randomUUID();
    if (invalidating) {
      if (issued?.state !== "recorded" || !current || reviewing) throw new Error("请先读取原签发修订");
      const command = InvalidateTransportDocument.parse({ operationId, expectedRevision: current.revision, originalRevision: issued.revision,
        occurredAt: values.occurredAt, evidence: values.evidence });
      return operation.execute(`${prefix}/transport-documents/${current.id}/invalidate`, command, operationId);
    }
    if (reviewing) {
      const command = ReviewTransportDocument.parse({ operationId, expectedRevision: current.revision, decision: values.decision, evidence: values.evidence });
      return operation.execute(`${prefix}/transport-documents/${current.id}/review`, command, operationId);
    }
    if (!source) throw new Error("缺少当前签发依据");
    if (!documentId) {
      const command = SaveTransportDocumentDraft.parse({ operationId, orderId, planId: source.planId, expectedRevision: 0,
        expectedPlanRevision: source.planRevision, proposedNumber: values.proposedNumber ?? "", evidence: values.evidence });
      return operation.execute(`${prefix}/transport-document-drafts`, command, operationId);
    }
    if (!current || current.id !== documentId) throw new Error("须先重新读取待登记的原单证");
    if (file && !originalFile) throw new Error("单证修订已变化，请重新选择本版原件");
    const command = RegisterTransportDocument.parse({ operationId, expectedRevision: current.revision, sourceVersion: source.sourceVersion,
      ...(originalFile ? { originalFile } : {}),
      ...(values.validUntil ? { validUntil: values.validUntil } : {}),
      purpose: issued ? values.purpose : "initial", signedBy: values.signedBy, number: values.number, method: values.method,
      originalReference: values.originalReference, issuedAt: values.issuedAt, evidence: values.evidence, movementIds: values.movementIds,
      waybillIds: values.waybillIds ?? [], originalIds: values.originalIds ?? [] });
    return operation.execute(`${prefix}/transport-documents/${documentId}/register`, command, operationId);
  } });
  const locked = unavailable || editor.busy, open = (id: string) => navigate("transport-plans-documents", { enterpriseId, orderId, recordId: id });
  const dirty = editor.dirty || attachment.dirty || !!file, busy = editor.busy || operation.busy || attachment.busy;
  const inactive = dirty || busy || operation.unknown || query.fetchStatus !== "idle";
  const actions: CoreAdminPageAction<Fields>[] = [{ id: "back", kind: "navigate", label: documentId ? "合同单证" : "返回运输工作台", slot: "navigation",
    to: documentId ? destination("transport-plans-documents", { enterpriseId, orderId, recordId: "new" }) : destination("transport-plans-order", { enterpriseId, orderId }) }];
  if (operation.unknown) actions.push({ id: "recover", kind: "command", label: "核对原操作", disabled: operation.busy,
    execute: async () => { const result = await operation.reconcile(); editor.markClean(); return result; } });
  else if (operation.receipt) actions.push({ id: "continue", kind: "command", label: "查看已保存单证", execute: async () => {
    const resultId = operation.receipt?.records[0]?.id;
    if (!resultId) throw new Error("请核对原单证收据");
    if (documentId !== resultId) return open(resultId);
    await query.refetch({ throwOnError: true }); form.resetFields(); editor.markClean(); setHistoryRevision(undefined);
    setInvalidating(false); setFile(undefined); operation.prepareNext();
  } });
  else {
    actions.push({ id: "refresh", kind: "command", label: "刷新依据", slot: "tools", disabled: busy || attachment.dirty || !readable,
      confirmation: dirty ? "放弃当前未提交的输入并读取最新依据？" : undefined,
      execute: async () => { await query.refetch({ throwOnError: true }); form.resetFields(); editor.markClean(); setHistoryRevision(undefined); setFile(undefined); setInvalidating(false); } });
    if (!previewingHistory && issued?.state === "recorded" && !reviewing && canPlan && can("plans:confirm"))
      actions.push({ id: "invalidate", kind: "command", label: invalidating ? "返回原件" : "登记原件失效", slot: "tools",
        disabled: inactive, execute: async () => { form.resetFields(); setInvalidating(!invalidating); } });
    if (writable && (reviewing || source || invalidating)) actions.push({ id: "save", kind: "command", label: invalidating ? "确认登记失效" : reviewing ? "提交复核意见" : documentId ? "提交签发登记" : "保存单证草稿",
      permissions: permit(permission), emphasis: "primary", disabled: locked || !canSubmit || attachment.dirty, pending: editor.busy,
      confirmation: invalidating ? "确认已取得失效凭据？原签发版本将停止计入单证覆盖量。" : reviewing ? "已对照原件、计划和实际接收量，确认提交本次核验意见？" : documentId ? "确认已取得所选批次的真实签署凭据并提交独立复核？" : "确认按本合同及当前计划保存草稿？",
      execute: async () => { const result = await editor.submit(await form.validateFields()); editor.markClean(); return result; } });
  }
  const keyword = search.trim().toLowerCase();
  const rows = data?.documents.filter(row => [numberOf(row), row.issuerLegalName, row.state === "draft" ? "草稿" : purposes[row.registration.purpose],
    row.state === "draft" ? shortAt(row.createdAt) : shortAt(row.registration.issuedAt)].some(value => value.toLowerCase().includes(keyword)));
  return <Form form={form} layout="vertical" {...editor.formProps}>
    <UnsavedChangesGuard dirty={dirty || operation.unknown} busy={busy} />
    <CorePage<Fields> title={current ? `联运单证 · ${numberOf(current)}` : "合同联运单证"} actions={actions}>
      <PlansFeedback operation={operation} error={editor.error} />
      {!readable ? <Alert type="warning" title="请核对当前企业与运输计划读取权限" /> : <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>{null}</QueryState>}
      {data?.reason && <Alert type="warning" title="当前签发依据待核" description={data.reason} />}
      {source && !previewingHistory && <ListSection title="本合同与确认计划"><RecordFacts items={[
        { key: "issuer", label: "签发方", value: source.issuerLegalName }, { key: "route", label: "起讫", value: `${source.origin} → ${source.destination}` },
        { key: "revision", label: "计划版本", value: `第 ${source.planVersion} 版 · 修订 ${source.planRevision}` },
        { key: "at", label: "确认时间", value: at(source.confirmedAt) }, { key: "count", label: "本单可用实收批次", value: source.receipts.length }
      ]} /></ListSection>}
      {data && !documentId && <ListSection title="本合同单证">
        <Input aria-label="筛选本合同单证" placeholder="单证号、签发企业、登记事项或日期" allowClear value={search} onChange={event => setSearch(event.target.value)} />
        <Table rowKey="id" dataSource={rows} pagination={{ pageSize: 10 }} columns={[
        { title: "单证号", key: "number", ...columnRole.primary(168), render: (_, row) => numberOf(row) },
        { title: "签发企业", dataIndex: "issuerLegalName" }, { title: "货量", key: "amount", render: (_, row) => amountOf(row) },
        { title: "状态", key: "state", filters: ["draft", "pending_review", "recorded", "returned", "invalidated"].map(value => ({ text: planStates[value], value })),
          onFilter: (key, row) => row.state === key, render: (_, row) => planStates[row.state] },
        { title: "修订", dataIndex: "revision" }, { title: "更新时间", dataIndex: "updatedAt", render: at },
        { title: "操作", ...columnRole.actions(90), render: (_, row) => <RowAction disabled={inactive} onClick={() => open(row.id)}>查看办理</RowAction> }
      ]} /></ListSection>}
      {data && current && <ListSection title="原件与修订"><Table rowKey="revision" dataSource={data.history} pagination={{ pageSize: 8 }} columns={[
        { title: "修订", dataIndex: "revision" }, { title: "单证号", key: "number", render: (_, row) => numberOf(row) },
        { title: "状态", key: "state", render: (_, row) => planStates[row.state] }, { title: "实收量", key: "amount", render: (_, row) => amountOf(row) },
        { title: "登记或复核时间", dataIndex: "updatedAt", render: at },
        { title: "操作", ...columnRole.actions(92), render: (_, row) => <RowAction disabled={inactive || row.revision === selectedHistory?.revision}
          onClick={() => setHistoryRevision(row.revision)}>{row.revision === current.revision ? "回到当前" : "查看原版"}</RowAction> }
      ]} /></ListSection>}
      {selectedHistory && (selectedHistory.state === "draft" ? <Alert type="info" title="草稿尚未签发" description={selectedHistory.evidence} />
        : <IssuedOriginal row={selectedHistory} source={source} />)}
      {self && !previewingHistory && <Alert type="info" title="已提交登记，请由另一名有确认权的经办人复核原件" />}
      {current && <OriginalFiles current={current} busy={busy || operation.unknown || !!operation.receipt} onChange={setAttachment}
        select={writable && !reviewing && !invalidating && !!source && !operation.receipt ? proof => setFile({ revision: current.revision, proof }) : undefined} />}
      {originalFile && !operation.receipt && <FormSection title="本次选入原件"><span>{originalFile.fileName}</span>
        <Button disabled={locked} onClick={() => setFile(undefined)}>移除本次选择</Button></FormSection>}
      {writable && !operation.receipt && (invalidating ? <FormSection title={`登记已核实修订 ${issued?.revision} 的失效依据`}>
        {dateField(["occurredAt"], "实际失效时间", locked)}{noteField(["evidence"], "失效原因与原凭据", locked)}
      </FormSection> : reviewing ? <FormSection title="独立核验">
        <Form.Item name="decision" label="核验结果" rules={[{ required: true }]}><Select disabled={locked} options={[
          { value: "accept", label: "原件与签发范围一致", disabled: !source }, { value: "return", label: "退回补正" }
        ]} /></Form.Item>{noteField(["evidence"], "核验凭据或补正说明", locked)}
      </FormSection> : !current && source ? <FormSection title="新建单证草稿">
        {textField(["proposedNumber"], "拟单证号", 80, locked, false)}{noteField(["evidence"], "制单依据", locked)}
      </FormSection> : source && (source.receipts.length ? <SignatureFields source={source} issued={issued} disabled={locked} />
        : <Alert type="warning" title="暂无可签发批次" description="请核对原首接、计量及其他单证已占用的批次。" />))}
    </CorePage>
  </Form>;
}
