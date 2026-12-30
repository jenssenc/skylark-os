/** 周期出账和原款分配绑定打开时的协议版本。这里只登记原单已有款项的归属。 */
import { useMemo } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Checkbox, Drawer, Form, Input, RecordDisclosure, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import type { RentalCycleAgreement, RentalCycleReceipt } from "@rental-os/rental-core";
import { useOrderEditor } from "./useOrderEditor";
import { type CycleAction, type CycleReference, type useCycleOperation } from "./useCycleOperation";
import { cycleActions } from "./cycle-messages";
import { cycleTime } from "./CyclePlan";
import { OrderMoney } from "./OrderDetailSummary";

export type CycleEdit = { action: Exclude<CycleAction, "draft">; view: RentalCycleAgreement };
type Fields = { reason?: string; billId?: string; sourceId?: string; amount?: number; confirmed: boolean };
export function availableCycleSources(view: RentalCycleAgreement, bill?: RentalCycleAgreement["bills"][number]) {
  if (view.funding?.pending !== false || view.status !== "active") return [];
  const refundOnly = view.review === "original_cancelled" || view.review === "original_changed";
  return (view.sources ?? []).filter(source => source.remaining > 0 && (!refundOnly || source.kind === "refund")
    && Date.parse(source.occurredAt) <= Date.parse(view.observedAt)
    && (bill ? [bill] : view.bills).some(row => row.collected != null && row.refunded != null
      && !row.allocations.some(item => item.sourceId === source.sourceId)
      && (source.kind === "refund" ? row.collected > row.refunded : row.unpaid !== 0)));
}

