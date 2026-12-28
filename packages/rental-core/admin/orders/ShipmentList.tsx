/** Shipments are grouped by the original order. A direction is identified by the
 * recorded milestone, never by the current order status or a predicted date. */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Package, PackageOpen } from "lucide-react";
import dayjs, { type Dayjs } from "dayjs";
import { CorePage } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { InsightMetrics, ListOverview, OverviewFilter } from "@rental-os/platform-admin/insight-metrics";
import { Alert, Button, CardFacts, DataTableLabel, DataTableStatus, DataTableText, DatePicker, Drawer,
  ListFilterItem, ListSection, PageEnter, QueryState, RecordFacts, SearchField, Segmented, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { RentalCoreOrderStatus, RentalOrder, RentalOrderListQuery, RentalOrderPage } from "@rental-os/rental-core";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { orderStatusLabels } from "./rentalOrderColumns";
import styles from "./RentalOrdersPage.module.css";

type Milestone = NonNullable<RentalOrderPage["shipments"]>[number];
type Shipment = { order: RentalOrder; event: Milestone; returning: boolean };
const isReturn = (event: Milestone) => event.type === "customer_handoff" || event.type === "warehouse_received";
const shipmentKey = (row: Shipment) => JSON.stringify([row.order.id, row.returning, row.event.trackingNumber]);

function visibleShipments(page?: RentalOrderPage) {
  const orders = new Map(page?.items.map(order => [order.id, order]));
  const current = new Map<string, Shipment>();
  for (const event of page?.shipments ?? []) {
    const order = orders.get(event.orderId);
    if (!order || order.fulfillmentMode !== "carrier_shipping") continue;
    const row = { order, event, returning: isReturn(event) };
    const key = shipmentKey(row);
    // The server projects the latest event first, including deterministic tie breaks.
    if (!current.has(key)) current.set(key, row);
  }
  return [...current.values()];
}

export function ShipmentList({ view }: { view: ReactNode }) {
  const { api, navigation, session, runtime, getSession } = useRentalOrderContext();
  const { t, locale } = useLocale();
  const en = locale === "en-US";
  const { narrow } = useCompactList();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const [input, setInput] = useState("");
  const [query, setQuery] = useState<RentalOrderListQuery>({ shipment: "all", page: 1, pageSize: 10 });
  const [selection, setSelection] = useState<{ scope: string; key: string }>();
  const orders = useQuery({ queryKey: ["rental-core", "orders", "shipments", scope, query],
    queryFn: ({ signal }) => api.orderPage(query, { signal }) });
  const result = orders.isError || orders.isPlaceholderData ? undefined : orders.data;
  // 旧宿主会忽略新参数，不能把未筛选的整页当成该时段的结果。
  const unsupported = result && (!result.shipments || (query.shipmentUpdatedFrom &&
    (result.shipmentWindow?.from !== query.shipmentUpdatedFrom || result.shipmentWindow?.before !== query.shipmentUpdatedBefore))
    || (query.shipmentStatus && query.shipmentStatus !== result.shipmentStatus));
  const page = unsupported ? undefined : result;
  const rows = useMemo(() => visibleShipments(page), [page]);
  const selected = selection?.scope === scope ? rows.find(row => shipmentKey(row) === selection.key) : undefined;
  const openDetails = (row: Shipment) => setSelection({ scope, key: shipmentKey(row) });
  useEffect(() => {
    if (selection && !selected) setSelection(undefined);
  }, [selection, selected]);
  // 方向筛选下的列表只含半程事件。按原订单重读全程，用同向同号事件标识当前运单。
  const orderId = selected?.order.id;
  const events = useQuery({ queryKey: ["rental-core", "carrier-shipment", orderId, scope], enabled: Boolean(orderId),
    queryFn: ({ signal }) => api.carrierShipmentEvents(orderId!, { signal }), staleTime: 0 });
  const timeline = events.isSuccess && !events.isPlaceholderData && events.fetchStatus === "idle" ? events.data.filter(event =>
    event.tenantId === session.tenant?.tenantId && event.workspaceId === session.currentWorkspaceId && event.orderId === orderId) : undefined;
  const latest = selected && timeline?.filter(event => event.trackingNumber === selected.event.trackingNumber
    && isReturn(event) === selected.returning).at(-1);
  const signed = timeline?.find(event => event.type === "customer_signed");
  const handedOff = timeline?.find(event => event.type === "customer_handoff");
  const received = timeline?.find(event => event.type === "warehouse_received");
  const dispatched = timeline?.find(event => event.type === "outbound_dispatched");
  useEffect(() => {
    if (page && page.page > 1 && !page.items.length) setQuery(old => ({ ...old, page: 1 }));
  }, [page]);
  const labels = {
    outbound_dispatched: en ? "Awaiting signature" : "待客户签收", customer_signed: en ? "Signed" : "客户已签收",
    customer_handoff: en ? "Returning" : "退件在途", warehouse_received: en ? "Received" : "仓库已验收"
  };
  const billingLabel = en ? "Rental billing" : "计租状态";
  const needsReview = en ? "Needs review" : "待核对";
  const billing = (event: Milestone) => event.billingStage ? {
    awaiting_signature: en ? "Not started" : "未起租", started: en ? "Running" : "计租中", stopped: en ? "Stopped" : "已止租"
  }[event.billingStage] : needsReview;
  // 仅依据本次整单回读确认计租，旧宿主的事件时间仍可作为履约进展查看。
  const stage = latest?.billingStage;
  const start = stage === "awaiting_signature" ? t("等待客户签收凭证")
    : signed && (stage === "started" || stage === "stopped") ? dayjs(signed.occurredAt).format("YYYY-MM-DD HH:mm") : needsReview;
  const end = stage === "started" || stage === "awaiting_signature" ? t("等待客户交寄凭证")
    : handedOff && stage === "stopped" ? dayjs(handedOff.occurredAt).format("YYYY-MM-DD HH:mm") : needsReview;
  const dateLabel = en ? "Updated" : "更新日期";
  const updatedAt = en ? "Updated at" : "更新时间";
  const period: [Dayjs, Dayjs] | null = query.shipmentUpdatedFrom && query.shipmentUpdatedBefore
    ? [dayjs(query.shipmentUpdatedFrom), dayjs(query.shipmentUpdatedBefore).subtract(1, "day")] : null;
  const filtered = Boolean(query.keyword || query.shipment !== "all" || query.status || period || query.shipmentStatus);
  const clearFilters = () => {
    setInput("");
    setQuery(old => ({ shipment: "all", pageSize: old.pageSize, page: 1 }));
  };
  const search = (value: string) => setQuery(old => ({ ...old, keyword: value.trim() || undefined, page: 1 }));
  const stateBadge = (type: Milestone["type"]) => <DataTableStatus variant="soft" tone={type === "customer_handoff" ? "active"
    : type === "outbound_dispatched" ? "info" : "success"}>{labels[type]}</DataTableStatus>;
  const title = en ? "Shipments" : "寄送运单";
  const searchField = <SearchField label={title} placeholder={en ? "Tracking no., order or customer" : "搜索运单号、订单号或客户"}
    style={narrow ? { width: "100%" } : undefined}
    value={input} onValueChange={value => { setInput(value); if (!value) search(""); }} onSearch={search} />;
  const direction = <Segmented block={narrow} aria-label={en ? "Direction" : "寄送方向"} value={query.shipment} options={[
    { label: t("全部"), value: "all" }, { label: en ? "Outbound" : "寄出", value: "outbound" },
    { label: en ? "Return" : "退回", value: "return" }
  ]} onChange={next => {
    if (next === "all" || next === "outbound" || next === "return") setQuery(old => ({ ...old, shipment: next, shipmentStatus: undefined, page: 1 }));
  }} />;
  const status = <Select allowClear placeholder={t("全部状态")} aria-label={t("订单状态")} value={query.status}
    options={Object.entries(orderStatusLabels).map(([value, label]) => ({ value, label: t(label) }))}
    onChange={value => setQuery(old => ({ ...old, page: 1, status: value as RentalCoreOrderStatus | undefined }))} />;
  const dates = <DatePicker.RangePicker value={period} placeholder={[dateLabel, dateLabel]}
    presets={[
      { label: t("今天"), value: (): [Dayjs, Dayjs] => [dayjs(), dayjs()] },
      { label: t("近 7 天"), value: (): [Dayjs, Dayjs] => [dayjs().subtract(6, "day"), dayjs()] }
    ]}
    onChange={value => setQuery(old => ({ ...old, page: 1,
      shipmentUpdatedFrom: value?.[0]?.startOf("day").toISOString(),
      shipmentUpdatedBefore: value?.[1]?.add(1, "day").startOf("day").toISOString()
    }))} />;
  const reset = (filtered || input) && <Button type="text" onClick={clearFilters}>{t("清除筛选")}</Button>;
  const metrics = <InsightMetrics items={[
    { label: en ? "Matching orders" : "符合条件的订单", value: page?.total },
    { label: en ? "Outbound on this page" : "本页寄出", value: page && rows.filter(row => !row.returning).length },
    { label: en ? "Returns on this page" : "本页退回", value: page && rows.filter(row => row.returning).length }
  ]} />;
  const toggleStatus = (type: Milestone["type"]) => setQuery(old => ({ ...old, page: 1,
    shipmentStatus: old.shipmentStatus === type ? undefined : type }));
  return <PageEnter className={styles.page}><CorePage title={title} view={<ListOverview view={view} summary={metrics}>
    {(Object.keys(labels) as Milestone["type"][]).map(type => {
      const side = type === "customer_handoff" || type === "warehouse_received" ? "return" : "outbound";
      if (query.shipment !== "all" && query.shipment !== side) return null;
      return <OverviewFilter key={type} selected={query.shipmentStatus === type} onClick={() => toggleStatus(type)}
        count={page?.summary?.shipmentCounts?.[type]}>{stateBadge(type)}</OverviewFilter>;
    })}
  </ListOverview>}>
    {query.shipmentStatus && <div className={styles.feedback}><Button type="text" size="small"
      onClick={() => query.shipmentStatus && toggleStatus(query.shipmentStatus)}>
      {en ? "Clear milestone" : "清除履约状态"}{stateBadge(query.shipmentStatus)}
    </Button></div>}
    <ListSection controls={!narrow && <>
      {searchField}{direction}
      <ListFilterItem label={t("订单状态")} active={!!query.status}>{status}</ListFilterItem>
      <ListFilterItem label={dateLabel} active={!!period} width="dateRange">{dates}</ListFilterItem>
      {reset}
    </>}>
      {narrow && <>{searchField}{direction}</>}
      {unsupported && <Alert type="warning" title={result?.shipments ? en ? "Shipment filters unavailable" : "当前服务暂不支持所选运单筛选条件"
        : en ? "Shipment data unavailable" : "当前服务未提供寄送记录"} />}
      <QueryState loading={orders.isPending} error={orders.error} onRetry={orders.refetch} hasData={Boolean(page)}>
          <Table<Shipment> caption={title} sorting={false} dataSource={rows} rowSelection={{}} initiallyHidden={["order"]}
            toolbarNote={narrow && <span className={styles.shipmentFilters} data-expanded={filtered || input ? "true" : undefined}>
              {status}{dates}{reset}
            </span>}
            locale={{ emptyText: unsupported ? "—" : filtered
              ? en ? "No matching shipments" : "没有符合筛选条件的运单"
              : en ? "No shipments recorded in this workspace" : "当前空间暂无寄送记录" }}
            cardView={{
              kind: "catalog", preferCardsOnPhone: true, title: row => row.event.trackingNumber,
              subtitle: row => row.event.carrierName + " · " + (row.returning ? en ? "Return" : "退回" : en ? "Outbound" : "寄出"),
              status: row => stateBadge(row.event.type),
              body: row => <CardFacts items={[
                { label: en ? "Rental items" : "租赁商品", value: row.order.lines.map(line => line.itemGroupName).join("、") || "—" },
                { label: en ? "Customer" : "客户", value: row.order.membershipSnapshot?.personalCustomerName ?? row.order.customerName },
                { label: billingLabel, value: billing(row.event) },
                { label: t("订单号"), value: row.order.orderNo },
                { label: t("订单状态"), value: t(orderStatusLabels[row.order.status] ?? row.order.status) },
                { label: updatedAt, value: dayjs(row.event.occurredAt).format("YYYY-MM-DD HH:mm") }
              ]} />,
              actions: (row, afterClose) => <Button onClick={() => afterClose(() => openDetails(row))}>{t("详情")}</Button>
            }}
            rowKey={shipmentKey}
            onRefresh={() => orders.refetch()} refreshing={orders.isFetching}
            pagination={{ current: query.page, pageSize: query.pageSize, total: page?.total, showSizeChanger: true,
              showTotal: count => en ? count + " orders" : "共 " + count + " 笔订单",
              onChange: (next, size) => setQuery(old => ({ ...old, page: size === old.pageSize ? next : 1, pageSize: size })) }}
            columns={[
              { title: en ? "Tracking / order" : "运单号 / 租赁订单", key: "tracking", minWidth: 166,
                render: (_, { order, event }) => <DataTableText primary={event.trackingNumber} secondary={order.orderNo} /> },
              { title: en ? "Direction" : "寄送方向", key: "direction", width: 104,
                render: (_, { returning }) => <DataTableLabel icon={returning ? PackageOpen : Package} tone={returning ? "amber" : "blue"}>
                  {returning ? en ? "Return" : "退回" : en ? "Outbound" : "寄出"}</DataTableLabel> },
              { title: en ? "Carrier" : "承运商", key: "carrier", minWidth: 110, render: (_, { event }) => event.carrierName },
              { title: en ? "Items / customer" : "租赁商品 / 客户", key: "customer", minWidth: 160,
                render: (_, { order }) => <DataTableText primary={order.lines.map(line => line.itemGroupName).join("、") || "—"}
                  secondary={order.membershipSnapshot?.personalCustomerName ?? order.customerName} /> },
              { title: en ? "Milestone" : "履约状态", key: "state", minWidth: 118,
                render: (_, { event }) => stateBadge(event.type) },
              { title: billingLabel, key: "billing", minWidth: 98, render: (_, { event }) => billing(event) },
              { title: t("订单状态"), key: "order", minWidth: 102, render: (_, { order }) => t(orderStatusLabels[order.status] ?? order.status) },
              { title: updatedAt, key: "time", minWidth: 134,
                render: (_, { event }) => dayjs(event.occurredAt).format("YYYY-MM-DD HH:mm") },
              { title: t("操作"), key: "actions", width: 80,
                render: (_, row) => <Button type="link" onClick={() => openDetails(row)}>{t("详情")}</Button> }
            ]} />
      </QueryState>
    </ListSection>
    <Drawer title={en ? "Shipment details" : "寄送运单详情"} size={500} open={Boolean(selected)} destroyOnHidden
      onClose={() => setSelection(undefined)} footer={<>
        <Button onClick={() => setSelection(undefined)}>{t("返回列表")}</Button>
        {selected && latest && <Button type="primary" onClick={() => {
          if (scope === rentalOrderSessionIdentity(getSession(), runtime.currentSessionEpoch())) navigation.openOrder(selected.order.id);
        }}>{en ? "View rental order" : "查看关联租赁订单"}</Button>}
      </>}>
      {selected && <QueryState loading={events.isPending || events.isFetching} error={events.error} hasData={Boolean(latest)}
        transitionKey={shipmentKey(selected)} onRetry={() => events.refetch({ throwOnError: true })}>
        {latest ? <RecordFacts layout="rows" items={[
          { key: "tracking", label: t("运单号"), value: latest.trackingNumber },
          { key: "state", label: en ? "Milestone" : "履约状态", value: stateBadge(latest.type) },
          { key: "at", label: en ? "Recorded event" : "发生时间", value: dayjs(latest.occurredAt).format("YYYY-MM-DD HH:mm") },
          { key: "carrier", label: t("承运商"), value: latest.carrierName },
          { key: "direction", label: en ? "Direction" : "寄送方向", value: selected.returning ? en ? "Return" : "退回" : en ? "Outbound" : "寄出" },
          { key: "order", label: t("租赁订单"), value: selected.order.orderNo },
          { key: "items", label: en ? "Rental items" : "租赁商品", value: selected.order.lines.map(line => line.itemGroupName).join("、") || "—" },
          { key: "customer", label: en ? "Customer" : "客户", value: selected.order.membershipSnapshot?.personalCustomerName ?? selected.order.customerName },
          { key: "billing", label: billingLabel, value: billing(latest) },
          { key: "start", label: t("计租开始"), value: start },
          { key: "end", label: t("计租停止"), value: end },
          { key: "inventory", label: t("库存状态"), value: received ? t("仓库已验收") : dispatched ? t("在途占用") : "—" }
        ]} /> : <Alert type="warning" showIcon title={en ? "This shipment is no longer in the order timeline. Refresh the list." : "原订单中已查不到这张运单，请返回刷新列表。"} />}
      </QueryState>}
    </Drawer>
  </CorePage></PageEnter>;
}
