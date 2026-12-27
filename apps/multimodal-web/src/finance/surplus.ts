/** 退款和结转只核对同一客户的原款项与原方案。余额、冲销和实际退还由财务端口裁定。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientOperationReference, type ClientPageData, type ClientPageRequest, type ClientRoute } from "@rental-os/platform-client-contracts";
import { PREPAID_CLIENT_ACTIONS as actions } from "@rental-os/multimodal-core/client-prepaid-balances";
import { createSettlementsClientPort, type FinanceClientRequest } from "@rental-os/multimodal-core/client-settlements";

const id = z.string().uuid(), owner = z.object({ enterpriseId: id, customerId: id });
const business = z.object({ kind: z.enum(["transport", "service"]), id });
const payment = owner.extend({ movementId: id, business });
const ordinary = payment.extend({ sourceId: id, allocationId: id.nullable() });
const surplus = payment.extend({ status: z.literal("ready"), maximumAmount: z.string(), refundReady: z.boolean(),
  unallocatedAmount: z.string().nullable(), corrections: z.array(z.object({ allocationId: id, chargeId: id, amount: z.string() })) });
const plan = z.object({ record: payment.extend({ id, revision: z.number().int().positive() }) });
const movement = z.object({ id, amount: z.string(), actualPayer: z.string(), actualPayee: z.string(), occurredAt: z.string().datetime(),
  reservedRefundAmount: z.string(), refundedAmount: z.string(), business: business.nullable(), state: z.literal("confirmed") });
const regular = "create-refund-draft";
const recordAction = (action: string) => action === actions.confirm || action === actions.cancel;
export const surplusAction = (action: string) => recordAction(action) || action === actions.prepare || action === actions.refund || action === regular;

// 普通退款沿用原选择的同一次款项响应。余款依据不含付款人，须以同一客户、合同和款项另查原收款。
export function withPaymentSource(http: FinanceClientRequest, load?: ClientRoute["load"]): ClientRoute["load"] {
  return async (request, scope, life) => {
    let raw: unknown;
    const port = createSettlementsClientPort({ async request(path, options, current) {
      life.assertCurrent();
      if (life !== current || options.method !== "get" || raw !== undefined) throw new ClientError("denied");
      raw = await http.request(path, options, current);
      life.assertCurrent(); return raw;
    } });
    const page = await (load ?? port.refund)(request, scope, life); life.assertCurrent();
    if (!page.actionBasis) return page;
    const { params } = request, target = owner.parse(params);
    const basis = (load ? surplus : ordinary).parse(JSON.parse(page.actionBasis));
    if (basis.enterpriseId !== target.enterpriseId || basis.customerId !== target.customerId) throw new ClientError("unavailable");
    const items: ClientItem[] = [];
    if ("corrections" in basis) {
      if (basis.movementId !== params.movementId || basis.business.id !== params.businessId || basis.business.kind !== params.businessKind)
        throw new ClientError("unavailable");
      await port.movement({ params: { ...target, id: basis.movementId }, search: "" }, scope, life); life.assertCurrent();
      items.push({ id: "original-contract", title: "原合同 " + basis.business.id,
        detail: basis.unallocatedAmount === null ? "未核销金额待核" : "未核销 " + basis.unallocatedAmount + " 元" });
      for (const row of basis.corrections) items.push({ id: "allocation-" + row.allocationId, title: "余款依据中的核销冲回 " + row.amount + " 元",
        detail: "原分配 " + row.allocationId + " · 原费用 " + row.chargeId });
    } else {
      if (basis.movementId !== params.id || basis.sourceId !== params.sourceId || basis.allocationId !== (params.allocationId ?? null))
        throw new ClientError("unavailable");
      items.push({ id: "refund-choice", title: "原合同 " + basis.business.id,
        detail: "核准依据 " + basis.sourceId + (basis.allocationId ? " · 核销分配 " + basis.allocationId : " · 未核销款项") },
        { id: "movement", title: "返回原款项", destination: { routeId: "finance-movement", params: { ...target, id: basis.movementId } } });
    }
    const row = movement.parse(raw);
    if (row.id !== basis.movementId || load && (row.business?.kind !== basis.business.kind || row.business.id !== basis.business.id))
      throw new ClientError("unavailable");
    return { ...page, items: [
      { id: "payment-origin", title: "原付款人和收款方", detail: row.actualPayer + " → " + row.actualPayee + " · " + row.amount + " 元 · " + row.occurredAt },
      { id: "payment-refunds", title: "原款项 " + row.id, detail: "已退 " + row.refundedAmount + " 元 · 退款占用 " + row.reservedRefundAmount + " 元" },
      ...page.items, ...items] };
  };
}

const location = owner.extend({ kind: z.enum(["movement", "business"]), id, relatedId: id.optional(), businessKind: business.shape.kind.optional() });
// 普通退款以款项定位，余款还带合同。结果未明时按同一原款项互斥，确认和撤回则按同一方案互斥。
export function surplusKey(ref: ClientOperationReference) {
  if (ref.coreId !== "multimodal" || !surplusAction(ref.actionId)) return;
  try {
    const target = location.parse(JSON.parse(ref.targetId)), changing = recordAction(ref.actionId);
    if (target.kind !== (changing ? "business" : "movement") || changing && !target.relatedId) return;
    return JSON.stringify([target.enterpriseId, target.customerId, target.kind, changing ? target.relatedId : target.id]);
  } catch { return; }
}

export function matchesSurplus(ref: ClientOperationReference, request: ClientPageRequest) {
  try {
    const target = location.parse(JSON.parse(ref.targetId)), { params } = request, raw = JSON.parse(request.actionBasis ?? "null");
    if (!surplusKey(ref) || target.enterpriseId !== params.enterpriseId || target.customerId !== params.customerId) return false;
    const same = (row: z.infer<typeof payment>) => row.enterpriseId === target.enterpriseId && row.customerId === target.customerId;
    if (recordAction(ref.actionId)) {
      const { record } = plan.parse(raw);
      return same(record) && record.id === params.id && record.id === target.relatedId && record.business.id === target.id
        && record.business.kind === target.businessKind;
    }
    if (ref.actionId === regular) {
      const basis = ordinary.parse(raw);
      return same(basis) && target.id === params.id && basis.movementId === target.id && basis.sourceId === params.sourceId
        && basis.allocationId === (params.allocationId ?? null);
    }
    const basis = surplus.parse(raw);
    return same(basis) && target.id === params.movementId && basis.movementId === target.id && basis.business.kind === params.businessKind
      && basis.business.id === params.businessId && target.relatedId === params.businessId && target.businessKind === params.businessKind
      && (ref.actionId !== actions.refund || basis.refundReady);
  } catch { return false; }
}

export function surplusReview(action: string, request: ClientPageRequest, page: ClientPageData, values: Readonly<Record<string, string>>) {
  const rows = page.items;
  const refund = action === actions.refund || action === regular;
  const confirm = action === actions.cancel ? "确认撤回未执行的原结转方案，保留历史和原银行收款。"
    : action === actions.confirm ? "确认本方同意这份结转方案。双方确认后仍须财务执行。"
    : refund ? "已核对原付款来源和金额，只保存退款草稿，后续还须提交申请。" : "只准备同一企业和客户的结转方案，双方仍须确认。";
  const lines = rows.filter(row => !row.destination && !row.id.startsWith("history-")).map(row => [row.title, row.status, row.detail].filter(Boolean).join(" · "));
  if (recordAction(action)) {
    let original;
    try { original = plan.parse(JSON.parse(page.actionBasis ?? "null")).record; } catch { return { confirm, problem: "请重新核对原结转方案。" }; }
    if (original.id !== request.params.id || original.enterpriseId !== request.params.enterpriseId || original.customerId !== request.params.customerId)
      return { confirm, problem: "当前企业或结转方案已变化。" };
    lines.unshift("方案 " + original.id + " · 第 " + original.revision + " 版", "原合同 " + original.business.id + " · 原款项 " + original.movementId);
  } else {
    if (!rows.some(row => row.id === "payment-origin")) return { confirm, problem: "请先核对原付款来源。" };
    const input = values.amount ?? "";
    if (!/^(0|[1-9][0-9]{0,23})(\.[0-9]{1,2})?$/u.test(input) || /^0(\.0{1,2})?$/u.test(input))
      return { confirm, lines, problem: "请填写大于零的金额，最多保留两位小数。" };
    lines.push((refund ? "申请退款 " : "拟结转 ") + input + " 元");
    if (refund) {
      if (!values.reason?.trim()) return { confirm, lines, problem: "请填写退款原因。" };
      lines.push("退款原因 · " + values.reason);
    }
  }
  if (!values.evidence?.trim()) return { confirm, lines, problem: "请填写本次办理依据。" };
  return { confirm, lines };
}
