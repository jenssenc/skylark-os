/** 预防性养护页面宿主上下文；业务授权与导航目标统一由宿主当前会话与注册表提供。 */
import type { RentalPreventiveMaintenanceApi } from "./client";

export interface RentalPreventiveMaintenancePageContext {
  api: RentalPreventiveMaintenanceApi;
  scopeKey: string;
  currentScopeKey: () => string | undefined;
  permissions: {
    planManage: boolean;
    workManage: boolean;
    workReview: boolean;
    emergency: boolean;
  };
  openWorkOrder: (workOrderId: string) => void;
  openAsset: (assetId: string) => void;
  openControls: (assetId?: string) => void;
  openPlan: (planId: string) => void;
  openCenter: () => void;
}
