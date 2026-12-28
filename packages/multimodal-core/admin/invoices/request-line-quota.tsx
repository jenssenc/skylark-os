/** 申请逐行核对原价税余额和争议上限；只复制原完整余额，不推算部分开票税额或自动占额。 */
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Form, QueryState, useCoreRequest, useCoreSession } from "@rental-os/platform-admin/core";
import { RecordFacts } from "@rental-os/platform-admin/ui";
import { BillingTotals } from "../../src/billing/contracts";
import { compare, fromMoney } from "../../src/billing/decimal";
import { InvoiceId, RedInvoiceQuotaSchema, type InvoiceRequest } from "../../src/invoices/contracts";
import { InvoiceQuotaReadSchema } from "../../src/invoices/quota-read-contracts";
import { invoicePath, useInvoiceNavigation } from "./shared";

export function invoiceRequestQuota(input: unknown, target: { kind: "blue" | "red"; id: string }) {
  if (target.kind === "blue") {
    const value = InvoiceQuotaReadSchema.parse(input);
    if (value.chargeId !== target.id || value.dispute && value.dispute.chargeId !== target.id) throw new Error("蓝票额度与原费用不一致");
    return { kind: "blue" as const, value };
  }
  const value = RedInvoiceQuotaSchema.parse(input);
  if (value.allocationId !== target.id) throw new Error("红冲额度与原蓝票分配不一致");
  return { kind: "red" as const, value };
}
export function withinSplitApproval(approved: InvoiceRequest, chargeId: string, amounts: BillingTotals) {
  const limit = approved.lines.find(line => line.chargeId === chargeId)?.amounts;
  return limit && (["net", "tax", "gross"] as const).every(field => compare(fromMoney(amounts[field]), fromMoney(limit[field])) <= 0);
}
export function invoiceRequestFullBalance(quota: ReturnType<typeof invoiceRequestQuota>, splitApproval?: InvoiceRequest) {
  const available = BillingTotals.safeParse(quota.value.available);
  if (!available.success || available.data.gross === "0.00") return undefined;
  if (quota.kind === "blue" && (quota.value.frozen || !quota.value.dispute || quota.value.dispute.availableGross !== available.data.gross)) return undefined;
  if (splitApproval && (quota.kind !== "blue" || !withinSplitApproval(splitApproval, quota.value.chargeId, available.data))) return undefined;
  return available.data;
}
export function InvoiceRequestLineQuota({ enterpriseId, line, splitApproval, disabled, onAmounts }: {
  enterpriseId: string; line: number; splitApproval?: InvoiceRequest; disabled: boolean; onAmounts(value: BillingTotals): void;
}) {
  const form = Form.useFormInstance(), colour = Form.useWatch("colour", form), chargeId = Form.useWatch(["lines", line, "chargeId"], form),
    originalAllocationId = Form.useWatch(["lines", line, "originalAllocationId"], form);
  const { request, queryKey } = useCoreRequest(), session = useCoreSession(), { can } = useInvoiceNavigation();
  const kind = colour === "blue" ? "blue" : colour === "red" ? "red" : undefined, id = kind === "blue" ? chargeId : originalAllocationId;
  const allowed = session.isCurrent("multimodal") && can("invoices:read"), valid = Boolean(kind && InvoiceId.safeParse(id).success && InvoiceId.safeParse(chargeId).success);
  const query = useQuery({ queryKey: [...queryKey, "invoice-request-line-quota", enterpriseId, kind, chargeId, id], enabled: allowed && valid,
    gcTime: 0, retry: false, staleTime: 0, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!kind) throw new Error("请先选择原申请类型");
      const raw = await request(invoicePath(enterpriseId, `${kind === "blue" ? "quotas" : "red-quotas"}/${encodeURIComponent(id)}`), { signal });
      signal.throwIfAborted();
      if (!session.isCurrent("multimodal") || !can("invoices:read")) throw new Error("当前票据读取权限已变化");
      return invoiceRequestQuota(raw, { kind, id });
    } });
  const ready = allowed && valid && query.isSuccess && query.isFetchedAfterMount && !query.isPlaceholderData && query.fetchStatus === "idle";
  const quota = ready ? query.data : undefined, full = quota ? invoiceRequestFullBalance(quota, splitApproval) : undefined;
  const limit = splitApproval?.lines.find(item => item.chargeId === chargeId)?.amounts;
  if (!allowed || !valid) return null;
  return <>
    {limit && <RecordFacts items={[
      { key: "splitNet", label: "本行分票未税上限", value: `CNY ${limit.net}` },
      { key: "splitTax", label: "本行分票税额上限", value: `CNY ${limit.tax}` },
      { key: "splitGross", label: "本行分票含税上限", value: `CNY ${limit.gross}` }
    ]} />}
    <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {quota && <RecordFacts items={[
        { key: "net", label: "原余额未税额", value: `CNY ${quota.value.available.net}` },
        { key: "tax", label: "原余额税额", value: `CNY ${quota.value.available.tax}` },
        { key: "gross", label: "原含税余额／负额差异", value: `CNY ${quota.value.available.gross}` },
        { key: "held", label: "原在途占用", value: `CNY ${quota.value.reserved.gross}` },
        ...(quota.kind === "blue" ? [
          { key: "disputed", label: "争议冻结含税额", value: quota.value.dispute ? `CNY ${quota.value.dispute.disputedGross}` : "争议来源未核实" },
          { key: "limit", label: "新增蓝票含税上限", value: quota.value.dispute ? `CNY ${quota.value.dispute.availableGross}` : "尚不能据此申请" }
        ] : [])
      ]} />}
      {quota?.kind === "blue" && (quota.value.frozen || quota.value.reasons.length > 0) && <Alert type="warning" title="原票据还有待处理事项" description={quota.value.reasons.join("；")} />}
      {quota?.kind === "blue" && quota.value.dispute && quota.value.dispute.availableGross !== quota.value.available.gross && <Alert type="info"
        title="本行须填写实际部分开票金额" description="原价税余额与无争议含税上限不同，请分别核实本次未税额、税额和价税合计。" />}
    </QueryState>
    {query.fetchStatus === "paused" && <Alert type="info" title="原额度读取暂停，恢复连接后重新核对" />}
    <Button disabled={disabled || query.fetchStatus !== "idle"} onClick={() => query.refetch({ throwOnError: true })}>刷新本行原额度</Button>
    {full && <Button disabled={disabled} onClick={() => {
      if (!ready || !session.isCurrent("multimodal") || !can("invoices:read") || form.getFieldValue("colour") !== kind || form.getFieldValue(["lines", line, "chargeId"]) !== chargeId
        || kind === "red" && form.getFieldValue(["lines", line, "originalAllocationId"]) !== id) throw new Error("原申请行已变化，请重新核对额度");
      onAmounts(full);
    }}>采用当前完整价税余额</Button>}
  </>;
}
