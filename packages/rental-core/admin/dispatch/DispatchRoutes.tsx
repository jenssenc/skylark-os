import { useState } from "react";
import { Space } from "antd";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, Checkbox, DataTableText, Drawer, Form, Input, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { DISPATCH_STATES, dispatchList, dispatchRouteResources, type DispatchRouteDetail } from "@rental-os/rental-core";
import { useRentalOrderContext } from "../orders/page-context";
import { DispatchEditor, type DispatchEditorProps, type DispatchFields } from "./DispatchEditor";
import { DispatchJourney, DispatchOrder, DispatchTimeField, dispatchManifestPortions, dispatchTime, matchesManifest } from "./DispatchFacts";
import { DispatchResources } from "./DispatchResources";
import { DispatchRoutingRecord } from "./DispatchExternalRecords";
import { DispatchCosts } from "./DispatchCosts";
import { DispatchReliefDetails } from "./DispatchRelief";
import { actionLabels, incidentLabels, resourceLabels, stateLabels } from "./messages";
import { type DispatchWork, useDispatchRead } from "./useDispatch";

type RouteProps = { work: DispatchWork; locationId: string; zone: string; open(id: string, revision?: number): void };
export type RouteEdit = { action: "assign" | "cancel" | "receive_return" | "relief_assign" | "relief_cancel"; route: DispatchRouteDetail };
export function DispatchRoutes({ work, locationId, zone, open, params, change }: RouteProps & {
  params: URLSearchParams; change(values: Record<string, string | undefined>): void;
}) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const orderId = params.get("orderId") ?? "", driverId = params.get("driverId") ?? "", capacityId = params.get("capacityId") ?? "";
  const [filters, setFilters] = useState({ orderId, driverId, capacityId });
  const state = params.get("state") ?? undefined;
  const input = dispatchList.safeParse({ locationId, orderId: orderId || undefined, driverId: driverId || undefined,
    capacityId: capacityId || undefined, state: state === "active" ? undefined : state, activeOnly: state === "active", after: params.get("after") ?? undefined });
  const query = useDispatchRead(work, ["routes", input.data], input.success, () => work.api.routes(input.data!));
  const at = (value: string) => dispatchTime(value, zone, locale);
  const read = () => change({ ...filters, after: undefined });
  const data = query.value;
  const labels = { orderId: "订单编号", driverId: "成员编号", capacityId: "运力编号" };
  return <RecordDetailStack>
    <ListFilterBar>
      <ListFilterItem label={t("路线状态")}><Select aria-label={t("路线状态")} value={state} allowClear placeholder={t("全部状态")}
        options={[{ value: "active", label: t("有效占用") }, ...DISPATCH_STATES.map(value => ({ value, label: t(stateLabels[value]) }))]}
        onChange={state => change({ state, after: undefined })} /></ListFilterItem>
      {(Object.keys(labels) as Array<keyof typeof labels>).map(key => <ListFilterItem label={t(labels[key])} key={key} width="search">
        <Input aria-label={t(labels[key])} value={filters[key]} allowClear maxLength={191} onPressEnter={read}
          onChange={e => setFilters({ ...filters, [key]: e.target.value.trim() })} />
      </ListFilterItem>)}
      <Button onClick={read}>{t("查询")}</Button><Button onClick={() => {
        setFilters({ orderId: "", capacityId: "", driverId: "" });
        change({ orderId: undefined, driverId: undefined, capacityId: undefined, state: undefined, after: undefined });
      }}>{t("清除筛选")}</Button>
    </ListFilterBar>
    {!input.success ? <Alert type="warning" title={t("请核对路线筛选条件")} /> : <ListSection title={t("任务与日程")} extra={toggle}>
      <QueryState {...query}>{data && <>
        <Table dataSource={data.rows} rowKey="routeId" pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "route", label: t("路线编号"), value: row.routeId, wide: true },
            { key: "status", label: t("路线状态"), value: t(stateLabels[row.state]) },
            { key: "version", label: t("修订"), value: row.revision },
            { key: "window", label: t("预计装车至卸货结束"), value: at(row.plannedStartAt) + " — " + at(row.plannedEndAt), wide: true },
            { key: "driver", label: t("配送人员"), value: row.driverId }, { key: "capacity", label: t("核定运力"), value: row.capacityId },
            ...(row.offeredDriverId ? [{ key: "offer", label: t("待接管人员"), value: row.offeredDriverId }] : []),
            ...(row.responsibilityStartAt ? [{ key: "start", label: t("当前责任开始"), value: at(row.responsibilityStartAt) }] : []),
            { key: "detail", label: t("操作"), value: <Button onClick={() => open(row.routeId)}>{t("查看详情")}</Button> }
          ]} /> : undefined} columns={[
            { title: t("路线编号"), render: (_, row) => <DataTableText primary={row.routeId} secondary={t("修订") + " " + row.revision} /> },
            { title: t("路线状态"), render: (_, row) => t(stateLabels[row.state]) },
            { title: t("预计装车至卸货结束"), render: (_, row) => <DataTableText primary={at(row.plannedStartAt)} secondary={at(row.plannedEndAt)} /> },
            { title: t("配送人员"), render: (_, row) => <DataTableText primary={row.driverId + " · " + t("修订") + " " + row.driverRevision}
              secondary={row.offeredDriverId ? t("待接管人员") + " " + row.offeredDriverId : row.responsibilityStartAt ? t("当前责任开始") + " " + at(row.responsibilityStartAt) : undefined} /> },
            { title: t("核定运力"), render: (_, row) => row.capacityId + " · " + t("修订") + " " + row.capacityRevision },
            { title: t("操作"), render: (_, row) => <Button onClick={() => open(row.routeId)}>{t("查看详情")}</Button> }
          ]} />
        <Button disabled={!input.data.after} onClick={() => change({ after: undefined })}>{t("首页")}</Button>
        <Button disabled={!data.nextAfter} onClick={() => change({ after: data.nextAfter ?? undefined })}>{t("下一页")}</Button>
      </>}</QueryState>
    </ListSection>}
  </RecordDetailStack>;
}

