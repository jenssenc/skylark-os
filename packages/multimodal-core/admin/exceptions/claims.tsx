/** 索赔申请表绑定原异常准备结果；金额为原材料登记，客户确认及费用处理分别办理。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, CorePage, Form, Input, ListSection, QueryState, Select, Table, UnsavedChangesGuard, useCoreForm, useCoreRequest, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { compare, decimal, exact } from "../../src/billing/decimal";
import { TransportQuantity } from "../../src/transport-resources/contracts";
import { ClaimFinanceStatusSchema, OperatorClaimPreparation, SubmitSupplierRecovery, SubmitTransportClaim } from "../../src/exceptions/claim-contracts";
import { columnRole, RowAction } from "../list-ui";
import { transportUnit } from "../waybills/shared";
import { dateField, exceptionMoney, exceptionMoneyField, ExceptionsFeedback, noteField, permit, useExceptionOperation, useExceptionsNavigation } from "./shared";
type Values = { amounts?: Record<string, string>; requestedAmount: string; reason: string; evidence: string;
  originEvidence: string; deadlineAt?: string | null; deadlineEvidence: string; policyId?: string };
const revisionKey = (value: { id: string; revision: number }) => `${value.id}/${value.revision}`;
const claimStatus = { submitted: "已提交待处理", offered: "金额方案待对方确认", confirmed: "方案已双方确认" };

function applicationData(input: unknown) {
  const data = OperatorClaimPreparation.parse(input);
  if (!data.application) throw new Error("未取得本次异常的申请依据，请重新核对");
  const choices = data.application.recoveries.map(row => {
    const claim = data.confirmedClaims.find(value => value.id === row.claimId);
    const commission = data.commissions.find(value => value.id === row.commissionId);
    if (!claim || !commission) throw new Error("追偿依据与原赔付或委托不符");
    return { key: revisionKey(claim) + "/" + revisionKey(commission), claim, commission, cargo: row.cargo };
  });
  return { ...data, ...data.application, choices };
}

export function ClaimEditor({ incidentId, incidentRevision, orderId, recovery, onBack }: {
  incidentId: string; incidentRevision: number; orderId: string; recovery: boolean; onBack: () => void;
}) {
  const { params, navigate } = useExceptionsNavigation(), { enterpriseId } = params, { request, queryKey } = useCoreRequest(), [form] = Form.useForm<Values>();
  const [choiceKey, choose] = useState<string>();
  const query = useQuery({ queryKey: [...queryKey, "exception-claim-preparation", enterpriseId, orderId, incidentId, incidentRevision, "application"], refetchOnMount: "always", meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
    const data = applicationData(await request(`/enterprises/${enterpriseId}/transport-incidents/${incidentId}/claim-preparation`, { signal, params: { view: "application" } }));
    if (data.incidentId !== incidentId || data.orderId !== orderId || data.incidentRevision !== incidentRevision)
      throw new Error("原合同或异常修订已变化，请返回原异常重新核对");
    return data;
  } });
  const operation = useExceptionOperation(orderId, enterpriseId, true);
  const data = query.isSuccess && !query.isPlaceholderData ? query.data : undefined;
  const existing = data?.existing.filter(row => row.direction === (recovery ? "supplier_recovery" : "customer_compensation")) ?? [];
  const choice = data?.choices.find(row => row.key === choiceKey);
  const mayApply = !!data && (recovery ? !!choice : !existing.length);
  const locked = query.isFetching || !operation.ready || operation.unknown || operation.busy || Boolean(operation.receipt);
  const unavailable = !mayApply || locked;
  const cargo = data?.cargo.flatMap(line => {
    const affected = data.affected.find(row => row.lineId === line.lineId && row.unit === line.unit);
    const eligible = choice?.cargo.find(row => row.lineId === line.lineId && row.unit === line.unit);
    if (recovery && !eligible) return [];
    const maximum = eligible?.quantity ?? (affected && compare(decimal(affected.quantity), decimal(line.quantity)) < 0 ? affected.quantity : line.quantity);
    const facts = ["合同 " + line.quantity];
    if (affected) facts.push("本次异常 " + affected.quantity);
    if (eligible) facts.push("可追偿数量上限 " + eligible.quantity);
    return [{ ...line, maximum, label: `${line.title}（${transportUnit(line.unit)}，${facts.join("，")}，无涉留空）` }];
  }) ?? [];
  const editor = useCoreForm({ form, permissions: permit("exceptions:manage"), disabled: unavailable, onSave: async values => {
    if (!data || unavailable) throw new Error("请先读取原异常资料");
    const policy = data.policies.find(value => revisionKey(value) === values.policyId);
    if (values.policyId && !policy) throw new Error("所选保单版本已变化，请重新核对原件");
    const lines = cargo.flatMap(line => {
      const input = values.amounts?.[line.lineId];
      if (input == null || input === "") return [];
      return [{ lineId: line.lineId, unit: line.unit, quantity: input }];
    });
    if (!lines.length) throw new Error("请填写本次索赔涉及的货物数量");
    const fields = { operationId: crypto.randomUUID(), incidentId, expectedIncidentRevision: incidentRevision,
        requestedAmount: exceptionMoney(values.requestedAmount), currency: "CNY", reason: values.reason, evidence: values.evidence, originEvidence: values.originEvidence,
        deadlineAt: values.deadlineAt ?? null, deadlineEvidence: values.deadlineEvidence, policy: policy ? { id: policy.id, revision: policy.revision } : null,
        cargo: lines };
    return operation.execute(`/enterprises/${enterpriseId}/${recovery ? "transport-recoveries" : "transport-claims"}`,
      recovery ? SubmitSupplierRecovery.parse({ ...fields, relatedClaimId: choice?.claim.id, expectedRelatedClaimRevision: choice?.claim.revision,
        commissionId: choice?.commission.id, expectedCommissionRevision: choice?.commission.revision }) : SubmitTransportClaim.parse(fields));
  } });
  const disabled = unavailable || editor.busy, actions: CoreAdminPageAction<Values>[] = [{ id: "back", kind: "command", label: "返回原异常", slot: "navigation", disabled: operation.unknown || operation.busy || editor.busy,
    ...(editor.dirty ? { confirmation: "尚有未提交的索赔内容，确认放弃本次填写并返回？" } : {}), execute: async () => { onBack(); } }];
  if (operation.unknown) actions.push({ id: "reconcile", kind: "command", label: "核对原办理", execute: async () => { const result = await operation.reconcile(); editor.markClean(); return result; } });
  else if (operation.receipt) actions.push({ id: "result", kind: "command", label: "查看申请", execute: async () => {
    const record = operation.receipt!.records[0]; navigate("exceptions-detail", { enterpriseId, kind: record.kind, recordId: record.id });
  } });
  else {
    actions.push({ id: "refresh", kind: "command", label: "重新核对申请依据", disabled: locked || editor.busy,
      ...(editor.dirty ? { confirmation: "重新核对会清空当前填写的申请材料，确认继续？" } : {}),
      execute: async () => {
        await query.refetch({ throwOnError: true });
        choose(undefined); form.resetFields(); editor.markClean();
      } });
    if (mayApply) actions.push({ id: "submit", kind: "command", label: recovery ? "登记供应商追偿申请" : "登记客户赔付申请",
      emphasis: "primary", permissions: permit("exceptions:manage"), disabled, pending: editor.busy,
      confirmation: "申请仅登记实际材料，责任及精确金额仍须双方确认，后续费用沿原财务办理。",
      execute: async () => { const result = await editor.submit(await form.validateFields()); editor.markClean(); return result; } });
  }
  return <Form form={form} layout="vertical" onValuesChange={editor.formProps.onValuesChange}><UnsavedChangesGuard dirty={editor.dirty || operation.unknown} busy={editor.busy || operation.busy} />
    <CorePage<Values> title={recovery ? "供应商追偿申请" : "客户赔付申请"} actions={actions}><ExceptionsFeedback operation={operation} error={editor.error} />
      <QueryState loading={query.isPending || query.isPlaceholderData} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {data && !operation.receipt && <>
      {existing.length > 0 && <ListSection title={recovery ? "本次异常已有追偿" : "本次异常已有客户赔付申请"}>
        <Table rowKey="id" dataSource={existing} pagination={false} columns={[
          { title: recovery ? "供应商" : "客户", dataIndex: "counterparty", ...columnRole.primary() },
          { title: "状态", key: "state", ...columnRole.compact(), render: (_, row) => claimStatus[row.state] },
          { title: "修订", dataIndex: "revision", ...columnRole.compact() },
          { title: "办理", ...columnRole.actions(), render: (_, row) => <RowAction disabled={locked || editor.dirty || editor.busy}
            onClick={() => navigate("exceptions-detail", { enterpriseId, kind: "claim", recordId: row.id })}>查看原申请</RowAction> }
        ]} />
      </ListSection>}
      {recovery && data.choices.length > 0 && <ListSection title="追偿依据">
        <Form.Item label="客户确认赔付与已接受委托" help={editor.dirty ? "更换委托前，请重新核对申请依据。" : undefined}>
          <Select disabled={locked || editor.busy || editor.dirty} value={choice?.key} placeholder="选择对应的赔付与采购委托"
            onChange={key => choose(key)} options={data.choices.map(({ key, claim, commission }) => ({ value: key,
              label: `${commission.supplier} · ${commission.title}（委托修订 ${commission.revision}） · 赔付 ${claim.amount} 元（修订 ${claim.revision}）` }))} />
        </Form.Item>
      </ListSection>}
      {recovery && !data.choices.length && <Alert type="info" title="暂无可新申请追偿的委托"
        description={!data.confirmedClaims.length ? "请先核对本次异常的客户赔付，取得双方确认的金额方案。"
          : existing.length ? "同一供应商的追偿请沿原申请办理。" : "请核对已接受委托与本次赔付涉及的货物。"} />}
      {mayApply && <ListSection title="原异常与实际依据">
        {cargo.map(line => <Form.Item key={line.lineId} name={["amounts", line.lineId]} label={line.label}
          rules={[{ validator: async (_, input) => {
            if (input == null || input === "") return;
            if (!TransportQuantity.safeParse(input).success) throw new Error("请填写正数，最多六位小数");
            const value = decimal(input);
            if (compare(value, exact(0n)) <= 0 || compare(value, decimal(line.maximum)) > 0)
              throw new Error(`数量须大于零，最多 ${line.maximum} ${transportUnit(line.unit)}`);
            if (["piece", "container", "vehicle"].includes(line.unit) && value.numerator % value.denominator !== 0n)
              throw new Error("件、箱、车的数量须为整数");
          } }]}><Input disabled={disabled} inputMode="decimal" placeholder="填写实际涉及数量" /></Form.Item>)}
        {exceptionMoneyField("requestedAmount", "申请金额", disabled)}{noteField(["reason"], "申请理由", disabled)}
        {noteField(["originEvidence"], "原申请及申请人身份依据", disabled)}{noteField(["evidence"], "货损、交接及责任调查材料", disabled)}
        {dateField(["deadlineAt"], "原约定时限（未知留空）", disabled, false)}{noteField(["deadlineEvidence"], "期限原依据（未知明确说明）", disabled)}
        <Form.Item name="policyId" label="关联准确已核保单（可选）"><Select allowClear disabled={disabled}
          options={data.policies.map(value => ({ value: revisionKey(value), label: `${value.policyNumber} · 修订 ${value.revision}` }))} /></Form.Item>
      </ListSection>}
      </>}
      </QueryState>
    </CorePage></Form>;
}
export function ClaimFinancePanel({ enterpriseId, claimId, revision }: { enterpriseId: string; claimId: string; revision: number }) {
  const { request, queryKey } = useCoreRequest(), query = useQuery({ queryKey: [...queryKey, "exception-claim-finance", enterpriseId, claimId, revision], queryFn: async ({ signal }) => {
    const data = ClaimFinanceStatusSchema.parse(await request(`/enterprises/${enterpriseId}/transport-claims/${claimId}/finance`, { signal }));
    if (data.claimId !== claimId || data.claimRevision !== revision) throw new Error("索赔版本已变化，请重读原详情"); return data;
  } });
  return <ListSection title="原费用状态"><QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
    {query.data && <><Alert type="info" title={query.data.status === "available" ? "原费用观察已取得" : query.data.status === "not_ready" ? "金额尚未双方确认" : "原赔付/追偿费用尚未接通"} description={query.data.evidence} />
      {query.data.charges.map(value => <Alert key={value.id} type="info" title={`${value.amount} ${value.currency}`} description={`${value.state} · 原费用 ${value.id} · 修订 ${value.revision}`} />)}</>}
  </QueryState></ListSection>;
}
