/** 嵌入原票据表单；上传、核对和下载沿公共附件寿命，引用仍由原登记动作保存。 */
import { useState, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, QueryState, Select, useCoreRequest, useCoreSession } from "@rental-os/platform-admin/core";
import { useInvoiceNavigation } from "./shared";
import { FormSection, RecordFacts } from "@rental-os/platform-admin/ui";
import { InvoiceAttachments, useOriginalAttachmentConnection, type AttachmentActivity } from "../attachments";
import { invoiceAttachmentScope, loadInvoiceAttachmentTargets, validInvoiceAttachmentOrigin, type InvoiceAttachmentOrigin } from "./attachment-targets";

type PanelProps = Pick<ComponentProps<typeof InvoiceAttachments>, "disabled" | "readOnly" | "onActivityChange" | "onSelect">;
type Props = PanelProps & { origin: InvoiceAttachmentOrigin; references?: readonly { attachmentId: string; fileName: string }[] };
export function InvoiceFormAttachments(props: Props) {
  return <OriginalAttachments key={invoiceAttachmentScope(props.origin)} {...props} />;
}
function OriginalAttachments({ origin, references, ...panel }: Props) {
  const { queryKey, request } = useCoreRequest(), [selected, setSelected] = useState<string>();
  const [activity, setActivity] = useState<AttachmentActivity>({ dirty: false, busy: false });
  const session = useCoreSession(), { can } = useInvoiceNavigation(), tenantId = session.data?.tenantId;
  const readable = () => session.isCurrent("multimodal") && can("invoices:read");
  const valid = validInvoiceAttachmentOrigin(origin), scope = invoiceAttachmentScope(origin);
  const query = useQuery({ queryKey: [...queryKey, "invoice-attachment-targets", scope], enabled: valid && !!tenantId && readable(),
    gcTime: 0, retry: false, staleTime: 0, refetchOnMount: "always", refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!tenantId || !readable()) throw new Error("当前无法核对票据附件归属");
      const targets = await loadInvoiceAttachmentTargets(origin, request, signal, tenantId);
      if (!readable()) throw new Error("当前原票据读取权限已变化");
      return targets;
    } });
  const targetKey = (target: { scene: string; id: string }) => `${target.scene}:${target.id}`;
  if (!tenantId || !readable()) return null;
  const targets = valid && query.isSuccess && query.isFetchedAfterMount && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const target = selected ? targets?.find(value => targetKey(value) === selected) : targets?.[0];
  return <FormSection title={panel.readOnly ? "核对已保存的原文件" : "真实票据原文件"}>
    {references?.length ? <RecordFacts items={references.map(value => ({ key: value.attachmentId, label: value.fileName, value: value.attachmentId }))} /> : null}
    {!valid ? <Alert type="info" title="先填写原费用关联" description="原申请和费用读取成功后，可向其原对象上传或核对票据文件。" />
      : query.fetchStatus === "paused" ? <Alert type="info" title="附件归属读取暂停，恢复连接后请重新核对" />
      : <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
        {targets && <>
          {!target && <Alert type="warning" title="原归属已变化，请重新选择附件归属" />}
          <Select aria-label="附件原归属" value={target && targetKey(target)} disabled={panel.disabled || activity.busy || activity.dirty}
            options={targets.map(value => ({ value: targetKey(value), label: `${value.scene === "invoice_book" ? "原账簿" : value.scene === "invoice_request" ? "原申请" : "原业务"} · ${value.id}` }))} onChange={setSelected} />
          {target && <ConnectedAttachments key={targetKey(target)} {...panel} target={target} invoiceBookId={origin.bookId} onActivityChange={value => { setActivity(value); panel.onActivityChange(value); }} />}
        </>}
      </QueryState>}
  </FormSection>;
}
function ConnectedAttachments(props: Omit<ComponentProps<typeof InvoiceAttachments>, "connection">) {
  const connection = useOriginalAttachmentConnection(props.target);
  return <InvoiceAttachments {...props} connection={connection} />;
}
