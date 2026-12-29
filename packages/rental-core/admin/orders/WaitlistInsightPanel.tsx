/** 只有候补分析和经营收益均获授权才按需读取。分组、成交与缺件各用原身份，不在页面分摊或累计整单金额。 */
import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button, DataTableStatus, DataTableText, ListSection, RecordDetailStack, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { WaitlistPeriod } from "@rental-os/rental-core";
import { AssetPeriodLink } from "../catalog/AssetPeriodLink";
import { RentAssetLink } from "./RentAssetShares";
import { accountingGap } from "../catalog/asset-accounting-messages";
import { RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { planLabels, type WaitlistClient } from "./WaitlistOrderSource";
import { WaitlistFulfillment } from "./WaitlistFulfillment";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { RENTAL_ORDER_PAGES } from "./pages";
import { OrderMoney } from "./OrderDetailSummary";
import { knownMoney } from "./orderDetailPresentation";

type Insight = Awaited<ReturnType<WaitlistClient["insight"]>>;
type Trade = Insight["trades"][number];
type Options = { value: string; label: string }[];
const sources = { instant: "当次找货", intent: "留存候补" };
export const waitlistStatuses = { active: "等待中", paused: "已暂停", expired: "已过期", cancelled: "已取消", converted: "已转单" };

export function samePeriod(a: WaitlistPeriod, b: WaitlistPeriod) {
  return Date.parse(a.from) === Date.parse(b.from) && Date.parse(a.before) === Date.parse(b.before)
    && Date.parse(a.asOf) === Date.parse(b.asOf) && a.locationId === b.locationId && a.itemGroupId === b.itemGroupId;
}

export function WaitlistInsightPanel({ client, period, scope, items, places, open, tradeIntent, setOpen, openIntent }: {
  client: WaitlistClient; period: WaitlistPeriod; scope: string; items: Options; places: Options;
  open: boolean; tradeIntent: string | null; setOpen(value: boolean, tradeIntent?: string): void; openIntent(id: string): void;
}) {
  const { getSession, runtime, navigation } = useRentalOrderContext();
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { compact, toggle } = useCompactList();
  const tradeTitle = useRef<HTMLSpanElement>(null);
  const canRead = () => {
    const session = getSession();
    return session.authenticated && session.sessionVerified && rentalOrderSessionIdentity(session, runtime.currentSessionEpoch()) === scope
      && session.hasPermission("rental-os:member:view") && session.hasPermission("rental-os:order:view")
      && session.hasPermission("rental-core:waitlist:view") && session.hasPermission("rental-core:waitlist:analyze")
      && session.hasPermission("rental-core:asset:profit:view")
      && host.canAccess("rental", RENTAL_ORDER_PAGES.waitlist.permissions)
      && host.canAccess("rental", RENTAL_CATALOG_PAGES.period.permissions);
  };
  const check = () => { if (!canRead()) throw new DOMException(t("经营范围已变化"), "AbortError"); };
  const query = useQuery({ queryKey: ["rental-core", "waitlist", scope, "insight", period], enabled: open && canRead(),
    retry: false, gcTime: 0, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      check();
      const data = await client.insight(period);
      check();
      if (signal.aborted || !samePeriod(period, data.period) || !data.timeZone) throw new Error(t("候补范围已变化"));
      new Intl.DateTimeFormat(locale, { timeZone: data.timeZone });
      return data;
    } });
  if (!canRead()) return null;
  if (!open) return <div><Button onClick={() => setOpen(true)}>{t("联合核对")}</Button></div>;
  const data = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  // 只收窄同一份受权快照的报价表。缺件池和期间小计不参与整单成交的关联或计数。
  const selected = tradeIntent === null ? undefined : data?.demands.find(row => row.intentId === tradeIntent);
  const trades = tradeIntent === null ? data?.trades : data?.trades.filter(row => selected && row.source === "intent" && row.intentId === selected.intentId);
  const ordered = selected && trades?.find(row => row.orderId);
  const showTrades = (id?: string) => {
    if (!canRead()) return;
    setOpen(true, id);
    tradeTitle.current?.focus();
  };
  const missing = t("未提供");
  // 旧版联合核对没有逐池观察时点和已核小计。缺项保留未知，零笔、零元按原值显示。
  const at = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString(locale, { timeZone: data?.timeZone }) : missing;
  const count = (value: number | null | undefined) => value != null && Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString(locale) : missing;
  const tax = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 6 });
  const amount = (value: number | null | undefined, currency: string) => knownMoney(value) ? <OrderMoney value={value} currency={currency} /> : missing;
  const intent = (id: string) => <Button type="link" onClick={() => {
    if (canRead()) openIntent(id);
  }}>{id}</Button>;
  const orderLink = ({ orderId }: Trade) => orderId ? <Button type="link" onClick={() => {
    if (canRead() && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions)) navigation.openOrder(orderId);
  }}>{orderId}</Button> : missing;
  const gaps = (trade: Trade) => trade.gaps.map(reason => t(accountingGap(reason))).join(" · ") || "—";
  const cancelled = (trade: Trade) => trade.cancelled ? <DataTableStatus tone="warning" variant="soft">{t("已撤单")}</DataTableStatus> : "—";
  const assets = (trade: Trade) => {
    const { orderId, assetCash, currency } = trade;
    if (!orderId || !canRead()) return null;
    // 本单现金没有服务月维度。旧版缺字段或出现同一对象多行时，不能按租金份额推算，也不能重复列款。
    const cash = Array.isArray(assetCash) && assetCash.length && assetCash.every(row => row?.assetId)
      && new Set(assetCash.map(row => row.assetId)).size === assetCash.length ? assetCash : undefined;
    const cashAmount = (value: number) => knownMoney(value) ? <OrderMoney value={value} currency={currency} /> : t("待核实");
    const periodLink = (row: Trade["assets"][number]) => <AssetPeriodLink subject={row} month={row.month} metric="rent" check={check} origin={{ orderId }} />;
    return <RecordDetailStack>
      <p className="muted">{t("每个资产或批次在本单只列一次现金，跨月租金按服务月分列。")}</p>
      <ListSection title={t("按资产或批次核对现金") + " · " + currency}>
        {cash ? <Table rowKey="assetId" dataSource={cash} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "asset", label: t("资产或批次"), value: <RentAssetLink asset={row} />, wide: true },
            { key: "collected", label: t("实收含本单核销"), value: cashAmount(row.collected) },
            { key: "refunded", label: t("客户实退"), value: cashAmount(row.refunded) },
            { key: "voided", label: t("企业核销冲销"), value: cashAmount(row.voided) },
            { key: "net", label: t("净实收归属"), value: cashAmount(row.net) }
          ]} /> : undefined} columns={[
            { title: t("资产或批次"), render: (_, row) => <RentAssetLink asset={row} /> },
            { title: t("实收含本单核销"), render: (_, row) => cashAmount(row.collected) },
            { title: t("客户实退"), render: (_, row) => cashAmount(row.refunded) },
            { title: t("企业核销冲销"), render: (_, row) => cashAmount(row.voided) },
            { title: t("净实收归属"), render: (_, row) => cashAmount(row.net) }
          ]} /> : <p>{t("逐件现金归属待核实")}</p>}
      </ListSection>
      <ListSection title={t("按服务月核对租金") + " · " + currency}>
        {trade.assets?.length ? <Table rowKey={row => JSON.stringify([row.assetId, row.month])}
          dataSource={trade.assets} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "asset", label: t("资产或批次"), value: <RentAssetLink asset={row} />, wide: true },
            { key: "month", label: t("服务月份"), value: row.month }, { key: "rent", label: t("已归属租金"), value: amount(row.rent, currency) },
            { key: "open", label: t("操作"), value: periodLink(row) }
          ]} /> : undefined} columns={[
            { title: t("资产或批次"), render: (_, row) => <RentAssetLink asset={row} /> }, { title: t("服务月份"), dataIndex: "month" },
            { title: t("已归属租金"), render: (_, row) => amount(row.rent, currency) }, { title: t("操作"), render: (_, row) => periodLink(row) }
          ]} /> : <p>{t("服务月租金归属待核实")}</p>}
      </ListSection>
    </RecordDetailStack>;
  };
  return <ListSection title={t("联合核对")} extra={<Button onClick={() => setOpen(false)}>{t("收起")}</Button>}>
    <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {data && <RecordDetailStack>
        <RecordFacts items={[
          { key: "range", label: t("登记区间"), value: at(period.from) + " — " + at(period.before) },
          { key: "asOf", label: t("截至时点"), value: at(period.asOf) }, { key: "zone", label: t("时区"), value: data.timeZone },
          { key: "location", label: t("地点"), value: places.find(row => row.value === period.locationId)?.label ?? period.locationId ?? t("全部地点") },
          { key: "group", label: t("商品"), value: items.find(row => row.value === period.itemGroupId)?.label ?? period.itemGroupId ?? t("全部商品") }
        ]} />
        <ListSection title={t("按来源、币种与税率核对")}>
          <p>{t("未撤单成交额按原订单计。净现金仅汇总已核实归属的订单，含撤单后的实退。")}</p>
          <Table rowKey={row => JSON.stringify([row.source, row.currency, row.taxRate])} dataSource={data.groups} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} columns={[
            { title: t("来源"), render: (_, row) => t(sources[row.source]) }, { title: t("币种"), dataIndex: "currency" },
            { title: t("税率"), render: (_, row) => tax.format(row.taxRate) },
            { title: t("报价数"), dataIndex: "quotes" }, { title: t("应付报价"), render: (_, row) => amount(row.quoted, row.currency) },
            { title: t("成交订单"), dataIndex: "orders" }, { title: t("原成交金额"), render: (_, row) => amount(row.ordered, row.currency) },
            { title: t("成交后撤单"), dataIndex: "cancelled" }, { title: t("撤单金额"), render: (_, row) => amount(row.cancelledAmount, row.currency) },
            { title: t("未撤单订单数"), render: (_, row) => count(row.retainedOrders) },
            { title: t("未撤单原成交额"), render: (_, row) => amount(row.retainedAmount, row.currency) },
            { title: t("已核净现金订单数"), render: (_, row) => count(row.cashOrders) },
            { title: t("已核归属净现金小计"), render: (_, row) => amount(row.attributedCash, row.currency) }
          ]} />
        </ListSection>
        <ListSection title={t("整单需求与缺件恢复")}>
          <p>{t("展开查看各缺件池的历史记录。恢复时间是最近一次缺件后首次观察到原清单可满足的时点，实际库存以重新查货为准。")}</p>
          <Table rowKey="intentId" dataSource={data.demands} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} columns={[
            { title: t("候补编号"), render: (_, row) => intent(row.intentId) },
            { title: t("成交关联"), render: (_, row) => <Button type="link" onClick={() => showTrades(row.intentId)}>
              {t("核对本条报价与订单")}</Button> },
            { title: t("候补状态"), render: (_, row) => t(waitlistStatuses[row.status]) }, { title: t("修订"), dataIndex: "revision" },
            { title: t("整单行数"), dataIndex: "lines" }, { title: t("历史缺件池数"), render: (_, row) => row.shortages.length },
            { title: t("登记时间"), render: (_, row) => at(row.requestedAt) }, { title: t("首次观察缺件"), render: (_, row) => at(row.missingAt) },
            { title: t("预计恢复"), render: (_, row) => at(row.expectedAt) }, { title: t("首次观察到恢复"), render: (_, row) => at(row.recoveredAt) },
            { title: t("最近核对"), render: (_, row) => at(row.lastCheckedAt) }
          ]} expandable={{ rowExpandable: row => row.shortages.length > 0, expandedRowRender: row =>
            <Table rowKey={line => JSON.stringify([line.lineId, line.itemGroupId, line.reason])} dataSource={row.shortages} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
              { title: t("需求行"), dataIndex: "lineId" }, { title: t("商品"), render: (_, line) => <DataTableText
                primary={items.find(item => item.value === line.itemGroupId)?.label ?? line.itemGroupId} secondary={line.itemGroupId} /> },
              { title: t("首次观察缺件"), render: (_, line) => at(line.firstMissingAt) },
              { title: t("首次缺量"), render: (_, line) => count(line.missingQuantity) },
              { title: t("最近观察缺件"), render: (_, line) => at(line.lastMissingAt) },
              { title: t("最近缺量"), render: (_, line) => count(line.lastMissingQuantity) },
              { title: t("原清单恢复观察时间"), render: (_, line) => at(line.recoveredAt) },
              { title: t("原因"), render: (_, line) => t(line.reason) }
            ]} /> }} />
        </ListSection>
        <ListSection title={<span ref={tradeTitle} tabIndex={-1}>{t("原报价、订单与经营归属")}</span>}
          titlePlacement="above" extra={<>{toggle}{tradeIntent !== null && <Button onClick={() => showTrades()}>{t("显示全部报价")}</Button>}</>}>
          {selected && <div>{t("候补编号")} · {intent(selected.intentId)} · {t("历史缺件池数")} {selected.shortages.length}</div>}
          {selected?.shortages.map(line => <div key={JSON.stringify([line.lineId, line.itemGroupId, line.reason])}>
            {items.find(item => item.value === line.itemGroupId)?.label ?? line.itemGroupId} · {t("首次缺量")} {count(line.missingQuantity)}
            {" · "}{t("最近缺量")} {count(line.lastMissingQuantity)} · {t("原清单恢复观察时间")} {at(line.recoveredAt)}
          </div>)}
          <Table<Trade> key={JSON.stringify([tradeIntent, period])} rowKey="quoteId" dataSource={trades} pagination={{ pageSize: 10 }}
            locale={{ emptyText: tradeIntent === null ? t("暂无数据") : t("当前核对范围内没有这条候补的报价记录。") }}
            compactRow={compact ? row => <RecordDetailStack>
              <RecordFacts items={[
                { key: "quote", label: t("报价单"), value: row.quoteId, wide: true },
                { key: "source", label: t("来源"), value: row.intentId ? intent(row.intentId) : t(sources[row.source]), wide: true },
                { key: "kind", label: t("采用方案"), value: t(planLabels[row.kind]) }, { key: "currency", label: t("币种"), value: row.currency },
                { key: "tax", label: t("税率"), value: tax.format(row.taxRate) }, { key: "quoted", label: t("应付报价"), value: amount(row.quoted, row.currency) },
                { key: "order", label: t("原订单"), value: orderLink(row), wide: true },
                { key: "ordered", label: t("原成交金额"), value: amount(row.ordered, row.currency) },
                { key: "cancelled", label: t("成交后撤单"), value: cancelled(row) },
                { key: "net", label: t("原单归属净现金"), value: amount(row.attributedCash, row.currency) },
                { key: "issues", label: t("待核缺口"), value: gaps(row) }
              ]} />
              {assets(row)}
            </RecordDetailStack> : undefined}
            scroll={{ x: "max-content" }} columns={[
            { title: t("来源"), render: (_, row) => row.intentId ? intent(row.intentId) : t(sources[row.source]) },
            { title: t("采用方案"), render: (_, row) => t(planLabels[row.kind]) }, { title: t("报价单"), dataIndex: "quoteId" },
            { title: t("币种"), dataIndex: "currency" }, { title: t("税率"), render: (_, row) => tax.format(row.taxRate) },
            { title: t("应付报价"), render: (_, row) => amount(row.quoted, row.currency) },
            { title: t("原订单"), render: (_, row) => orderLink(row) },
            { title: t("原成交金额"), render: (_, row) => amount(row.ordered, row.currency) },
            { title: t("成交后撤单"), render: (_, row) => cancelled(row) },
            { title: t("原单归属净现金"), render: (_, row) => amount(row.attributedCash, row.currency) },
            { title: t("待核缺口"), render: (_, row) => gaps(row) }
          ]} expandable={compact ? undefined : { rowExpandable: row => !!row.orderId, expandedRowRender: assets }} />
          {selected && ordered?.orderId && <WaitlistFulfillment client={client} intentId={selected.intentId} orderId={ordered.orderId}
            scope={scope} quoteId={ordered.quoteId} allowed={canRead} product={id => items.find(item => item.value === id)?.label ?? id}
            place={id => places.find(item => item.value === id)?.label ?? id} />}
        </ListSection>
      </RecordDetailStack>}
    </QueryState>
  </ListSection>;
}
