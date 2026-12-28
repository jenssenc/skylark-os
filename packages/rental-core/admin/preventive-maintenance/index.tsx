/**
 * Rental 预防性养护（REX-PM-06）正式页面贡献。
 * 宿主绑定唯一认证请求通道、当前会话范围与已注册页面导航，业务读写与 PRO 权益由服务端逐次裁定。
 */
import type { CoreAdminContribution } from "@rental-os/core-contracts";
import type { CoreRouteComponent } from "@rental-os/platform-admin/core";
import { PreventiveMaintenancePage } from "./PreventiveMaintenancePage";
import { PreventiveMaintenancePlanDetailPage } from "./PreventiveMaintenancePlanDetailPage";
import { RENTAL_PM_CORE_ID, RENTAL_PM_PAGES } from "./pages";
import type { RentalPreventiveMaintenancePageContext } from "./page-context";

export { PreventiveMaintenancePage } from "./PreventiveMaintenancePage";
export { PreventiveMaintenancePlanDetailPage } from "./PreventiveMaintenancePlanDetailPage";
export { createRentalPreventiveMaintenanceApi, type RentalPreventiveMaintenanceApi } from "./client";
export { RENTAL_PM_CORE_ID, RENTAL_PM_PAGES, rentalPreventiveMaintenanceLocation } from "./pages";
export type { RentalPreventiveMaintenancePageContext } from "./page-context";

export function createRentalPreventiveMaintenanceAdminContribution(
  implementationVersion: string,
  usePageContext: () => RentalPreventiveMaintenancePageContext,
): CoreAdminContribution<CoreRouteComponent> {
  const CenterPage: CoreRouteComponent = () => <PreventiveMaintenancePage {...usePageContext()} />;
  const PlanDetailPage: CoreRouteComponent = () => <PreventiveMaintenancePlanDetailPage {...usePageContext()} />;
  return {
    coreId: RENTAL_PM_CORE_ID,
    implementationVersion,
    pages: [
      { ...RENTAL_PM_PAGES.center, component: CenterPage },
      { ...RENTAL_PM_PAGES.planDetail, component: PlanDetailPage },
    ],
  };
}
