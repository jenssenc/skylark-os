/** 本人确认只保留原协议版本和原键。重新加载、双标签及未知结果均读取同一个原操作。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RentalCycleAgreement, RentalCycleRenewalPreview } from "@rental-os/rental-core/clients/website";
import { matchesCycleRefusal, currentCycleReschedule, cycleRescheduleProposalId } from "@rental-os/rental-core/clients/website";
import { websiteBrowser, websiteStorage } from "../host";
import { cycleApi, type captureCustomerHostSession } from "../data/authClient";
import { validId } from "../waitlist/entry";
type Owner = NonNullable<ReturnType<typeof captureCustomerHostSession>>;
// 首签四字段、续约五字段、改期七字段原引用分域；恢复后只能读原号，不能自动再发。
type Reference = { operationId: string; agreementId: string; revision: number; planHash: string; orderId?: string;
  proposalId?: string; sourceHash?: string };
function restore(key: string) {
  try {
    const encoded = websiteStorage().getItem(key);
    if (encoded === null) return { blocked: !websiteBrowser.locks };
    const ref = JSON.parse(encoded) as Reference | null;
    const reschedule = ref && (ref.proposalId !== undefined || ref.sourceHash !== undefined);
    if (ref && (reschedule ? Object.keys(ref).length === 7 && validId(ref.orderId) && cycleRescheduleProposalId(ref.proposalId)
      && typeof ref.sourceHash === "string" && /^[a-f0-9]{64}$/.test(ref.sourceHash)
      : ref.orderId === undefined ? Object.keys(ref).length === 4 : validId(ref.orderId) && Object.keys(ref).length === 5)
      && typeof ref.operationId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId)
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
  const run = async (input?: { view: RentalCycleAgreement; wholePeriod: boolean; enterpriseAccepted?: boolean; renewal?: RentalCycleRenewalPreview;
    reschedule?: NonNullable<RentalCycleAgreement["rescheduleProposal"]>; prepare(): Promise<boolean> },
    current: () => boolean = () => true) => {
    const verifyPage = () => { check(); if (!current() || document.hidden) throw new DOMException("Page changed", "AbortError"); };
    verifyPage();
    if (inFlight.current || state.blocked || !websiteBrowser.locks) throw new Error("cycle_original");
    inFlight.current = true; setBusy(true);
    try {
      return await websiteBrowser.locks.request(key, { ifAvailable: true }, async lock => {
        verifyPage();
        const saved = restore(key);
        if (!lock || saved.blocked || (input ? !!saved.pending : JSON.stringify(saved.pending) !== JSON.stringify(state.pending))) throw new Error("cycle_original");
        if (input && !await input.prepare()) return;
        verifyPage();
        if (input && (restore(key).blocked || restore(key).pending)) throw new Error("cycle_original");
        const renewal = input?.renewal, reschedule = input?.reschedule;
        if (input && (Boolean(input.view.plan.enterprisePayer) !== Boolean(input.enterpriseAccepted)
          || renewal && (input.view.plan.enterprisePayer || reschedule)
          || reschedule && JSON.stringify(currentCycleReschedule(input.view)) !== JSON.stringify(reschedule))) throw new Error("cycle_scope");
        const reference: Reference | undefined = input ? { operationId: crypto.randomUUID(), agreementId: input.view.agreementId,
          revision: input.view.revision, planHash: input.view.planHash, ...(renewal && { orderId: renewal.orderId }),
          ...(reschedule && {orderId:reschedule.preview.orderId,proposalId:reschedule.proposalId,sourceHash:reschedule.preview.sourceHash}) } : saved.pending;
        if (!reference) throw new Error("cycle_original");
        const storage = websiteStorage(), encoded = JSON.stringify(reference);
        if (input) storage.setItem(key, encoded);
        const verify = () => { verifyPage(); if (storage.getItem(key) !== encoded) throw new Error("cycle_original"); };
        verify();
        const { orderId, proposalId, sourceHash, ...version } = reference;
        const acceptance = { ...version, acceptTerms: true as const, ...(input?.wholePeriod && { acceptWholePeriod: true as const }) };
        const result = !input ? await cycleApi.original(version.operationId)
          : reschedule ? await cycleApi.reschedule({ ...acceptance, proposalId:reschedule.proposalId, sourceHash:reschedule.preview.sourceHash,
            ...(input.enterpriseAccepted && {acceptEnterprisePayer:true as const}) })
            : renewal ? await cycleApi.renew({ ...acceptance, newEndAt: renewal.newEndAt, previewHash: renewal.previewHash })
            : await cycleApi.confirm({ ...acceptance, ...(input.enterpriseAccepted && { acceptEnterprisePayer: true as const }) });
        verify();
        if (orderId && proposalId && sourceHash && matchesCycleRefusal(result, { ...version, action: "reschedule", orderId, proposalId, sourceHash })) {
          storage.removeItem(key);
          if (storage.getItem(key) !== null) throw new Error("cycle_original");
          throw new Error("cycle_reschedule_refused");
        }
        if (!orderId && result.state === "rejected" && matchesCycleRefusal(result, { ...version, action: "confirm" })) {
          storage.removeItem(key);
          if (storage.getItem(key) !== null) throw new Error("cycle_original");
          throw new Error("cycle_supply_refused");
        }
        if (result.state !== "committed" || result.action !== (proposalId ? "reschedule" : orderId ? "renew" : "confirm") || result.operationId !== reference.operationId
          || result.agreementId !== reference.agreementId || result.revision !== reference.revision + 1
          || result.planHash !== reference.planHash || !validId(result.orderId)
          || proposalId && (result.proposalId !== proposalId || !sourceHash || result.sourceHash !== sourceHash || !validId(result.changeId))
          || orderId && (result.orderId !== orderId || !proposalId && (!validId(result.extensionId)
            || result.extensionState !== "pending_payment" && result.extensionState !== "effective"))) throw new Error("cycle_original");
        storage.removeItem(key);
        if (storage.getItem(key) !== null) throw new Error("cycle_original");
        return result;
      });
    } finally {
      inFlight.current = false;
      if (active.current) { setBusy(false); redraw(n => n + 1); }
    }
  };
  return { ...state, busy, run };
}