export function CycleActionEditor({ edit, operation, current, onClose, onComplete }: {
  edit: CycleEdit; operation: ReturnType<typeof useCycleOperation>; current(): boolean; onClose(): void; onComplete(receipt: RentalCycleReceipt): Promise<void>;
}) {
  const { t, locale } = useLocale(), { message, modal } = App.useApp();
  const { action, view } = edit;
  const [form] = Form.useForm<Fields>();
  const billId = Form.useWatch("billId", form), sourceId = Form.useWatch("sourceId", form);
  const selectedBill = view.bills.find(row => row.billId === billId);
  const choices = selectedBill ? availableCycleSources(view, selectedBill) : [];
  const source = choices.find(row => row.sourceId === sourceId);
  const sequence = action === "issue" ? view.nextIssue : selectedBill?.sequence;
  const period = view.plan.periods.find(row => row.sequence === sequence)
    ?? view.renewals?.filter(row => row.status === "effective").flatMap(row => row.periods).find(row => row.sequence === sequence);
  const money = (amount: number | null) => amount == null ? t("待核实") : <OrderMoney value={amount} currency={view.currency} />;
  const at = (value: string) => cycleTime(value, view.plan.timeZone, locale) ?? t("待核实");
  const disabled = !current() || operation.blocked || operation.busy || !!operation.pending || !operation.allowed(action);
  const editor = useOrderEditor({ form, identity: JSON.stringify([view.agreementId, view.revision, view.planHash, action]), disabled,
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对办理内容")),
    onSave: async values => {
      if (!current() || values.confirmed !== true) throw new Error(t("请确认本次办理"));
      const bill = view.bills.find(row => row.billId === values.billId);
      const original = bill && availableCycleSources(view, bill).find(row => row.sourceId === values.sourceId);
      if (action === "allocate" && (!original || !bill || !values.amount || values.amount <= 0 || values.amount > original.remaining))
        throw new Error(t("原款或账单已变化，请重新核对。"));
      if (action === "issue" && (!view.nextIssue || !period)) throw new Error(t("未到出账时点或期次已变化"));
      const version = { agreementId: view.agreementId, revision: view.revision, planHash: view.planHash, operationId: crypto.randomUUID() };
      const reference: CycleReference = { ...version, action };
      if (action === "issue") reference.sequence = view.nextIssue;
      if (action === "allocate") reference.billId = values.billId;
      const result = await operation.run({ reference, check: () => {
        if (!current()) throw new Error(t("周期协议范围已变化"));
      }, send: () => {
        if (action === "withdraw") return operation.api.withdraw({ ...version, reason: values.reason!.trim() });
        if (action === "issue" && view.nextIssue) return operation.api.issue({ ...version, sequence: view.nextIssue });
        if (action !== "allocate" || !original || !bill || !values.amount || values.amount > original.remaining)
          throw new Error(t("原款或账单已变化，请重新核对。"));
        return operation.api.allocate({ ...version, billId: bill.billId, sourceId: original.sourceId, sourceHash: original.sourceHash, amount: values.amount });
      } });
      editor.markClean();
      await onComplete(result);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return onClose();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(onClose) });
  });
  return <Drawer open destroyOnHidden title={t(cycleActions[action])} onClose={dismiss} footer={
    <SaveButton label={t(cycleActions[action])} form={saveForm} onSave={editor.submit} pending={editor.busy} disabled={disabled} onActionError={editor.onActionError} />} >
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordFacts items={[
      { key: "id", label: t("周期协议编号"), value: view.agreementId },
      { key: "revision", label: t("原协议修订"), value: view.revision },
      { key: "order", label: t("原订单"), value: view.orderId ?? t("待核实") },
      ...(action === "issue" ? [{ key: "sequence", label: t("待出账期次"), value: view.nextIssue }] : [])
    ]} />
    {period && <RecordFacts items={[
      { key: "interval", label: t("服务区间"), value: at(period.startAt) + " — " + at(period.endAt), wide: true },
      { key: "amount", label: t("本期租金"), value: money(period.amount) },
      { key: "due", label: t("应付时点"), value: at(period.dueAt) }
    ]} />}
    <Alert type="info" title={t("出账引用原债权，分配只关联已核原款。付款与退款仍沿原订单办理。")} />
    <Form form={form} layout="vertical" disabled={disabled} {...editor.formProps} onValuesChange={(changed, values) => {
      editor.formProps.onValuesChange?.(changed, values);
      if ("billId" in changed) form.setFieldValue("sourceId", undefined);
      if ("billId" in changed || "sourceId" in changed) form.setFieldValue("amount", undefined);
      if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
    }}>
      {action === "withdraw" && <Form.Item name="reason" label={t("撤回原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>}
      {action === "allocate" && <>
        {(view.review === "original_cancelled" || view.review === "original_changed") && <Alert type="warning" title={t("原单已撤或变化，仅可核对已登记的退款。")} />}
        <Form.Item name="billId" label={t("原周期账单")} rules={[{ required: true }]}><Select options={view.bills.map(row => ({
          value: row.billId, disabled: !availableCycleSources(view, row).length, label: t("期次") + " " + row.sequence + " · " + row.billId }))} /></Form.Item>
        {selectedBill && <RecordDisclosure title={t("查看原账期")}><RecordFacts items={[
          { key: "collected", label: t("本期已核收款"), value: money(selectedBill.collected) },
          { key: "refunded", label: t("本期已核退款"), value: money(selectedBill.refunded) },
          { key: "unpaid", label: t("本期未付"), value: money(selectedBill.unpaid) },
          ...selectedBill.allocations.map(row => ({ key: row.allocationId, label: row.sourceId, value: money(row.amount) }))
        ]} /></RecordDisclosure>}
        <Form.Item name="sourceId" label={t("原到账或退款记录")} rules={[{ required: true }]}><Select disabled={!selectedBill || disabled} options={choices.map(row => ({
          value: row.sourceId, label: t(row.kind === "payment" ? "到账" : "退款") + " · " + at(row.occurredAt) + " · " + row.sourceId
        }))} /></Form.Item>
        {source && <RecordFacts items={[
          { key: "amount", label: t("原款金额"), value: money(source.amount) },
          { key: "remaining", label: t("原款可分配余额"), value: money(source.remaining) }
        ]} />}
        <Form.Item name="amount" label={t("本次分配金额") + " · " + view.currency} rules={[{ required: true }, { validator: async (_, value?: number) => {
          if (value != null && (!source || !Number.isFinite(value) || value <= 0 || value > source.remaining)) throw new Error(t("原款或账单已变化，请重新核对。"));
        } }]}><InputNumber disabled={disabled || !source} precision={2} min={0.01} max={source?.remaining} changeOnBlur={false} /></Form.Item>
      </>}
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => { if (value !== true) throw new Error(t("请确认本次办理")); } }]}><Checkbox>{t("已核对原协议、原账期及本次办理内容")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