export function DispatchRouteDetails({ work, locationId, id, revision, open, edit }: RouteProps & {
  id: string; revision?: number; edit?(input: RouteEdit): void;
}) {
  const { session } = useRentalOrderContext();
  const { t, locale } = useLocale();
  const [resource, selectResource] = useState<"driver" | "capacity">();
  const query = useDispatchRead(work, ["route", id, locationId, revision], work.routes, async () => {
    const value = await work.api.route({ routeId: id, revision });
    if (value.routeId !== id || value.plan.routeId !== id || value.plan.locationId !== locationId
      || revision !== undefined && value.revision !== revision) throw new Error(t("调度范围已变化，请重新读取"));
    return value;
  });
  const route = query.value;
  if (!route) return <QueryState {...query}>{null}</QueryState>;
  const { plan, preview, incident, returnLoad } = route;
  const resources = dispatchRouteResources(route);
  const returningGoods = returnLoad?.goods ?? (route.execution?.plan.mode === "return" ? route.execution.preview.goods : undefined);
  const returningItems = dispatchManifestPortions(plan, preview, returningGoods);
  const manifest = matchesManifest(plan, preview) ? preview.manifest : undefined;
  const at = (date: string) => dispatchTime(date, preview.timeZone, locale);
  const mutable = !revision && edit && work.manage && !!route.reason;
  const assignable = mutable && ["assigned", "accepted", "declined"].includes(route.state);
  const receive = mutable && route.state === "returning" && returningGoods
    && session.user?.id !== resources.driverId && work.allowed("receive_return") && returningItems !== null;
  const rescue = mutable && route.state === "incident" && !route.relief && work.allowed("relief_assign")
    && (incident && ["driver", "vehicle"].includes(incident.kind) && !!incident.positionReference
      || route.action === "relief_cancel" || route.action === "relief_decline");
  return <RecordDetailStack>
    <ListSection title={t("路线详情")} extra={<Space wrap>
      {work.resources && <><Button onClick={() => selectResource("driver")}>{t("人员核定原件")}</Button>
        <Button onClick={() => selectResource("capacity")}>{t("运力核定原件")}</Button></>}
      {route.revision > 1 && <Button onClick={() => open(id, route.revision - 1)}>{t("上一修订")}</Button>}
      {revision && <Button onClick={() => open(id)}>{t("最新修订")}</Button>}
      {assignable && <><Button onClick={() => edit({ action: "assign", route })}>{t("重新排程")}</Button>
        <Button onClick={() => edit({ action: "cancel", route })}>{t("取消派单")}</Button></>}
      {receive && <Button type="primary" onClick={() => edit({ action: "receive_return", route })}>{t("独立清点接收")}</Button>}
      {rescue && <Button type="primary" onClick={() => edit({ action: "relief_assign", route })}>{t("安排故障接力")}</Button>}
      {mutable && route.relief && work.allowed("relief_cancel") && <Button onClick={() => edit({ action: "relief_cancel", route })}>{t("取消接力安排")}</Button>}
    </Space>}>
      {revision && <Alert type="info" title={t("历史修订仅供核对")} />}
      <RecordFacts items={[
        { key: "route", label: t("路线编号"), value: id, wide: true },
        { key: "revision", label: t("修订 / 排程修订"), value: route.revision + " / " + route.planRevision },
        { key: "state", label: t("路线状态"), value: t(stateLabels[route.state]) },
        { key: "action", label: t("动作"), value: t(actionLabels[route.action]) },
        { key: "driver", label: t("当前保管人"), value: resources.driverId + " · " + t("修订") + " " + resources.driverRevision },
        { key: "capacity", label: t("当前运力"), value: resources.capacityId + " · " + t("修订") + " " + resources.capacityRevision },
        { key: "stop", label: t("当前站序"), value: route.stop <= plan.stops.length ? route.stop + " / " + plan.stops.length : t("已走完站点") },
        { key: "occurred", label: t("发生时间"), value: at(route.occurredAt) },
        { key: "recorded", label: t("登记时间"), value: at(route.recordedAt) },
        ...(route.reason ? [{ key: "reason", label: t("办理原因"), value: route.reason, wide: true }] : []),
        ...route.originReceipts.map((receipt, index) => ({ key: "receipt" + index, label: t("关联原收据"), value: receipt, wide: true }))
      ]} />
    </ListSection>
    {route.relief && <ListSection title={t("原救援安排与待接管清单")}>
      <Alert type="info" title={t("救援安排须由接收人核对实物后确认接管，当前保管责任继续沿原件。")}/>
      <RecordFacts items={[
        { key: "operation", label: t("原救援安排号"), value: route.relief.operationId, wide: true },
        { key: "revision", label: t("原安排修订"), value: route.relief.revision }
      ]}/>
      <DispatchReliefDetails route={route} plan={route.relief.plan} preview={route.relief.preview} />
    </ListSection>}
    {route.execution && <ListSection title={t("已核实的接管记录")}>
      <RecordFacts items={[
        { key: "operation", label: t("原救援安排号"), value: route.execution.offerOperationId, wide: true },
        { key: "revision", label: t("原安排修订"), value: route.execution.offerRevision },
        { key: "accepted", label: t("实际接管"), value: at(route.execution.acceptedAt) },
        { key: "reference", label: t("接管凭证"), value: route.execution.reference, wide: true }
      ]}/>
      <DispatchReliefDetails route={route} plan={route.execution.plan} preview={route.execution.preview} />
    </ListSection>}
    {incident && <ListSection title={t(incidentLabels[incident.kind])}><RecordFacts items={[
      { key: "reference", label: t("异常凭证"), value: incident.reference }, { key: "custody", label: t("实物保管情况"), value: incident.custody },
      { key: "attempt", label: t("联系尝试"), value: incident.contactAttempt ?? "—" },
      { key: "position", label: t("位置依据"), value: incident.positionReference ?? "—" },
      ...(incident.stockSourceDocumentNo ? [{ key: "stock", label: t("库存来源单号"), value: incident.stockSourceDocumentNo }] : []),
      ...(incident.affected ?? []).flatMap(row => {
        const matches = manifest?.flatMap(entry => entry.items.filter(item => item.allocationId === row.allocationId)
          .map(item => ({ orderId: entry.orderId, item }))) ?? [];
        const original = matches.length === 1 && Number.isSafeInteger(row.quantity) && row.quantity > 0
          && row.quantity <= matches[0].item.quantity ? matches[0] : undefined;
        return [
          { key: row.allocationId, label: t("异常分配与数量"), value: row.allocationId + " × " + row.quantity },
          { key: row.allocationId + "/order", label: t("对应原订单"), value: original
            ? <DispatchOrder id={original.orderId} /> : t("原订单归属待核") }
        ];
      })
    ]} />{!!incident.affected?.length && <p>{t("按本次冻结清单定位原订单，检查、案件与费用仍沿原单办理。")}</p>}</ListSection>}
    {returnLoad && <ListSection title={t("中止返仓清单")}><RecordDetailStack>
      {!returningItems && <Alert type="warning" title={t("返仓物品与原冻结清单无法核对，请重新读取任务。")} />}
      <RecordFacts items={[
        { key: "ref", label: t("凭证编号"), value: returnLoad.reference },
        ...returnLoad.goods.map((item, index) => ({ key: item.allocationId + "/" + index, label: t("原分配与数量"),
          value: item.allocationId + " × " + item.quantity }))
      ]} />
      {returningItems?.map(item => <RecordFacts key={item.allocationId} items={[
        { key: "allocation", label: t("原分配编号"), value: item.allocationId, wide: true },
        { key: "order", label: t("原订单"), value: <DispatchOrder id={item.orderId} />, wide: true },
        { key: "line", label: t("原订单行"), value: item.orderLineId, wide: true },
        { key: "model", label: t("型号编号"), value: item.itemGroupId },
        { key: "asset", label: t("单件资产"), value: item.assetId ?? "—" },
        { key: "planned", label: t("本趟原计划数量"), value: item.plannedQuantity }
      ]} />)}
    </RecordDetailStack></ListSection>}
    {resource && work.resources && <Drawer open title={t(resourceLabels[resource])} size={580} onClose={() => selectResource(undefined)}>
      <DispatchResources work={work} kind={resource} locationId={locationId} zone={preview.timeZone}
        reference={resource === "driver" ? { id: resources.driverId, revision: resources.driverRevision }
          : { id: resources.capacityId, revision: resources.capacityRevision }} />
    </Drawer>}
    <ListSection title={t("原派单计划")}><DispatchJourney plan={plan} preview={preview} /></ListSection>
    <DispatchRoutingRecord key={JSON.stringify([id, route.revision])} work={work} route={route} />
    <DispatchCosts key={JSON.stringify([id, route.revision, "costs"])} work={work} locationId={locationId}
      zone={route.preview.timeZone} task={{ kind: "route", routeId: id, revision: route.revision }} />
  </RecordDetailStack>;
}

