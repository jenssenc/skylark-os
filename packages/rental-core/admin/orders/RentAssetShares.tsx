/** 只读原试算或已冻结的份额，交接依据和尾差均取原归属记录。 */
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button, Table } from "@rental-os/platform-admin/ui";
import type { ConfirmedRent } from "@rental-os/rental-core";
import { rentalAssetLocation } from "../catalog/pages";
import { OrderMoney } from "./OrderDetailSummary";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";

type Share = ConfirmedRent["assets"][number];
export const pendingAttribution: Record<string, string> = {
  line_unlinked: "原订单行关联待核",
  net_unresolved: "原行净租金待核",
  resource_unmapped: "原资源缺少可核对的单件归属",
  fulfillment_pending: "实际履约区间尚未结束",
  term_unverified: "原费用期间待核",
  allocation_unverified: "原分配、换货或交接记录待核",
  asset_scope_unavailable: "当前无法核齐参与资产的授权范围"
};
const returnLabels = { return_receipt: "归还实收", carrier_handoff: "承运交寄", return_disposition: "归还处置" };

export function RentAssetLink({ asset }: { asset: Pick<Share, "assetId" | "assetNo"> }) {
  const host = useCorePageHost();
  const { getSession, session, runtime } = useRentalOrderContext();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const location = rentalAssetLocation(asset.assetId);
  const page = host.pages.get(corePageKey(location.coreId, location.pageId));
  const label = asset.assetNo || asset.assetId;
  const canOpen = () => page && host.canAccess(location.coreId, page.definition.permissions)
    && rentalOrderSessionIdentity(getSession(), runtime.currentSessionEpoch()) === scope;
  if (!canOpen()) return <>{label}</>;
  return <Button type="link" onClick={() => {
    if (canOpen()) host.navigate(resolveCorePageLocation(host.pages, location));
  }}>{label}</Button>;
}

export function RentAssetShares({ record, currency, preview = false }: {
  record: Pick<ConfirmedRent, "assets" | "feeStartAt" | "feeEndAt">; currency: string; preview?: boolean;
}) {
  const { t, locale } = useLocale();
  const hours = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
  return <>
    <p>{t("原计租区间")} · {record.feeStartAt} — {record.feeEndAt}</p>
    <Table<Share> rowKey="assetId" dataSource={record.assets} pagination={false} scroll={{ x: "max-content" }}
      columns={[
        { title: t("资产编号"), render: (_, asset) => <RentAssetLink asset={asset} /> },
        { title: t("计租内实际持有小时"), render: (_, asset) => hours.format(asset.weightMillis / 3_600_000) },
        { title: t(preview ? "净租金试算" : "已确认归属"), render: (_, asset) => <OrderMoney value={asset.amount} currency={currency} /> },
        { title: t("舍入尾差"), render: (_, asset) => asset.roundingCent ? <OrderMoney value={0.01} currency={currency} /> : "—" }
      ]} expandable={{ expandedRowRender: asset => <Table rowKey="allocationId" dataSource={asset.slices}
        pagination={false} scroll={{ x: "max-content" }} columns={[
          { title: t("原分配项"), dataIndex: "allocationId" },
          { title: t("计租内持有区间"), render: (_, slice) => <>{slice.startAt}<br />{slice.endAt}</> },
          { title: t("原领取批次号"), dataIndex: "pickupBatchId" },
          { title: t("持有终点依据"), render: (_, slice) => <>{t(returnLabels[slice.returnKind])} · {slice.returnId}</> }
        ]} /> }} />
  </>;
}
