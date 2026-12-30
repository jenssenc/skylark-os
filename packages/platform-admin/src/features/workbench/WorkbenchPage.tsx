/** 公共工作入口仅聚合获权读取与登记导航；领域操作仍由所属Core原页面执行。 */
import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowRight, FolderOpen, History, Star } from "lucide-react";
import { coreAccessiblePage, coreNavigationEntries, corePageKey } from "@rental-os/core-contracts";
import { usePlatformApplication } from "../../application-context";
import { useAdminRuntime, useAdminSession } from "../../runtime";
import { useCoreSession } from "../../core/useCoreSession";
import { readCoreNavigationPreference } from "../../core/shell-navigation";
import type { CoreWorkSource } from "../../core/work-sources";
import { useLocale } from "../../app/locale";
import { PageHeading } from "../../components/PageHeading";
import { QueryState } from "../../components/QueryState";
import { Alert, Button, Empty, ListFilterBar, ListSection, SearchField, Select, Tabs, useFeedback } from "../../components/ui";
import { ContentTransition } from "../../components/workspace/ContentTransition";
import { WorkSource, workSourceContainerKey } from "./WorkSource";
import { WorkEntries } from "./WorkEntries";
import { WorkWelcome } from "./WorkWelcome";
import { useWorkPreferences } from "./preferences";
export { WorkNavigationTracker } from "./WorkNavigationTracker";
import "./workbench.css";

