/** 预览只说明扫描当时的范围。发送前由服务端按原批次再核，断线只查原操作。 */
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { useLocale } from "@rental-os/platform-admin/locale";
import { QueryState } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, Button, ConfirmAction, DatePicker, Input, ListFilterBar, ListFilterItem, ListSection, RecordDetailStack,
  RecordFacts, Select, Table } from "@rental-os/platform-admin/ui";
import dayjs from "dayjs";
import type { WaitlistClient } from "./WaitlistOrderSource";
import { rentalRecordRead } from "./page-context";
import { samePeriod, WaitlistInsightPanel } from "./WaitlistInsightPanel";
import type { WaitlistBatch, WaitlistOpportunity, WaitlistPeriod, WaitlistReceipt } from "@rental-os/rental-core";
import { useWaitlistOperation } from "./useWaitlistOperation";
import { waitlistReason } from "./waitlist-messages";

type Options = Array<{ value: string; label: string }>;
type Props = { scope: string; client: WaitlistClient; places: Options };

const stages = { pending: "待处理", queued: "已排队", accepted: "渠道已受理", delivered: "已送达", failed: "发送失败",
  unknown: "结果待核", skipped: "已跳过" };

export function WaitlistNotices({ rows, at, open }: {
  rows: Array<WaitlistOpportunity & { intentId?: string }>; at(value: string): string; open?(id: string): void;
}) {
  const { t } = useLocale();
  const time = (value?: string) => value ? at(value) : "—";
  return <Table rowKey="opportunityId" dataSource={rows} pagination={false} scroll={{ x: "max-content" }} columns={[
    { title: t("机会编号"), render: (_, row) => <>{open && row.intentId &&
      <Button type="link" onClick={() => open(row.intentId!)}>{row.intentId}</Button>}{row.opportunityId}</> },
    { title: t("修订"), dataIndex: "revision" },
    { title: t("状态"), render: (_, entry) => t(stages[entry.status]) },
    { title: t("观察时间"), render: (_, entry) => at(entry.observedAt) }, { title: t("有效期至"), render: (_, entry) => at(entry.expiresAt) },
    { title: t("受理时间"), render: (_, entry) => time(entry.acceptedAt) },
    { title: t("送达时间"), render: (_, entry) => time(entry.deliveredAt) },
    { title: t("打开时间"), render: (_, entry) => time(entry.openedAt) },
    { title: t("原因"), render: (_, entry) => entry.reason ? t(waitlistReason(entry.reason)) : "—" }
  ]} />;
}