export function RouteClosure({ action, route, ...props }: DispatchEditorProps & { route: DispatchRouteDetail; action: "cancel" | "receive_return" }) {
  const { t } = useLocale();
  const [form] = Form.useForm<DispatchFields>();
  const goods = route.returnLoad?.goods ?? (route.execution?.plan.mode === "return" ? route.execution.preview.goods : undefined);
  const items = dispatchManifestPortions(route.plan, route.preview, goods);
  const returns = route.plan.stops.flatMap((row, index) => row.source.direction === "collection" && index + 1 < route.stop
    ? [{ stop: index + 1, id: row.source.orderId }] : []);
  const payload = () => {
    const values = form.getFieldsValue(true);
    const event = { routeId: route.routeId, occurredAt: values.occurredAt };
    if (action === "cancel") return event;
    const checked = values.checked as boolean[] | undefined;
    if (!goods || !items || items.some((_, index) => !checked?.[index])) throw new Error(t("请逐项核对返仓物品"));
    return { ...event, goods, reference: values.reference, returns: returns.map(row => ({ stop: row.stop, reference: values["receipt" + row.stop] })) };
  };
  return <DispatchEditor {...props} identity={route.routeId + "/" + route.revision} title={actionLabels[action]} form={form}
    revision={route.revision} action={action} payload={payload} canSave={action === "cancel" || items !== null}>
    <p>{route.routeId} · {t("修订")} {route.revision} · {t(stateLabels[route.state])}</p>
    <DispatchTimeField name="occurredAt" label="发生时间" zone={route.preview.timeZone} />
    {action === "receive_return" && <>
      <Alert type="warning" title={t("按原清单独立清点。已收回物品仍须原订单验收。")}/>
      {!items && <Alert type="warning" title={t("返仓物品与原冻结清单无法核对，请重新读取任务。")} />}
      {items?.map((item, index) => <RecordDetailStack key={item.allocationId}>
        <RecordFacts items={[
          { key: "order", label: t("原订单"), value: <DispatchOrder id={item.orderId} />, wide: true },
          { key: "line", label: t("原订单行"), value: item.orderLineId, wide: true },
          { key: "allocation", label: t("原分配编号"), value: item.allocationId, wide: true },
          { key: "model", label: t("型号编号"), value: item.itemGroupId },
          { key: "asset", label: t("单件资产"), value: item.assetId ?? "—" },
          { key: "planned", label: t("本趟原计划数量"), value: item.plannedQuantity },
          { key: "return", label: t("本次返仓数量"), value: item.quantity }
        ]} />
        <Form.Item name={["checked", index]} valuePropName="checked">
          <Checkbox>{t("已核对本次返仓物品及数量")}</Checkbox>
        </Form.Item>
      </RecordDetailStack>)}
      {items?.length === 0 && <p>{t("原返仓清单无随车物品，请核对原凭证及各站验收。")}</p>}
      {returns.map(row => <Form.Item key={row.stop} label={<>{t("原归还操作号")} · <DispatchOrder id={row.id} /></>}
        name={"receipt" + row.stop} rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>)}
      <Form.Item name="reference" label={t("返仓接收依据")} rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>
    </>}
  </DispatchEditor>;
}
