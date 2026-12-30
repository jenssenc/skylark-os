/** 行业参加者仅提供当前获权的关联依据。CRM 只核本事项、来源版本和原号，不读取行业私表或执行原业务。 */
import { coreObjectKey, type CorePrincipal } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CrmError } from "./contracts";
import { CrmMatterBusinessObservationSchema, type CrmMatterBusinessCandidates, type CrmMatterBusinessObservation,
  type CrmMatterBusinessProof, type CrmMatterBusinessSource } from "./customer-matter-business-contracts";
import type { CrmMatter, CrmMatterScope } from "./customer-matter-contracts";

export interface CrmMatterBusinessContext {
  principal: CorePrincipal; scope: CrmMatterScope; parentRevision: number; matterId: string; matterRevision: number;
}
/** 与 CRM 原事务共用当前主体。提供方负责双侧关系、用途、字段及容器权，并在释放前复验。
 * options 只列已核实属于同一项目的组合。超限须缩小原行业选择范围，不扫描猜号或以首页冒充完整集合。 */
export interface CrmMatterBusinessReader<Tx> {
  options(tx: Tx, request: CrmMatterBusinessContext): Promise<CrmMatterBusinessCandidates>;
  observe(tx: Tx, request: CrmMatterBusinessContext & { source: CrmMatterBusinessSource }): Promise<CrmMatterBusinessObservation>;
}
export function validateCrmMatterBusinessProof(proof: CrmMatterBusinessProof, context: CrmMatterBusinessContext) {
  const { principal, scope, parentRevision } = context;
  const refs = [proof.source, proof.customer, proof.project, ...proof.transport.map(row => row.reference),
    ...(proof.rentalOrder ? [proof.rentalOrder] : []), ...proof.equipment];
  if (refs.some(ref => ref.tenantId !== principal.tenantId) || proof.customer.objectType !== scope.objectType
    || proof.customer.objectId !== scope.objectId || proof.customer.revision !== String(parentRevision) || proof.customer.container
    || proof.equipment.length && !proof.rentalOrder || !proof.transport.length && !proof.rentalOrder
    || new Set(proof.transport.map(row => coreObjectKey(row.reference))).size !== proof.transport.length
    || new Set(proof.equipment.map(coreObjectKey)).size !== proof.equipment.length)
    throw new CrmError("denied", "关联来源不属于本次客户、项目或修订，不能用于本事项");
  return proof;
}
export function crmMatterBusinessContext(principal: CorePrincipal, row: CrmMatter, parentRevision: number): CrmMatterBusinessContext {
  return { principal, scope: row.scope, parentRevision, matterId: row.id, matterRevision: row.revision };
}
export async function observeCrmMatterBusiness(read: (() => Promise<CrmMatterBusinessObservation>) | undefined,
  context: CrmMatterBusinessContext, source: CrmMatterBusinessSource, now: string) {
  const value = CrmMatterBusinessObservationSchema.parse(await read?.() ?? { status: "unavailable" });
  if (value.status === "observed") {
    validateCrmMatterBusinessProof(value.proof, context);
    if (value.observedAt > now || coreObjectKey(value.proof.source) !== coreObjectKey(source))
      throw new CrmError("denied", "关联观察与原来源不符");
  }
  return value;
}
export function crmMatterBusinessFingerprint(proof: CrmMatterBusinessProof) { return requestFingerprint(proof); }