export function WaitlistBatchPanel({ client, scope, places, open }: Props & { open(id: string): void }) {
  const { t, locale } = useLocale(), cache = useQueryClient();
  const [lookup, setLookup] = useState("");
  const [reading, setReading] = useState(false);
  const clock = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const [location, setLocation] = useState<string>();
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<WaitlistReceipt>();
  const state = useWaitlistOperation(scope, client, "notify");
  const { blocked, check } = state;
  // 预览会占用扫描间隔并生成一次性批次。仅响应主动点击，已用过的预览不能从查询缓存恢复。
  const scan = useMutation({ retry: false, gcTime: 0, networkMode: "always",
    mutationFn: async (locationId: string) => {
      check();
      if (!locationId || locationId !== location || !places.some(place => place.value === locationId)) throw new Error(t("请选择地点"));
      const preview = await client.preview(locationId);
      check();
      if (preview.locationId !== locationId || !preview.batchKey) throw new Error(t("候补范围已变化"));
      return preview;
    } });
  const busy = state.busy || reading || scan.isPending;
  const batch = scan.isSuccess && scan.data.locationId === location && !receipt && !error && !state.pending && !reading ? scan.data : undefined;
  const snapshot = useRef(batch); snapshot.current = batch;
  const lookupBatch = async () => {
    const key = lookup.trim();
    if (busy || !/^[A-Za-z0-9_-]{1,128}$/u.test(key)) throw new Error(t("请核对通知原操作号"));
    check();
    const expected = receipt?.operationId === key ? receipt.batchId : undefined;
    scan.reset(); setReading(true); setReceipt(undefined); setError("");
    try {
      const original = await client.original(key);
      check();
      if (original.state !== "committed" || original.operationId !== key || original.action !== "notify" || !original.batchId
        || (expected && original.batchId !== expected) || !original.notices?.length || original.notices.length !== original.opportunities
        || new Set(original.notices.map(entry => entry.opportunityId)).size !== original.opportunities)
        throw new Error(t("请核对通知原操作号"));
      setReceipt(original);
    } catch (failure) {
      check();
      setError(t("未能核对原批次，请按原操作号重查"));
      throw failure;
    } finally { setReading(false); }
  };
  const perform = async (preview?: WaitlistBatch) => {
    setError("");
    try {
      const operationId = preview ? crypto.randomUUID() : "";
      const result = await state.run(preview ? {
        reference: { operationId, locationId: preview.locationId },
        check: () => { if (snapshot.current !== preview) throw new Error(t("请重新预览通知范围")); },
        send: () => {
          scan.reset();
          return client.notify({ locationId: preview.locationId, batchKey: preview.batchKey, confirmed: true, operationId });
        }
      } : undefined);
      check(false);
      setReceipt(result);
      setLookup(result.operationId);
      void cache.invalidateQueries({ queryKey: ["rental-core", "waitlist", scope, "list"] });
    } catch (failure) {
      check(false);
      setError(failure instanceof Error ? failure.message : t("通知结果待核，请查询原操作"));
      throw failure;
    }
  };
  return <RecordDetailStack>
    {blocked && <Alert type="warning" title={t("无法保留通知原操作")} />}
    {state.pending && <Alert type="warning" title={t("通知结果待核，请查询原操作")} description={state.pending.operationId}
      action={<ActionButton label={t("核对原操作")} disabled={blocked} pending={busy} onAction={() => perform()} />} />}
    {error && <Alert type="error" title={error} />}
    <ListFilterBar>
      <ListFilterItem label={t("通知原操作号")} width="search"><Input value={lookup} disabled={busy || !!state.pending}
        maxLength={128} onChange={event => { setLookup(event.target.value); setReceipt(undefined); setError(""); }} /></ListFilterItem>
      <ListFilterItem kind="action"><ActionButton variant="secondary" label={t("核对批次回执")} pending={reading}
        disabled={!lookup.trim() || busy || !!state.pending} onAction={lookupBatch} /></ListFilterItem>
    </ListFilterBar>
    {receipt && <>
      <Alert type="info" title={t("通知批次已登记，送达结果请查通知履历")} description={receipt.batchId + " · " + (receipt.opportunities ?? "—")} />
      {receipt.notices && <><p>{t("通知履历")} · {clock.resolvedOptions().timeZone}</p>
        <WaitlistNotices rows={receipt.notices} at={value => clock.format(new Date(value))} open={id => { check(); open(id); }} /></>}
    </>}
    <ListFilterBar>
      <ListFilterItem><Select aria-label={t("地点")} placeholder={t("请选择地点")} options={places} value={location} disabled={busy}
        onChange={value => { scan.reset(); setLocation(value); setReceipt(undefined); setError(""); }} /></ListFilterItem>
      <ListFilterItem kind="action"><ActionButton variant="secondary" label={t("预览通知范围")} pending={scan.isPending} disabled={!location || busy || !!state.pending}
        onAction={async () => {
          if (busy || !location || state.pending) return;
          setReceipt(undefined); setError("");
          await scan.mutateAsync(location);
        }} /></ListFilterItem>
    </ListFilterBar>
    {scan.isError && <Alert type="error" title={scan.error.message} />}
    {batch && <>
      <RecordFacts items={[
        { key: "limit", label: t("批次上限"), value: batch.limit },
        { key: "display", label: t("展示分钟数"), value: batch.displayMinutes },
        { key: "interval", label: t("扫描间隔分钟数"), value: batch.intervalMinutes },
        { key: "hours", label: t("同一需求提醒间隔（小时）"), value: batch.intervalHours },
        { key: "days", label: t("新需求保留天数"), value: batch.retentionDays ?? t("按原截止规则") }
      ]} />
      <Table dataSource={batch.entries} rowKey="intentId" scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} columns={[
        { title: t("候补编号"), render: (_, row) => <Button type="link" onClick={() => { check(); open(row.intentId); }}>{row.intentId}</Button> },
        { title: t("修订"), dataIndex: "revision" },
        { title: t("通知资格"), render: (_, row) => t(row.eligible ? "可通知" : "已跳过") },
        { title: t("原因"), render: (_, row) => row.reason ? t(waitlistReason(row.reason)) : "—" }
      ]} />
      <ConfirmAction label={t("确认本批通知")} prompt={t("仅提醒本批仍符合条件的客户，继续吗？")}
        disabled={busy || blocked || !!state.pending || !batch.entries.some(row => row.eligible)} onConfirm={() => perform(batch)} />
    </>}
  </RecordDetailStack>;
}

