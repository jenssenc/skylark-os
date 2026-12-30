/** 本人确认只保留原协议版本和原键。重新加载、双标签及未知结果均读取同一个原操作。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RentalCycleAgreement, RentalCycleReceipt } from "@rental-os/rental-core/clients/website";
import { websiteBrowser, websiteStorage } from "../host";
import { cycleApi, type captureCustomerHostSession } from "../data/authClient";
import { validId } from "../waitlist/entry";
type Owner = NonNullable<ReturnType<typeof captureCustomerHostSession>>;
type Reference = { operationId: string; agreementId: string; revision: number; planHash: string };
function restore(key: string) {
  try {
    const encoded = websiteStorage().getItem(key);
    if (encoded === null) return { blocked: !websiteBrowser.locks };
    const ref = JSON.parse(encoded) as Reference | null;
    if (ref && Object.keys(ref).length === 4 && typeof ref.operationId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId)
      && validId(ref.agreementId) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && typeof ref.planHash === "string"
      && /^[a-f0-9]{64}$/u.test(ref.planHash)) return { blocked: !websiteBrowser.locks, pending: ref };
  } catch { /* 原引用无法确认时，保留存储并阻止新办理。 */ }
  return { blocked: true };
}
export function useCycleConfirmation(owner: Owner) {
  const key = "rental:cycle:personal:v1:" + owner.operationScope;
  const active = useRef(false), inFlight = useRef(false);
  const [busy, setBusy] = useState(false), [, redraw] = useState(0);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === key) redraw(n => n + 1); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  const state = restore(key);
  const check = () => { if (!active.current || !owner.current()) throw new DOMException("Customer scope changed", "AbortError"); };
  const run = async (input?: { view: RentalCycleAgreement; wholePeriod: boolean; prepare(): Promise<boolean> }) => {
    check();
    if (inFlight.current || state.blocked || !websiteBrowser.locks) throw new Error("cycle_original");
    inFlight.current = true; setBusy(true);
    try {
      return await websiteBrowser.locks.request(key, { ifAvailable: true }, async lock => {
        check();
        const saved = restore(key);
        if (!lock || saved.blocked || (input ? !!saved.pending : JSON.stringify(saved.pending) !== JSON.stringify(state.pending))) throw new Error("cycle_original");
        if (input && !await input.prepare()) return;
        check();
        if (input && (restore(key).blocked || restore(key).pending)) throw new Error("cycle_original");
        const reference: Reference | undefined = input ? { operationId: crypto.randomUUID(), agreementId: input.view.agreementId,
          revision: input.view.revision, planHash: input.view.planHash } : saved.pending;
        if (!reference) throw new Error("cycle_original");
        const storage = websiteStorage(), encoded = JSON.stringify(reference);
        if (input) storage.setItem(key, encoded);
        const verify = () => { check(); if (storage.getItem(key) !== encoded) throw new Error("cycle_original"); };
        verify();
        const result = input ? await cycleApi.confirm({ ...reference, acceptTerms: true,
          ...(input.wholePeriod && { acceptWholePeriod: true }) }) : await cycleApi.original(reference.operationId);
        verify();
        if (result.state !== "committed" || result.action !== "confirm" || result.operationId !== reference.operationId
          || result.agreementId !== reference.agreementId || result.revision !== reference.revision + 1
          || result.planHash !== reference.planHash || !validId(result.orderId)) throw new Error("cycle_original");
        storage.removeItem(key);
        if (storage.getItem(key) !== null) throw new Error("cycle_original");
        return result as RentalCycleReceipt;
      });
    } finally {
      inFlight.current = false;
      if (active.current) { setBusy(false); redraw(n => n + 1); }
    }
  };
  return { ...state, busy, run };
}
