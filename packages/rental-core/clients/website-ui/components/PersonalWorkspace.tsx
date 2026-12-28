/** 本人订单索引可跨空间。普通跳转沿原会话换发，外部链接只定位服务，须本人选择后才切换。 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../AuthContext";
import { useSite } from "../SiteContext";
import { captureCustomerHostSession } from "../data/authClient";
import { PageState } from "./PageState";

export function orderPath(id: string, workspaceCode?: string) {
  const path = "/orders/" + encodeURIComponent(id);
  return workspaceCode ? path + "?" + new URLSearchParams({ service: workspaceCode }) : path;
}

export function usePersonalWorkspaceSwitch() {
  const { tenantCode, language } = useSite();
  const { session, workspaces, switchWorkspace } = useAuth();
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false), pending = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const enter = async (code: string) => {
    if (pending.current || !active.current) return false;
    const owner = captureCustomerHostSession();
    const unavailable = language === "en" ? "This service is unavailable. Check your account and try again." : "暂时无法进入该服务，请核对当前账号后重试。";
    if (!owner?.current() || owner.tenantCode !== tenantCode || owner.customerId !== session?.customer.customerId
      || owner.workspaceCode !== session.workspace?.workspaceCode || !workspaces.some(row => row.workspaceCode === code)) {
      setError(unavailable);
      return false;
    }
    pending.current = true;
    setSwitching(true);
    setError("");
    try {
      await switchWorkspace(code);
      // 换发产生新的会话代次。只在原本人和商户一致、服务端已绑定目标空间后继续。
      const next = captureCustomerHostSession();
      if (!next?.current() || next.tenantCode !== owner.tenantCode || next.customerId !== owner.customerId
        || next.workspaceCode !== code) throw new Error(unavailable);
      return active.current;
    } catch {
      if (active.current) setError(unavailable);
      return false;
    } finally {
      pending.current = false;
      if (active.current) setSwitching(false);
    }
  };
  return { enter, switching, error };
}

export function PersonalWorkspace({ children }: { children: ReactNode }) {
  const { href, language } = useSite();
  const { currentWorkspace, session, workspaces } = useAuth();
  const [params] = useSearchParams();
  const { enter, switching, error } = usePersonalWorkspaceSwitch();
  const values = params.getAll("service");
  if (!values.length) return children;
  const en = language === "en";
  const code = values.length === 1 && session?.customer.customerType === "personal" ? values[0] : undefined;
  if (code && code === currentWorkspace?.workspaceCode) return children;
  const target = code && workspaces.find(row => row.workspaceCode === code);
  return <PageState title={target ? (en ? "Switch service to continue" : "切换服务后继续")
    : (en ? "This service is unavailable." : "当前账号暂时无法进入该服务。")}
    error={!!error || !target} description={error || undefined}>
    {target && <button type="button" className="button button-dark" disabled={switching}
      onClick={() => void enter(target.workspaceCode)}>{en ? "Switch to " : "切换至"}{target.workspaceName}</button>}
    {params.has("item") ? <Link className="button button-outline" to={href("/products")}>{en ? "Back to products" : "返回商品目录"}</Link>
      : <Link className="button button-outline" to={href("/orders")}>{en ? "My orders" : "我的订单"}</Link>}
  </PageState>;
}
