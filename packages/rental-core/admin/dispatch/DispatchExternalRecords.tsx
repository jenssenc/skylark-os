/** 按需读取原运输参加者的观察。同一原单、方向和路线修订绑定结果，查询不产生运输或改派。 */
import { useState } from "react";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, RecordDetailStack, RecordDisclosure, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { DISPATCH_EXTERNAL_FAILURES, dispatchCarrierObservation, dispatchCoordinate, dispatchExternalProvider, dispatchExternalTime,
  dispatchRoutingObservation, type DispatchCarrierQueryResult, type DispatchRouteDetail, type DispatchRoutingQueryResult } from "@rental-os/rental-core";
import { dispatchTime } from "./DispatchFacts";
import { externalCapabilityLabels } from "./messages";
import { useDispatchRead, type DispatchWork } from "./useDispatch";

type ExternalRead = DispatchCarrierQueryResult | DispatchRoutingQueryResult;
function validRead(value: ExternalRead) {
  if (!value || !dispatchExternalTime.safeParse(value.observedAt).success) return false;
  if (value.status === "unavailable") return DISPATCH_EXTERNAL_FAILURES.includes(value.code)
    && (value.provider === null || dispatchExternalProvider.safeParse(value.provider).success);
  return (value.status === "observed" || value.status === "unknown" && value.code === "provider_result_unknown")
    && dispatchExternalProvider.safeParse(value.provider).success;
}
function ReadStatus({ value }: { value: ExternalRead }) {
  const { t } = useLocale();
  if (value.status === "observed") return null;
  return <Alert type="warning" title={t(value.status === "unknown"
    ? "原运输查询结果未知，请继续核对同一原单。" : externalCapabilityLabels[value.code])} />;
}
const carrierStates = { pending: "承运待处理", in_transit: "承运途中", delivered: "承运方已记送达",
  exception: "承运异常", cancelled: "承运单已取消", unknown: "承运结果待核" };

export function DispatchCarrierRecord({ work, orderId, zone }: { work: DispatchWork; orderId: string; zone?: string }) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const [direction, setDirection] = useState<"outbound" | "collection">(), [requested, setRequested] = useState(false);
  const query = useDispatchRead(work, ["carrier-observation", orderId, direction], requested && !!direction, async () => {
    if (!direction) throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    const next = await work.api.carrierQuery({ orderId, direction });
    if (!validRead(next) || next.orderId !== orderId || next.direction !== direction || next.fallback !== "original_shipments")
      throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    if (next.status === "observed" || next.status === "unknown") {
      const original = next.original;
      if (!original || ![original.externalOrderId, original.carrierName, original.trackingNumber]
        .every(value => typeof value === "string" && !!value.trim()) || !dispatchExternalTime.safeParse(original.requestedAt).success
        || next.status === "observed" && !dispatchCarrierObservation.safeParse(next.observation).success)
        throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    }
    return next;
  });
  const view = query.value;
  const at = (value: string) => dispatchTime(value, zone, locale);
  return <RecordDisclosure title={t("查询原承运结果")}><RecordDetailStack>
    <Select aria-label={t("承运方向")} value={direction} placeholder={t("请选择承运方向")} disabled={query.loading}
      options={[{ value: "outbound", label: t("承运去程") }, { value: "collection", label: t("承运返程") }]}
      onChange={value => { work.check(); setRequested(false); setDirection(value); }} />
    <ActionButton label={t("查询原承运结果")} disabled={!direction} pending={query.loading} onAction={async () => {
      work.check(); setRequested(true); await query.onRetry();
    }} />
    {requested && <QueryState {...query}>{view && <>
      <ReadStatus value={view} /><RecordFacts items={[
        { key: "provider", label: t("原供应方"), value: view.provider ?? t("未提供") },
        { key: "queried", label: t("本次查询时点"), value: at(view.observedAt) }
      ]} />
      {(view.status === "observed" || view.status === "unknown") && <RecordFacts items={[
        { key: "original", label: t("原外部单号"), value: view.original.externalOrderId, wide: true },
        { key: "carrier", label: t("承运服务"), value: view.original.carrierName },
        { key: "tracking", label: t("运单号"), value: view.original.trackingNumber },
        { key: "requested", label: t("原申请时间"), value: at(view.original.requestedAt) }
      ]} />}
      {view.status === "observed" && <>
        <RecordFacts items={[{ key: "status", label: t("承运观察状态"), value: t(carrierStates[view.observation.status]) },
          { key: "at", label: t("供应方采样时点"), value: at(view.observation.observedAt) }]} />{toggle}
        <Table rowKey="eventId" dataSource={view.observation.events} pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "event", label: t("原事件号"), value: row.eventId, wide: true },
            { key: "status", label: t("承运观察状态"), value: t(carrierStates[row.status]) },
            { key: "at", label: t("发生时间"), value: at(row.occurredAt) }
          ]} /> : undefined} columns={[{ title: t("原事件号"), dataIndex: "eventId" },
            { title: t("承运观察状态"), render: (_, row) => t(carrierStates[row.status]) },
            { title: t("发生时间"), render: (_, row) => at(row.occurredAt) }]} />
      </>}
    </>}</QueryState>}
    <p>{t("承运观察沿原外部单核对，交付、计租和库存恢复仍由原订单及仓库验收确认。")}</p>
  </RecordDetailStack></RecordDisclosure>;
}

