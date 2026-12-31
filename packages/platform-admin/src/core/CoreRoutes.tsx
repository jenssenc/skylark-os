/** 已登记Core路由注册入口；实际Core页面运行时按需延迟加载，避免拉入首屏登录包。 */
import { Component, Suspense, useContext, useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import { Route, useLocation } from "react-router-dom";
import { corePageKey, type CoreRegisteredPage, type CoreScopeReference } from "@rental-os/core-contracts";
import { LoadingState } from "../components/LoadingState";
import { WorkspaceHeaderActiveContext } from "../components/workspace/WorkspaceHeaderContext";
import { Alert, Button } from "../components/ui";
import { useLocale } from "../app/locale";
import { lazyAdminPage } from "../lazyAdminPage";

function RecoveryNotice({ children }: { children: ReactNode }) {
  const active = useContext(WorkspaceHeaderActiveContext), region = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (active && !document.hidden) region.current?.focus(); }, [active]);
  return <section ref={region} tabIndex={-1}>{children}</section>;
}

const loadFailure = (message: ReactNode) => <RecoveryNotice>{message}</RecoveryNotice>;
const RegisteredCoreRoute = lazyAdminPage(() => import("./CoreRouteRuntime").then(m => m.RegisteredCoreRoute), loadFailure);
const CoreAliasRoute = lazyAdminPage(() => import("./CoreRouteRuntime").then(m => m.CoreAliasRoute), loadFailure);

function RenderFailure({ retry }: { retry: () => void }) {
  const { locale, t } = useLocale(), en = locale === "en-US";
  return <RecoveryNotice><Alert type="error" showIcon title={en ? "This page could not be displayed." : "暂时无法显示这个页面"}
    description={en ? "If you submitted an action, check its original result before trying again." : "如果刚提交过操作，请先核对原结果，避免重复提交。"}
    action={<Button onClick={retry}>{t("重试")}</Button>} /></RecoveryNotice>;
}

// 只卸载出错的路由（含页头插槽和浮层）。重试从登记路由重新核当前目录、范围和页权，不重放命令。
class CoreRouteBoundary extends Component<{ visit: string; children: ReactNode }> {
  state = { visit: this.props.visit, failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  static getDerivedStateFromProps({ visit }: { visit: string }, state: { visit: string }) {
    return state.visit === visit ? null : { visit, failed: false };
  }
  render() {
    return this.state.failed ? <RenderFailure retry={() => this.setState({ failed: false })} /> : this.props.children;
  }
}

function RouteContent({ children }: { children: ReactNode }) {
  const location = useLocation();
  return <CoreRouteBoundary visit={location.key}><Suspense fallback={<LoadingState />}>{children}</Suspense></CoreRouteBoundary>;
}

export interface CoreRouteOptions {
  brandName: string;
  /** 可信宿主保留旧地址；只重定向到同一注册表，再经过原 Core 授权与范围检查。 */
  aliases?: readonly CoreRouteAlias[];
  /** 原宿主按当前Core业务上下文提供；租户范围Core可以省略，不补Rental空间默认值。 */
  containers?: Readonly<Record<string, CoreScopeReference["container"]>>;
  /** 动态业务容器来自当前宿主投影，通过同一 Runtime 订阅通知，优先于固定 containers。 */
  getContainer?: (coreId: string, pageId: string) => CoreScopeReference["container"];
  getPageIcon?: (coreId: string, pageId: string) => ReactNode;
}
export interface CoreRouteAlias { path: string; coreId: string; pageId: string }
export type CoreRouteComponent = ComponentType<{ routeParams?: Readonly<Record<string, string>> }>;
type Pages = ReadonlyMap<string, CoreRegisteredPage<CoreRouteComponent>>;

/** 在原Routes内部展开登记页面，使用Core键固定全局路由ID，避免Data Router合并时与宿主自动ID冲突。
 * 注册表由受控组合创建，身份/容器变化时重新取当前参数。 */
export function createCoreRouteElements(pages: Pages, options: CoreRouteOptions) {
  const routes = [...pages.values()].map(page => <Route key={page.key} id={`core:${page.key}`} path={page.path}
    element={<RouteContent><RegisteredCoreRoute page={page} pages={pages} options={options} /></RouteContent>} />);
  for (const alias of options.aliases ?? []) {
    const page = pages.get(corePageKey(alias.coreId, alias.pageId));
    if (!page) throw new Error("旧地址对应的 Core 页面未登记");
    routes.push(<Route key={`alias:${alias.path}`} id={`core-alias:${alias.path}`} path={alias.path}
      element={<RouteContent><CoreAliasRoute page={page} pages={pages} /></RouteContent>} />);
  }
  return routes;
}
