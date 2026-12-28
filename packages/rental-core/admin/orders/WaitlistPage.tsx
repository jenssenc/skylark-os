/** 候补目录与原意向。只读观察不能登记、发通知或替客户选择。 */
import { useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { CoreList, CorePage, QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableStatus, DataTableText, DatePicker, ListFilterItem, ListSection, Table,
  RecordDetailStack, RecordFacts, Select, Tabs, useCompactList } from "@rental-os/platform-admin/ui";
import { useWaitlistClient } from "./WaitlistOrderSource";
import { waitlistStatuses as status } from "./WaitlistInsightPanel";
import { WaitlistDelegation } from "./WaitlistDelegation";
import { RENTAL_PRICING_UNIT_LABELS, WAITLIST_STATUSES, type WaitlistDetail, type WaitlistIntent, type WaitlistStaffListQuery, type WaitlistStatus } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext } from "./page-context";
import { detailFulfillmentLabels } from "./orderDetailPresentation";
import { RENTAL_ORDER_PAGES } from "./pages";
import { OrderMoney } from "./OrderDetailSummary";
import { WaitlistBatchPanel, WaitlistNotices, WaitlistStatisticsPanel } from "./WaitlistOperations";
import { waitlistMatchLabels as matches } from "./waitlist-messages";

const actions: Record<string, string> = { register: "登记", revise: "修订", pause: "暂停", resume: "恢复", cancel: "取消",
  quote: "报价", order: "转单", expire: "到期", convert: "转单", notify: "通知" };
const sources = { personal: "本人登记", delegated: "员工代办", system: "系统" };
const quoteStages = { not_quoted: "本次修订尚未报价", unconsumed: "已报价，尚未用于下单", expired: "报价已过期", consumed: "报价已用于下单" };
const keyOf = (wanted: string | null) => wanted && /^[A-Za-z0-9_.:-]{1,191}$/u.test(wanted) ? wanted : undefined;
function Badge({ value }: { value: WaitlistStatus }) {
  const { t } = useLocale();
  return <DataTableStatus variant="soft" tone={value === "converted" ? "success" : value === "active" ? "info" : "neutral"}>{t(status[value])}</DataTableStatus>;
}

/** 候补只提供原报价的定位。沿订单读权单独核对，缓存只保留本页展示的金额和选行。 */
function OriginalQuote({ row, scope, allowed, date, product, place }: {
  row: WaitlistDetail; scope: string; allowed(): boolean; date(value: string): string;
  product(id: string): string; place(id: string): string;
}) {
  const { t } = useLocale();
  const { api, getSession } = useRentalOrderContext();
  const quoteId = row.quoteId && keyOf(row.quoteId);
  const query = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false },
    queryKey: ["rental-core", "waitlist", scope, "original-quote", row.intentId, row.revision, quoteId, row.orderId],
    enabled: !!quoteId && allowed(), queryFn: async ({ signal }) => {
      if (!allowed() || !quoteId || !row.customerId || !row.quoteExpiresAt) throw new Error(t("候补读取受限"));
      const quote = await api.quoteDetail(quoteId, { signal });
      const { tenant, currentWorkspaceId } = getSession();
      const source = quote.sourceSnapshot, request = quote.request;
      if (signal.aborted || !allowed() || !tenant || !currentWorkspaceId || quote.tenantId !== tenant.tenantId
        || source?.tenantId !== tenant.tenantId || source.workspaceId !== currentWorkspaceId || source.audience !== "client"
        || source.actor.kind !== "customer" || source.actor.id !== row.customerId || request.customerType !== "personal"
        || request.customerId !== row.customerId || request.bookingIdentity?.corporateCustomerId || quote.id !== quoteId
        || Date.parse(quote.expiresAt) !== Date.parse(row.quoteExpiresAt) || (quote.consumedOrderId ?? undefined) !== row.orderId
        || !quote.currency || !Array.isArray(request.lines) || !request.lines.length)
        throw new Error(t("原报价与候补不符，请刷新候补核对"));
      return { number: quote.quoteNo || quote.id, currency: quote.currency, payable: quote.payableAmount,
        deposit: quote.depositAmount, preAuth: quote.preAuthAmount, receivable: quote.receivableAmount,
        start: request.startAt, end: request.endAt, pickup: request.fulfillmentLocationId,
        back: request.returnLocationId ?? request.fulfillmentLocationId, mode: request.fulfillmentMode,
        lines: request.lines.map((line, index) => ({ index, item: line.itemGroupId, quantity: line.quantity,
          pricing: line.pricingGroupName ?? line.pricingGroupId })) };
    } });
  if (!allowed() || !quoteId) return null;
  const value = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  return <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
    {value && <ListSection title={value.number}>
      <RecordFacts items={[
        { key: "time", label: t("租期"), value: date(value.start) + " — " + date(value.end) + " · " + row.fields.demand.timeZone },
        { key: "locations", label: t("取还地点"), value: place(value.pickup) + " → " + place(value.back) },
        { key: "method", label: t("履约方式"), value: t(detailFulfillmentLabels[value.mode]) },
        { key: "currency", label: t("币种"), value: value.currency },
        { key: "payable", label: t("应付报价"), value: <OrderMoney value={value.payable} currency={value.currency} /> },
        { key: "deposit", label: t("押金"), value: <OrderMoney value={value.deposit} currency={value.currency} /> },
        { key: "total", label: t("应收含押金"), value: <OrderMoney value={value.receivable} currency={value.currency} /> },
        { key: "hold", label: t("应冻结预授权"), value: <OrderMoney value={value.preAuth} currency={value.currency} /> }
      ]} />
      <Table rowKey="index" dataSource={value.lines} pagination={false} scroll={{ x: "max-content" }} columns={[
        { title: t("商品"), render: (_, line) => line.item ? product(line.item) : "—" },
        { title: t("租赁选项"), render: (_, line) => line.pricing ?? "—" }, { title: t("数量"), dataIndex: "quantity" }
      ]} />
    </ListSection>}
  </QueryState>;
}