export function DispatchRoutingRecord({ work, route }: { work: DispatchWork; route: DispatchRouteDetail }) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList(), [requested, setRequested] = useState(false);
  const query = useDispatchRead(work, ["routing-observation", route.routeId, route.revision], requested, async () => {
    const next = await work.api.routingQuery({ routeId: route.routeId, revision: route.revision });
    if (!validRead(next) || next.routeId !== route.routeId || next.revision !== route.revision || next.fallback !== "manual_schedule")
      throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    if (next.status === "observed" && (!dispatchExternalTime.safeParse(next.departureAt).success
      || !Array.isArray(next.points) || next.points.length !== route.plan.stops.length + 2
      || next.points.some((row, index) => row.stop !== index || !dispatchCoordinate.safeParse(row.coordinate).success
        || !Number.isSafeInteger(row.handlingSeconds) || row.handlingSeconds < 0)
      || !dispatchRoutingObservation.safeParse(next.observation).success
      || next.observation.legs.length !== route.plan.stops.length + 1
      || next.observation.legs.some((leg, index) => leg.fromStop !== index || leg.toStop !== index + 1)
      || Date.parse(next.observation.expiresAt) <= Date.parse(next.observation.observedAt)))
      throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    return next;
  });
  const view = query.value;
  const at = (value: string) => dispatchTime(value, route.preview.timeZone, locale);
  const stopName = (index: number) => index === 0 ? t("调度出发点") : index === route.plan.stops.length + 1
    ? t("回仓") : t("第 {n} 站", { n: index });
  return <RecordDisclosure title={t("查询本修订地图观察")}><RecordDetailStack>
    <ActionButton label={t("查询本修订地图观察")} pending={query.loading} onAction={async () => {
      work.check(); setRequested(true); await query.onRetry();
    }} />
    {requested && <QueryState {...query}>{view && <>
      <ReadStatus value={view} /><RecordFacts items={[
        { key: "revision", label: t("路线编号"), value: view.routeId + " · " + t("修订") + " " + view.revision, wide: true },
        { key: "provider", label: t("原供应方"), value: view.provider ?? t("未提供") },
        { key: "at", label: t("本次查询时点"), value: at(view.observedAt) }
      ]} />
      {view.status === "observed" && <>
        <RecordFacts items={[{ key: "departure", label: t("原路线出发时间"), value: at(view.departureAt) },
          { key: "observed", label: t("供应方采样时点"), value: at(view.observation.observedAt) },
          { key: "expires", label: t("观察有效期"), value: at(view.observation.expiresAt) },
          { key: "quality", label: t("地图时效来源"), value: t({ live_traffic: "实时交通", historical: "历史交通", static: "静态路网" }[view.observation.quality]) }]} />
        {toggle}<Table rowKey="fromStop" dataSource={view.observation.legs} pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "leg", label: t("路线区间"), value: stopName(row.fromStop) + " → " + stopName(row.toStop), wide: true },
            { key: "distance", label: t("距离（米）"), value: row.distanceMeters },
            { key: "duration", label: t("行驶时间（秒）"), value: row.durationSeconds },
            { key: "arrival", label: t("地图预计到达"), value: at(row.estimatedArrivalAt), wide: true }
          ]} /> : undefined} columns={[
            { title: t("路线区间"), render: (_, row) => stopName(row.fromStop) + " → " + stopName(row.toStop) },
            { title: t("距离（米）"), dataIndex: "distanceMeters" }, { title: t("行驶时间（秒）"), dataIndex: "durationSeconds" },
            { title: t("地图预计到达"), render: (_, row) => at(row.estimatedArrivalAt) }]} />
        <RecordDisclosure title={t("原坐标依据")}>{view.points.map(row => <RecordFacts key={row.stop} items={[
          { key: "stop", label: t("地点"), value: stopName(row.stop) },
          { key: "coordinate", label: t("坐标与坐标系"), value: row.coordinate.latitude + ", " + row.coordinate.longitude + " · " + row.coordinate.system },
          { key: "source", label: t("位置来源"), value: t(row.coordinate.source === "verified_address" ? "已核地址" : "实际测量") },
          { key: "reference", label: t("位置依据"), value: row.coordinate.reference, wide: true },
          { key: "observed", label: t("坐标采样时间"), value: at(row.coordinate.observedAt) },
          { key: "accuracy", label: t("精度（米）"), value: row.coordinate.accuracyMeters ?? t("待核实") },
          { key: "handling", label: t("现场装卸（秒）"), value: row.handlingSeconds }
        ]} />)}</RecordDisclosure>
      </>}
    </>}</QueryState>}
    <p>{t("地图观察仅供本修订核对。原人工排程、交接状态和原单费用分别办理。")}</p>
  </RecordDetailStack></RecordDisclosure>;
}
