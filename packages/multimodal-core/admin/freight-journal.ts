import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAdminRuntime, type AdminRuntime } from "@rental-os/platform-admin/runtime";
import { readSettingsReference, retainSettingsReference, clearSettingsReference } from "@rental-os/platform-admin/forms";
import { MULTIMODAL_CORE_ID as coreId } from "@rental-os/multimodal-core/contracts";
import { freightHttp } from "../src/ai/transport/workbench-contracts";

type OperationKind = "assignment" | "policy" | `route:${string}`;

/** 只留原交办号。浏览器存储和过期时间都不能证明上次操作未登记。 */
export function freightJournal(runtime: AdminRuntime, kind: OperationKind = "assignment") {
  const key = () => {
    const { sessionVerified, user, tenant } = runtime.getSession();
    if (!sessionVerified || !user?.id || user.isSaasAdmin || user.mustChangePassword || !tenant?.tenantId) return "";
    return JSON.stringify(["core-operation", tenant.tenantId, user.id, coreId, "freight", kind]);
  };
  const storage = () => { try { return window.localStorage; } catch { return undefined; } };
  const status = () => readSettingsReference(storage(), key(), value => freightHttp.freightReceipt.body.safeParse(value).data ?? null);
  const pending = () => status().pending?.operationId;
  const subscribe = (changed: () => void) => {
    const listener = (event: StorageEvent) => { if (!event.key || event.key === key()) changed(); };
    window.addEventListener("storage", listener);
    return () => window.removeEventListener("storage", listener);
  };
  return { key, storage, status, pending, subscribe };
}

/** 同一成员的多标签页共用一个未决号，跨页只恢复定位。写入失联后只允许原查询。 */
export function useFreightOperation<T extends { operationId: string }>(kind: OperationKind, current: () => boolean) {
  const runtime = useAdminRuntime();
  const journal = useMemo(() => freightJournal(runtime, kind), [runtime, kind]);
  const key = journal.key(), lifetime = useRef<AbortController | undefined>(undefined);
  const [status, setStatus] = useState(journal.status), [busy, setBusy] = useState(false);
  const [record, setRecord] = useState<T>(), [failed, setFailed] = useState(false);
  const refresh = () => { setStatus(journal.status()); setRecord(undefined); setFailed(false); };
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    refresh(); setBusy(false);
    const unsubscribe = journal.subscribe(refresh);
    return () => { controller.abort(); unsubscribe(); };
  }, [key, journal]);
  const run = async (mode: "submit" | "check" | "continue", work: (operationId: string, signal: AbortSignal) => Promise<T>) => {
    const controller = lifetime.current;
    if (!key || !controller || busy || !current()) throw Error("AI_SCOPE_CHANGED");
    const signal = AbortSignal.any([controller.signal, runtime.currentSessionSignal()]);
    const live = () => !signal.aborted && key === journal.key() && !document.hidden && current();
    setBusy(true); setRecord(undefined); setFailed(false);
    try {
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        const before = journal.status();
        if (!lock || before.blocked || !live() || before.pending?.operationId !== status.pending?.operationId
          || (mode === "submit") === Boolean(before.pending)) throw Error("AI_SCOPE_CHANGED");
        const reference = before.pending ?? { operationId: kind.startsWith("route:") ? kind.slice(6) : crypto.randomUUID() };
        if (!before.pending) retainSettingsReference(journal.storage(), key, reference);
        try {
          const result = await work(reference.operationId, signal);
          if (!live() || result.operationId !== reference.operationId || journal.pending() !== result.operationId) throw Error("AI_RESULT_UNKNOWN");
          setRecord(result);
        } catch (error) {
          const response = (error as { response?: { status?: number; data?: { code?: string } } })?.response;
          if (mode === "submit" && response?.status === 409 && response.data?.code === "freight_rejected")
            clearSettingsReference(journal.storage(), key, reference);
          throw error;
        }
      });
    } catch (error) {
      if (live()) setFailed(true);
      throw error;
    } finally {
      if (!signal.aborted) { setBusy(false); setStatus(journal.status()); }
    }
  };
  function acknowledge(operationId = record?.operationId) {
    if (busy || !operationId || !current() || key !== journal.key() || journal.pending() !== operationId) throw Error("AI_SCOPE_CHANGED");
    clearSettingsReference(journal.storage(), key, { operationId });
    refresh();
  }
  return { ...status, record, busy, failed, run, acknowledge, withdraw: () => setRecord(undefined) };
}
