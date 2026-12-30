/** 只观察本宿主已绑定的人工读口。沿原客户与成员目录核权，不加载来源包、不读取来源对象或授予执行权。 */
import type { CoreSessionContext } from "@rental-os/core-contracts";
import { CoreAccessError, type CoreDeploymentAvailability } from "@rental-os/core-host";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CRM_LINKED_BUSINESS_READS, CrmError, CrmIdSchema, CrmLinkedBusinessAvailabilityQuerySchema,
  CrmLinkedBusinessAvailabilitySchema } from "@rental-os/crm-core/contracts";
import type { CrmHttpApplication } from "@rental-os/crm-core/nest";

type Use = keyof typeof CRM_LINKED_BUSINESS_READS;
export function createCustomerBusinessAvailability(input: {
  customers: Pick<CrmHttpApplication["customers"], "read">;
  session(): Promise<CoreSessionContext>;
  deployment: Pick<CoreDeploymentAvailability, "requireAvailable">;
  assembled(): Readonly<Record<Use, boolean>>;
}): NonNullable<CrmHttpApplication["businessAvailability"]> {
  return async (actor, id, body) => {
    const principal = structuredClone(actor), customerId = CrmIdSchema.parse(id);
    const query = CrmLinkedBusinessAvailabilityQuerySchema.parse(body), use = CRM_LINKED_BUSINESS_READS[query.use];
    const denied = () => new CrmError("denied", "当前客户或关联读取条件已变化，请重新核对");
    if (principal.audience !== "operator") throw denied();
    const customer = async () => {
      const row = await input.customers.read(principal, customerId);
      if (row.id !== customerId || row.tenantId !== principal.tenantId || row.revision !== query.expectedRevision
        || row.archived || row.mergedIntoId) throw denied();
    };
    const current = async () => {
      const context = await input.session();
      if (context.tenantId !== principal.tenantId || context.subjectId !== principal.subjectId) throw denied();
      const entry = context.cores.find(row => row.core.id === use.coreId);
      // 未安装、未分配和缺少本用途最低角色权限共用隐藏结果，不能借缺件提示探测隐含来源。
      const permitted = entry && use.permissions.every(permission => entry.permissions.includes(permission));
      return permitted ? entry : null;
    };
    await customer();
    const before = await current(), ports = input.assembled();
    let dataAvailable = true;
    if (before?.admission.state === "accepting" && ports[query.use]) {
      try { await input.deployment.requireAvailable(use.coreId, principal.tenantId); }
      catch (error) {
        if (!(error instanceof CoreAccessError) || error.code !== "core_unavailable") throw error;
        dataAvailable = false;
      }
    }
    await customer();
    const entry = await current();
    if (requestFingerprint(before) !== requestFingerprint(entry)
      || ports[query.use] !== input.assembled()[query.use]) throw denied();
    const state = !entry ? "hidden" : entry.admission.state === "stopped" ? "not_enabled"
      : entry.admission.state !== "accepting" || !dataAvailable ? "unavailable" : ports[query.use] ? "available" : "not_assembled";
    const identity = { tenantId: principal.tenantId, subjectId: principal.subjectId, customerId,
      revision: query.expectedRevision, use: query.use, state };
    return CrmLinkedBusinessAvailabilitySchema.parse({ ...identity,
      observationHash: requestFingerprint({ ...identity, entry }) });
  };
}
