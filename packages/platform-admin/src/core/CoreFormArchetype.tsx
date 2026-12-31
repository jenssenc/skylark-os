/** 登记表单只持有本次草稿；绑定、原键锁和恢复均沿已有入口。业务端核对原动作、对象、修订和结果。 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { FormInstance, FormProps } from "antd";
import type { CorePageDescriptor } from "@rental-os/core-contracts";
import { useLocale } from "../app/locale";
import { formSnapshotFingerprint } from "../app/serverFormSnapshot";
import { useBusinessReferenceKey } from "../business-components/client";
import { useBusinessOperation } from "../business-components/operation-reference";
import { UnsavedChangesGuard } from "../components/UnsavedChangesGuard";
import { ActionButton, Alert, Button, ConfirmAction, Form, Modal, SaveButton, Steps, useModalDismissal } from "../components/ui";
import { ContentTransition } from "../components/workspace/ContentTransition";
import { CorePage, useCorePageHost, type CoreAdminPageAction } from "./CorePage";
import { useCoreForm } from "./useCoreForm";

type Permissions = CorePageDescriptor["permissions"];
type Revision = number | string;
/** 只有已验证的原收据可以确认；拒绝和冲突须由业务端证实本笔未生效。 */
export type CoreFormOutcome = { operationId: string; status: "confirmed" | "rejected" | "conflict" | "unknown" };
export interface CoreFormSource<Values> { revision: Revision | null; values: Values }
export interface CoreFormArchetypeProps<Values extends object> {
  title: string;
  actionId: string;
  target: string;
  source: CoreFormSource<Values>;
  permissions: Permissions;
  readPermissions: Permissions;
  disabled?: boolean;
  saveLabel?: string;
  save(input: { operationId: string; expectedRevision: Revision | null; values: Values }, signal: AbortSignal): Promise<CoreFormOutcome>;
  readReceipt(operationId: string, signal: AbortSignal): Promise<CoreFormOutcome>;
  /** 更新原查询。读取失败必须拒绝，不把刷新失败解释为写入失败。 */
  reload?(): Promise<unknown>;
  compare?(draft: Values, latest: CoreFormSource<Values>): ReactNode;
  overlay?: { presentation: "side" | "dialog"; afterClose(): void };
  children?: ReactNode;
  steps?: readonly { title: string; fields: Parameters<FormInstance<Values>["getFieldsError"]>[0]; content: ReactNode }[];
}

export function CoreFormArchetype<Values extends object>(props: CoreFormArchetypeProps<Values>) {
  const host = useCorePageHost(), { t } = useLocale();
  if (!host.binding || host.page.definition.purpose === "original_read" || !props.actionId.trim() || !props.target.trim())
    return <Alert type="warning" title={t("当前操作不可用")} />;
  return <BoundForm key={JSON.stringify([props.actionId, props.target, host.binding.bindingId])} {...props} />;
}

function BoundForm<Values extends object>(props: CoreFormArchetypeProps<Values>) {
  const referenceKey = useBusinessReferenceKey(props.actionId, "core-form", props.target);
  const [base, setBase] = useState(props.source);
  // 更新查询不覆盖旧稿。仅在明确选用新版本后更换表单及其整套校验、保存回调。
  return <Editor key={JSON.stringify(base.revision)} {...props} base={base} referenceKey={referenceKey} replace={setBase} />;
}