export function WaitlistStatisticsPanel({ client, scope, places, items, open }: Props & { items: Options; open(id: string): void }) {
  const { t, locale } = useLocale();
  const [params, setParams] = useSearchParams();
  const [initial] = useState(() => {
    const now = dayjs();
    return { from: now.subtract(30, "day").toISOString(), before: now.toISOString(), asOf: now.toISOString() };
  });
  // 清单筛选按租期，统计按登记期。钻取时分别保留，并固定本次观察截止。
  const period: WaitlistPeriod = {
    from: params.get("registeredFrom") ?? initial.from, before: params.get("registeredBefore") ?? initial.before,
    asOf: params.get("asOf") ?? initial.asOf, locationId: params.get("statLocation") ?? undefined,
    itemGroupId: params.get("statProduct") ?? undefined
  };
  const setPeriod = (value: WaitlistPeriod, insight = false, tradeIntent?: string) => {
    const next = new URLSearchParams(params);
    next.set("registeredFrom", value.from);
    next.set("registeredBefore", value.before);
    next.set("asOf", value.asOf);
    for (const [key, id] of Object.entries({ statLocation: value.locationId, statProduct: value.itemGroupId,
      insight: insight ? "1" : undefined, tradeIntent })) {
      if (id) next.set(key, id);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  };
  const valid = Date.parse(period.from) < Date.parse(period.before) && Date.parse(period.from) <= Date.parse(period.asOf)
    && Date.parse(period.asOf) <= Date.now() && Date.parse(period.before) - Date.parse(period.from) <= 366 * 86400000;
  const query = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "waitlist", scope, "statistics", period], enabled: valid,
    queryFn: async () => {
      const result = await client.statistics(period);
      if (!samePeriod(result.period, period)) throw new Error(t("候补范围已变化"));
      return result;
    } });
  const data = valid && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  return <RecordDetailStack>
    <ListFilterBar>
      <ListFilterItem label={t("登记区间")} width="dateRange"><DatePicker.RangePicker showTime allowClear={false}
        value={dayjs(period.from).isValid() && dayjs(period.before).isValid() ? [dayjs(period.from), dayjs(period.before)] : null} onChange={range => {
          if (range?.[0] && range[1]) setPeriod({ ...period, from: range[0].toISOString(), before: range[1].toISOString() });
        }} /></ListFilterItem>
      <ListFilterItem width="date" label={t("截至时点")}><DatePicker showTime allowClear={false} aria-label={t("截至时点")} value={dayjs(period.asOf).isValid() ? dayjs(period.asOf) : null}
        onChange={date => { if (date) setPeriod({ ...period, asOf: date.toISOString() }); }} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("地点")} allowClear placeholder={t("全部地点")} value={period.locationId} options={places} onChange={locationId => setPeriod({ ...period, locationId })} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("商品")} allowClear placeholder={t("全部商品")} value={period.itemGroupId} options={items} onChange={itemGroupId => setPeriod({ ...period, itemGroupId })} /></ListFilterItem>
      <ListFilterItem kind="action"><Button onClick={() => setPeriod({ ...period, asOf: new Date().toISOString() })}>{t("截至现在")}</Button></ListFilterItem>
    </ListFilterBar>
    <p>{t("登记区间")} · {Intl.DateTimeFormat().resolvedOptions().timeZone} · {t("含起不含止")}</p>
    {valid && <WaitlistInsightPanel client={client} scope={scope} period={period} items={items} places={places}
      open={params.get("insight") === "1"} tradeIntent={params.get("tradeIntent")}
      setOpen={(value, id) => setPeriod(period, value, id)} openIntent={open} />}
    {!valid ? <Alert type="warning" title={t("请核对登记区间与截至时点")} /> :
      <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
        {data && <RecordDetailStack>
          <RecordFacts items={[
            { key: "registered", label: t("有效登记"), value: data.registered }, { key: "converted", label: t("已转单"), value: data.converted },
            { key: "rate", label: t("转化率"), value: data.conversionRate == null ? t("不适用") : data.conversionRate.toLocaleString(locale, { style: "percent", maximumFractionDigits: 2 }) },
            { key: "active", label: t("等待中"), value: data.active }, { key: "paused", label: t("已暂停"), value: data.paused },
            { key: "expired", label: t("已过期"), value: data.expired }, { key: "cancelled", label: t("已取消"), value: data.cancelled },
            { key: "opportunities", label: t("通知机会"), value: data.opportunities }, { key: "accepted", label: t("渠道已受理"), value: data.accepted },
            { key: "delivered", label: t("已送达"), value: data.delivered }, { key: "opened", label: t("已打开"), value: data.opened },
            { key: "quotes", label: t("报价"), value: data.quotes }, { key: "orders", label: t("成交订单"), value: data.orders },
            { key: "cancelledOrders", label: t("成交后撤单"), value: data.cancelledOrders },
            { key: "instantSearches", label: t("当次找货查询"), value: data.instantSearches },
            { key: "instantQuotes", label: t("当次找货报价"), value: data.instantQuotes }, { key: "instantOrders", label: t("当次找货成交"), value: data.instantOrders }
          ]} />
          <ListSection title={t("截至时点仍在等待的最近缺件")}>
            <Table rowKey="itemGroupId" dataSource={data.shortages} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
              locale={{ emptyText: t("等待中的意向暂无最近缺件记录。已恢复或已结束等待的历史缺件另计。") }} columns={[
                { title: t("商品"), render: (_, row) => items.find(item => item.value === row.itemGroupId)?.label ?? row.itemGroupId },
                { title: t("缺件意向数"), dataIndex: "intents" }, { title: t("缺件数量"), render: (_, row) => row.missingQuantity ?? t("待核实") }
              ]} />
          </ListSection>
        </RecordDetailStack>}
      </QueryState>}
  </RecordDetailStack>;
}
