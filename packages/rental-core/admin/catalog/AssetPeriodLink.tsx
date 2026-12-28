/** 从受权的原订单或成本记录进入同一经营月，禁止从成本单号推断资产或批次。 */
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button } from "@rental-os/platform-admin/ui";
import { assetPeriodLocation } from "./pages";

export function AssetPeriodLink({ assetId, month, payments, check }: {
  assetId: string; month: string; payments?: boolean; check(): void;
}) {
  const { t } = useLocale(), host = useCorePageHost();
  const target = assetPeriodLocation("asset", assetId);
  const canRead = () => {
    const page = host.pages.get(corePageKey(target.coreId, target.pageId));
    return !!page && host.canAccess(target.coreId, page.definition.permissions);
  };
  if (!canRead()) return null;
  return <Button type="link" onClick={() => {
    check();
    if (!canRead()) return;
    const params = new URLSearchParams({ month, type: "asset", tab: payments ? "payments" : "preview" });
    host.navigate(resolveCorePageLocation(host.pages, target) + "?" + params.toString());
  }}>{t(payments ? "成本与支出" : "经营核对")}</Button>;
}
