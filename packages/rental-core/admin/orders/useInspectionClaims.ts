/** 案件只保存恢复所需的引用。属主、订单、原动作和修订全部核实后才解除写入互斥。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { CLAIM_ACTIONS, CLAIM_MANAGE, CLAIM_VIEW } from "@rental-os/rental-core";
import { createRentalStaffClaimsApi, type InspectionClaimFundsView, type InspectionClaimInput, type InspectionClaimReceipt,
  type InspectionClaimsView } from "@rental-os/rental-core/clients/staff";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";

type Reference = Pick<InspectionClaimInput["command"], "operationId" | "expectedRevision" | "action"> & { caseId: string | null };
function parse(value: unknown): Reference | null {
  const ref = value as Reference | null;
  if (!ref || Object.keys(ref).length !== 4 || !CLAIM_ACTIONS.includes(ref.action)
    || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId)
    || !Number.isSafeInteger(ref.expectedRevision) || ref.expectedRevision > 2147483646) return null;
  if (ref.action === "register") return ref.expectedRevision === 0 && ref.caseId === null ? ref : null;
  return ref.expectedRevision > 0 && typeof ref.caseId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(ref.caseId) ? ref : null;
}

export function useInspectionClaims(orderId: string, scope: string, parent: {
  matches(value: InspectionClaimFundsView): boolean;
  refreshOrder(): Promise<void>;
}) {
  const { t } = useLocale();
  const { requestOriginal, session, getSession, runtime, references } = useRentalOrderContext();
  const owner = rentalOrderSessionScope(session);
  const key = owner && orderId ? "rental:inspection-claim:v1:" + owner + ":" + orderId : "";
  const active = useRef(false), running = useRef(false), generation = useRef(0);
  const [busy, setBusy] = useState(false), [, render] = useState(0);
  const [view, setView] = useState<InspectionClaimsView>();
  const [problem, setProblem] = useState<string>();
  const [receipt, setReceipt] = useState<Exclude<InspectionClaimReceipt, { status: "unknown" }>>();
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 无本地存储时仅可查看。 */ }
  const read = () => references.read(storage, key, parse);
  const { pending, blocked } = read();
  const api = createRentalStaffClaimsApi({ request: (path, options) => requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
  const allowed = (write = false) => {
    const current = getSession();
    return !!key && current.sessionVerified && current.authenticated && !current.user?.isSaasAdmin
      && rentalOrderSessionIdentity(current, runtime.currentSessionEpoch()) === scope
      && current.hasPermission("rental-os:order:view") && current.hasPermission(CLAIM_VIEW)
      && (!write || current.hasPermission(CLAIM_MANAGE));
  };
  const canReadFunds = () => allowed() && ["rental-os:finance:view", "rental-os:finance:reconcile"]
    .some(code => getSession().hasPermission(code));
  const readFunds = async (caseId: string) => {
    const ticket = generation.current, target = view?.cases.find(row => row.id === caseId);
    const current = () => active.current && ticket === generation.current && !running.current && canReadFunds();
    const stale = () => new Error(t("原操作已变化，请重新核对"));
    if (!current() || !view || !target) throw stale();
    const result = await api.funds(orderId, caseId);
    if (!current() || result.orderId !== orderId || result.caseId !== caseId || result.currency !== view.currency) throw stale();
    if (result.caseRevision !== target.revision || result.caseSourceVersion !== view.sourceVersion || !parent.matches(result)) {
      // 其他岗位可能已经复核、退押或关单。旧页的关单条件和新资金不能并列，刷新只走原查询。
      invalidate();
      const changed = t("原单、检查或资金已变化，请重新读取本单争议。");
      try { await parent.refreshOrder(); }
      finally { if (active.current && allowed()) setProblem(changed); }
      throw new Error(changed);
    }
    return result;
  };
  const invalidate = () => { generation.current++; setView(undefined); setReceipt(undefined); setProblem(undefined); };
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; generation.current++; };
  }, [key, scope]);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === key || event.key === null) { invalidate(); render(n => n + 1); }
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  const refresh = async () => {
    const ticket = ++generation.current;
    setProblem(undefined); setView(undefined);
    if (!allowed()) return;
    try {
      const next = await api.detail(orderId);
      if (next.orderId !== orderId) throw new Error(t("请核对原检查订单"));
      if (active.current && ticket === generation.current && allowed()) setView(next);
    } catch (error) {
      if (active.current && ticket === generation.current && allowed()) setProblem(t("争议记录暂不可读，请核对试点权益、原单与地点权限。"));
      throw error;
    }
  };
  const run = async (input?: InspectionClaimInput) => {
    const unknown = () => new Error(t("办理结果待核，请查询原操作"));
    const stale = () => new Error(t("原操作已变化，请重新核对"));
    const ticket = generation.current;
    const check = () => { if (!active.current || !allowed(!!input) || generation.current !== ticket) throw stale(); };
    check();
    if (running.current || !storage || !locks || blocked) throw stale();
    running.current = true; setBusy(true); setReceipt(undefined);
    try {
      const result = await locks.request(key, { ifAvailable: true }, async lock => {
        check();
        const saved = read();
        const ref = input ? parse({ caseId: input.caseId, action: input.command.action, expectedRevision: input.command.expectedRevision,
          operationId: input.command.operationId }) : saved.pending;
        if (!lock || saved.blocked || !ref || (input ? !!saved.pending : JSON.stringify(pending) !== JSON.stringify(saved.pending))) throw stale();
        if (input) {
          const target = view?.cases.find(entry => entry.id === input.caseId);
          const cmd = input.command;
          if (!view || view.sourceVersion !== cmd.sourceVersion || (cmd.action === "register" ? !view.canRegister
            : !target || target.revision !== cmd.expectedRevision || !target.actions.includes(cmd.action))) throw stale();
          references.retain(storage, key, ref); render(n => n + 1);
        }
        const answer = await (input ? api.record(orderId, input) : api.original(orderId, ref.operationId));
        check();
        if (answer.status === "unknown" || answer.orderId !== orderId || answer.operationId !== ref.operationId
          || answer.action !== ref.action || !answer.caseId || ref.caseId && ref.caseId !== answer.caseId
          || (answer.status === "committed" ? answer.revision !== ref.expectedRevision + 1 : answer.expectedRevision !== ref.expectedRevision)) throw unknown();
        references.clear(storage, key, ref);
        return answer;
      });
      check();
      setReceipt(result);
      // 旧收据与最新案情分别呈现。即使权益已失效，也能单独核实原收据。
      await refresh().catch(() => undefined);
      if (result.status === "rejected") throw new Error(result.message);
      return result;
    } catch (error) {
      if (active.current && read().pending) { setView(undefined); setProblem(unknown().message); }
      throw error;
    } finally {
      running.current = false;
      if (active.current) { setBusy(false); render(n => n + 1); }
    }
  };
  return { view, receipt, problem, pending, busy, refresh, run, invalidate, visible: allowed(), canReadFunds, readFunds,
    canWrite: allowed(true) && !!storage && !!locks && !blocked && !pending && !busy, blocked: blocked || !storage || !locks };
}
