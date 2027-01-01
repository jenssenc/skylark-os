/** 沿本单原回执或供应方事件读取留据。缺结果保留原号，交付与计租另核原订单。 */
import { useState } from "react";
import { Col, Row } from "antd";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Form, Input, RecordDetailStack, RecordDisclosure, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { dispatchCarrierCallbackLookup, dispatchCarrierEvent, dispatchExternalProvider, dispatchExternalTime,
  type DispatchCarrierCallbackLookup, type DispatchCarrierCallbackResult } from "@rental-os/rental-core";
import { dispatchTime } from "./DispatchFacts";
import { carrierObservationLabels } from "./messages";
import { useDispatchRead, type DispatchWork } from "./useDispatch";

type Fields = { mode: "receipt" | "event"; receiptId: string; provider: string; eventId: string; direction?: "outbound" | "collection" };

function matchesCallback(value: DispatchCarrierCallbackResult, input: DispatchCarrierCallbackLookup) {
  if (!value || value.orderId !== input.orderId) return false;
  if (value.status !== "unknown" && (value.status !== "recorded" || value.review !== "original_order"
    || !dispatchCarrierCallbackLookup.safeParse({ orderId: value.orderId, receiptId: value.receiptId }).success
    || !dispatchExternalProvider.safeParse(value.provider).success || !["outbound", "collection"].includes(value.direction)
    || !dispatchExternalTime.safeParse(value.receivedAt).success || !dispatchCarrierEvent.safeParse(value.event).success
    || value.eventId !== value.event.eventId || Date.parse(value.receivedAt) < Date.parse(value.event.occurredAt))) return false;
  return "receiptId" in input ? "receiptId" in value && value.receiptId === input.receiptId
    : "provider" in value && value.provider === input.provider && "direction" in value && value.direction === input.direction
      && "eventId" in value && value.eventId === input.eventId;
}

export function DispatchCarrierCallbackRecord({ work, orderId, zone }: { work: DispatchWork; orderId: string; zone?: string }) {
  const { t, locale } = useLocale();
  const [fields, setFields] = useState<Fields>({ mode: "receipt", receiptId: "", provider: "", eventId: "" });
  const [requested, setRequested] = useState(false);
  const input = dispatchCarrierCallbackLookup.safeParse(fields.mode === "receipt"
    ? { orderId, receiptId: fields.receiptId.trim() }
    : { orderId, provider: fields.provider.trim(), eventId: fields.eventId.trim(), direction: fields.direction });
  const query = useDispatchRead(work, ["carrier-callback-original", orderId, input.success ? input.data : null], requested && input.success, async () => {
    if (!input.success) throw new Error(t("请核对原回执号或原供应方、方向及事件号。"));
    const next = await work.api.carrierCallbackOriginal(input.data);
    if (!matchesCallback(next, input.data)) throw new Error(t("承运回调原件不符，请保留原号并重新核对。"));
    return next;
  });
  const change = (patch: Partial<Fields>) => { work.check(); setRequested(false); setFields({ ...fields, ...patch }); };
  const read = async () => {
    work.check();
    if (!input.success) throw new Error(t("请核对原回执号或原供应方、方向及事件号。"));
    setRequested(true);
    await query.onRetry();
  };
  const view = query.value;
  const at = (value: string) => dispatchTime(value, zone, locale);
  return <RecordDisclosure title={t("核对原承运回调")}><RecordDetailStack>
    <Form layout="vertical" disabled={query.loading} onSubmitCapture={event => {
      event.preventDefault(); event.stopPropagation(); if (!query.loading) void read().catch(() => undefined);
    }}>
      <Row gutter={[16, 0]}>
        <Col xs={24} md={12}><Form.Item label={t("回调核对方式")}>
          <Select value={fields.mode} onChange={mode => change({ mode })} options={[
            { value: "receipt", label: t("按原回执号") }, { value: "event", label: t("按原供应方事件号") }
          ]} />
        </Form.Item></Col>
        {fields.mode === "receipt" ? <Col xs={24} md={12}><Form.Item label={t("原回执号（64 位 SHA-256）")}>
          <Input value={fields.receiptId} maxLength={64} onChange={event => change({ receiptId: event.target.value })} />
        </Form.Item></Col> : <>
          <Col xs={24} md={12}><Form.Item label={t("原供应方")}>
            <Input value={fields.provider} maxLength={80} onChange={event => change({ provider: event.target.value })} />
          </Form.Item></Col>
          <Col xs={24} md={12}><Form.Item label={t("承运方向")}>
            <Select value={fields.direction} placeholder={t("请选择承运方向")} onChange={direction => change({ direction })}
              options={[{ value: "outbound", label: t("承运去程") }, { value: "collection", label: t("承运返程") }]} />
          </Form.Item></Col>
          <Col xs={24} md={12}><Form.Item label={t("原事件号")}>
            <Input value={fields.eventId} maxLength={191} onChange={event => change({ eventId: event.target.value })} />
          </Form.Item></Col>
        </>}
      </Row>
      <ActionButton label={t("核对原承运回调")} disabled={!input.success} pending={query.loading} onAction={read} />
    </Form>
    {requested && <QueryState {...query}>{view && (view.status === "unknown"
      ? <Alert type="warning" title={t("原承运回调留据待核，请继续沿同一原号核对。")} />
      : <><Alert type="success" title={t("原承运回调已留据")} /><RecordFacts items={[
          { key: "receipt", label: t("原回执号"), value: view.receiptId, wide: true },
          { key: "order", label: t("原订单"), value: view.orderId, wide: true },
          { key: "provider", label: t("原供应方"), value: view.provider },
          { key: "direction", label: t("承运方向"), value: t(view.direction === "outbound" ? "承运去程" : "承运返程") },
          { key: "event", label: t("原事件号"), value: view.eventId, wide: true },
          { key: "status", label: t("承运观察状态"), value: t(carrierObservationLabels[view.event.status]) },
          { key: "occurred", label: t("发生时间"), value: at(view.event.occurredAt) },
          { key: "received", label: t("回调留据时间"), value: at(view.receivedAt) }
        ]} /></>)}</QueryState>}
    <p>{t("回调留据与供应方当前查询分别核对，原交付、计租及库存仍沿原订单和仓库验收办理。")}</p>
  </RecordDetailStack></RecordDisclosure>;
}