function Editor<Values extends object>(props: CoreFormArchetypeProps<Values> & {
  base: CoreFormSource<Values>; referenceKey: string; replace(source: CoreFormSource<Values>): void;
}) {
  const { base, source, steps, overlay, permissions, readPermissions } = props;
  const host = useCorePageHost(), { t, locale } = useLocale(), en = locale === "en-US";
  const [form] = Form.useForm<Values>();
  const operation = useBusinessOperation(props.referenceKey);
  const [outcome, setOutcome] = useState<CoreFormOutcome["status"]>();
  const [step, setStep] = useState(0), [confirmClose, setConfirmClose] = useState(false);
  const dismissal = useModalDismissal(true, () => overlay?.afterClose());
  const changed = source.revision !== base.revision;
  const conflict = changed || outcome === "conflict";
  const confirmed = outcome === "confirmed";
  const can = (required: Permissions) => Array.isArray(required) && host.canAccess(host.page.coreId, [...host.page.definition.permissions, ...required]);
  const canRead = can(readPermissions) && typeof props.readReceipt === "function";
  const canSave = canRead && can(permissions) && !props.disabled && !conflict && !confirmed && typeof props.save === "function";
  const last = !steps?.length || step === steps.length - 1;
  const live = useRef({ host, canRead, canSave, visible: true });
  live.current = { host, canRead, canSave, visible: dismissal.visible && !confirmClose };
  useLayoutEffect(() => {
    live.current.visible = dismissal.visible && !confirmClose;
    return () => { live.current.visible = false; };
  }, [dismissal.visible, confirmClose]);
  const draft = useRef<{ operationId: string; snapshot: string } | undefined>(undefined);
  const current = (write = false) => {
    const latest = live.current;
    return latest.visible && host.isActive?.() !== false && latest.host.isActive?.() !== false
      && latest.canRead && can(readPermissions) && (!write || latest.canSave && can(permissions));
  };
  const apply = async (values?: Values) => operation.run(async scope => {
    const writing = values !== undefined;
    if (!current(writing)) throw new Error(t("当前操作不可用"));
    const id = writing ? crypto.randomUUID() : operation.reference;
    if (!id) throw new Error(t("当前操作不可用"));
    if (writing) {
      await scope.claim(id);
      // 等待跨页锁时可能切页、改版或撤权。只有尚未交给业务端的原键可在这里释放。
      if (!current(true)) {
        await scope.release(id);
        throw new Error(t("当前操作不可用"));
      }
      draft.current = { operationId: id, snapshot: formSnapshotFingerprint(form.getFieldsValue(true)) };
    } else await scope.accept(id, scope.assertCurrent);
    scope.assertCurrent();
    if (!current(writing)) throw new Error(t("当前操作不可用"));
    setOutcome(undefined);
    const result = writing
      ? await props.save({ operationId: id, expectedRevision: base.revision, values }, scope.signal)
      : await props.readReceipt(id, scope.signal);
    scope.assertCurrent();
    const status = result?.status;
    if (!current() || result?.operationId !== id || !["confirmed", "conflict", "rejected"].includes(status))
      throw new Error(t("请先核对原操作"));
    const released = await scope.release(id, () => {
      if (!current()) return;
      setOutcome(status);
      // 重新打开的核对不能清除另一份草稿。
      if (!writing && status === "confirmed" && draft.current?.operationId === id
        && draft.current.snapshot === formSnapshotFingerprint(form.getFieldsValue(true))) editor.markClean();
    });
    if (!released || !current() || status !== "confirmed") throw new Error(t("当前操作不可用"));
  });
  const busy = operation.busy;
  const disabled = !canSave || operation.blocked || !dismissal.visible || confirmClose;
  const editor = useCoreForm<Values>({ form, permissions, disabled: disabled || !last, onSave: values => apply(values) });
  const locked = busy || editor.busy;
  const [validating, setValidating] = useState(false);
  const focusFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(() => () => {
    if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
  }, [form, dismissal.visible, confirmClose]);
  // 页头、浮层和回车共用原校验结果。先展开字段所属步骤，再在控件可见时定位。
  const revealError = (failure: unknown) => {
    if (!failure || typeof failure !== "object" || !("errorFields" in failure) || !Array.isArray(failure.errorFields)
      || !("outOfDate" in failure) || failure.outOfDate !== false || !current(true)) return;
    const first = failure.errorFields[0]?.name;
    if (!Array.isArray(first) || !first.length) return;
    const matches = (name: unknown) => {
      const path = Array.isArray(name) ? name : [name];
      return path.length === first.length && path.every((part, i) => part === first[i]);
    };
    const index = steps?.findIndex(item => item.fields?.some(matches));
    if (index != null && index >= 0) setStep(index);
    if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
    focusFrame.current = requestAnimationFrame(() => {
      if (!current(true)) return;
      const field = form.getFieldsError().find(item => matches(item.name) && item.errors.length);
      if (field) form.scrollToField(field.name, { focus: true, block: "nearest" });
    });
  };
  const next = async () => {
    if (!steps || last || validating || disabled) return;
    setValidating(true);
    try {
      await form.validateFields(steps[step].fields);
      if (current(true)) setStep(step + 1);
    } catch (error) { revealError(error); }
    finally { setValidating(false); }
  };
  const close = () => {
    if (locked || validating) return;
    if (editor.dirty) setConfirmClose(true); else dismissal.dismiss();
  };
  const actions: CoreAdminPageAction<Values>[] = [];
  const pending = operation.reference;
  if (pending && canRead) actions.push({ id: "receipt", kind: "command", label: t("核对原操作"), permissions: readPermissions,
    disabled: locked, execute: () => apply(), emphasis: "primary" });
  else if (!pending && !conflict && !confirmed && last && can(permissions)) actions.push({ id: "save", kind: "save",
    label: props.saveLabel ?? t("保存"), permissions, form, onSave: editor.submit, onValidationFailed: revealError,
    disabled, pending: locked, emphasis: "primary" });
  if (!pending && (conflict || confirmed) && props.reload) actions.push({ id: "reload", kind: "command", label: t("重新加载"),
    permissions: readPermissions, disabled: locked, execute: async () => {
      if (!current()) throw new Error(t("当前操作不可用"));
      const read = await props.reload!();
      if (!current() || read && typeof read === "object" && "isError" in read && read.isError) throw new Error(t("数据暂不可用，请稍后重试"));
    } });
  const fields = <>
    <UnsavedChangesGuard dirty={editor.dirty} busy={locked} />
    {operation.unavailable && operation.error != null && <Alert type="warning" title={en ? "Operation storage unavailable" : "暂时无法核对本机原操作，不能提交"} />}
    {!canRead && <Alert type="warning" title={en ? "Receipt lookup unavailable" : "原收据读取不可用，不能提交"} />}
    {pending && !locked && <Alert type="warning" title={en ? "Outcome unknown. Check the original receipt." : "结果待核对，请查原收据。"} />}
    {!pending && outcome === "rejected" && <Alert type="error" title={en ? "Changes were rejected" : "本次操作已被拒绝，未保存"} />}
    {!pending && confirmed && <Alert type="success" title={en ? "Original receipt verified" : "已核实原操作收据"} />}
    {!pending && conflict && canRead && <Alert type={confirmed ? "info" : "warning"}
      title={en ? "Review the current revision before editing" : "修订已变化，请核对当前版本"}
      description={changed && props.compare?.(form.getFieldsValue(true), source)}
      action={changed && <ConfirmAction key={JSON.stringify(source.revision)} label={en ? "Use latest" : "采用新版本"}
        prompt={en ? "Discard this draft and use the latest version?" : "放弃本页草稿，采用读取到的新版本？"}
        disabled={locked} onConfirm={async () => { if (!current()) throw new Error(t("当前操作不可用")); props.replace(source); }} />} />}
    {!!steps?.length && <Steps current={step} items={steps.map(({ title }) => ({ title }))} />}
    {props.children}
    {steps && <ContentTransition value={String(step)}>
      {steps.map(({ content }, index) => <div hidden={index !== step} key={index}>{content}</div>)}
    </ContentTransition>}
    {step > 0 && <Button disabled={locked || validating} onClick={() => setStep(step - 1)}>{t("上一步")}</Button>}
    {!last && <Button type="primary" disabled={disabled} loading={validating} onClick={next}>{t("下一步")}</Button>}
  </>;
  const formProps: FormProps<Values> = { form, layout: "vertical", initialValues: base.values, ...editor.formProps,
    onSubmitCapture: event => { if (!last) { event.preventDefault(); event.stopPropagation(); void next(); } },
    onFinishFailed: revealError, disabled: disabled || locked };
  if (!overlay) return <Form {...formProps}><CorePage title={props.title} actions={actions}>{fields}</CorePage></Form>;
  return <>
    <Modal open={dismissal.visible} title={props.title} presentation={overlay.presentation} onCancel={close}
      afterClose={dismissal.afterClose} closable={!locked} keyboard={!locked} mask={{ closable: false }}
      footer={<><Button disabled={locked} onClick={close}>{t("取消")}</Button>
        {actions.map(action => action.kind === "save" ? <SaveButton key={action.id} label={props.saveLabel ?? t("保存")}
          disabled={disabled} pending={locked} form={form} onSave={editor.submit} onActionError={revealError} />
          : action.kind === "command" && <ActionButton key={action.id} label={String(action.label)}
            disabled={locked || !canRead} onAction={action.execute} />)}</>}>
      <Form {...formProps}>{fields}</Form>
    </Modal>
    <Modal open={confirmClose} title={t("有未保存的改动，确定放弃吗？")} okText={t("放弃并离开")} cancelText={t("继续编辑")}
      onCancel={() => setConfirmClose(false)} onOk={() => { setConfirmClose(false); dismissal.dismiss(); }} />
  </>;
}
