/** 个人按原空间查周期协议并确认原版本，资金办理仍回原订单。隐藏和失权撤去旧投影。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { RentalCycleAgreement, RentalCyclePage, RentalCycleReceipt } from "@rental-os/rental-core/clients/website";
import { useAuth } from "../AuthContext";
import { useSite } from "../SiteContext";
import { orderPath, PersonalWorkspace } from "../components/PersonalWorkspace";
import { AuthError, captureCustomerHostSession, cycleApi } from "../data/authClient";
import { knownMoney } from "../data/money";
import { validId } from "../waitlist/entry";
import { CycleDetails } from "./CycleDetails";
import { cycleLoginPath } from "./entry";
import { useCycleConfirmation } from "./useCycleConfirmation";
import "../waitlist/waitlist.css";
type Owner = NonNullable<ReturnType<typeof captureCustomerHostSession>>;

export function PersonalCycles() {
  const { session } = useAuth(), { tenantCode, href, language } = useSite();
  const [ready, setReady] = useState(false), [params] = useSearchParams(), location = useLocation();
  useEffect(() => { setReady(true); }, []);
  if (!ready) return <p role="status">{language === "en" ? "Checking your service…" : "正在核对所属服务…"}</p>;
  const owner = captureCustomerHostSession();
  if (!owner?.current() || owner.tenantCode !== tenantCode || owner.customerId !== session?.customer.customerId
    || owner.workspaceCode !== session.workspace?.workspaceCode) return <Link className="button button-dark" to={href(cycleLoginPath(params, true))}>
      {language === "en" ? "Sign in again and return" : "重新登录并返回"}</Link>;
  return <PersonalWorkspace><Agreements key={owner.identity + location.key} owner={owner} /></PersonalWorkspace>;
}

function Agreements({ owner }: { owner: Owner }) {
  const { href, language } = useSite(), en = language === "en", navigate = useNavigate();
  const [params] = useSearchParams(), agreementId = params.get("agreementId"), page = Number(params.get("page") ?? 1);
  const [view, setView] = useState<RentalCycleAgreement>(), [list, setList] = useState<RentalCyclePage>();
  const [loading, setLoading] = useState(false), [error, setError] = useState(""), [revision, update] = useState(0);
  const [accepted, setAccepted] = useState(false), [wholePeriod, setWholePeriod] = useState(false), [expired, setExpired] = useState(false);
  const lifetime = useRef({ active: false, generation: 0 }), currentView = useRef(view);
  currentView.current = view;
  const command = useCycleConfirmation(owner);
  useLayoutEffect(() => { lifetime.current.active = true; return () => { lifetime.current.active = false; lifetime.current.generation++; }; }, []);
  const current = (generation: number) => lifetime.current.active && generation === lifetime.current.generation && owner.current() && !document.hidden;
  const clear = () => { lifetime.current.generation++; currentView.current = undefined; setView(undefined); setList(undefined); setAccepted(false); setWholePeriod(false); setLoading(false); };
  const fail = (failure: unknown) => {
    if (failure instanceof AuthError && [401, 403].includes(failure.status)) clear();
    setError(command.pending || failure instanceof Error && failure.message === "cycle_original"
      ? (en ? "Check the saved original operation before continuing." : "请先沿已保存的原操作号核对结果。")
      : failure instanceof AuthError ? failure.message : en ? "Unable to verify this agreement. Read it again." : "暂时无法核对周期协议，请重新读取。");
  };
  useEffect(() => {
    const changed = () => { clear(); if (!document.hidden) update(n => n + 1); };
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  useEffect(() => {
    const generation = ++lifetime.current.generation;
    if (!current(generation)) return;
    setLoading(true); setError(""); setView(undefined); setList(undefined); setAccepted(false); setWholePeriod(false);
    const read = async () => {
      if (agreementId !== null) {
        if (!validId(agreementId) || params.getAll("agreementId").length !== 1) throw new Error("cycle_scope");
        const result = await cycleApi.detail(agreementId);
        if (!current(generation)) return;
        if (result.agreementId !== agreementId || result.planHash !== result.plan?.planHash || result.quoteId !== result.plan.terms.quoteId
          || result.currency !== result.plan.currency || !["draft", "active", "withdrawn"].includes(result.status)
          || !Number.isFinite(Date.parse(result.observedAt))) throw new Error("cycle_scope");
        currentView.current = result; setView(result);
      } else {
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new Error("cycle_scope");
        const result = await cycleApi.list({ page, pageSize: 20 });
        if (!current(generation)) return;
        if (result.page !== page || result.pageSize !== 20 || !Number.isSafeInteger(result.total) || result.total < 0
          || !Array.isArray(result.items) || new Set(result.items.map(row => row.agreementId)).size !== result.items.length) throw new Error("cycle_scope");
        setList(result);
      }
    };
    void read().catch(failure => { if (current(generation)) fail(failure); }).finally(() => { if (current(generation)) setLoading(false); });
    return () => { if (lifetime.current.generation === generation) lifetime.current.generation++; };
  }, [agreementId, page, revision]);
  const deadline = view ? Math.min(Date.parse(view.plan.expiresAt), Date.parse(view.plan.startAt)) : NaN;
  useEffect(() => {
    const remaining = deadline - Date.now();
    setExpired(!Number.isFinite(remaining) || remaining <= 0);
    if (!(remaining > 0)) return;
    const timer = window.setTimeout(() => { setExpired(Date.now() >= deadline); setAccepted(false); }, Math.min(remaining, 2147483647));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const path = (id?: string, nextPage = 1) => {
    const query = new URLSearchParams({ section: "cycles", service: owner.workspaceCode });
    if (id) query.set("agreementId", id);
    if (nextPage > 1) query.set("page", String(nextPage));
    return href("/account?" + query);
  };
  const complete = (result: RentalCycleReceipt | undefined) => {
    if (result?.orderId && owner.current()) navigate(href(orderPath(result.orderId, owner.workspaceCode)));
  };
  const confirm = async () => {
    const original = view, generation = lifetime.current.generation;
    if (!original || !accepted || original.status !== "draft" || original.orderId || command.busy || command.pending
      || command.blocked || !current(generation) || original.plan.terms.proration === "whole_period" && !wholePeriod) return;
    setError("");
    try {
      complete(await command.run({ view: original, wholePeriod, prepare: async () => {
        const latest = await cycleApi.detail(original.agreementId);
        if (!current(generation) || currentView.current !== original) return false;
        if (latest.agreementId !== original.agreementId || latest.revision !== original.revision || latest.planHash !== original.planHash
          || JSON.stringify(latest.plan) !== JSON.stringify(original.plan) || latest.status !== "draft" || latest.orderId
          || !(Math.min(Date.parse(latest.plan.expiresAt), Date.parse(latest.plan.startAt)) > Date.now())) {
          clear(); update(n => n + 1);
          setError(en ? "The original agreement changed. Review it again before confirming." : "原协议、报价或办理截止已变化，请重新读取并确认。");
          return false;
        }
        return true;
      } }));
    } catch (failure) { if (current(generation)) fail(failure); }
  };
  const disabled = command.busy || !!command.pending || command.blocked || loading;
  return <div className="personal-waitlist">
    <div className="wait-actions">
      {agreementId && <Link className="button button-outline" to={path()}>{en ? "Agreement directory" : "协议目录"}</Link>}
      <button type="button" className="button button-outline" disabled={command.busy || loading} onClick={() => { clear(); update(n => n + 1); }}>{en ? "Read again" : "重新读取"}</button>
    </div>
    {command.blocked && <p role="alert">{en ? "Reliable operation storage is unavailable. Restore storage before confirming." : "原操作无法可靠保存，请恢复浏览器存储后办理。"}</p>}
    {command.pending && <section className="wait-item"><p role="status">{en ? "Result unverified. Check the original operation." : "办理结果待核，请查询原操作。"}</p>
      <p>{command.pending.operationId} · {command.pending.agreementId}</p>
      <button type="button" className="button button-dark" disabled={command.busy} onClick={() => {
        const generation = lifetime.current.generation; setError("");
        void command.run().then(result => { if (current(generation)) complete(result); }).catch(failure => { if (current(generation)) fail(failure); });
      }}>{en ? "Check original result" : "核对原结果"}</button>
    </section>}
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">{en ? "Reading original records…" : "正在读取原件…"}</p>}
    {view && <>
      <CycleDetails view={view} />
      {view.orderId && validId(view.orderId) && <Link className="button button-dark" to={href(orderPath(view.orderId, owner.workspaceCode))}>{en ? "Original order and payments" : "核对原订单与付款"}</Link>}
      {view.status === "draft" && !view.orderId && <section className="wait-item">
        <p>{en ? "Confirmation rechecks the original quote, eligibility and resources and creates the original rental order." : "确认时重新核对原报价、资格和资源，并沿原流程建立租赁订单。"}</p>
        {expired ? <p role="status">{en ? "The original confirmation deadline passed. Ask the store to review the original quote." : "原办理截止已过，请联系门店重新核对原报价。"}</p> : <>
          <label className="wait-check"><input type="checkbox" checked={accepted} disabled={disabled} onChange={event => setAccepted(event.target.checked)} />{en ? "I accept the original terms, rental period and quoted amounts" : "我已核对并接受原条款、租期与报价金额"}</label>
          {view.plan.terms.proration === "whole_period" && <label className="wait-check"><input type="checkbox" checked={wholePeriod} disabled={disabled} onChange={event => setWholePeriod(event.target.checked)} />{en ? "I accept whole-period charges for partial periods" : "我明确接受不足整期也按整期收费"}</label>}
          <button type="button" className="button button-dark" disabled={disabled || !accepted || view.plan.terms.proration === "whole_period" && !wholePeriod}
            onClick={() => void confirm()}>{command.busy ? (en ? "Confirming…" : "正在确认…") : (en ? "Confirm agreement and create order" : "确认协议并建立原订单")}</button>
        </>}
      </section>}
    </>}
    {list && <>
      {!list.items.length && <p>{en ? "No agreements in the current service." : "当前服务暂无可读取的本人周期协议。"}</p>}
      {list.items.map(row => <Link key={row.agreementId} className="wait-item" to={path(row.agreementId)}>
        <strong>{row.agreementId}</strong><p>{row.startAt} — {row.endAt}</p>
        <p>{knownMoney(row.rent, row.currency) ?? (en ? "Amount unverified" : "金额待核实")}</p>
        <span>{en ? "View agreement" : "核对原协议"}</span>
      </Link>)}
      <div className="wait-actions">{page > 1 && <Link className="button button-outline" to={path(undefined, page - 1)}>{en ? "Previous" : "上一页"}</Link>}
        <span>{page} / {Math.max(1, Math.ceil(list.total / list.pageSize))}</span>
        {page * list.pageSize < list.total && <Link className="button button-outline" to={path(undefined, page + 1)}>{en ? "Next" : "下一页"}</Link>}
      </div>
    </>}
  </div>;
}
