/** 货主助手按客户选择读取同一业务路由。只展示原列表、详情和下一入口，写入、收据和恢复均由原业务负责。 */
import { useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { ClientError, clientScopeKey, type ClientDestination, type ClientItem, type ClientPageData, type ClientView } from "@rental-os/platform-client-contracts";
import { Button } from "@/registry/components/button/button";
import { Input } from "@/registry/components/input/input";
import { CustomerTaskContext, WorkspaceTracking } from "../transport/task-panel";
import { benefitOwners } from "../profile/benefit-owners";
import { aftercareContract, aftercareLinks, aftercareSummary, prioritizeAftercare } from "./assistant-aftercare";

export interface Workspace {
  view: ClientView;
  navigate(destination: ClientDestination): void;
  startDraft(prompt: string): void;
  focusPending(): void;
}

// 限定可在对话展开的只读页面。表单、附件、签收和资金操作只跳转至相应原页面。
export const targets: Readonly<Record<string, readonly string[]>> = {
  "transport-orders": ["transport-order"],
  "transport-quotes": ["transport-quote"],
  "transport-bookings": ["transport-booking"],
  "transport-demands": ["transport-demand"],
  "transport-exception-orders": ["transport-exceptions", "transport-fulfillment"],
  "customer-finance": ["finance-business", "finance-invoices"],
  "customer-communications-support": ["customer-communications-support-detail"],
  "profile-customer-relationships": ["profile-customer-records", "customer-finance", "finance-benefits"],
  [benefitOwners]: ["finance-benefits", "finance-points-ledger"],
  "portal-cooperations": ["portal-cooperation"],
};
const local = (routeId: string) => routeId.replace(/^multimodal\./u, "");
const find = (view: ClientView, routeId: string) => view.runtime.routes.find(r => r.id === routeId || r.id === "multimodal." + routeId);
const isPage = (item: ClientItem, route: string) => item.destination && local(item.destination.routeId) === route
  && ["first", "previous", "next"].includes(item.id);

type Reading = { page: ClientPageData; readAt: string };
function useReading(view: ClientView, destination: ClientDestination, onDenied?: () => void) {
  const { generation, session } = view.getSnapshot();
  const owner = session.status === "authenticated" ? clientScopeKey(session.scope) : undefined;
  const [result, setResult] = useState<Reading | null>();
  const [attempt, retry] = useState(0);
  const slot = "shipper-guide:" + useId();
  useEffect(() => {
    const source = find(view, destination.routeId);
    let active = true;
    const current = () => {
      const now = view.getSnapshot();
      return active && owner && now.generation === generation && !now.sessionBusy && now.session.status === "authenticated"
        && now.session.scope.principal.audience === "client" && clientScopeKey(now.session.scope) === owner;
    };
    if (!source || !current()) { setResult(null); return; }
    const stop = view.subscribe(() => {
      if (!current()) { active = false; view.runtime.cancel(slot); setResult(null); }
    });
    const request = { params: destination.params ?? {}, search: "" };
    void view.runtime.withAccess(source.id, "page", slot, async (scope, life) => {
      const page = await source.load(request, scope, life);
      life.assertCurrent();
      return page;
    }, undefined, { request }).then(page => {
      if (current()) setResult({ page, readAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }) });
    }, error => {
      if (!current()) return;
      setResult(null);
      // 同一会话中也可能撤权。明细被拒时一并撤下先前的候选列表，再由用户重查。
      if (error instanceof ClientError && (error.code === "anonymous" || error.code === "denied")) onDenied?.();
    });
    return () => { active = false; stop(); view.runtime.cancel(slot); };
  }, [view, owner, generation, slot, destination, attempt, onDenied]);
  const clear = useCallback(() => setResult(null), []);
  return { result, clear, refresh() { setResult(undefined); retry(n => n + 1); } };
}

