/** 预览只说明扫描当时的范围。发送前由服务端按原批次再核，断线只查原操作。 */
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { QueryState } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, Button, ConfirmAction, DatePicker, ListFilterBar, ListFilterItem, RecordDetailStack,
  RecordFacts, Select, Table } from "@rental-os/platform-admin/ui";
import dayjs from "dayjs";
import type { createRentalStaffWaitlistApi } from "../../clients/waitlist";
import type { WaitlistBatch, WaitlistPeriod, WaitlistReceipt } from "@rental-os/rental-core";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";

type Options = Array<{ value: string; label: string }>;
type Props = { scope: string; client: ReturnType<typeof createRentalStaffWaitlistApi>; places: Options };
type Pending = { operationId: string; locationId: string };

export function WaitlistBatchPanel({ client, scope, places }: Props) {
  const { t } = useLocale(), cache = useQueryClient();
  const { session, getSession, runtime, references } = useRentalOrderContext();
  const [location, setLocation] = useState<string>();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [receipt, setReceipt] = useState<WaitlistReceipt>();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const owner = rentalOrderSessionScope(session);
  const key = owner && "rental:waitlist:notify:v1:" + owner;
  const [, redraw] = useState(0);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === key || event.key === null) redraw(n => n + 1);
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, [key]);
  let storage: Storage | undefined;
  try { storage = globalThis.localStorage; } catch { storage = undefined; }
  const read = () => references.read(storage, key, input => {
    const row = input as Pending | undefined;
    return row && Object.keys(row).length === 2 && typeof row.locationId === "string" && /^[A-Za-z0-9_.:-]{1,191}$/.test(row.locationId)
      && typeof row.operationId === "string" && /^[a-z0-9_-]{1,128}$/i.test(row.operationId) ? row : null;
  });
  const state = read();
  const blocked = !key || !storage || !globalThis.navigator?.locks || state.blocked;
  const assertCurrent = () => {
    const user = getSession();
    if (!alive.current || rentalOrderSessionIdentity(user, runtime.currentSessionEpoch()) !== scope
      || !user.hasPermission("rental-core:waitlist:notify") || !user.hasPermission("system:integration:manage")
      || !user.hasPermission("rental-os:member:view")) throw new Error(t("候补读取受限"));
  };
  const query = useQuery({ queryKey: ["rental-core", "waitlist", scope, "preview", location], enabled: false,
    retry: false, gcTime: 0, meta: { liveRefresh: false }, queryFn: async () => {
      assertCurrent();
      if (!location) throw new Error(t("请选择地点"));
      const preview = await client.preview(location);
      assertCurrent();
      if (preview.locationId !== location) throw new Error(t("候补范围已变化"));
      return preview;
    } });
  const batch = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" && !receipt ? query.data : undefined;
  const snapshot = useRef(batch); snapshot.current = batch;
  const perform = async (preview?: WaitlistBatch) => {
    assertCurrent();
    setBusy(true); setError("");
    try {
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        assertCurrent();
        const current = read();
        if (!lock || blocked || current.blocked) throw new Error(t("无法保留通知原操作"));
        let ref = current.pending;
        if (preview) {
          if (ref || snapshot.current !== preview) throw new Error(t("请重新预览通知范围"));
          ref = { operationId: crypto.randomUUID(), locationId: preview.locationId };
          references.retain(storage, key, ref);
        }
        if (!ref || !preview && ref.operationId !== state.pending?.operationId) throw new Error(t("请重新预览通知范围"));
        const result = preview ? await client.notify({ locationId: ref.locationId, batchKey: preview.batchKey,
          confirmed: true, operationId: ref.operationId }) : await client.original(ref.operationId);
        assertCurrent();
        if (result.state !== "committed" || result.operationId !== ref.operationId || result.action !== "notify" || !result.batchId)
          throw new Error(t("通知结果待核，请查询原操作"));
        references.clear(storage, key, ref);
        setReceipt(result);
        await cache.invalidateQueries({ queryKey: ["rental-core", "waitlist", scope, "list"] });
      });
    } catch (failure) {
      if (alive.current) setError(failure instanceof Error ? failure.message : t("通知结果待核，请查询原操作"));
      throw failure;
    } finally { if (alive.current) setBusy(false); }
  };
  return <RecordDetailStack>
    {blocked && <Alert type="warning" title={t("无法保留通知原操作")} />}
    {state.pending && <Alert type="warning" title={t("通知结果待核，请查询原操作")} description={state.pending.operationId}
      action={<ActionButton label={t("核对原操作")} disabled={blocked} pending={busy} onAction={() => perform()} />} />}
    {error && <Alert type="error" title={error} />}
    {receipt && <Alert type="info" title={t("通知批次已登记，送达结果请查通知履历")} description={receipt.batchId + " · " + (receipt.opportunities ?? "—")} />}
    <ListFilterBar>
      <ListFilterItem><Select aria-label={t("地点")} placeholder={t("请选择地点")} options={places} value={location} disabled={busy}
        onChange={value => { setLocation(value); setReceipt(undefined); setError(""); }} /></ListFilterItem>
      <ListFilterItem kind="action"><ActionButton variant="secondary" label={t("预览通知范围")} pending={query.isFetching} disabled={!location || busy}
        onAction={async () => { setReceipt(undefined); await query.refetch({ throwOnError: true }); }} /></ListFilterItem>
    </ListFilterBar>
    {query.isError && <Alert type="error" title={query.error.message} />}
    {batch && <>
      <RecordFacts items={[
        { key: "limit", label: t("批次上限"), value: batch.limit },
        { key: "display", label: t("展示分钟数"), value: batch.displayMinutes },
        { key: "interval", label: t("扫描间隔分钟数"), value: batch.intervalMinutes }
      ]} />
      <Table dataSource={batch.entries} rowKey="intentId" scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} columns={[
        { title: t("候补编号"), dataIndex: "intentId" }, { title: t("修订"), dataIndex: "revision" },
        { title: t("通知资格"), render: (_, row) => t(row.eligible ? "可通知" : "已跳过") },
        { title: t("原因"), render: (_, row) => row.reason ? t(row.reason) : "—" }
      ]} />
      <ConfirmAction label={t("确认本批通知")} prompt={t("仅提醒本批仍符合条件的客户，继续吗？")}
        disabled={busy || blocked || !!state.pending || !batch.entries.some(row => row.eligible)} onConfirm={() => perform(batch)} />
    </>}
  </RecordDetailStack>;
}

