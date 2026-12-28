/** 保单登记和原覆盖摘要复用公共表单/详情；不把草稿、核验或外部连接混为承保结果。 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, CorePage, Form, ListSection, QueryState, Select, Table, UnsavedChangesGuard, useCoreForm, useCoreRequest, useCoreSession, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { RecordFacts } from "@rental-os/platform-admin/ui";
import { InsuranceCoverageSchema, InsuranceOptionsSchema, InsuranceReferenceRecord, SaveInsurancePolicy, type InsurancePolicy } from "../../src/exceptions/insurance-contracts";
import type { InsuranceCase } from "../../src/exceptions/insurance-case-contracts";
import type { Incident } from "../../src/exceptions/contracts";
import type { TransportClaim } from "../../src/exceptions/claim-contracts";
import { at, dateField, destination, exceptionMoney, exceptionMoneyField, ExceptionFacts, ExceptionsFeedback, noteField, permit, quantityField, textField, useExceptionOperation, useExceptionsNavigation } from "./shared";
import { transportUnit } from "../waybills/shared";
import type { Waybill } from "../../src/waybills/contracts";
type Values = Record<string, unknown>;

type ReferenceProps = { blocked: boolean; initiallyExpanded?: boolean } & ({ source: TransportClaim; item?: never } | { source: Incident; item: InsuranceCase });

/** 打开时重新核对当前权限。收起即卸载，重新展开不展示上一次读取的原件。 */
export function ReferencedPolicy(props: ReferenceProps) {
  const [expanded, setExpanded] = useState(props.initiallyExpanded ?? false);
  const session = useCoreSession(), { can } = useExceptionsNavigation();
  if (!session.isCurrent("multimodal") || session.data?.tenantId !== props.source.tenantId || !can("exceptions:read")) return null;
  const reference = props.item ? props.item.policy : props.source.policy;
  if (!reference) return null;
  const label = props.item ? "报案" : "索赔";
  return <>
    <Button aria-expanded={expanded} disabled={!expanded && props.blocked} onClick={() => setExpanded(value => !value)}>
      {expanded ? "收起" : "查看"}{label}所引保单 · 修订 {reference.revision}
    </Button>
    {expanded && <PolicyHistory {...props} reference={reference} />}
  </>;
}

function PolicyHistory({ source, item, reference, blocked }: ReferenceProps & { reference: NonNullable<TransportClaim["policy"]> }) {
  const { request, queryKey } = useCoreRequest(), { navigate } = useExceptionsNavigation();
  const { id, enterpriseId, revision } = source, kind = item ? "incident" : "claim";
  const query = useQuery({ queryKey: [...queryKey, "insurance-reference", enterpriseId, kind, id, revision, item?.id, reference.id, reference.revision],
    refetchOnMount: "always", gcTime: 0, queryFn: async ({ signal }) => {
      const result = InsuranceReferenceRecord.parse(await request(`/enterprises/${enterpriseId}/transport-insurance/references/${kind}/${id}`,
        { signal, params: { expectedRevision: revision, caseId: item?.id } }));
      if (result.value.id !== reference.id || result.value.revision !== reference.revision) throw new Error("所引保单修订已变化，请刷新原记录");
      if (result.kind === "policy") {
        const policy = result.value;
        if (policy.tenantId !== source.tenantId || policy.enterpriseId !== enterpriseId || policy.orderId !== source.orderId
          || policy.customerUserId !== source.customerUserId || policy.projectId !== source.projectId || !policy.verification
          || !["documented", "cancelled"].includes(policy.state)) throw new Error("保单原件与当前合同范围不符");
      } else if (!source.projectId) throw new Error("当前合同缺少保单共享依据");
      return result;
    } });
  const data = query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData && query.isFetchedAfterMount ? query.data : undefined;
  if (query.fetchStatus === "paused") return <Alert type="warning" title="保单读取已暂停，请恢复连接后重试" />;
  return <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
    {data?.kind === "policy" && <>
      <ExceptionFacts record={data} />
      <Button disabled={blocked} onClick={() => navigate("exceptions-detail", { enterpriseId, kind: "policy", recordId: reference.id })}>查看当前保单及撤保记录</Button>
    </>}
    {data?.kind === "shared" && <ListSection title="项目共享保单条款"><RecordFacts items={[
      { key: "number", label: "保单号", value: data.value.policyNumber }, { key: "insurer", label: "保险人", value: data.value.insurer },
      { key: "deductible", label: "免赔", value: data.value.deductible }, { key: "exclusions", label: "除外", value: data.value.exclusions, wide: true }
    ]} /></ListSection>}
  </QueryState>;
}

