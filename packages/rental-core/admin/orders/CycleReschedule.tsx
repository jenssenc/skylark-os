/** 经办准备和客户本人确认分离；改期只追加原件，不把差额当成已收退款。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Checkbox, Drawer, Form, Input, ListSection, RecordFacts, SaveButton } from "@rental-os/platform-admin/ui";
import type { RentalCycleAgreement, RentalCycleReceipt, RentalCycleReschedulePreview } from "@rental-os/rental-core";
import { currentCycleReschedule, cycleReschedulePreview } from "@rental-os/rental-core/clients/staff";
import { cycleRescheduleTerm } from "../../clients/cycle-reschedule";
import { CyclePeriods, cycleTime, useCycleExpired } from "./CyclePlan";
import { OrderMoney } from "./OrderDetailSummary";
import { cycleId, type useCycleOperation } from "./useCycleOperation";
import { useOrderEditor } from "./useOrderEditor";

function RescheduleFacts({ view, offer }: { view: RentalCycleAgreement; offer: RentalCycleReschedulePreview }) {
  const { t, locale } = useLocale(), at = (value: string) => cycleTime(value, view.plan.timeZone, locale) ?? t("待核实");
  const money = (value: number) => <OrderMoney value={value} currency={offer.currency} />;
  return <>
    <RecordFacts items={[
      { key: "order", label: t("原订单"), value: offer.orderId, wide: true },
      { key: "quote", label: t("本次改期报价"), value: offer.quoteId, wide: true },
      { key: "old", label: t("改期前区间"), value: at(offer.originalStartAt) + " — " + at(offer.originalEndAt), wide: true },
      { key: "new", label: t("改期后区间"), value: at(offer.startAt) + " — " + at(offer.endAt), wide: true },
      { key: "expiry", label: t("本次确认截止"), value: at(offer.expiresAt) },
      { key: "amount", label: t("改后应付"), value: money(offer.payableAmount) },
      { key: "add", label: t("待补收差额"), value: money(offer.additionalAmount) },
      { key: "refund", label: t("待核退差额"), value: money(offer.refundReviewAmount) }
    ]} />
    <CyclePeriods title={t("本次改期账期")} plan={{ ...offer, timeZone: view.plan.timeZone }} />
    <Alert type="info" title={t("差额不是到账或退款凭证；库存须本人确认时重新核定。")} />
  </>;
}

export function CycleRescheduleRecords({ view }: { view: RentalCycleAgreement }) {
  const { t, locale } = useLocale();
  useCycleExpired(view.rescheduleProposal?.preview);
  if (!Array.isArray(view.reschedules) || !cycleRescheduleTerm(view)) return <Alert type="warning" title={t("改期原件待核，不可沿最初报价继续办理。")} />;
  const proposal = currentCycleReschedule(view);
  return <>
    {view.rescheduleProposal && <ListSection title={t("客户待确认改期")}>
      {proposal ? <><Alert type="info" title={t("经办准备不等于客户同意；必须由本人另行核对并明确确认。")} />
        <RecordFacts items={[{ key: "reason", label: t("改期原因"), value: proposal.reason, wide: true }]} />
        <RescheduleFacts view={view} offer={proposal.preview} /></> : <Alert type="warning" title={t("改期提案已过期或原件待核，请重新读取。")} />}
    </ListSection>}
    {view.reschedules.map(row => <ListSection key={row.changeId} title={t("原单已生效改期")}>
      <RecordFacts items={[
        { key: "change", label: t("原变更编号"), value: row.changeId, wide: true },
        { key: "proposal", label: t("原改期提案"), value: row.proposalId, wide: true },
        { key: "at", label: t("原变更生效时间"), value: cycleTime(row.appliedAt, view.plan.timeZone, locale) ?? t("待核实") },
        { key: "revision", label: t("原协议修订"), value: row.appliedRevision }
      ]} /><RescheduleFacts view={view} offer={row} />
    </ListSection>)}
  </>;
}

type Fields = { quoteId: string; reason: string; confirmed: boolean };
export function CycleRescheduleEditor({ view, operation, current, onClose, onComplete }: {
  view: RentalCycleAgreement; operation: ReturnType<typeof useCycleOperation>; current(): boolean;
  onClose(): void; onComplete(receipt: RentalCycleReceipt): Promise<void>;
}) {
  const { t } = useLocale(), { message, modal } = App.useApp(), [form] = Form.useForm<Fields>();
  const [offer, setOffer] = useState<RentalCycleReschedulePreview>(), [previewing, setPreviewing] = useState(false);
  const requestVersion = useRef(0), alive = useRef(false), previewLock = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; requestVersion.current++; }; }, []);
  const expired = useCycleExpired(offer);
  useEffect(() => { if (expired) form.setFieldValue("confirmed", false); }, [expired]);
  const disabled = !current() || operation.blocked || operation.busy || !!operation.pending || previewing || !operation.allowed("reschedule_prepare");
  const editor = useOrderEditor({ form, identity: JSON.stringify([view.agreementId, view.revision, view.planHash, "reschedule_prepare"]), disabled,
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对办理内容")),
    onSave: async values => {
      if (!current() || !offer || values.confirmed !== true || !values.reason?.trim() || values.reason.trim().length > 400
        || values.quoteId?.trim() !== offer.quoteId || !cycleReschedulePreview(view, offer)) throw new Error(t("请重新核对原件、未过期报价和改期原因"));
      const latest = await operation.protect(() => operation.api.detail(view.agreementId));
      if (!current() || latest.agreementId !== view.agreementId || latest.revision !== view.revision || latest.planHash !== view.planHash
        || latest.orderId !== view.orderId || JSON.stringify(latest.plan) !== JSON.stringify(view.plan) || !cycleReschedulePreview(latest, offer))
        throw new Error(t("原协议或报价已变化，请重新读取并试算"));
      const version = { agreementId: view.agreementId, revision: view.revision, planHash: view.planHash, operationId: crypto.randomUUID() };
      const result = await operation.run({ reference: { ...version, action: "reschedule_prepare", orderId: view.orderId!, quoteId: offer.quoteId, sourceHash: offer.sourceHash },
        check: () => { if (!current() || !cycleReschedulePreview(view, offer)) throw new Error(t("原协议或报价已变化，请重新读取并试算")); },
        send: () => operation.api.reschedulePrepare({ ...version, quoteId: offer.quoteId, sourceHash: offer.sourceHash, reason: values.reason.trim(), operatorConfirmed: true }) });
      editor.markClean(); await onComplete(result);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const preview = async () => {
    if (disabled || editor.busy || previewLock.current) return;
    operation.check("reschedule_prepare"); previewLock.current = true;
    const generation = ++requestVersion.current;
    setPreviewing(true); setOffer(undefined); form.setFieldValue("confirmed", false);
    try {
      const values = await form.validateFields(["quoteId"]), quoteId = values.quoteId.trim();
      if (!cycleId(quoteId) || quoteId === view.quoteId) throw new Error(t("请填写同原客户、商品及地点的新报价编号"));
      const result = await operation.protect(() => operation.api.reschedulePreview({ agreementId: view.agreementId, revision: view.revision, planHash: view.planHash, quoteId }));
      operation.check("reschedule_prepare");
      if (!alive.current || generation !== requestVersion.current || !current()) return;
      if (form.getFieldValue("quoteId")?.trim() !== quoteId || result.quoteId !== quoteId || !cycleReschedulePreview(view, result))
        throw new Error(t("试算与当前原件或报价不符，请重新读取"));
      setOffer(result);
    } catch (error) { if (alive.current && generation === requestVersion.current && current()) editor.onActionError(error); }
    finally { previewLock.current = false; if (alive.current) setPreviewing(false); }
  };
  const dismiss = () => editor.dismiss(() => {
    if (previewLock.current) return;
    if (!editor.dirty) return onClose();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(onClose) });
  });
  return <Drawer open destroyOnHidden title={t("经办准备改期")} onClose={dismiss} footer={<SaveButton label={t("准备提案，等待本人确认")}
    form={saveForm} onSave={editor.submit} pending={editor.busy} disabled={disabled || !offer || expired} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy || previewing} />
    <Alert type="info" title={t("先取得同客户、地点、商品与保障条件的新报价。本入口不代客户确认，也不办理收退款。")} />
    <Form form={form} layout="vertical" disabled={disabled || editor.busy} {...editor.formProps} onValuesChange={(changed, values) => {
      editor.formProps.onValuesChange?.(changed, values);
      if (!("confirmed" in changed)) { requestVersion.current++; setOffer(undefined); form.setFieldValue("confirmed", false); }
    }}>
      <Form.Item name="quoteId" label={t("本次改期报价")} rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>
      <Form.Item name="reason" label={t("改期原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={400} /></Form.Item>
      <ActionButton label={t("沿原协议核对新报价")} variant="secondary" disabled={disabled || editor.busy} pending={previewing} onAction={preview} />
      {offer && <RescheduleFacts view={view} offer={offer} />}
      {expired && <Alert type="warning" title={t("改期提案已过期或原件待核，请重新读取。")} />}
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => { if (value !== true) throw new Error(t("请确认本次办理")); } }]}>
        <Checkbox disabled={disabled || !offer || expired}>{t("已核对区间、期次、金额与原因；仍须客户本人确认")}</Checkbox>
      </Form.Item>
    </Form>
  </Drawer>;
}