export function WaitlistStatisticsPanel({ client, scope, places, items }: Props & { items: Options }) {
  const { t, locale } = useLocale();
  const [period, setPeriod] = useState<WaitlistPeriod>(() => {
    const now = dayjs();
    return { from: now.subtract(30, "day").toISOString(), before: now.toISOString(), asOf: now.toISOString() };
  });
  const valid = Date.parse(period.from) < Date.parse(period.before) && Date.parse(period.from) <= Date.parse(period.asOf)
    && Date.parse(period.asOf) <= Date.now() && Date.parse(period.before) - Date.parse(period.from) <= 366 * 86400000;
  const query = useQuery({ queryKey: ["rental-core", "waitlist", scope, "statistics", period], enabled: valid,
    retry: false, queryFn: () => client.statistics(period) });
  const data = valid && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  return <RecordDetailStack>
    <ListFilterBar>
      <ListFilterItem label={t("登记区间")} width="dateRange"><DatePicker.RangePicker showTime allowClear={false}
        value={[dayjs(period.from), dayjs(period.before)]} onChange={range => {
          if (range?.[0] && range[1]) setPeriod({ ...period, from: range[0].toISOString(), before: range[1].toISOString() });
        }} /></ListFilterItem>
      <ListFilterItem width="date" label={t("截至时点")}><DatePicker showTime allowClear={false} aria-label={t("截至时点")} value={dayjs(period.asOf)}
        onChange={date => { if (date) setPeriod({ ...period, asOf: date.toISOString() }); }} /></ListFilterItem>
      <Select aria-label={t("地点")} allowClear placeholder={t("全部地点")} value={period.locationId} options={places} onChange={locationId => setPeriod({ ...period, locationId })} />
      <Select aria-label={t("商品")} allowClear placeholder={t("全部商品")} value={period.itemGroupId} options={items} onChange={itemGroupId => setPeriod({ ...period, itemGroupId })} />
      <Button onClick={() => setPeriod({ ...period, asOf: new Date().toISOString() })}>{t("截至现在")}</Button>
    </ListFilterBar>
    <p>{t("登记区间")} · {Intl.DateTimeFormat().resolvedOptions().timeZone} · {t("含起不含止")}</p>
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
            { key: "instantQuotes", label: t("当次找货报价"), value: data.instantQuotes }, { key: "instantOrders", label: t("当次找货成交"), value: data.instantOrders }
          ]} />
          <Table rowKey="itemGroupId" dataSource={data.shortages} pagination={{ pageSize: 10 }} columns={[
            { title: t("商品"), render: (_, row) => items.find(item => item.value === row.itemGroupId)?.label ?? row.itemGroupId },
            { title: t("缺件意向数"), dataIndex: "intents" }, { title: t("缺件数量"), render: (_, row) => row.missingQuantity ?? t("待核实") }
          ]} />
        </RecordDetailStack>}
      </QueryState>}
  </RecordDetailStack>;
}