function ReadStatus({ failed, refresh }: { failed: boolean; refresh(): void }) {
  return failed ? <div className="mm-guide-actions" role="status">
    <p>无法核对该记录，请确认当前货主身份和权限，或稍后重试。</p>
    <Button size="sm" type="button" variant="secondary" onClick={refresh}>重新读取</Button>
  </div> : <p role="status">正在核对本人记录…</p>;
}

function RecordContent({ item }: { item: ClientItem }) {
  // 银行账户仅在原业务页按当次授权核对。摘要不重复铺开账号。
  if (item.id === "account" || item.id.startsWith("account-")) return <div><strong>收款账户</strong><p>请在原业务中核对账户和付款要求。</p></div>;
  return <div><strong>{item.title}</strong>{item.status && <span> · {item.status}</span>}
    {item.detail && <p>{item.detail}</p>}</div>;
}

type GuideProps = { workspace: Workspace; kinds: readonly string[] };

type DetailProps = GuideProps & { item: ClientItem; onDenied(): void };
function OriginalDetail({ workspace, item, kinds, follow, onDenied }: DetailProps & { follow(destination: ClientDestination): void }) {
  const { view, navigate } = workspace;
  const destination = item.destination!;
  const { result, refresh } = useReading(view, destination, onDenied);
  const flow = useContext(CustomerTaskContext);
  const [count, show] = useState(6);
  if (!result) return <ReadStatus failed={result === null} refresh={refresh} />;
  const { page, readAt } = result;
  const orderId = local(destination.routeId) === "transport-order" ? destination.params?.id : aftercareContract(destination);
  const facts = page.items.flatMap(row => row.destination ? [] : aftercareSummary(destination, row, page));
  const links = aftercareLinks(destination, page.items.filter(row => row.destination && find(view, row.destination.routeId)));
  const related = orderId ? prioritizeAftercare(links, kinds) : links;
  return <section className="mm-guide-detail" aria-label="核对原记录">
    <div><strong>{page.title}</strong> · {readAt} 读取{page.description && <p>{page.description}</p>}</div>
    {orderId && local(destination.routeId) === "transport-exception" && <p>合同号 {orderId} · 记录号 {destination.params?.id}。完整材料和可办理事项请在原页核对。</p>}
    {facts.slice(0, count).map(row => <RecordContent key={row.id} item={row} />)}
    {!page.items.length && <p>{page.emptyText}</p>}
    {facts.length > count && <Button type="button" size="sm" variant="ghost" onClick={() => show(n => n + 6)}>继续核对明细（余 {facts.length - count} 项）</Button>}
    {flow && local(destination.routeId) === "transport-order" && <WorkspaceTracking item={item} view={view} detail={page} />}
    <div className="mm-guide-actions">
      <Button type="button" size="sm" onClick={() => navigate(destination)}>打开原记录办理</Button>
      <Button type="button" size="sm" variant="secondary" onClick={refresh}>重新核对</Button>
    </div>
    {related.map(row => <div className="mm-guide-row" key={row.id}>
      <RecordContent item={row} />
      <div className="mm-guide-actions">
        {orderId && aftercareContract(row.destination!) === orderId &&
          <Button type="button" size="sm" variant="secondary" aria-label={"核对" + row.title} onClick={() => follow(row.destination!)}>继续核对</Button>}
        <Button type="button" size="sm" variant="secondary" aria-label={"打开" + row.title} onClick={() => navigate(row.destination!)}>前往</Button>
      </div>
    </div>)}
  </section>;
}