export function RentalWaitlistPage() {
  const context = useRentalOrderContext();
  const { intentId } = useParams<{ intentId: string }>();
  const [params] = useSearchParams();
  const { t } = useLocale();
  const customerId = keyOf(params.get("customerId"));
  const scope = rentalOrderSessionIdentity(context.session, context.runtime.currentSessionEpoch());
  if (params.has("customerId") && (!customerId || params.getAll("customerId").length !== 1))
    return <CorePage title={t("缺货候补")}><Alert type="warning" title={t("候补范围已变化")} /></CorePage>;
  return <Directory key={JSON.stringify([scope, intentId, customerId])} scope={scope} intentId={intentId} customerId={customerId} />;
}

function Directory({ scope, intentId, customerId }: { scope: string; intentId?: string; customerId?: string }) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { api, session, getSession, runtime, navigation } = useRentalOrderContext();
  const [params, setParams] = useSearchParams();
  const [historyPage, setHistoryPage] = useState(1);
  const [expandedQuote, setExpandedQuote] = useState<string>();
  const can = (action: string) => session.authenticated && session.sessionVerified && host.canAccess("rental", [{ resource: "waitlist", action }]);
  const canNotify = can("notify") && session.hasPermission("system:integration:manage") && session.user?.locationScope?.mode === "all"
    && (session.user.dataScope === "all" || session.user.dataScope === "store");
  const canAnalyze = can("analyze") && session.hasPermission("rental-os:order:view");
  const requested = customerId ? null : params.get("view");
  const tab = requested === "notify" && canNotify || requested === "statistics" && canAnalyze ? requested : "list";
  const setTab = (value: string) => {
    const next = new URLSearchParams(params);
    if (value === "list") next.delete("view");
    else next.set("view", value);
    setParams(next, { replace: true });
  };
  const client = useWaitlistClient();
  const statusFilter = WAITLIST_STATUSES.find(key => key === params.get("status"));
  const reason = Object.keys(matches).find(key => key === params.get("reason")) as WaitlistStaffListQuery["reason"];
  const page = Math.max(1, Math.min(100000, Number.parseInt(params.get("page") || "1", 10) || 1));
  const limit = Math.max(1, Math.min(50, Number.parseInt(params.get("size") || "20", 10) || 20));
  const from = params.get("from"), before = params.get("before");
  const dates = from && before && Date.parse(from) < Date.parse(before) ? { from, before } : undefined;
  const filters: WaitlistStaffListQuery = { page, pageSize: limit, customerId, status: statusFilter, reason, ...dates,
    itemGroupId: keyOf(params.get("itemGroupId")), locationId: keyOf(params.get("locationId")) };
  const change = (values: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    next.delete("page");
    for (const [key, value] of Object.entries(values)) value ? next.set(key, value) : next.delete(key);
    setParams(next, { replace: true });
  };
  const go = (id?: string) => {
    const page = id ? RENTAL_ORDER_PAGES.waitlistDetail : RENTAL_ORDER_PAGES.waitlist;
    if (!host.canAccess("rental", page.permissions)) return;
    const path = resolveCorePageLocation(host.pages, { coreId: "rental", pageId: page.id, params: id ? { intentId: id } : {} });
    host.navigate(params.size ? path + "?" + params.toString() : path);
  };
  const prefix = ["rental-core", "waitlist", scope];
  const mayRead = can("view") && session.hasPermission("rental-core:waitlist:view") && session.hasPermission("rental-os:member:view");
  const catalog = ["rental-core:catalog:view", "rental-core:catalog:manage", "rental-os:order:view", "rental-os:order:create"]
    .some(permission => session.hasPermission(permission));
  const itemQuery = useQuery({ ...rentalRecordRead, queryKey: [...prefix, "items"],
    enabled: mayRead && catalog, queryFn: ({ signal }) => api.itemGroups({ signal }) });
  const placeQuery = useQuery({ ...rentalRecordRead, queryKey: [...prefix, "locations"],
    enabled: mayRead && session.hasPermission("rental-os:station:view"), queryFn: ({ signal }) => api.locations({ signal }) });
  const locations = mayRead && session.hasPermission("rental-os:station:view") && placeQuery.isSuccess && !placeQuery.isPlaceholderData ? placeQuery.data : [];
  const products = mayRead && catalog && itemQuery.isSuccess && !itemQuery.isPlaceholderData ? itemQuery.data : [];
  const places = locations.map(row => ({ value: row.id, label: row.name }));
  const items = products.map(row => ({ value: row.id, label: row.name }));
  const place = (id: string) => places.find(place => place.value === id)?.label ?? id;
  const product = (id: string) => items.find(item => item.value === id)?.label ?? id;
  const date = (row: WaitlistIntent, value: string) => {
    const { timeZone } = row.fields.demand;
    if (!isValidTimeZone(timeZone) || !Number.isFinite(Date.parse(value))) return t("待核实");
    return new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
  };
  const goods = (row: WaitlistIntent) => row.fields.demand.lines.map(line => product(line.itemGroupId) + " × " + line.quantity).join("、");
  const where = ({ fields: { demand } }: WaitlistIntent) => place(demand.fulfillmentLocationId) + " → " + place(demand.returnLocationId ?? demand.fulfillmentLocationId);
  const listKey = [...prefix, "list", filters];
  const list = useQuery({ ...rentalRecordRead, queryKey: listKey, enabled: mayRead && !intentId && tab === "list",
    queryFn: async () => {
      const result = await client.list(filters);
      if (customerId && result.items.some(row => row.customerId !== customerId)) throw new Error(t("候补范围已变化"));
      if (result.page !== page || result.pageSize !== limit) throw new Error(t("候补分页已变化，请刷新"));
      return { rows: result.items, total: result.total };
    } });
  const read = useQuery({ ...rentalRecordRead, queryKey: [...prefix, "detail", intentId, historyPage, customerId], enabled: mayRead && !!intentId,
    queryFn: async () => {
      if (!intentId || !keyOf(intentId)) throw new Error(t("候补编号无效"));
      const item = await client.detail(intentId, { page: historyPage, pageSize: 10 });
      if (customerId && item.customerId !== customerId) throw new Error(t("候补范围已变化"));
      if (item.intentId !== intentId) throw new Error(t("候补编号无效"));
      if (item.page !== historyPage || item.pageSize !== 10) throw new Error(t("候补分页已变化，请刷新"));
      return item;
    } });
  const row = read.isSuccess && !read.isPlaceholderData && read.fetchStatus === "idle" ? read.data : undefined;
  const demand = row?.fields.demand, last = row?.lastObservation;
  const mayReadOrder = () => {
    const current = getSession();
    return current.authenticated && current.sessionVerified && scope === rentalOrderSessionIdentity(current, runtime.currentSessionEpoch())
      && current.hasPermission("rental-core:waitlist:view") && current.hasPermission("rental-os:member:view")
      && current.hasPermission("rental-os:order:view") && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions);
  };
  const orderId = row?.orderId && mayReadOrder() ? keyOf(row.orderId) : undefined;
  const quoteStage = row?.quoteStage && mayReadOrder() ? quoteStages[row.quoteStage] : undefined;
  const quoteId = quoteStage && row?.quoteExpiresAt && row.quoteId ? keyOf(row.quoteId) : undefined;
  const delegated = <WaitlistDelegation scope={scope} client={client} row={row} detail={!!intentId} go={go} customerFilter={customerId}
    canManage={can("manage") && session.hasPermission("rental-core:waitlist:manage")}
    items={products.filter(item => item.status === "enabled").map(item => ({ label: item.name, value: item.id }))}
    places={locations.filter(item => item.status === "enabled")} />;
  const compact = useCompactList();
  if (!mayRead) return <CorePage title={t("缺货候补")}><Alert type="warning" title={t("候补读取受限")} /></CorePage>;
  if (intentId) return <CorePage title={t("候补详情")} summary={row?.intentId} actions={[
    { id: "list", kind: "open", label: { default: t(tab === "statistics" ? "返回转化统计" : tab === "notify" ? "返回到货通知" : "返回候补清单") },
      slot: "navigation", open: () => go() },
    { id: "reload", kind: "command", label: { default: t("刷新") }, disabled: read.isFetching, execute: () => read.refetch({ throwOnError: true }) }
  ]}>
    {delegated}
    <QueryState loading={read.isPending || read.isFetching} error={read.error} onRetry={() => read.refetch({ throwOnError: true })}>
      {row && demand && <RecordDetailStack>
        {orderId && row.associationPending && <Alert type="warning" title={t("订单已成立，候补关联待补齐")}
          description={t("请核对原订单和原操作，刷新后查看关联进度。")} />}
        <ListSection title={t("候补条件")} extra={<Badge value={row.status} />}>
          <RecordFacts items={[
            { key: "created", label: t("登记时间"), value: date(row, row.createdAt) },
            { key: "customer", label: t("客户编号"), value: row.customerId ?? "—" },
            { key: "source", label: t("来源"), value: t(sources[row.source]) }, { key: "rev", label: t("修订"), value: row.revision },
            { key: "queue", label: t("入队时间"), value: date(row, row.queuedAt) }, { key: "until", label: t("候补截止"), value: date(row, row.expiresAt) },
            { key: "zone", label: t("时区"), value: demand.timeZone },
            { key: "range", label: t("租期"), value: date(row, demand.startAt) + " — " + date(row, demand.endAt) },
            { key: "window", label: t("可接受起租范围"), value: date(row, demand.earliestStartAt ?? demand.startAt) + " — " + date(row, demand.latestStartAt ?? demand.startAt) },
            { key: "locations", label: t("取还地点"), value: where(row) }, { key: "method", label: t("履约方式"), value: t(detailFulfillmentLabels[demand.fulfillmentMode]) },
            { key: "other", label: t("允许的其他地点"), value: demand.alternativeLocations?.map(p => place(p.fulfillmentLocationId) + " → " + place(p.returnLocationId ?? p.fulfillmentLocationId) + " · " + t(detailFulfillmentLabels[p.fulfillmentMode])).join("、") || "—" },
            { key: "budget", label: t("偏好预算"), value: demand.budget ? <OrderMoney value={demand.budget.amount} currency={demand.budget.currency} /> : "—" },
            { key: "notice", label: t("短信提醒"), value: t(row.fields.consent?.sms ? "已同意" : "未开启") },
            ...(row.fields.consent?.sms && row.fields.consent.intervalHours ? [{ key: "interval", label: t("客户提醒间隔（小时）"), value: row.fields.consent.intervalHours }] : []),
            ...(quoteStage ? [{ key: "quoteStage", label: t("报价阶段"), value: t(quoteStage) }] : []),
            ...(quoteId ? [{ key: "quote", label: t("报价单"), value: <>{quoteId} <Button type="link" aria-expanded={expandedQuote === quoteId}
              onClick={() => { if (mayReadOrder()) setExpandedQuote(expandedQuote === quoteId ? undefined : quoteId); }}>
              {t(expandedQuote === quoteId ? "收起原报价" : "查看原报价")}</Button></> }] : []),
            ...(quoteStage && row.quoteExpiresAt ? [{ key: "quoteExpires", label: t("报价有效至"), value: date(row, row.quoteExpiresAt) }] : []),
            ...(orderId ? [{ key: "order", label: t("关联订单"), value:
              <Button onClick={() => { if (mayReadOrder()) navigation.openOrder(orderId); }}>{orderId}</Button> }] : [])
          ]} />
          <Table rowKey="lineId" dataSource={demand.lines} pagination={false} scroll={{ x: "max-content" }} columns={[
            { title: t("需求行"), dataIndex: "lineId" }, { title: t("商品"), render: (_, line) => product(line.itemGroupId) },
            { title: t("数量"), dataIndex: "quantity" }, { title: t("附件所属行"), render: (_, line) => line.parentLineId ?? "—" },
            { title: t("租赁选项"), render: (_, line) => line.pricingGroupId ?? "—" },
            { title: t("计价单位"), render: (_, line) => line.pricingUnit ? t(RENTAL_PRICING_UNIT_LABELS[line.pricingUnit]) : t("自动") },
            { title: t("使用量"), render: (_, line) => line.usageQuantity ?? "—" },
            { title: t("必要规格"), render: (_, line) => Object.entries(line.requirements ?? {}).map(pair => pair.join(" · ")).join("、") || "—" },
            { title: t("可接受替代"), render: (_, line) => line.alternativeItemGroupIds?.map(product).join("、") || t("仅原型号") }
          ]} />
          {demand.services?.map((service, index) => <p key={index}>{t("增值服务")} · {service.serviceId} × {service.quantity}
            {service.serviceLocationId && " · " + place(service.serviceLocationId)}
            {service.scheduledStartAt && service.scheduledEndAt && " · " + date(row, service.scheduledStartAt) + " — " + date(row, service.scheduledEndAt)}
          </p>)}
        </ListSection>
        {quoteId && quoteId === expandedQuote && <OriginalQuote row={row} scope={scope} allowed={mayReadOrder}
          date={value => date(row, value)} product={product} place={place} />}
        <ListSection title={t("最近匹配")}>
          {last ? <><p>{date(row, last.observedAt)} · {t(matches[last.status])} · {last.reasons.map(reason => t(reason)).join("、")}</p>
            {last.shortages.map((shortage, index) => <p key={index}>{product(shortage.itemGroupId)} · {t("缺件数量")} {shortage.missingQuantity ?? t("待核实")} · {t(shortage.reason)}</p>)}
          </> : <p>{t("尚无观察记录")}</p>}
        </ListSection>
        <ListSection title={t("通知履历")}><WaitlistNotices rows={row.opportunities} at={value => date(row, value)} /></ListSection>
        <ListSection title={t("修订履历")}><Table rowKey="revision" dataSource={row.history} pagination={false} scroll={{ x: "max-content" }} columns={[
          { title: t("修订"), dataIndex: "revision" }, { title: t("来源"), render: (_, entry) => t(sources[entry.source]) },
          { title: t("动作"), render: (_, entry) => t(actions[entry.action] ?? entry.action) },
          { title: t("时间"), render: (_, entry) => date(row, entry.occurredAt) }
        ]} /></ListSection>
        {(historyPage > 1 || row.moreOpportunities || row.moreHistory) && <div>
          <Button disabled={historyPage === 1} onClick={() => setHistoryPage(historyPage - 1)}>{t("上一页")}</Button>
          <span aria-live="polite"> {t("履历页")} {historyPage} </span>
          <Button disabled={historyPage >= 100000 || !(row.moreOpportunities || row.moreHistory)} onClick={() => setHistoryPage(historyPage + 1)}>{t("下一页")}</Button>
        </div>}
      </RecordDetailStack>}
    </QueryState>
  </CorePage>;
  const data = list.isSuccess && !list.isPlaceholderData && list.fetchStatus === "idle" ? list.data : undefined;
  const open = (row: WaitlistIntent) => { if (data?.rows.includes(row)) go(row.intentId); };
  const queue = <CoreList<WaitlistIntent> rowKey="intentId" queryKey={listKey} query={{ ...list, data }}
    pagination={{ offset: (page - 1) * limit, limit, onChange: (offset, size) => change({ page: String(Math.floor(offset / size) + 1), size: String(Math.min(size, 50)) }) }}
    controls={<>
      <ListFilterItem><Select aria-label={t("候补状态")} allowClear placeholder={t("候补状态")} value={statusFilter}
        options={WAITLIST_STATUSES.map(value => ({ value, label: t(status[value]) }))} onChange={status => change({ status })} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("匹配状态")} allowClear placeholder={t("匹配状态")} value={reason}
        options={Object.entries(matches).map(([value, label]) => ({ value, label: t(label) }))} onChange={reason => change({ reason })} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("地点")} allowClear showSearch placeholder={t("全部地点")} value={filters.locationId}
        options={places} onChange={locationId => change({ locationId })} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("商品")} allowClear showSearch placeholder={t("全部商品")} value={filters.itemGroupId}
        options={items} onChange={itemGroupId => change({ itemGroupId })} /></ListFilterItem>
      <ListFilterItem width="dateRange" label={t("租期")} active={!!dates}><DatePicker.RangePicker showTime
        value={dates ? [dayjs(dates.from), dayjs(dates.before)] : null} onChange={range => change({ from: range?.[0]?.toISOString(), before: range?.[1]?.toISOString() })} /></ListFilterItem>
      <Button onClick={() => setParams(customerId ? { customerId } : {}, { replace: true })}>{t("清除筛选")}</Button>
    </>}
    compactRow={compact ? row => <RecordFacts items={[
      { key: "goods", label: t("商品"), value: goods(row) }, { key: "status", label: t("候补状态"), value: <Badge value={row.status} /> },
      { key: "place", label: t("取还地点"), value: where(row) }, { key: "expires", label: t("候补截止"), value: date(row, row.expiresAt) },
      { key: "details", label: t("候补编号"), value: <Button onClick={() => open(row)}>{row.intentId}</Button> }
    ]} /> : undefined}
    columns={[
      { title: t("候补清单"), render: (_, row) => <DataTableText primary={goods(row)} secondary={row.intentId} /> },
      { title: t("取还地点"), render: (_, row) => where(row) },
      { title: t("租期"), render: (_, row) => <DataTableText primary={date(row, row.fields.demand.startAt)} secondary={date(row, row.fields.demand.endAt) + " · " + row.fields.demand.timeZone} /> },
      { title: t("候补状态"), render: (_, row) => <Badge value={row.status} /> },
      { title: t("入队时间"), render: (_, row) => date(row, row.queuedAt) }, { title: t("候补截止"), render: (_, row) => date(row, row.expiresAt) },
      { title: t("最近匹配"), render: (_, row) => row.lastObservation ? t(matches[row.lastObservation.status]) : t("尚无观察记录") },
      { title: t("操作"), render: (_, row) => <Button onClick={() => open(row)}>{t("查看详情")}</Button> }
    ]} />;
  if (customerId) return <CorePage title={t("候补清单")} summary={t("客户编号") + " · " + customerId} actions={[
    { id: "all", kind: "open", label: { default: t("查看全部候补") }, slot: "navigation", open: () => setParams({}) }
  ]}>
    {data && delegated}
    {queue}
  </CorePage>;
  return <CorePage title={t("缺货候补")}>
    {tab === "list" && delegated}
    <Tabs activeKey={tab} onChange={setTab} items={[
      { key: "list", label: t("候补清单"), children: queue },
      ...(canNotify ? [{ key: "notify", label: t("到货通知"), children: tab === "notify" && <WaitlistBatchPanel client={client} scope={scope}
        places={locations.filter(row => row.status === "enabled").map(row => ({ value: row.id, label: row.name }))} open={go} /> }] : []),
      ...(canAnalyze ? [{ key: "statistics", label: t("转化统计"), children: tab === "statistics" &&
        <WaitlistStatisticsPanel client={client} scope={scope} places={places} items={items} open={go} /> }] : [])
    ]} />
  </CorePage>;
}
