/** 创建时的服务依据只消费原读口已核权的留存值，缺证不从当前服务推算。 */
import type { CrmActivity, CrmFollowUpServiceBasis } from "@rental-os/crm-core/timeline-contracts";
import { useLabels } from "./record-reading";

export function FollowUpServiceBasis({ basis, current }: { basis?: CrmFollowUpServiceBasis; current?: CrmActivity }) {
  const { text, time } = useLabels();
  if (!basis) return <p role="status">{text("回访创建时的服务依据未留存或当前不可核实。历史对应版本保持待核，不用当前服务补成创建依据。",
    "The service basis at follow-up creation was not retained or cannot currently be verified. Its historical version remains unverified. The current service cannot supply missing creation evidence.")}</p>;
  const same = current && current.id === basis.activityId && current.revision === basis.activityRevision
    && current.operationId === basis.activityOperationId && current.collaborationId === basis.collaborationId
    && JSON.stringify(current.source) === JSON.stringify(basis.source);
  const reference = basis.source.reference;
  return <div>
    <strong>{text("回访创建时的服务依据", "Service basis at follow-up creation")} · {basis.activityId} · v{basis.activityRevision}</strong>
    <p>{text("原服务登记操作", "Original service registration operation")} · {basis.activityOperationId}
      <br />{text("协作号", "Collaboration")} · {basis.collaborationId}
      <br />{text("原来源", "Original source")} · {reference.coreId} · {reference.objectType} · {reference.objectId}
      <br />{text("来源容器", "Source container")} · {reference.container ? reference.container.type + " · " + reference.container.id : text("待核", "Unverified")}
      <br />{text("创建时依据中的原单修订", "Source revision in the creation basis")} · {reference.revision ?? text("待核", "Unverified")}</p>
    <p>{text("来源事件", "Source event")} · {basis.source.eventId}
      <br />{text("创建时依据中的完成收据", "Completion receipt in the creation basis")} · {basis.source.receipt.type} · {basis.source.receipt.id}
      <br />{text("来源服务完成时点", "Source service completion time")} · {time(basis.source.occurredAt, "UTC")} · UTC</p>
    {current && <p role={same ? undefined : "status"}>{same
      ? text("本次当前服务记录与创建时留存依据相符。回访办理状态、财务结清和续租结果仍分别核实。",
        "The current service record matches the retained creation basis. Follow-up handling, financial clearance and renewal results remain separate checks.")
      : text("当前服务已与创建时依据不同。创建依据按留存值展示，不以当前版本替换历史，也不据此重新创建或派发。",
        "The current service differs from the creation basis. The retained basis is shown separately. Current data does not replace history or authorize another creation or dispatch.")}</p>}
    {(!reference.revision || !reference.container) && <p role="status">{text("创建时来源未带完整原单修订或容器，原单的完整历史关联继续待核。",
      "The retained source lacks an order revision or container. The complete historical order link remains unverified.")}</p>}
  </div>;
}
