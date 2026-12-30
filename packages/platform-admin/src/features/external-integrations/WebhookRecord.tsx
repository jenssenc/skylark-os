/** 原投递/回执的受权管理投影；读取和刷新不联网核对或执行业务，动作沿原键及服务权威。 */
import { ArrowDownLeft, RefreshCw, Send } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { ActionButton, ConfirmAction, DataTableStatus, DataTableText, Drawer, RecordFacts, type DataTableStatusTone } from "../../components/ui";
import { QueryState } from "../../shell";
import { useAdminRuntime } from "../../runtime";
import { canManageExternalIntegrations, useExternalIntegrationsApi } from "./client";
import { CommandError, useExternalCommand, useExternalText } from "./shared";
import styles from "./ExternalIntegrations.module.css";

export function useWebhookLabels() {
  const text = useExternalText();
  return {
    state: (value: string) => text(({ queued: "待投递", sending: "发送中", retry_wait: "等待有限重试", accepted: "已持久接收",
      rejected: "已拒绝", unknown: "结果待核", denied: "权限拒绝", expired: "已过期", manual: "待人工核对", pending: "业务待处理",
      succeeded: "业务成功", failed: "业务失败", not_observed: "业务未检查" } as Record<string, string>)[value] ?? value, value.replaceAll("_", " ")),
    reason: (value: string) => text(({ event_committed: "原事件已提交", transport_started: "运输已开始", durably_received: "接收方已持久保存报文",
      receiver_rejected: "接收方拒绝报文", transport_result_unknown: "发送结果尚未确认", transport_not_submitted: "已确认尚未提交到接收方",
      retry_exhausted: "已达到有限尝试次数", current_access_or_target_denied: "当前权限或原目标不可用", delivery_expired: "已超过接收时效",
      unsupported_version: "不支持原事件版本", original_receipt_observed: "已核对原回执", late: "迟到事件，待人工核对",
      sequence_gap: "断序事件，待人工核对" } as Record<string, string>)[value] ?? value, value.replaceAll("_", " "))
  };
}

export const stateTone = (value: string): DataTableStatusTone => {
  if (["accepted", "succeeded"].includes(value)) return "success";
  if (["sending", "queued"].includes(value)) return "info";
  if (["retry_wait", "unknown", "manual", "pending"].includes(value)) return "warning";
  if (["rejected", "denied", "failed"].includes(value)) return "error";
  return "neutral";
};

/** 列表和详情都须收到同一原投递的核对结果，HTTP 成功不等于已查到回执。 */
export async function lookupDelivery(api: ReturnType<typeof useExternalIntegrationsApi>, id: string) {
  const result = await api.reconcileWebhook(id);
  if (!result || typeof result !== "object" || !("id" in result) || result.id !== id
    || !("state" in result) || result.state !== "observed") throw new Error("receipt_not_observed");
}

