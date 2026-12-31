/** 路由先核保险读权，应用再按被冻结动作核投保或批改退保权。 */
import { INSURANCE_VIEW } from "./rental-insurance";

export function rentalInsurancePermission(method: string, path: string) {
  const base = /^\/rental\/v1\/orders\/[^/]+\/insurance/u;
  if (!base.test(path)) return;
  const suffix = path.replace(base, ""), verb = method.toUpperCase();
  if (verb === "GET" && /^(?:\/catalog|\/[^/]+(?:\/operations\/[^/]+)?)?$/u.test(suffix)) return INSURANCE_VIEW;
  if (verb === "POST" && /^\/[^/]+\/(?:prepare|submit|requests\/[^/]+\/query)$/u.test(suffix)) return INSURANCE_VIEW;
}