function RelatedRecords({ workspace, item, kinds, onDenied }: DetailProps) {
  // 只保留本次已选入口，往返均重挂读取组件，重核原页权限和版本，不复用旧正文。
  const [path, setPath] = useState<ClientDestination[]>([]);
  const panel = useRef<HTMLDivElement>(null);
  const destination = path.at(-1) ?? item.destination!;
  function move(next: ClientDestination[]) {
    setPath(next);
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "start" });
  }
  return <div className="mm-guide-results" tabIndex={-1} ref={panel}>
    {path.length > 0 && <div className="mm-guide-actions">
      <Button type="button" variant="secondary" size="sm" onClick={() => move(path.slice(0, -1))}>返回上一级</Button>
      {path.length > 1 && <Button type="button" variant="ghost" size="sm" onClick={() => move([])}>重查所选合同</Button>}
    </div>}
    <OriginalDetail key={JSON.stringify(destination)} workspace={workspace} item={path.length ? { ...item, destination } : item}
      kinds={kinds} onDenied={onDenied} follow={next => move([...path, next])} />
  </div>;
}

function Candidates({ workspace, destination, turn, kinds }: GuideProps & {
  destination: ClientDestination; turn(next: ClientDestination): void;
}) {
  const { view, navigate } = workspace;
  const route = local(destination.routeId);
  const { result, refresh, clear } = useReading(view, destination);
  const [selected, select] = useState<string>();
  const [filter, search] = useState("");
  const [count, show] = useState(5);
  if (!result) return <ReadStatus failed={result === null} refresh={() => { select(undefined); refresh(); }} />;
  const { page, readAt } = result;
  const items = page.items.filter(item => !isPage(item, route));
  const visible = items.filter(row => [row.title, row.detail, row.status, row.id, row.destination && aftercareContract(row.destination)]
    .some(value => value?.includes(filter.trim())));
  return <div className="mm-guide-results">
    <div className="mm-guide-actions">
      <strong>{page.title} · {readAt} 读取</strong>
      <Button type="button" size="sm" variant="ghost" onClick={() => { select(undefined); refresh(); }}>刷新列表</Button>
    </div>
    {page.description && <p>{page.description}</p>}
    {items.length > 1 && <Input label="筛选本页记录" value={filter} maxLength={100} placeholder="输入单号、名称或状态"
      onChange={event => { select(undefined); show(5); search(event.target.value); }} />}
    {!visible.length && <p>{filter ? "本页无匹配项，请更换条件或翻页核对。" : page.emptyText}</p>}
    {visible.slice(0, count).map(item => {
      const target = item.destination;
      const canRead = target && targets[route]?.includes(local(target.routeId));
      return <div key={item.id}>
        <div className="mm-guide-row">
          <RecordContent item={item} />
          {target && find(view, target.routeId) && <div className="mm-guide-actions">
            {canRead && <Button type="button" size="sm" variant="secondary" aria-expanded={selected === item.id}
              onClick={() => select(selected === item.id ? undefined : item.id)}>{selected === item.id ? "收起" : "核对明细"}</Button>}
            <Button type="button" size="sm" variant="secondary" onClick={() => navigate(target)}>打开原页</Button>
          </div>}
        </div>
        {canRead && selected === item.id && <RelatedRecords workspace={workspace} item={item} kinds={kinds} onDenied={clear} />}
      </div>;
    })}
    <div className="mm-guide-actions">
      {visible.length > count && <Button type="button" size="sm" variant="secondary" onClick={() => show(n => n + 5)}>展开本页其余记录（{visible.length - count}）</Button>}
      {page.items.filter(item => isPage(item, route)).map(item => <Button type="button" key={item.id} size="sm" variant="secondary"
        onClick={() => turn(item.destination!)}>{item.title}</Button>)}
      <Button type="button" size="sm" variant="ghost" onClick={() => navigate(destination)}>进入{page.title}</Button>
    </div>
  </div>;
}

export function MyRecords({ workspace, route, kinds }: GuideProps & { route: string }) {
  const [destination, turn] = useState<ClientDestination>(() => ({ routeId: find(workspace.view, route)?.id ?? route }));
  if (!find(workspace.view, destination.routeId)) return <p role="status">此入口暂不可用。</p>;
  return <Candidates key={JSON.stringify(destination)} workspace={workspace} destination={destination} turn={turn} kinds={kinds} />;
}