export function WorkbenchPage() {
  const session = useAdminSession(), runtime = useAdminRuntime();
  if (session.user?.isSaasAdmin) return <Navigate to="/" replace />;
  return <WorkbenchContent key={JSON.stringify([runtime.currentSessionEpoch(), session.tenant?.tenantId, session.user?.id])} />;
}
function WorkbenchContent() {
  const options = usePlatformApplication(), runtime = useAdminRuntime(), session = useAdminSession(), cores = useCoreSession(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const [search, setSearch] = useSearchParams(), requestedView = search.get("view");
  const view = requestedView && ["tasks", "entries", "search", "pages"].includes(requestedView) ? requestedView : "tasks";
  const setView = (next: string) => setSearch(previous => { const value = new URLSearchParams(previous); value.set("view", next); return value; });
  const [selected, setSelected] = useState(() => {
    try { return readCoreNavigationPreference(window.sessionStorage,
      JSON.stringify(["platform-core-navigation", session.tenant?.tenantId, session.user?.id])).coreId ?? ""; }
    catch { return ""; }
  });
  const pages = options.pages ?? new Map(), sources = options.workSources ?? [];
  const available = useMemo(() => cores.data ? coreNavigationEntries(pages, cores.data, locale) : [], [pages, cores.data, locale]);
  const ids = [...new Set([...available.map(entry => entry.coreId), ...[...pages.values()]
    .filter(page => page.definition.workEntry && cores.canAccess(page.coreId, page.definition.permissions)).map(page => page.coreId)])];
  const chosen = selected === "*" && ids.length > 1 ? "*" : ids.includes(selected) ? selected : ids[0] ?? "";
  const visible = sources.filter(source => {
    const page = pages.get(corePageKey(source.coreId, source.pageId));
    return source.kind === view && (chosen === "*" || source.coreId === chosen) && page && cores.canAccess(source.coreId, page.definition.permissions);
  });
  const selector = <Select aria-label={text("工作范围", "Work scope")} value={chosen || undefined} disabled={!ids.length}
    options={[...ids.map(id => ({ value: id, label: cores.data?.cores.find(entry => entry.core.id === id)?.core.name ?? id })),
      ...(ids.length > 1 ? [{ value: "*", label: text("全部业务", "All business") }] : [])]} onChange={setSelected} />;
  const missing = <Alert type="info" title={text("当前范围没有接入此类工作来源", "No source is connected in this scope")}
    description={text("可从左侧业务管理进入已获权的页面，或使用“常用与最近”管理页面入口。", "Open an available Core in the sidebar, or manage shortcuts in Favorites & recent.")} />;
  // 目录停用会自动改选；“全部业务”也可能增减来源。两者都不能沿用上次提交的搜索词。
  const targets = view === "search" ? visible.map(source => ({ source,
    entry: cores.data?.cores.find(item => item.core.id === source.coreId) })) : [];
  const [, retryContainer] = useState(0);
  const readContainers = () => JSON.stringify(targets.map(({ source, entry }) =>
    workSourceContainerKey(source, entry?.core.scope, options.getCoreContainer)));
  const containers = useSyncExternalStore(runtime.subscribe, readContainers, readContainers);
  const searchKey = JSON.stringify([chosen, targets.map(({ source, entry }) => [source.id, source.pageId, entry]), containers]);
  return <div className="platform-workbench">
    {requestedView === null && !cores.isPending && !cores.error && session.sessionVerified &&
      <WorkPages homeScope={chosen} />}
    <PageHeading title={text("业务工作台", "Business workbench")} brandName={options.brandName}
      view={<Tabs className="uxd-section-tabs" activeKey={view} onChange={setView} items={[
        { key: "tasks", label: text("待处理", "Pending work") }, { key: "entries", label: text("通知与审批", "Notifications & reviews") },
        { key: "search", label: text("搜索", "Search") },
        { key: "pages", label: text("常用与最近", "Favorites & recent") }]} />} />
    <QueryState loading={cores.isPending} error={cores.error} onRetry={cores.refetch} transitionKey={String(!!cores.error)}>
      <ContentTransition value={view}>
        {view === "pages" ? <WorkPages /> : view === "search" ?
          <WorkSearch key={searchKey} selector={selector} sources={visible} containers={JSON.parse(containers)} missing={missing}
            retryContainer={() => retryContainer(n => n + 1)} current={() => cores.isCurrent() && readContainers() === containers} /> : <>
            <ListFilterBar>{selector}</ListFilterBar>
            {view === "entries" ? <WorkEntries chosen={chosen} /> : visible.length ? visible.map(source =>
              <WorkSource key={JSON.stringify([source.coreId, source.id, chosen])} source={source} query="" />) : missing}
          </>}
      </ContentTransition>
    </QueryState>
  </div>;
}

function WorkSearch({ selector, sources, containers, missing, current, retryContainer }: {
  selector: ReactNode; sources: readonly CoreWorkSource[]; containers: (string | null)[]; missing: ReactNode; current(): boolean; retryContainer(): void;
}) {
  const { locale } = useLocale(), [input, setInput] = useState(""), [query, setQuery] = useState("");
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  return <>
    <form role="search" onSubmit={event => { event.preventDefault(); if (sources.length && current()) setQuery(input.trim()); }}>
      <ListFilterBar>{selector}<SearchField label={text("搜索关键词", "Search keywords")}
        placeholder={text("搜索已接入的业务记录", "Search connected records")} value={input} onValueChange={value => setInput(value.slice(0, 160))} />
        <Button htmlType="submit" type="primary" disabled={!input.trim() || !sources.length}>{text("搜索", "Search")}</Button>
      </ListFilterBar>
    </form>
    {!sources.length ? missing : !query ? <Empty scene="search" description={text("输入关键词，查询当前获权的业务记录", "Enter keywords to search records you can access")} />
      : sources.map((source, index) => <WorkSource key={corePageKey(source.coreId, source.id)} source={source} query={query}
        expectedContainer={containers[index]} retryContainer={retryContainer} />)}
  </>;
}

function WorkPages({ homeScope }: { homeScope?: string }) {
  const { pages = new Map() } = usePlatformApplication(), cores = useCoreSession(), { locale } = useLocale(), navigate = useNavigate();
  const preferences = useWorkPreferences(), { toast } = useFeedback();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const registered = useMemo(() => {
    const entries = cores.data ? coreNavigationEntries(pages, cores.data, locale) : [];
    return new Map(entries.map(entry => [entry.key, entry]));
  }, [pages, cores.data, locale]);
  const destination = (key: string) => {
    const entry = registered.get(key), page = pages.get(key);
    if (!entry || !page || !cores.isCurrent(entry.coreId)) return;
    // 常用和最近保存菜单键；停新时它可能已指向独立的原记录读页。
    const target = cores.data && coreAccessiblePage(pages, cores.data, page);
    if (!target || target.path !== entry.path || target.path.includes(":")) return;
    const allowed = target.definition.purpose === "original_read" ? cores.canReadPage(target)
      : cores.canAccess(target.coreId, target.definition.permissions);
    return allowed ? target.path : undefined;
  };
  const open = (key: string) => {
    const href = destination(key);
    if (href) navigate(href);
  };
  const change = (key: string) => {
    if (!registered.has(key) || !cores.isCurrent()) return;
    try { preferences.update(value => ({ ...value, favorites: value.favorites.includes(key)
      ? value.favorites.filter(item => item !== key) : [...value.favorites.filter(item => registered.has(item)), key].slice(0, 12) })); }
    catch { toast({ type: "error", title: text("无法保存常用页面", "Could not save favorites") }); }
  };
  const favorites = preferences.favorites.filter(key => registered.has(key)), recent = preferences.recent.filter(key => registered.has(key));
  if (homeScope !== undefined) {
    const shortcuts = [];
    for (const key of new Set([...favorites, ...recent, ...registered.keys()])) {
      const entry = registered.get(key);
      if (!entry || entry.path.includes(":") || (homeScope !== "*" && homeScope !== entry.coreId) || !destination(key)) continue;
      const Icon = favorites.includes(key) ? Star : recent.includes(key) ? History : FolderOpen;
      const tone = ([undefined, "violet", "jade"] as const)[shortcuts.length];
      shortcuts.push(<button key={key} type="button" data-tone={tone} title={entry.coreName + " · " + entry.label} onClick={() => open(key)}>
        <Icon className="home-directory-icon" aria-hidden="true" />
        <span><strong>{entry.label}</strong><small>{entry.coreName}</small></span>
        <ArrowRight aria-hidden="true" />
      </button>);
      if (shortcuts.length === 3) break;
    }
    return <section className="workbench-start">
      <WorkWelcome>{text("业务工作台", "Business workbench")}</WorkWelcome>
      {shortcuts.length > 0 && <nav className="agent-quick-roles" lang={locale} aria-label={text("业务快捷入口", "Business shortcuts")}>{shortcuts}</nav>}
    </section>;
  }
  const render = (keys: string[], favorite: boolean) => keys.length ? <ul className="workbench-links">{keys.map(key => {
    const entry = registered.get(key)!;
    return <li key={key}><Button onClick={() => open(key)}>{entry.coreName} · {entry.label}</Button>
      <Button type="text" disabled={!favorite && (favorites.includes(key) || favorites.length >= 12)} onClick={() => change(key)}>{text(favorite ? "移除常用" : favorites.includes(key) ? "已在常用" : "设为常用",
        favorite ? "Remove favorite" : favorites.includes(key) ? "Favorited" : "Add favorite")}</Button></li>;
  })}</ul> : <Empty description={text(favorite ? "还没有常用页面" : "还没有最近访问的页面", favorite ? "No favorite pages yet" : "No recent pages yet")} />;
  return <>
    <ListSection title={text("常用页面", "Favorite pages")} extra={<Select aria-label={text("添加常用页面", "Add a favorite page")}
      placeholder={text("添加常用页面", "Add a favorite page")} value={undefined} disabled={favorites.length >= 12}
      options={[...registered.values()].filter(entry => !favorites.includes(entry.key)).map(entry => ({ value: entry.key, label: `${entry.coreName} · ${entry.label}` }))}
      onChange={change} />}>{render(favorites, true)}</ListSection>
    <ListSection title={text("最近访问", "Recent pages")}>{render(recent, false)}</ListSection>
    <ListSection title={text("我的账户", "My account")}><div className="workbench-account">
      <Button onClick={() => navigate("/settings/profile")}>{text("个人中心", "Personal center")}</Button>
      <Button onClick={() => navigate("/settings/appearance")}>{text("外观与音效", "Appearance & sound")}</Button>
      <Button onClick={() => navigate("/settings/security")}>{text("账号安全", "Account security")}</Button>
    </div></ListSection>
  </>;
}
