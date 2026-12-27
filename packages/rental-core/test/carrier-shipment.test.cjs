"use strict";

/** 用原控制器核对同一订单的分页投影与详情。只替换查询端口，不写业务库。 */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { validateSync } = require("class-validator");
const { RentalCoreController } = require("../dist/http-core.controller.js");
const { ListRentalOrdersQueryDto } = require("../dist/order-request.dto.js");

const request = { user: { tenantId: "tenant" } };
const query = { page: 1, pageSize: 10, shipment: "all" };
const start = "2026-01-02T00:00:00.000Z";
const end = "2026-01-03T00:00:00.000Z";
function event(type, at) {
  return { orderId: "order", type, occurredAt: new Date(at), trackingNumber: "same-number",
    carrierName: "carrier", evidenceFileAssetIds: ["proof"] };
}
const sent = event("outbound_dispatched", "2026-01-01T00:00:00.000Z");
const signed = event("customer_signed", start);
const returned = event("customer_handoff", end);

function fixture(events, actualRentalStartAt = start, total = 1) {
  const order = { id: "order", fulfillmentMode: "carrier_shipping", actualRentalStartAt };
  const service = {
    getOrder: async () => order,
    queryOrders: async () => ({ items: [order], page: 1, pageSize: 10, total }),
    resolveWorkspaceId: () => "authorized"
  };
  const prisma = { rentalCarrierShipmentEvent: {
    async findMany({ where, orderBy }) {
      assert.equal(where.tenantId, request.user.tenantId);
      assert.equal(where.workspaceId, "authorized");
      assert.deepEqual(where.orderId, orderBy[0].occurredAt === "asc" ? "order" : { in: ["order"] });
      return orderBy[0].occurredAt === "asc" ? events : [...events].reverse();
    }
  } };
  return new RentalCoreController(service, null, null, null, null, null, prisma);
}

test("寄送列表与详情沿同一整单凭证核对计租，摘要不传凭证编号", async () => {
  for (const [events, actual, expected] of [
    [[sent], null, "awaiting_signature"],
    [[sent, signed], start, "started"],
    [[sent, signed, returned], start, "stopped"],
    [[sent, signed, returned], end, undefined],
    [[sent, signed, { ...returned, occurredAt: signed.occurredAt }], start, undefined],
    [[sent, signed, { ...returned, evidenceFileAssetIds: [" "] }], start, undefined],
    [[sent, { ...signed, evidenceFileAssetIds: [] }], start, undefined],
    [[sent, signed, signed], start, undefined],
    [[sent, signed, returned, returned], start, undefined],
    [[signed, returned], start, undefined]
  ]) {
    const api = fixture(events, actual);
    const page = await api.orders(request, query);
    const details = await api.listCarrierShipmentEvents(request, "order");
    assert.equal(page.shipments.length, events.length);
    assert.equal(details.length, events.length);
    for (const item of [...details, ...page.shipments]) assert.equal(item.billingStage, expected);
    for (const item of page.shipments) {
      assert.equal("evidenceFileAssetIds" in item, false);
      assert.equal("hasEvidence" in item, false);
    }
  }
});

test("同号往返各按最新事件筛选，范围含起点不含终点，计租保留另一方向的依据", async () => {
  const api = fixture([sent, signed, returned]);
  const filter = { ...query, shipmentUpdatedFrom: start, shipmentUpdatedBefore: end };
  const page = await api.orders(request, filter);
  assert.deepEqual(page.shipmentWindow, { from: start, before: end });
  assert.deepEqual(page.shipments.map(item => item.type), ["customer_signed", "outbound_dispatched"]);
  assert.equal(page.shipments[0].billingStage, "stopped");
  const inbound = await api.orders(request, { ...query, shipment: "return" });
  assert.deepEqual(inbound.shipments.map(item => item.type), ["customer_handoff"]);
  assert.equal(inbound.shipments[0].billingStage, "stopped");
  await assert.rejects(api.orders(request, { ...filter, shipmentUpdatedFrom: sent.occurredAt.toISOString(),
    shipmentUpdatedBefore: start }), { status: 409 });
  await assert.rejects(fixture([sent, signed], start, 2).orders(request, query), { status: 409 });
});

test("拒绝不完整日期、无方向、逆序和越出原履约地点的读取", async () => {
  const api = fixture([sent]);
  const validate = value => validateSync(Object.assign(new ListRentalOrdersQueryDto(), { shipmentUpdatedFrom: value }));
  assert.equal(validate(start).length, 0);
  assert.ok(validate("2026-01-01T00:00:00").length);
  assert.ok(validate("2026-02-30T00:00:00Z").length);
  await assert.rejects(api.orders(request, { ...query, shipmentUpdatedFrom: start }), { status: 400 });
  await assert.rejects(api.orders(request, { shipmentUpdatedFrom: start, shipmentUpdatedBefore: end }), { status: 400 });
  await assert.rejects(api.orders(request, { ...query, shipmentUpdatedFrom: end, shipmentUpdatedBefore: start }), { status: 400 });
  const other = { ...request, headers: { "x-rental-location-id": "other" } };
  await assert.rejects(api.listCarrierShipmentEvents(other, "order"), { status: 403 });
});