export function InsuranceEditor({ policy, onBack }: { policy?: InsurancePolicy; onBack?: () => void }) {
  const { params, navigate } = useExceptionsNavigation(), { enterpriseId } = params, orderId = policy?.orderId ?? params.orderId,
    { request, queryKey } = useCoreRequest(), [form] = Form.useForm<Values>(), operation = useExceptionOperation(policy?.id ?? orderId, enterpriseId, !policy);
  const query = useQuery({ queryKey: [...queryKey, "exception-policy-options", enterpriseId, orderId], meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
    const result = InsuranceOptionsSchema.parse(await request(`/enterprises/${enterpriseId}/transport-insurance/options`, { signal, params: { orderId, scope: "contract" } }));
    if (result.orderId !== orderId) throw new Error("原合同保险范围不符"); return result;
  } });
  useEffect(() => { if (policy) form.setFieldsValue({ ...policy, planId: policy.plan.id, segmentIds: policy.plan.segments.map(value => value.id),
    amounts: Object.fromEntries(policy.cargo.map(value => [value.lineId, value.quantity])) }); }, [form, policy]);
  const planId = Form.useWatch("planId", form) as string | undefined, plan = query.data?.plans.find(value => value.id === planId),
    unavailable = !query.data || Boolean(query.error) || query.isFetching || operation.unknown || !operation.ready || operation.busy || Boolean(operation.receipt);
  const editor = useCoreForm({ form, permissions: permit("exceptions:manage"), disabled: unavailable, onSave: async values => {
    if (!query.data || !plan || unavailable) throw new Error("请重新取得本合同当前已确认计划");
    const amounts = values.amounts as Record<string, unknown> | undefined;
    return operation.execute(`/enterprises/${enterpriseId}/transport-insurance`, SaveInsurancePolicy.parse({ operationId: crypto.randomUUID(),
      ...(policy ? { id: policy.id } : {}), expectedRevision: policy?.revision ?? 0, orderId, expectedOrderRevision: query.data.orderRevision,
      scope: "contract", shareCoverageWithProject: false, planId: plan.id, expectedPlanRevision: plan.revision, segmentIds: values.segmentIds,
      cargo: query.data.cargo.filter(line => amounts?.[line.lineId] !== undefined && amounts[line.lineId] !== "" && amounts[line.lineId] !== null)
        .map(line => ({ lineId: line.lineId, unit: line.unit, quantity: amounts![line.lineId] })),
      policyNumber: values.policyNumber, insurer: values.insurer, policyholder: values.policyholder, insured: values.insured, currency: "CNY", insuredValue: exceptionMoney(values.insuredValue),
      validFrom: values.validFrom, validUntil: values.validUntil, issuedAt: values.issuedAt, insuranceType: values.insuranceType,
      deductible: values.deductible, exclusions: values.exclusions, claimInstructions: values.claimInstructions, policyEvidence: values.policyEvidence }));
  } });
  const disabled = unavailable || editor.busy, actions: CoreAdminPageAction<Values>[] = [onBack
    ? { id: "back", kind: "command", label: "返回原件详情", slot: "navigation", disabled: operation.unknown || operation.busy || editor.busy,
      ...(editor.dirty ? { confirmation: "尚有未保存的保单内容，确认放弃本次编辑并返回？" } : {}), execute: async () => { onBack(); } }
    : { id: "back", kind: "navigate", label: "签收与异常", slot: "navigation", to: destination("exceptions-order", { enterpriseId, orderId, side: "owner" }) }];
  if (operation.unknown) actions.push({ id: "reconcile", kind: "command", label: "核对原办理", execute: async () => { const result = await operation.reconcile(); editor.markClean(); return result; } });
  else if (operation.receipt) actions.push({ id: "result", kind: "command", label: "查看原登记结果", execute: async () => {
    const record = operation.receipt!.records[0]; navigate("exceptions-detail", { enterpriseId, kind: record.kind, recordId: record.id });
  } });
  else actions.push({ id: "save", kind: "command", label: "保存保单草稿", permissions: permit("exceptions:manage"), disabled, pending: editor.busy, emphasis: "primary",
    confirmation: "按原件登记本合同覆盖范围，保存后仍须核验保险人凭据。", execute: async () => { const result = await editor.submit(await form.validateFields()); editor.markClean(); return result; } });
  return <Form form={form} layout="vertical" {...editor.formProps}><UnsavedChangesGuard dirty={editor.dirty || operation.unknown} busy={editor.busy || operation.busy} />
    <CorePage<Values> title="登记原保单" actions={actions}><ExceptionsFeedback operation={operation} error={editor.error} />
      <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>{null}</QueryState>
      <ListSection title="保单原件">
        {textField(["policyNumber"], "保单号", 160, disabled)}{textField(["insuranceType"], "险种", 160, disabled)}
        {(["insurer", "policyholder", "insured"] as const).map((key, index) => <ListSection key={key} title={["保险人", "投保人", "被保险人"][index]}>
          {textField([key, "legalName"], "名称", 160, disabled)}{noteField([key, "identityEvidence"], "主体身份依据", disabled)}</ListSection>)}
        {exceptionMoneyField("insuredValue", "保险价值", disabled)}
        {dateField(["issuedAt"], "原件签发时间", disabled)}{dateField(["validFrom"], "保险开始", disabled)}{dateField(["validUntil"], "保险截止", disabled)}
        {noteField(["deductible"], "免赔条款（无免赔也须按原件明确填写）", disabled)}{noteField(["exclusions"], "除外条款", disabled)}
        {noteField(["claimInstructions"], "理赔所需资料与时效依据", disabled)}{noteField(["policyEvidence"], "保单原件依据", disabled)}
      </ListSection>
      <ListSection title="实际覆盖范围"><Form.Item name="planId" label="原已确认计划" rules={[{ required: true }]}><Select disabled={disabled}
        options={query.data?.plans.map(value => ({ value: value.id, label: `计划版本 ${value.version} · 修订 ${value.revision}` }))} onChange={() => form.setFieldValue("segmentIds", [])} /></Form.Item>
        <Form.Item name="segmentIds" label="原件覆盖段" rules={[{ required: true }]}><Select mode="multiple" disabled={disabled || !plan}
          options={plan?.segments.map(value => ({ value: value.id, label: value.title }))} /></Form.Item>
        {query.data?.cargo.map(line => quantityField(["amounts", line.lineId], `${line.title}（${transportUnit(line.unit)}，原约定 ${line.quantity}，未覆盖留空）`, disabled))}
      </ListSection>
    </CorePage></Form>;
}
export function InsuranceCoveragePanel({ enterpriseId, orderId, waybill }: { enterpriseId: string; orderId: string; waybill?: Waybill }) {
  const { request, queryKey } = useCoreRequest();
  const query = useQuery({ queryKey: [...queryKey, "exception-insurance-coverage", enterpriseId, orderId, waybill?.id, waybill?.revision],
    refetchOnMount: "always", queryFn: async ({ signal }) => {
      const params = waybill ? { orderId, waybillId: waybill.id } : { orderId };
      const result = InsuranceCoverageSchema.parse(await request(`/enterprises/${enterpriseId}/transport-insurance/coverage`, { signal, params }));
      if (result.orderId !== orderId) throw new Error("保险覆盖不属于当前合同");
      if (waybill && (result.segments.length !== 1 || result.segments[0].segmentId !== waybill.segmentId))
        throw new Error("运输段已变化，请重新读取原运单");
      return result;
    } });
  const coverage = query.isSuccess && !query.isPlaceholderData && !query.isFetching ? query.data : undefined;
  const labels = { documented_scope: "原件已核覆盖范围", pending_verification: "待核验原件", uncovered: "未覆盖" };
  return <ListSection title={waybill ? "本运单保险覆盖" : "逐段保险覆盖"}>
    <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {coverage?.segments.map(segment => <ListSection key={segment.segmentId} title={segment.title}>
        <p>核对时段 {at(segment.fromAt)} 至 {at(segment.untilAt)}</p>
        <Table rowKey="lineId" pagination={false} dataSource={segment.cargo} columns={[
          { title: "货物", dataIndex: "title" },
          { title: "数量", key: "quantity", render: (_, line) => line.quantity + " " + transportUnit(line.unit) },
          { title: "覆盖", key: "status", render: (_, line) => labels[line.status] },
          { title: "保单原件与条款", key: "policy", render: (_, line) => line.policies.length ? line.policies.map(value => <div key={value.id}>
            {value.insurer} · {value.policyNumber} · {labels[value.status]} · 免赔 {value.deductible} · 除外 {value.exclusions}
          </div>) : "尚无相符保单" }
        ]} />
      </ListSection>)}
      {coverage?.warnings.map((title, index) => <Alert key={index} type="info" title={title} />)}
  </QueryState></ListSection>;
}
