/** MM 原合同的项目候选与换版复核，不登记事项关联，也不替代同版事项参加者。
 * 项目、区段仅取同一原合同的已核范围，缺版本不按同客户或相近时间拼接。 */
import { ForbiddenException } from "@nestjs/common";
import type { PlatformPrincipal } from "@rental-os/platform-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { CustomerTransportForOrder } from "./multimodal-customer-link";

type Window<Tx> = Awaited<ReturnType<NonNullable<CustomerTransportForOrder<Tx>["listIn"]>>>;
type Row<Tx> = Window<Tx>["rows"][number] & { relationHash: string };
type Query = { customerId: string; expectedRevision: number; orderId?: string };
type List<Tx> = (tx: Tx, principal: PlatformPrincipal, query: Query) => Promise<{ coverage: Window<Tx>["coverage"]; rows: Row<Tx>[] }>;
const denied = () => new ForbiddenException("项目、合同或原关联已变化，请重读当前获权候选");
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const identifier = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function project<Tx>(row: Row<Tx>) {
  const { projectId, projectRevision, projectConfigurationRevision, projectScopeId, projectScopeRevision, segmentId } = row.contractFields ?? {};
  if (!identifier(projectId) || !positive(projectRevision) || !positive(projectConfigurationRevision)
    || !identifier(projectScopeId) || !positive(projectScopeRevision) || !identifier(segmentId)) return;
  return { projectId, projectRevision, projectConfigurationRevision, projectScopeId, projectScopeRevision, segmentId };
}

export function createCustomerProjectReads<Tx>(readContracts: List<Tx>) {
  const listOn = async (tx: Tx, actor: PlatformPrincipal, request: Query) => {
    const principal = structuredClone(actor), query = structuredClone(request);
    const window = await readContracts(tx, principal, query);
    let coverage = window.coverage;
    const rows = window.rows.flatMap(row => {
      const original = project(row);
      if (!original) { coverage = "partial"; return []; }
      const value = { customerId: query.customerId, customerRevision: query.expectedRevision,
        enterpriseId: row.enterpriseId, partyId: row.partyId, orderId: row.orderId, orderRevision: row.orderRevision,
        internalNumber: row.internalNumber, acceptedAt: row.acceptedAt, orderUpdatedAt: row.orderUpdatedAt,
        relationHash: row.relationHash, ...original };
      return [{ ...value, fingerprint: requestFingerprint({ principal, value }) }];
    });
    return { coverage, rows };
  };
  return { listOn, async revalidateOn(tx: Tx, principal: PlatformPrincipal, original: Awaited<ReturnType<typeof listOn>>["rows"][number]) {
    const previous = structuredClone(original);
    // 精确点查原合同。后页移位不能换选同客户的另一项目，名单覆盖不授予关联权。
    const current = await listOn(tx, principal, { customerId: previous.customerId, expectedRevision: previous.customerRevision, orderId: previous.orderId });
    const matches = current.rows.filter(row => row.enterpriseId === previous.enterpriseId && row.partyId === previous.partyId
      && row.orderId === previous.orderId);
    if (matches.length !== 1 || requestFingerprint(matches[0]) !== requestFingerprint(previous)) throw denied();
    return matches[0];
  } };
}
