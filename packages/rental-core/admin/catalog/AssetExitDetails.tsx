/** 申请时点的权属、审批、处置和原款各有自己的凭据。敏感字段沿退出详情的当前投影。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableStatus, DataTableText, ListSection, RecordDetailStack, RecordFacts, Table } from "@rental-os/platform-admin/ui";
import type { AssetExitConflict, AssetExitSource, AssetExitStatus, AssetExitView } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { rentalOrderLocation } from "../orders/pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { assetPeriodLocation, rentalAssetLocation, RENTAL_CATALOG_PAGES } from "./pages";
import { exitActions, exitTypes, taxes, type ExitEdit } from "./AssetExitEditor";
import type { RentalCatalogPageContext } from "./page-context";

export const exitStates = { proposed: "待核对", blocked: "存在冲突", checked: "已核对", approved: "已批准", rejected: "已驳回", cancelled: "已撤销", disposed: "已交接" };
const reasons: Record<AssetExitConflict["code"], string> = {
  source_changed: "原始来源已变化", ownership: "权属或授权待核", expired: "批准已过期", quantity: "可用数量不足", in_use: "出租中",
  reservation: "存在预占", handover: "交接未完成", work_order: "养护工单", control: "人工管控", in_transit: "调拨在途",
  deposit: "押金待处理", composition: "固定组合", disposition: "归还处置", exited: "已退出"
};
const funding = { unpaid: "未收款", partial: "部分收款", paid: "已收齐" };
const sources = { purchased: "自购", entrusted: "托管", leased: "租入", other: "其他来源", unknown: "来源待核" };
const owners = { tenant: "本租户", external: "外部所有权人", unknown: "权属待核" };

export function ExitStatus({ value }: { value: AssetExitStatus }) {
  const { t } = useLocale();
  return <DataTableStatus variant="soft" tone={value === "disposed" ? "success" : value === "blocked" ? "warning" : "neutral"}>{t(exitStates[value])}</DataTableStatus>;
}

export function ExitSource({ source }: { source: AssetExitSource }) {
  const { t, locale } = useLocale();
  return <RecordFacts items={[
    { key: "name", label: t(source.target.kind === "asset" ? "单件资产" : "经营批次"), value: source.label + " · " + source.target.id },
    { key: "revision", label: t("原档案修订"), value: source.target.revision },
    { key: "location", label: t("地点"), value: source.target.locationId }, { key: "product", label: t("商品"), value: source.itemGroupId },
    { key: "source", label: t("取得来源"), value: source.acquisitionSources.map(value => t(sources[value])).join("、") },
    { key: "evidence", label: t("权属依据"), value: source.sourceReference ?? t("待核实") },
    { key: "owner", label: t("登记所有权人"), value: source.ownerName ?? t(owners[source.ownerKind]) },
    { key: "effective", label: t("生效时间"), value: new Intl.DateTimeFormat(locale, { timeZone: source.timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(source.effectiveFrom)) + " · " + source.timeZone },
    { key: "quantity", label: t("登记数量"), value: source.quantity + " " + source.unit },
    { key: "exited", label: t("已退出数量"), value: source.exitedQuantity }, { key: "remaining", label: t("可退出数量"), value: source.remainingQuantity ?? t("待核实") }
  ]} />;
}

export function AssetExitDetails({ context, view, check, control }: { context: RentalCatalogPageContext; view: AssetExitView;
  check(): void; control(edit: ExitEdit): React.ReactNode }) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { record, history, conflicts, cash, timeZone } = view;
  const { source, fields, approval, disposition, funds } = record;
  const { target, sale } = fields;
  const formatter = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (iso: string) => formatter.format(new Date(iso));
  const period = (iso: string, tab: "recorded" | "investment") => {
    const month = businessDateKey(iso, timeZone).slice(0, 7);
    return link(assetPeriodLocation(target.kind, target.id), month, { month, type: target.kind, tab }) ?? month;
  };
  const money = (value: number) => <OrderMoney value={value} currency={funds?.currency} />;
  const targetPage: CorePageLocation = target.kind === "asset" ? rentalAssetLocation(target.id)
    : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: target.id } };
  function link(page: CorePageLocation, text: string, filter?: Record<string, string>) {
    const definition = host.pages.get(corePageKey(page.coreId, page.pageId))?.definition;
    if (!definition || !host.canAccess(page.coreId, definition.permissions)) return null;
    return <Button type="link" onClick={() => {
      check();
      if (host.canAccess(page.coreId, definition.permissions)) host.navigate(resolveCorePageLocation(host.pages, page)
        + (filter ? "?" + new URLSearchParams(filter) : ""));
    }}>{text}</Button>;
  }
  function conflictLink({ sourceId: id, resource }: AssetExitConflict) {
    if (!id) return null;
    switch (resource) {
      case "order": return link(rentalOrderLocation(id), id);
      case "work_order": return link(rentalWorkOrderLocation(id), id);
      case "composition": return link({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.fixedCompositionDetail.id, params: { compositionId: id } }, id);
      case "control": return link({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.controls.id }, id, { controlId: id });
      case "transfer": return link({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.transfers.id }, id, { transferId: id });
      case "disposition": return link(rentalWorkOrderLocation(), id, target.kind === "asset" ? { assetId: target.id } : undefined);
    }
  }
  const issues = (rows: AssetExitConflict[]) => rows.map(row => <div key={[row.code, row.resource, row.sourceId].join(":")}>
    {t(reasons[row.code])} {conflictLink(row) ?? row.sourceId}</div>);
  return <RecordDetailStack>
    <ListSection title={t(exitTypes[fields.type])} extra={<ExitStatus value={record.status} />}>
      <RecordFacts items={[
        { key: "id", label: t("退出单号"), value: record.id }, { key: "rev", label: t("修订"), value: record.revision },
        { key: "creator", label: t("申请人"), value: record.createdBy }, { key: "at", label: t("申请时间"), value: at(record.createdAt) + " · " + timeZone },
        { key: "quantity", label: t("退出数量"), value: fields.quantity + " " + source.unit }, { key: "recipient", label: t("接收方"), value: fields.recipient ?? "—" },
        { key: "location", label: t("处置地点"), value: fields.targetLocationId ?? "—" }, { key: "request", label: t("申请原因"), value: record.reason },
        { key: "proof", label: t("核对依据"), value: fields.evidenceReference }, { key: "owner", label: t("所有权人授权依据"), value: fields.ownerAuthorization ?? "—" },
        ...(sale ? [{ key: "price", label: t("出售总价"), value: <OrderMoney value={sale.amount} currency={sale.currency} /> },
          { key: "tax", label: t("税口径"), value: t(taxes[sale.taxBasis]) }, { key: "ref", label: t("原应收凭据"), value: sale.receivableReference }] : [])
      ]} />
      {conflicts.length > 0 && <Alert type="warning" title={t("存在冲突")} description={issues(conflicts)} />}
      {control({ view, action: "check" })}{control({ view, action: "approve" })}{control({ view, action: "reject" })}{control({ view, action: "cancel" })}
    </ListSection>
    <ListSection title={t("申请时经营档案")} extra={<>
      {link(targetPage, t("查看原件"), target.kind === "asset" ? { tab: "operating" } : undefined)}
      {link(assetPeriodLocation(target.kind, target.id), t("经营核对"), {
        month: businessDateKey(disposition?.handedOverAt ?? record.createdAt, timeZone).slice(0, 7), type: target.kind
      })}
    </>}>
      <ExitSource source={source} />
    </ListSection>
    {approval && <ListSection title={t("审批与实物交接")} extra={control({ view, action: "dispose" })}>
      <RecordFacts items={[
        { key: "approver", label: t("批准人"), value: approval.approvedBy }, { key: "version", label: t("批准修订"), value: approval.revision },
        { key: "valid", label: t("批准有效期"), value: at(approval.approvedAt) + " — " + at(approval.validUntil) },
        { key: "basis", label: t("批准依据"), value: approval.evidenceReference },
        ...(disposition ? [{ key: "at", label: t("实际交接时间"), value: at(disposition.handedOverAt) },
          { key: "operator", label: t("经办人"), value: disposition.recordedBy }, { key: "amount", label: t("实际交接数量"), value: disposition.quantity },
          { key: "physical", label: t("交接凭据"), value: disposition.evidenceReference },
          { key: "source", label: t(disposition.sourceType === "asset_history" ? "资产历史" : "库存流水"), value: disposition.sourceId }] : [])
      ]} />
      {disposition && <PhysicalRecord context={context} view={view} />}
    </ListSection>}
    {funds && cash && <ListSection title={t("处置回款")} extra={control({ view, action: "receive" })}>
      <RecordFacts items={[
        { key: "state", label: t("收款状态"), value: t(funding[funds.status]) }, { key: "currency", label: t("币种"), value: funds.currency },
        { key: "received", label: t("实收"), value: money(funds.received) }, { key: "reversed", label: t("已撤回"), value: money(funds.reversed) },
        { key: "refunded", label: t("已退款"), value: money(funds.refunded) }, { key: "net", label: t("净回款"), value: money(funds.netReceived) },
        { key: "remaining", label: t("待收金额"), value: money(funds.outstanding) }
      ]} />
      <Table dataSource={cash} rowKey="id" pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
        { title: t("动作"), render: (_, row) => t(exitActions[row.action]) },
        { title: t("资金凭证编号"), render: (_, row) => <DataTableText primary={row.receiptReference} secondary={row.id} /> },
        { title: t("原收款"), render: (_, row) => {
          const source = cash.find(item => item.id === row.originalReceiptId && item.action === "receive");
          return source ? <DataTableText primary={source.receiptReference} secondary={source.id} /> : row.originalReceiptId ?? "—";
        } },
        { title: t("金额"), render: (_, row) => <OrderMoney value={row.amount} currency={row.currency} /> },
        { title: t("资金发生月"), render: (_, row) => <>{period(row.occurredAt, "investment")}<br />{at(row.occurredAt)}</> },
        { title: t("登记月份"), render: (_, row) => <>{period(row.recordedAt, "recorded")}<br />{at(row.recordedAt)}</> },
        { title: t("原操作号"), dataIndex: "operationId" },
        { title: t("经办人"), dataIndex: "recordedBy" }, { title: t("核对依据"), dataIndex: "evidenceReference" },
        { title: t("操作"), render: (_, row) => row.action === "receive" && <>{control({ view, action: "refund", original: row })}{control({ view, action: "reverse", original: row })}</> }
      ]} />
    </ListSection>}
    <ListSection title={t("办理履历")}><Table rowKey="revision" dataSource={history} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
      { title: t("修订"), dataIndex: "revision" }, { title: t("动作"), render: (_, row) => t(exitActions[row.action]) },
      { title: t("状态"), render: (_, row) => <ExitStatus value={row.status} /> }, { title: t("经办人"), dataIndex: "recordedBy" },
      { title: t("登记时间"), render: (_, row) => at(row.recordedAt) }, { title: t("办理原因"), dataIndex: "reason" },
      { title: t("原操作号"), dataIndex: "operationId" }, { title: t("冲突"), render: (_, row) => issues(row.conflicts) }
    ]} /></ListSection>
  </RecordDetailStack>;
}

function PhysicalRecord({ view, context }: { view: AssetExitView; context: RentalCatalogPageContext }) {
  const host = useCorePageHost(), { t, locale } = useLocale();
  const [open, setOpen] = useState(false);
  const { id, disposition, source } = view.record, { target } = source;
  const allowed = host.canAccess("rental", RENTAL_CATALOG_PAGES.assets.permissions);
  const query = useQuery({ queryKey: ["rental-core", "exit-physical", context.scopeKey, id, disposition?.sourceId],
    enabled: open && allowed, gcTime: 0, retry: false, queryFn: async ({ signal }) => {
      if (!disposition) throw new Error(t("原始记录待核"));
      if (disposition.sourceType === "asset_history") {
        const records = await context.api.assetStatusHistory(target.id, { signal });
        return records.find(row => row.id === disposition.sourceId && row.assetId === target.id && row.source === "disposition" && row.sourceId === id) ?? null;
      }
      const rows = await context.api.stockLedger({ itemGroupId: source.itemGroupId, locationId: target.locationId, batchNo: target.id, sourceDocumentNo: id }, { signal });
      return rows.find(row => row.id === disposition.sourceId && row.batchNo === target.id && row.sourceDocumentNo === id) ?? null;
    } });
  if (!allowed) return null;
  const row = query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData && query.data;
  return <>
    <Button onClick={() => setOpen(!open)}>{t(open ? "收起原件" : "查看原件")}</Button>
    {open && <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {row ? <RecordFacts items={[
        { key: "id", label: t("原始记录"), value: row.id }, { key: "user", label: t("经办人"), value: row.operator },
        { key: "at", label: t("登记时间"), value: new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" }).format(new Date(row.createdAt)) },
        { key: "diff", label: t("变更"), value: "toStatus" in row ? (row.fromStatus ?? "—") + " → " + row.toStatus : row.onHandBefore + " → " + row.onHandAfter },
        { key: "why", label: t("原因"), value: row.reason }
      ]} /> : <Alert type="warning" title={t("原始记录待核")} />}
    </QueryState>}
  </>;
}
