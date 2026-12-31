/** 配置表单只调用原应用。一次保存持原号到核定，离页和换身份撤下内容，恢复不重发。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SystemRoleRow, SystemUserRow } from "@rental-os/platform-contracts";
import type { CoreAiCollaborationReference } from "@rental-os/core-contracts/ai";
import { ChangeCoreAiCollaborationConfigurationSchema, coreAiCollaborationConfigurationKey,
  type CoreAiCollaborationConfiguration } from "@rental-os/core-contracts/ai/collaboration-configuration";
import { useAdminRuntime } from "../../runtime";
import { useLocale } from "../../app/locale";
import { Form } from "../../components/ui";
import { createPublicManagementApi } from "../access/management-client";
import { useAgentCapabilitiesApi, canManageAgentCapabilities } from "./client";
import { collaborationLimits, collaborationValues, type CollaborationTemplate, type CollaborationValues } from "./CollaborationFields";
import { collaborationRecoveryFor, readCollaborationRecovery, verifyCollaborationReceipt, type CollaborationRecovery } from "./collaboration-recovery";

type Basis = { configuration?: CoreAiCollaborationConfiguration; template?: CollaborationTemplate;
  users: SystemUserRow[]; roles: SystemRoleRow[]; editable: boolean };
const denied = (error: unknown) => [401, 403].includes((error as { response?: { status?: number } })?.response?.status ?? 0);
export function useCollaborationEditor(reference: CoreAiCollaborationReference, journalKey: string) {
  const runtime = useAdminRuntime(), api = useAgentCapabilitiesApi(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const [form] = Form.useForm<CollaborationValues>();
  const [basis, setBasis] = useState<Basis>(), [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>(), [receipt, setReceipt] = useState<string>();
  const [recovery, setRecovery] = useState(() => readCollaborationRecovery(journalKey));
  const lifetime = useRef<AbortController | null>(null), epoch = useRef(runtime.currentSessionEpoch()).current;
  const latest = useRef(basis); latest.current = basis;
  const inFlight = useRef<{ action: string; promise: Promise<unknown> } | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController(); lifetime.current = controller;
    return () => { controller.abort(); inFlight.current = null; };
  }, []);
  const current = () => lifetime.current && !lifetime.current.signal.aborted && runtime.currentSessionEpoch() === epoch
    && runtime.getSession().sessionVerified && canManageAgentCapabilities(runtime.getSession().user);
  const assertCurrent = () => {
    if (!current()) throw new DOMException("原配置页面已失效", "AbortError");
    return lifetime.current!.signal;
  };
  const clear = () => { setBasis(undefined); form.resetFields(); setDirty(false); };
  const run = (action: string, work: () => Promise<unknown>) => {
    if (inFlight.current) return action === inFlight.current.action ? inFlight.current.promise : Promise.reject(Error("请等待当前操作完成"));
    const signal = assertCurrent(); setBusy(true); setError(undefined);
    const promise = Promise.resolve().then(() => { assertCurrent(); return work(); }).catch(caught => {
      if (!signal.aborted && current()) {
        if (denied(caught)) { clear(); setReceipt(undefined); }
        setError(text("操作尚未核定。请检查当前授权和配置；有原操作时仅核对原号。", "The operation is unconfirmed. Check current access and configuration. Reconcile an existing operation by its original reference."));
      }
      throw caught;
    }).finally(() => {
      if (inFlight.current?.promise === promise) inFlight.current = null;
      if (!signal.aborted && current()) setBusy(false);
    });
    inFlight.current = { action, promise }; return promise;
  };
  const load = async () => {
    const signal = assertCurrent(), directory = createPublicManagementApi(runtime.request);
    // 当前配置读口/目录任一失效都撤下旧表单；原操作定位单独保留。
    clear();
    const [saved, templates, users, roles] = await Promise.allSettled([api.readCollaboration(reference, signal),
      api.collaborationTemplates(reference.coreId, signal), directory.users(signal), directory.roles(signal)]);
    assertCurrent();
    const rejected = [saved, templates, users, roles].find(result => result.status === "rejected" && denied(result.reason));
    if (rejected?.status === "rejected") throw rejected.reason;
    if (saved.status === "rejected") throw saved.reason;
    const configuration = saved.value.status === "recorded" ? saved.value.configuration : undefined;
    const template = templates.status === "fulfilled" ? templates.value.find(item => item.status === "available"
      && coreAiCollaborationConfigurationKey(item.reference) === coreAiCollaborationConfigurationKey(reference)) : undefined;
    const available = template?.status === "available" ? template : undefined;
    const editable = Boolean(available?.configurationSupported && users.status === "fulfilled" && roles.status === "fulfilled");
    setBasis({ configuration, template: available, editable, users: users.status === "fulfilled" ? users.value : [],
      roles: roles.status === "fulfilled" ? roles.value : [] });
    if (available && editable) form.setFieldsValue(collaborationValues(available, configuration));
    if (!editable) setError(text("准确模板、原配置服务或人员目录不可用；已有配置仍可停用，原操作仍可核对。", "The exact template, original settings service or assignee directory is unavailable. Existing configuration can still be disabled and original operations reconciled."));
  };
  useEffect(() => { void run("read", load).catch(() => undefined); }, []);
  const refresh = () => run("read", load);
  const noOriginal = () => {
    const stored = readCollaborationRecovery(journalKey); setRecovery(stored);
    if (stored.corrupt || stored.original) throw Error("请先核对原配置操作");
  };
  const settle = (original: CollaborationRecovery) => {
    assertCurrent(); const stored = readCollaborationRecovery(journalKey);
    if (stored.corrupt || stored.original?.operationId !== original.operationId
      || stored.original.payloadDigest !== original.payloadDigest) throw Error("本机原操作定位已变化");
    sessionStorage.removeItem(journalKey); setRecovery({ corrupt: false });
  };
  const save = (values: CollaborationValues, stopping = false) => run(stopping ? "stop" : "save", async () => {
    const signal = assertCurrent(), state = latest.current; noOriginal();
    if (!state || !stopping && !state.editable || stopping && !state.configuration?.enabled) throw Error("当前配置不可办理");
    const identity = { reference, expectedRevision: state.configuration?.revision ?? 0, operationId: crypto.randomUUID() };
    const command = ChangeCoreAiCollaborationConfigurationSchema.parse(stopping ? { ...identity, action: "disable" }
      : { ...identity, action: "configure", enabled: values.enabled, assignees: { users: values.users, roles: values.roles },
        expiresAt: values.expiresAt?.isValid() ? values.expiresAt.toISOString() : undefined, limits: collaborationLimits(values.limits) });
    const original = await collaborationRecoveryFor(command); assertCurrent(); noOriginal();
    sessionStorage.setItem(journalKey, JSON.stringify(original)); setRecovery({ original, corrupt: false }); setReceipt(undefined);
    // 拒绝和失联均不据异常另发一次；独立原号读取才可解除本机待核状态。
    const result = await api.changeCollaboration(command, signal);
    await verifyCollaborationReceipt(original, result); assertCurrent();
    settle(original); setReceipt(original.operationId); setDirty(false); await load();
  });
  const reconcile = () => run("reconcile", async () => {
    const signal = assertCurrent(), stored = readCollaborationRecovery(journalKey);
    if (stored.corrupt || !stored.original) throw Error("原操作定位不可用");
    setRecovery(stored); const original = stored.original;
    const observed = await api.collaborationOperation(original.reference, original.operationId, signal); assertCurrent();
    if (observed.status !== "recorded") throw Error("原结果仍待核");
    await verifyCollaborationReceipt(original, observed.configuration); assertCurrent();
    settle(original); setReceipt(original.operationId); setDirty(false); await load();
  });
  return { basis, form, dirty, setDirty, busy, error, receipt, recovery, refresh, save, reconcile };
}
