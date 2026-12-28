import { useEffect, useRef, useState } from "react";
import { clearSettingsReference, readSettingsReference, retainSettingsReference } from "@rental-os/platform-admin/forms";
import { CrmIdSchema } from "@rental-os/crm-core/contracts";

export type RecordOperation = { operationId: string };

function storage() {
  try { return window.localStorage; } catch { return undefined; }
}

function parseReference(value: unknown): RecordOperation | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1 || !("operationId" in value)) return null;
  const parsed = CrmIdSchema.safeParse(value.operationId);
  return parsed.success ? { operationId: parsed.data } : null;
}

/** 编辑器按身份和对象挂载。其他窗口清除了共享编号时，本窗口仍须核实自己提交的原收据。 */
export function useRecordOperation(key: string) {
  const own = useRef<RecordOperation | null>(null);
  const read = () => readSettingsReference(storage(), key, parseReference);
  const [journal, setJournal] = useState(read);
  const reload = () => {
    const shared = read();
    const current = { ...shared, pending: own.current ?? shared.pending };
    setJournal(current);
    return current;
  };
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (event.key === null || event.key === key) reload(); };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key]);

  // 调用方在原 navigator.locks 范围内保留或解除引用。只允许清除当前核实的操作。
  function retain(reference: RecordOperation) {
    retainSettingsReference(storage(), key, reference);
    own.current = reference;
    reload();
  }
  function clear(reference: RecordOperation) {
    const submittedHere = own.current?.operationId === reference.operationId;
    const shared = read();
    if (shared.blocked || shared.pending?.operationId === reference.operationId) {
      clearSettingsReference(storage(), key, reference);
    }
    if (submittedHere) own.current = null;
    reload();
    return submittedHere;
  }
  return { journal, reload, retain, clear };
}
