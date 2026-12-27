/** 节点交出草稿仅从已获权的项目委托或原接回范围取货。原操作待核时锁定输入。 */
import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, CorePage, Form, QueryState, UnsavedChangesGuard, useCoreForm, useCoreRequest, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { FormSection, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { handoverCommission, isReverseHandoverExecution } from "../../src/handovers/execution-contracts";
import { Id } from "../../src/enterprise-contracts";
import { HandoverRecordSchema, PickupHandoverPreparation, SavePickupHandover } from "../../src/handovers/contracts";
import { PlanOrderChoice, PlanRecordChoice } from "../transport-plans/shared";
import { CargoFields, dateField, exhaustedPosition, noteField } from "./fields";
import { destination, HandoverFeedback, permit, recordPath, useHandoverNavigation, useHandoverOperation } from "./shared";
import { useEnterpriseWorkAccess } from "../directory-shared";
import { factItems, refText } from "./facts";
type Values = Record<string, unknown>;
export function PickupHandoverEditor({ enterpriseId, id, sourceId }: { enterpriseId: string; id: string; sourceId?: string }) {
  const { request, queryKey } = useCoreRequest(), [form] = Form.useForm<Values>(), initialized = useRef(false), isNew = id === "new",
    operation = useHandoverOperation(enterpriseId, "pickup_handover", isNew ? undefined : id), { navigate } = useHandoverNavigation();
  const record = useQuery({ queryKey: [...queryKey, "pickup-handover-editor", enterpriseId, id], enabled: !isNew, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
    const row = HandoverRecordSchema.parse(await request(recordPath(enterpriseId, "pickup_handover", id), { signal }));
    if (row.kind !== "pickup_handover" || row.value.id !== id || row.value.operatorEnterpriseId !== enterpriseId) throw new Error("原节点交出草稿不属于当前企业"); return row.value;
  } });
  const previous = record.error ? undefined : record.data, orderId = Form.useWatch("orderId", form) as string | undefined,
    chosenCommission = Form.useWatch("commissionId", form) as string | undefined,
    commissionId = (previous ? handoverCommission(previous.receiverExecution)?.id : undefined) ?? sourceId ?? chosenCommission,
    chosenFlow = Form.useWatch("flowId", { form, preserve: true }) as string | undefined, flowId = previous?.receiverExecution.flowId ?? chosenFlow;
  // 选择合同与委托会令表单变脏，仍须允许选批次。填写实物信息后才锁定来源。
  const draft = Form.useWatch([], { form, preserve: true }) as Values | undefined;
  const hasDetails = Boolean(Array.isArray(draft?.lines) && draft.lines.length || draft?.occurredAt || draft?.evidence);
  const source = useQuery({ queryKey: [...queryKey, "pickup-handover-preparation", enterpriseId, commissionId, flowId], enabled: Boolean(commissionId), meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
    const result = PickupHandoverPreparation.parse(await request("/enterprises/" + enterpriseId + "/pickup-handover-preparation/" + Id.parse(commissionId), {
      signal, params: flowId ? { flowId: Id.parse(flowId) } : undefined
    }));
    if (handoverCommission(result.receiverExecution)?.id !== commissionId || (flowId && result.receiverExecution.flowId !== flowId))
      throw new Error("节点准备依据与原委托或批次不符");
    return result;
  } });
  const { allowed } = useEnterpriseWorkAccess(enterpriseId, "dispatch");
  const basis = !allowed || source.error || source.isFetching ? undefined : source.data;
  const exhausted = Boolean(basis?.positions.every(exhaustedPosition));
  const locked = operation.busy || operation.unknown || !operation.ready || Boolean(operation.receipt) || !basis
    || !isNew && (!previous || record.isFetching || previous.state !== "draft");
  const disabled = locked || exhausted;
  const editor = useCoreForm({ form, permissions: permit("handovers:manage"), disabled, onSave: async (values: Values) => {
    if (disabled || !basis) throw new Error("先读取原已接受委托及可交出量");
    const fresh = await source.refetch({ throwOnError: true });
    if (!fresh.data || JSON.stringify(fresh.data.receiverExecution) !== JSON.stringify(basis.receiverExecution)) throw new Error("原执行依据已变化，请重新核对");
    const lines = (values.lines as Values[] ?? []).map(({ containerMarks: _marks, ...line }) => line);
    return operation.execute("/enterprises/" + enterpriseId + "/pickup-handovers", SavePickupHandover.parse({ operationId: crypto.randomUUID(),
      ...(isNew ? {} : { id }), expectedRevision: previous?.revision ?? 0, receiverExecution: basis.receiverExecution,
      lines, occurredAt: values.occurredAt, evidence: values.evidence }));
  } });
  useEffect(() => { if (previous && !initialized.current) { form.setFieldsValue({ lines: previous.lines, occurredAt: previous.occurredAt, evidence: previous.evidence }); initialized.current = true; editor.markClean(); } }, [previous, form, editor.markClean]);
  const actions: CoreAdminPageAction<Values>[] = [{ id: "back", kind: "navigate", slot: "navigation", label: "交接与场站", to: destination("handovers-enterprise", { enterpriseId }) }];
  if (operation.unknown) actions.push({ id: "recover", kind: "command", label: "核对原办理", execute: async () => { const receipt = await operation.reconcile(); editor.markClean(); return receipt; } });
  else if (allowed && !operation.receipt) actions.push({ id: "save", kind: "command", label: "保存交出草稿", emphasis: "primary", permissions: permit("handovers:manage"), disabled,
    pending: editor.busy, confirmation: "保存本次节点交出草稿？", execute: async () => editor.submit(await form.validateFields()) });
  const sourceLocked = !isNew || !allowed || hasDetails || operation.busy || operation.unknown || editor.busy || Boolean(operation.receipt);
  const fieldsLocked = locked || editor.busy || (exhausted && !hasDetails);
  return <CorePage title={basis && isReverseHandoverExecution(basis.receiverExecution) ? "接回节点交出" : "节点交出"} actions={actions}>
    <UnsavedChangesGuard dirty={editor.dirty || operation.unknown} busy={editor.busy || operation.busy} />
    <HandoverFeedback operation={operation} error={editor.error} />
    <Form form={form} layout="vertical" onValuesChange={editor.formProps.onValuesChange} disabled={!allowed || operation.busy || operation.unknown || editor.busy || Boolean(operation.receipt)}>
      {isNew && !sourceId && <FormSection title="原接受委托"><Form.Item name="orderId" label="原运输合同" rules={[{ required: true }]}><PlanOrderChoice enterpriseId={enterpriseId}
        disabled={sourceLocked} onChange={() => { form.setFieldsValue({ commissionId: undefined, flowId: undefined, lines: [] }); }} /></Form.Item>
        {orderId && <Form.Item name="commissionId" label="已接受的运输委托" rules={[{ required: true }]}><PlanRecordChoice enterpriseId={enterpriseId} orderId={orderId} kind="commission" state="accepted"
          disabled={sourceLocked} onChange={() => form.setFieldsValue({ flowId: undefined, lines: [] })} /></Form.Item>}</FormSection>}
      <QueryState loading={!isNew && record.isPending || Boolean(commissionId) && source.isPending} error={record.error || source.error}
        onRetry={() => record.error ? record.refetch({ throwOnError: true }) : source.refetch({ throwOnError: true })}>
        {basis ? <><RecordFacts items={factItems({ "交接地点": refText(basis.node), "原接收企业": basis.receiverLegalName, "原合同": basis.orderId,
          "接受委托": handoverCommission(basis.receiverExecution)?.id, "原计划版本": basis.receiverExecution.planVersion })} />
          {basis.flows && <FormSection title="原共同计划批次"><Select aria-label="原共同计划批次" value={basis.receiverExecution.flowId} options={basis.flows.map(row => ({ value: row.id, label: row.title }))}
            disabled={sourceLocked}
            onChange={value => form.setFieldsValue({ flowId: value, lines: [] })} /></FormSection>}
          {exhausted && <Alert type="info" title="当前批次没有可交货物" description="请核对原保管位置、预留、冻结及已交数量。" />}
          <CargoFields measured disabled={fieldsLocked} positions={basis.positions} positionLabel="本次节点当前可交位置"
            onPosition={(index, revision) => { form.setFieldValue(["lines", index, "expectedRevision"], revision); editor.formProps.onValuesChange?.({}, form.getFieldsValue()); }} />
          {dateField(["occurredAt"], "实际交出时间", fieldsLocked)}{noteField(["evidence"], "本次交出依据", fieldsLocked)}</>
          : !commissionId && <Alert type="info" title="请选择原接受委托" description="也可从原首段委托详情进入，来源将按当前权限重新核对。" />}
      </QueryState>
    </Form>
  </CorePage>;
}
