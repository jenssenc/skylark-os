/** 只选原交出短少行。提交绑定所选交接和货位修订，沿原异常收据恢复。 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, CorePage, Form, ListSection, QueryState, Table, UnsavedChangesGuard, useCoreForm, useCoreRequest,
  type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { RecordDetailLayout, RecordDetailStack } from "@rental-os/platform-admin/ui";
import { Id } from "../../src/enterprise-contracts";
import { ExceptionsReceiptLookup, ExceptionsReceiptSchema, PickupShortages, ReportOperatorIncident } from "../../src/exceptions/contracts";
import { useEnterpriseWorkAccess } from "../directory-shared";
import { columnRole, RowAction, ShortCode } from "../list-ui";
import { useMultimodalOriginalOperation } from "../transport-resources/operation";
import { transportUnit } from "../waybills/shared";
import { at, destination, exceptionReceiptPath, ExceptionsFeedback, noteField, permit, useExceptionsNavigation } from "./shared";

type Row = typeof PickupShortages["_output"]["rows"][number];
type Values = { description: string; evidence: string };

export function PickupShortagePage() {
  const { params } = useExceptionsNavigation(), { queryKey } = useCoreRequest();
  return <Shortages key={JSON.stringify([queryKey, params])} enterpriseId={Id.parse(params.enterpriseId)}
    orderId={Id.parse(params.orderId)} handoverId={Id.parse(params.handoverId)} />;
}

function Shortages({ enterpriseId, orderId, handoverId }: { enterpriseId: string; orderId: string; handoverId: string }) {
  const { request, queryKey } = useCoreRequest(), cache = useQueryClient(), { can, navigate } = useExceptionsNavigation();
  const work = useEnterpriseWorkAccess(enterpriseId, "dispatch"), [form] = Form.useForm<Values>();
  const [selection, select] = useState<{ revision: number; row: Row }>();
  const operation = useMultimodalOriginalOperation({ module: "exceptions", sharedPageScope: "pickup-shortage/" + handoverId,
    receipt: input => {
      const receipt = ExceptionsReceiptSchema.parse(input), incident = receipt.records[0];
      if (receipt.action !== "report_incident" || receipt.enterpriseId !== enterpriseId || receipt.records.length !== 1
        || incident.kind !== "incident" || incident.revision !== 1 || incident.state !== "open") throw new Error("收据与原短少报告不符");
      return receipt;
    }, lookup: ExceptionsReceiptLookup.parse,
    identity: receipt => ({ id: receipt.orderId, tenantId: receipt.tenantId, enterpriseId: receipt.actorEnterpriseId }),
    recovery: { lookup: (read, operationId) => read(exceptionReceiptPath(enterpriseId, operationId)) } }, orderId, enterpriseId);
  const report = operation.receipt?.records[0];
  const key = [...queryKey, "pickup-shortages", enterpriseId, orderId, handoverId];
  const query = useQuery({ queryKey: key, meta: { liveRefresh: false }, refetchOnMount: "always", queryFn: async ({ signal }) => {
    const result = PickupShortages.parse(await request("/enterprises/" + enterpriseId + "/pickup-handovers/" + handoverId + "/shortages", { signal }));
    if (result.handoverId !== handoverId || result.orderId !== orderId || result.enterpriseId !== enterpriseId)
      throw new Error("交出单与当前合同或企业不符");
    if (report && !result.rows.some(row => row.incidentId === report.id && (!selection || row.positionId === selection.row.positionId)))
      throw new Error("原交出行尚未读到本次异常，请重新核对");
    return result;
  } });
  // 转办不改变交接修订。提交和断线恢复后都要从原交出单读到异常，才能继续处理下一行。
  const { refetch } = query;
  useEffect(() => {
    if (report) void refetch();
  }, [report, refetch]);
  const waiting = Boolean(report && !query.data?.rows.some(row => row.incidentId === report.id));
  const data = query.error || query.isPlaceholderData || !query.isFetchedAfterMount || waiting ? undefined : query.data;
  const current = data?.rows.find(row => row.positionId === selection?.row.positionId);
  const changed = Boolean(selection && (selection.revision !== data?.revision || !current || current.incidentId
    || current.positionRevision !== selection.row.positionRevision || current.shortage !== selection.row.shortage));
  const readOnly = !data || query.isFetching || !operation.ready || operation.busy || operation.unknown;
  const mayReport = work.canPlan && can("exceptions:manage");
  const disabled = readOnly || Boolean(report) || !mayReport || !selection || changed;
  const editor = useCoreForm({ form, permissions: permit("exceptions:manage"), disabled, onSave: async (values: Values) => {
    const checked = cache.getQueryState(key);
    if (disabled || !data || !selection || checked?.status !== "success" || checked.fetchStatus !== "idle" || checked.data !== data)
      throw new Error("请重新读取交出单并核对原短少行");
    const { row, revision } = selection;
    return operation.execute("/enterprises/" + enterpriseId + "/transport-incidents", ReportOperatorIncident.parse({
      operationId: crypto.randomUUID(), orderId, category: "shortage", waybillId: null, occurredAt: data.receivedAt,
      description: values.description, evidence: values.evidence, pickupShortage: { handoverId, expectedRevision: revision,
        positionId: row.positionId, expectedPositionRevision: row.positionRevision }
    }));
  } });
  const back = { enterpriseId, kind: "pickup_handover", recordId: handoverId };
  const actions: CoreAdminPageAction<Values>[] = [{ id: "back", kind: "navigate", slot: "navigation", label: "原节点交接",
    to: destination("handovers-detail", back) }];
  if (operation.unknown) actions.push({ id: "recover", kind: "command", label: "核对原报告", disabled: operation.busy,
    execute: async () => { const receipt = await operation.reconcile(); editor.markClean(); return receipt; } });
  else if (report && data) actions.push({ id: "reported", kind: "navigate", label: "查看已报异常", emphasis: "primary",
    to: destination("exceptions-detail", { enterpriseId, kind: "incident", recordId: report.id }) });
  else if (selection && !report) {
    actions.push({ id: "restart", kind: "command", label: "重新核对", disabled: editor.busy || operation.busy || query.isFetching,
      confirmation: editor.dirty ? "清除本行输入并重读交接短少？" : undefined,
      execute: async () => { await query.refetch({ throwOnError: true }); select(undefined); form.resetFields(); editor.markClean(); } });
    actions.push({ id: "report", kind: "command", label: "登记短少异常", emphasis: "primary", permissions: permit("exceptions:manage"),
      disabled: disabled || editor.busy, pending: editor.busy,
      confirmation: "将这笔短少转入异常调查？货物继续冻结在交出方，找回或确认损失需另行办理。",
      execute: async () => { const receipt = await form.validateFields().then(editor.submit); editor.markClean(); return receipt; } });
  }
  return <Form form={form} layout="vertical" onValuesChange={editor.formProps.onValuesChange}>
    <UnsavedChangesGuard dirty={editor.dirty || operation.unknown} busy={editor.busy || operation.busy} />
    <RecordDetailLayout title="核对交出短少" onBack={() => navigate("handovers-detail", back)} header={<CorePage<Values> actions={actions}>{null}</CorePage>}>
      <ExceptionsFeedback operation={operation} error={editor.error} />
      <QueryState loading={query.isPending || query.isPlaceholderData || work.pending || (waiting && !query.error)} error={query.error || work.error}
        onRetry={() => work.error ? work.retry() : query.refetch({ throwOnError: true })}>{data && <RecordDetailStack>
        <ListSection title={"节点实收 · " + at(data.receivedAt)}><Table<Row> rowKey="positionId" pagination={false} dataSource={data.rows} columns={[
          { title: "货物", dataIndex: "title", ...columnRole.primary() },
          { title: "实物批次", key: "batch", ...columnRole.code(), render: (_, row) => <ShortCode value={row.batchId} /> },
          { title: "交出", key: "sent", ...columnRole.compact(), render: (_, row) => row.sent + " " + transportUnit(row.unit) },
          { title: "实收", key: "received", ...columnRole.compact(), render: (_, row) => row.received + " " + transportUnit(row.unit) },
          { title: "短少", key: "shortage", ...columnRole.compact(), render: (_, row) => row.shortage + " " + transportUnit(row.unit) },
          { title: "办理", ...columnRole.actions(), render: (_, row) => row.incidentId
            ? <RowAction disabled={editor.busy || editor.dirty || operation.busy || operation.unknown} onClick={() => navigate("exceptions-detail",
              { enterpriseId, kind: "incident", recordId: row.incidentId! })}>查看异常</RowAction>
            : mayReport ? <RowAction disabled={readOnly || editor.busy || editor.dirty} onClick={() => {
              if (report) operation.prepareNext();
              form.resetFields(); editor.markClean(); select({ revision: data.revision, row });
            }}>
              {row.positionId === selection?.row.positionId ? "已选择" : "登记异常"}</RowAction> : "待登记" }
        ]} /></ListSection>
        {changed && !report && <Alert type="warning" title="交接或货位已变化，请重新核对后选择" />}
        {selection && !report && <ListSection title={selection.row.title + " · 短少 " + selection.row.shortage + " " + transportUnit(selection.row.unit)}>
          {noteField(["description"], "短少情况及调查进展", disabled)}
          {noteField(["evidence"], "交接、计量及调查依据", disabled)}
        </ListSection>}
      </RecordDetailStack>}</QueryState>
    </RecordDetailLayout>
  </Form>;
}