export function WebhookRecord({ kind, id, narrow, onClose }: {
  kind: "deliveries" | "receipts"; id: string; narrow: boolean; onClose(): void;
}) {
  const runtime = useAdminRuntime(), api = useExternalIntegrationsApi(), text = useExternalText(), labels = useWebhookLabels();
  const lookup = useExternalCommand(true, "read_original_result"), processing = useExternalCommand();
  const epoch = runtime.currentSessionEpoch();
  const record = useQuery({ queryKey: ["external", epoch, "webhook-record", kind, id], queryFn: async ({ signal }) => {
    const active = AbortSignal.any([signal, runtime.currentSessionSignal()]);
    const current = () => !active.aborted && epoch === runtime.currentSessionEpoch() && runtime.getSession().sessionVerified
      && canManageExternalIntegrations(runtime.getSession().user);
    if (!current()) throw new DOMException("Webhook记录读取已失效", "AbortError");
    const result = kind === "deliveries" ? { kind: "delivery" as const, value: await api.delivery(id, active) }
      : { kind: "receipt" as const, value: await api.receipt(id, active) };
    if (!current()) throw new DOMException("Webhook记录读取已失效", "AbortError");
    if (result.value.id !== id) throw new Error("Webhook原记录编号不匹配");
    return result;
  }, gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false } });
  const refresh = async () => { await record.refetch({ throwOnError: true }); };
  const data = record.isSuccess ? record.data : undefined;
  const delivery = data?.kind === "delivery" ? data.value : undefined;
  const receipt = data?.kind === "receipt" ? data.value : undefined;
  const disabled = record.isFetching || lookup.busy || processing.busy;
  const status = (state: string) => <DataTableStatus variant="soft" tone={stateTone(state)}>{labels.state(state)}</DataTableStatus>;
  const readOnly = receipt?.recovery === "read_original_result";
  const title = kind === "deliveries" ? text("出站投递详情", "Outbound delivery details") : text("入站回执详情", "Inbound receipt details");
  return <Drawer open onClose={onClose} destroyOnHidden title={title}
    placement={narrow ? "bottom" : "right"} size={520} style={narrow ? { height: "min(85dvh, 640px)" } : undefined}
    footer={<div className={styles.actions}>
      <ActionButton variant="secondary" icon={<RefreshCw size={16} />} disabled={disabled}
        label={text("刷新原记录", "Refresh original record")} onAction={refresh} />
      {delivery?.recovery === "read_original_result" && <ActionButton variant="primary" disabled={disabled}
        label={text("查询原结果", "Read original result")} successLabel={text("已查到回执", "Receipt found")}
        onAction={() => lookup.run(() => lookupDelivery(api, id), refresh)} />}
      {receipt && ["accepted", "unknown"].includes(receipt.state) && <ConfirmAction tone="neutral" disabled={disabled || (!readOnly && processing.locked)}
        doneLabel={text("已收到处理状态", "Status received")}
        label={readOnly ? text("核对原结果", "Read original result") : text("处理已接收报文", "Process received message")}
        onConfirm={() => (readOnly ? lookup : processing).run(() => api.processWebhook(id), refresh)} />}
    </div>}>
    <QueryState loading={record.isPending} error={record.error} onRetry={refresh} hasData={Boolean(data)}>
      {data && <div className={styles.stack}>
        <CommandError value={lookup.error ?? processing.error} />
        <div className={styles.identityCell}>
          <span className="uxd-symbol" aria-hidden="true">{delivery ? <Send size={16} /> : <ArrowDownLeft size={16} />}</span>
          <DataTableText primary={data.value.id} secondary={text("原目标版本", "Target version") + " · v" + data.value.targetVersion} />
        </div>
        <RecordFacts layout="rows" items={[
          { key: "state", label: text("运输状态", "Transport"), value: status(delivery?.state ?? "accepted") },
          { key: "business", label: text("业务结果", "Business result"), value: status(delivery?.business ?? (receipt?.state === "accepted" ? "pending" : data.value.state)) },
          { key: "connectionId", label: text("原连接编号", "Connection ID"), value: data.value.connectionId },
          { key: "eventId", label: text("事件编号", "Event ID"), value: data.value.eventId },
          ...(delivery ? [
            { key: "attempt", label: text("尝试次数", "Attempts"), value: delivery.attempt },
            { key: "lastStatus", label: text("最近 HTTP 状态", "Last HTTP status"), value: delivery.lastStatus },
            { key: "recovery", label: text("恢复方式", "Recovery"), value: delivery.recovery === "read_original_result" ? text("仅查询原结果", "Read original result only")
              : delivery.recovery === "bounded_transport_retry" ? text("有限运输重试", "Bounded transport retry") : text("无需重试", "No retry") },
            { key: "originalReceiptId", label: text("接收方回执编号", "Recipient receipt ID"), value: delivery.originalReceiptId },
            { key: "nextAttemptAt", label: text("下次尝试", "Next attempt"), value: delivery.nextAttemptAt },
            { key: "expiresAt", label: text("接收时效截止", "Acceptance deadline"), value: delivery.expiresAt },
            { key: "reason", label: text("状态说明", "Reason"), value: labels.reason(delivery.reason) },
            { key: "reasonCode", label: text("原因代码", "Reason code"), value: delivery.reason },
          ] : []),
          ...(receipt ? [
            { key: "deliveryId", label: text("发送方投递编号", "Sender delivery ID"), value: receipt.deliveryId },
            { key: "receivedAt", label: text("接收时间", "Received"), value: receipt.receivedAt },
            { key: "finishedAt", label: text("业务结束时间", "Business finished at"), value: receipt.finishedAt },
          ] : []),
        ]} />
      </div>}
    </QueryState>
  </Drawer>;
}
