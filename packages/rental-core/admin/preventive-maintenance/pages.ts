/** 预防性养护中心与计划详情的页面单源声明；菜单注册不授予业务读写或 PRO 权益。 */
import { rentalPagePermissions } from "@rental-os/rental-core/permissions";
import type { CorePageDescriptor, CorePageLocation } from "@rental-os/core-contracts";

export const RENTAL_PM_CORE_ID = "rental";

export const RENTAL_PM_PAGES = {
  center: {
    id: "preventive-maintenance",
    path: "/preventive-maintenance",
    title: { default: "预防性养护", translations: { "en-US": "Preventive maintenance" } },
    permissions: rentalPagePermissions("preventive-maintenance"),
    menu: {
      group: { default: "商品与资产", translations: { "en-US": "Items & assets" } },
      order: 32,
    },
  },
  planDetail: {
    id: "preventive-maintenance-plan-detail",
    path: "/preventive-maintenance/plans/:planId",
    title: { default: "养护计划详情", translations: { "en-US": "Maintenance plan details" } },
    parent: "preventive-maintenance",
    permissions: rentalPagePermissions("preventive-maintenance-plan-detail"),
  },
} satisfies Record<string, CorePageDescriptor>;

export function rentalPreventiveMaintenanceLocation(planId?: string): CorePageLocation {
  return planId
    ? { coreId: RENTAL_PM_CORE_ID, pageId: RENTAL_PM_PAGES.planDetail.id, params: { planId } }
    : { coreId: RENTAL_PM_CORE_ID, pageId: RENTAL_PM_PAGES.center.id };
}
