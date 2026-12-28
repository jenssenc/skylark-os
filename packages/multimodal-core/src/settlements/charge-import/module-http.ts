/** 浏览器与宿主共用原费用导入路由；仅补生命周期元信息，不加载服务、仓储或 Nest。 */
import { CHARGE_IMPORT_HTTP } from "./http";

type ChargeImportRoutes = typeof CHARGE_IMPORT_HTTP;
type ChargeImportRoute<K extends keyof ChargeImportRoutes> = ChargeImportRoutes[K] & { readonly startsNewBusiness: false };
export const SETTLEMENT_CHARGE_IMPORT_HTTP: {
  [K in keyof ChargeImportRoutes]: { [P in keyof ChargeImportRoute<K>]: ChargeImportRoute<K>[P] };
} = {
  previewSettlementChargeImport: { ...CHARGE_IMPORT_HTTP.previewSettlementChargeImport, startsNewBusiness: false },
  prepareSettlementImportedCharge: { ...CHARGE_IMPORT_HTTP.prepareSettlementImportedCharge, startsNewBusiness: false }
} as const;
