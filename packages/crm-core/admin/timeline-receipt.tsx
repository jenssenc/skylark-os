/** 服务及回访共用的原键读取。创建收据与对象当前状态分开，未知不产生新操作。 */
import { useState } from "react";
import { Button } from "@rental-os/platform-admin/ui";
import { CrmTimelineReceiptLookupSchema, type CrmTimelineReceipt } from "@rental-os/crm-core/timeline-contracts";
import { Reading, useLabels } from "./record-reading";
import { FollowUpServiceBasis } from "./followup-service-basis";

export function TimelineReceipt({ reference, scope }: { reference: Omit<CrmTimelineReceipt, "revision">; scope: string }) {
  const { text } = useLabels(), [open, setOpen] = useState(false);
  const activity = reference.action === "activity.recordService";
  const title = activity ? text("核对服务登记原结果", "Check the original service registration")
    : text("核对回访待办原结果", "Check the original follow-up creation");
  return <div>
    <Button aria-expanded={open} onClick={() => setOpen(value => !value)}>{title}</Button>
    {open && <Reading title={title} scope={scope} method="get" path={"/timeline-operations/" + encodeURIComponent(reference.operationId)}
      schema={CrmTimelineReceiptLookupSchema} matches={value => value.status === "unavailable"
        || value.receipt.operationId === reference.operationId && value.receipt.customerId === reference.customerId
        && value.receipt.action === reference.action && value.receipt.objectId === reference.objectId && value.receipt.revision === 1
        && (!activity || !value.serviceBasis)}
      unavailable={<p role="status">{text("原操作暂不可核实。保留原键，不重新登记或创建。",
        "The original operation cannot be verified. Keep its key. Do not register or create it again.")}</p>}>
      {value => value.status === "recorded" ? <>
        <p>{activity ? text("服务登记原收据已核实", "Original service registration receipt verified")
          : text("回访待办创建原收据已核实", "Original follow-up creation receipt verified")} · {value.receipt.operationId}</p>
        <p>{text("动作", "Action")} · {value.receipt.action} · {text("结果对象", "Result object")} · {value.receipt.objectId}
          {" · "}{text("创建修订", "Creation revision")} · {value.receipt.revision}</p>
        {!activity && <FollowUpServiceBasis basis={value.serviceBasis} />}
      </> : <p role="status">{text("原结果未知，请从原服务记录页核实，不会重发。",
        "The original result is unknown. Verify it on the original service page. No operation is resubmitted.")}</p>}
    </Reading>}
  </div>;
}
