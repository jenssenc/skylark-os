/** 周期出账和原款分配绑定打开时的协议版本。这里只登记原单已有款项的归属。 */
import { useMemo } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Checkbox, Drawer, Form, Input, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import type { RentalCycleAgreement, RentalCycleReceipt } from "@rental-os/rental-core";
import { useOrderEditor } from "./useOrderEditor";
import { type CycleAction, type CycleReference, type useCycleOperation } from "./useCycleOperation";
import { cycleActions } from "./cycle-messages";

export type CycleEdit = { action: Exclude<CycleAction, "draft">; view: RentalCycleAgreement };
type Fields = { reason?: string; billId?: string; sourceId?: string; amount?: number; confirmed: boolean };
export function CycleActionEditor({ edit, operation, current, onClose, onComplete }: {
  edit: CycleEdit; operation: ReturnType<typeof useCycleOperation>; current(): boolean; onClose(): void; onComplete(receipt: RentalCycleReceipt): Promise<void>;
}) {
  const { t } = useLocale(), { message, modal } = App.useApp();
  const { action, view } = edit;
  const [form] = Form.useForm<Fields>();
  const sourceId = Form.useWatch("sourceId", form), source = view.sources?.find(row => row.sourceId === sourceId);
  const disabled = !current() || operation.blocked || operation.busy || !!operation.pending || !operation.allowed(action);
  const editor = useOrderEditor({ form, identity: JSON.stringify([view.agreementId, view.revision, view.planHash, action]), disabled,
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对办理内容")),
    onSave: async values => {
      if (!current() || values.confirmed !== true) throw new Error(t("请确认本次办理"));
      const original = view.sources?.find(row => row.sourceId === values.sourceId);
      const bill = view.bills.find(row => row.billId === values.billId);
      if (action === "allocate" && (!original || !bill || !values.amount || values.amount > original.remaining
        || bill.allocations.some(row => row.sourceId === original.sourceId))) throw new Error(t("原款或账单已变化，请重新核对。"));
      if (action === "issue" && !view.nextIssue) throw new Error(t("未到出账时点或期次已变化"));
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
    <Alert type="info" title={t("出账引用原债权，分配只关联已核原款。付款与退款仍沿原订单办理。")} />
    <Form form={form} layout="vertical" disabled={disabled} {...editor.formProps} onValuesChange={(changed, values) => {
      editor.formProps.onValuesChange?.(changed, values);
      if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
    }}>
      {action === "withdraw" && <Form.Item name="reason" label={t("撤回原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>}
      {action === "allocate" && <>
        <Form.Item name="billId" label={t("原周期账单")} rules={[{ required: true }]}><Select options={view.bills.map(row => ({ value: row.billId, label: t("期次") + " " + row.sequence + " · " + row.billId }))} /></Form.Item>
        <Form.Item name="sourceId" label={t("原到账或退款记录")} rules={[{ required: true }]}><Select options={(view.sources ?? []).filter(row => row.remaining > 0).map(row => ({
          value: row.sourceId, label: t(row.kind === "payment" ? "到账" : "退款") + " · " + row.sourceId
        }))} /></Form.Item>
        <Form.Item name="amount" label={t("本次分配金额") + " · " + view.currency} rules={[{ required: true }, { validator: async (_, value?: number) => {
          if (value != null && (!source || !Number.isFinite(value) || value <= 0 || value > source.remaining)) throw new Error(t("原款或账单已变化，请重新核对。"));
        } }]}><InputNumber precision={2} min={0.01} max={source?.remaining} changeOnBlur={false} /></Form.Item>
      </>}
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => { if (value !== true) throw new Error(t("请确认本次办理")); } }]}><Checkbox>{t("已核对原协议、原账期及本次办理内容")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
