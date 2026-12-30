/** 关联业务逐用途核对宿主接线。失败只撤下本用途，不触发未装配读口，不代替原对象授权。 */
import { Fragment, type ReactNode } from "react";
import type { CoreSessionContext } from "@rental-os/core-contracts";
import { useCoreSession } from "@rental-os/platform-admin/core";
import { CRM_LINKED_BUSINESS_READS, CrmLinkedBusinessAvailabilitySchema, type CrmCustomer } from "@rental-os/crm-core/contracts";
import { Reading, useLabels } from "./record-reading";

type Use = keyof typeof CRM_LINKED_BUSINESS_READS;
export function canReviewLinkedBusiness(context: CoreSessionContext | undefined, use: Use) {
  const required = CRM_LINKED_BUSINESS_READS[use], entry = context?.cores.find(row => row.core.id === required.coreId);
  return Boolean(entry && required.permissions.every(permission => entry.permissions.includes(permission)));
}
export function LinkedBusiness({ customer, scope, use, children }: { customer: CrmCustomer; scope: string; use: Use; children(scope: string): ReactNode }) {
  const cores = useCoreSession(), { text } = useLabels(), source = CRM_LINKED_BUSINESS_READS[use].coreId;
  if (!cores.isCurrent(source) || !canReviewLinkedBusiness(cores.data, use)) return null;
  const title = use === "rental_returns" ? text("租赁归还读取条件", "Rental return read availability")
    : use === "transport_contracts" ? text("运输合同读取条件", "Transport contract read availability")
    : text("运输履约读取条件", "Transport fulfilment read availability");
  return <Reading title={title} scope={scope}
    path={"/customers/" + customer.id + "/business-availability"} body={{ expectedRevision: customer.revision, use }}
    schema={CrmLinkedBusinessAvailabilitySchema}
    matches={data => data.tenantId === customer.tenantId && data.subjectId === cores.data?.subjectId
      && data.customerId === customer.id && data.revision === customer.revision && data.use === use && cores.isCurrent(source)}
    unavailable={<p role="status">{text("当前读取条件暂不可核实，尚未请求依赖读口。可重试本项，其他获权资料、原事项与答复期限分别保留。",
      "Read availability cannot be verified. The dependent reader has not been requested. Retry this section. Other authorized sources, requests and reply commitments remain independent.")}</p>}>
    {data => data.state === "available" ? <Fragment key={data.observationHash}>{children(JSON.stringify([scope, data.observationHash]))}</Fragment>
      : <p role="status">{data.state === "not_assembled" ? text("当前宿主缺少本用途的同版读口或名单接线，尚未请求依赖。请由宿主核对装配，仍可继续手工办理。",
        "This host is missing a compatible reader or list connection for this use. No dependent request was sent. Review host assembly. Manual work remains available.")
      : data.state === "not_enabled" ? text("本用途当前未启用。重开后需重新核权和选择，其他获权资料与手工工作不受此项影响。",
        "This use is not enabled. Recheck access and select again after reopening. Other authorized sources and manual work remain independent.")
      : data.state === "hidden" ? text("当前没有可用的本项读取。请重新核对当前权限，不能据此判断是否存在业务。",
        "This read is unavailable to the current member. Recheck current access. This does not establish whether business records exist.")
      : text("当前部署条件暂不可核实，请稍后重核本项，不能当作空集合。",
        "Current deployment conditions cannot be verified. Recheck this section later. This is not an empty result.")}</p>}
  </Reading>;
}
