/** 本人原单的履约投影。缺少原件时保留待核，预约时间和空数组不能证明实际取还。 */
import type { ClientOrderView } from "@rental-os/shared";
import type { WaitlistOrderSource } from "@rental-os/rental-core/clients/website";
import { useSite } from "../SiteContext";
import { CandidateComparison } from "./CandidateComparison";
import { knownMoney } from "../data/money";
import "./waitlist.css";

export function OrderProgress({ source, order, at }: { source?: WaitlistOrderSource;
  order: Pick<ClientOrderView, "id" | "orderNo" | "status" | "lines">; at(value: string): string }) {
  const { language } = useSite(), en = language === "en";
  const progress = source?.orderId === order.id ? source.progress : undefined;
  const time = (value?: string) => value && Number.isFinite(Date.parse(value)) ? at(value) : en ? "Pending verification" : "待核实";
  const lines = new Map(order.lines.map(line => [line.id, line]));
  const items = new Map(order.lines.map(line => [line.itemGroupId, line.itemGroupName]));
  const verified = progress && progress.orderNo === order.orderNo && progress.status === order.status
    && Number.isFinite(Date.parse(progress.observedAt)) && typeof progress.evidenceComplete === "boolean"
    && Array.isArray(progress.pickups) && Array.isArray(progress.returns) && Array.isArray(progress.warehouseReceipts)
    && progress.pickups.every(row => lines.has(row.orderLineId) && Number.isSafeInteger(row.quantity) && row.quantity > 0
      && Number.isFinite(Date.parse(row.pickedUpAt)) && Date.parse(row.pickedUpAt) <= Date.parse(progress.observedAt))
    && progress.returns.every(row => lines.has(row.orderLineId) && Number.isSafeInteger(row.quantity) && row.quantity > 0
      && Number.isFinite(Date.parse(row.returnedAt)) && Date.parse(row.returnedAt) <= Date.parse(progress.observedAt))
    && progress.warehouseReceipts.every(row => items.has(row.itemGroupId) && Number.isSafeInteger(row.quantity) && row.quantity > 0
      && Number.isFinite(Date.parse(row.receivedAt)) && Date.parse(row.receivedAt) <= Date.parse(progress.observedAt));
  const selected = source?.selection;
  const selection = source?.orderId === order.id && selected?.orderId === order.id && selected.stage === "consumed"
    && (source.source === "instant" ? selected.source === "instant"
      : selected.source === "intent" && selected.intentId === source.intentId && selected.revision === source.revision)
    ? selected : undefined;
  return <div className="personal-waitlist">
    {verified ? <section className="wait-item">
      <h5>{en ? "Actual collection and return" : "实际取还核对"}</h5>
      <p>{en ? "Observed at" : "截至时点"} · {time(progress.observedAt)}</p>
      {progress.pickups.map(row => <p key={row.sourceAllocationId + ":" + row.orderLineId}>
        {en ? "Collected" : "实际领取"} · {lines.get(row.orderLineId)!.itemGroupName} × {row.quantity}
        {" · "}{time(row.pickedUpAt)} · {en ? "Recorded" : "登记于"} {time(row.recordedAt)}
        <br />{en ? "Original order line" : "原订单行"} · {row.orderLineId} · {en ? "Pickup batch" : "原领取批次"} · {row.batchId}
      </p>)}
      {progress.returns.map(row => <p key={row.allocationId}>
        {en ? "Returned" : "原单实际归还"} · {lines.get(row.orderLineId)!.itemGroupName} × {row.quantity} · {time(row.returnedAt)}
        <br />{en ? "Original order line" : "原订单行"} · {row.orderLineId} · {en ? "Return batch" : "原归还批次"} · {row.batchId}
        {" · "}{en ? "Allocation" : "原分配"} · {row.allocationId}
      </p>)}
      {progress.warehouseReceipts.map(row => <p key={row.receiptId}>
        {en ? "Warehouse received" : "仓库实收到店"} · {items.get(row.itemGroupId)} × {row.quantity} · {time(row.receivedAt)}
        <br />{en ? "Original receipt" : "原接收"} · {row.receiptId}
      </p>)}
      {!progress.evidenceComplete && <p role="status">{en ? "Some fulfillment evidence is missing. Remaining collection and return details are unverified." : "履约依据尚不完整，其余实际取还仍待核实。"}</p>}
      {progress.evidenceComplete && !progress.pickups.length && !progress.returns.length && !progress.warehouseReceipts.length && <p>{en ? "No recorded collection or return in this snapshot." : "截至该时点暂无已记录的实际取还。"}</p>}
      {progress.carrierRentalStartAt && <p>{en ? "Rental handover start" : "原计租起点"} · {time(progress.carrierRentalStartAt)}</p>}
      {progress.carrierRentalDueAt && <p>{en ? "Rental return due" : "原计租应还"} · {time(progress.carrierRentalDueAt)}</p>}
      {order.status === "cancelled" && <p role="status">{progress.cancellation === "payment_timeout"
        ? (en ? "Cancelled after payment timeout" : "付款超时撤单") : progress.cancellation === "cancelled"
          ? (en ? "Order cancelled" : "订单已取消") : (en ? "Cancellation reason unverified" : "撤单原因待核实")}
        {" · "}{time(progress.cancelledAt)}</p>}
    </section> : <p>{en ? "Actual collection, return and cancellation details are pending verification." : "实际取还与撤单详情待核实。"}</p>}
    {selection && <details>
      <summary>{en ? "Compare the original selection" : "核对当时选择的完整方案"}</summary>
      <p>{en ? "Original quote" : "原报价"} · {selection.quote.quoteId} · {time(selection.quotedAt)}</p>
      <p>{en ? "Original quote expiry" : "原报价有效至"} · {time(selection.quote.expiresAt)}
        {" · "}{en ? "Original selection deadline" : "原方案办理截止"} · {time(selection.selectionExpiresAt)}</p>
      <p>{en ? "Payable at selection" : "原选择正式应付"} · {knownMoney(selection.quote.payableAmount, selection.quote.currency) ?? (en ? "Unverified" : "待核实")}
        {" · "}{en ? "Deposit" : "押金"} · {knownMoney(selection.quote.depositAmount, selection.quote.currency) ?? (en ? "Unverified" : "待核实")}
        {" · "}{en ? "Preauthorization" : "预授权"} · {knownMoney(selection.quote.preAuthAmount, selection.quote.currency) ?? (en ? "Unverified" : "待核实")}</p>
      {selection.quote.comparedQuoteId && selection.quote.difference != null && <p>{en ? "Payable difference from quote" : "较原报价的应付差额"}
        {" · "}{selection.quote.comparedQuoteId} · {knownMoney(selection.quote.difference, selection.quote.currency) ?? (en ? "Unverified" : "待核实")}</p>}
      <CandidateComparison demand={selection.demand} candidate={selection.candidate} productName={id => items.get(id)} />
    </details>}
    {source && !selection && <p role="status">{en ? "The original selection snapshot is unavailable. Review the original order and quote." : "原选择快照暂不可读，请按原订单和原报价核对。"}</p>}
  </div>;
}
