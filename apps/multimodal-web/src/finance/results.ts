/** 账票回链只取正式端口已核对的当次收据。新建的付款单、退款和开票申请均不能从当前表单或列表首项推断。 */
import { z } from "zod";
import { ClientError, type ClientAction, type ClientOperationReference, type ClientOperationResult, type ClientPageRequest, type ClientRoute } from "@rental-os/platform-client-contracts";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";

const targets = {
  "claim-coupon": "coupon", "exchange-points": "coupon",
  "confirm-statement": "statement", "dispute-statement": "statement", "decide-statement-lines": "review",
  "prepare-payment": "payment_order", "confirm-payment": "payment_order", "submit-transfer": "movement",
  "create-refund-draft": "refund", "submit-refund-application": "application", "withdraw-refund-application": "application",
  "prepare-prepaid-refund": "refund", "prepare-prepaid-carryover": "carryover",
  "confirm-prepaid-carryover": "carryover", "cancel-prepaid-carryover": "carryover",
  "submit-invoice": "request", "revise-invoice-request": "request", "submit-invoice-request": "request", "withdraw-invoice-request": "request"
} as const;
type Kind = typeof targets[keyof typeof targets];
const destinations: Record<Kind, [string, string]> = {
  carryover: ["finance-prepaid-carryover", "查看原结转方案、双方确认及执行记录"],
  coupon: ["finance-benefits", "核对本企业当前券与积分"],
  statement: ["finance-statement", "查看原账单"], review: ["finance-statement-line-review", "核对原账单逐行反馈"],
  payment_order: ["finance-payment-order", "核对原付款单与到账进度"], movement: ["finance-movement", "核对原款项与核销进度"],
  refund: ["finance-refund-applications", "查看原退款草稿与申请记录"], application: ["finance-refund-application", "查看本次退款申请"],
  request: ["finance-invoice-request", "查看本次开票申请"]
};
export const financialAction = (id: string): id is keyof typeof targets => Object.hasOwn(targets, id);
const id = z.string().uuid(), revision = z.number().int().positive();
const base = z.object({ enterpriseId: id, customerId: id });
const invoiceReference = base.extend({ kind: z.literal("invoice-charge"), id, relatedId: id });

// 修订的目标包含所选费用，而提交或撤回以第一笔费用定位。结果未知时按同一原申请互斥，不能因换行取得新操作号。
export function invoiceRequestKey(reference: ClientOperationReference) {
  if (reference.coreId !== "multimodal" || !["revise-invoice-request", "submit-invoice-request", "withdraw-invoice-request"].includes(reference.actionId)) return;
  try {
    const target = invoiceReference.parse(JSON.parse(reference.targetId));
    return JSON.stringify([target.enterpriseId, target.customerId, target.relatedId]);
  } catch { return; }
}
export function pendingInvoice(request: ClientPageRequest, pending: readonly ClientOperationReference[]) {
  const { enterpriseId, customerId, id } = request.params;
  const key = JSON.stringify([enterpriseId, customerId, id]);
  return pending.some(row => invoiceRequestKey(row) === key);
}

const receipt = base.extend({ operationId: id, recordId: id, revision, kind: z.string() });
const benefitReceipt = z.object({ operationId: id, coupon: base.extend({ id, name: z.string(), ruleVersion: z.number().int() }) });
const application = z.object({ operationId: id, application: base.extend({ id, revision }) });
const carryover = z.object({ operationId: id, prepaid: z.object({ record: base.extend({ id, revision }) }) });
const review = z.object({ operationId: id, record: z.object({ id, revision, enterpriseId: id, counterpartyId: id }) });
const link = Symbol("financial-result");
const accessDenied = Symbol("financial-write-denied");
export function pendingFinanceMessage(value: ClientOperationResult) {
  if (value.status !== "unknown" || value.reference.coreId !== "multimodal" || !financialAction(value.reference.actionId)) return;
  if (accessDenied in value && value[accessDenied] === true)
    return "提交时未通过权限核对。尚未取得原操作收据，请核对当前货主身份和办理权限后按原操作号查询，勿重复提交。";
  if (value.reference.actionId === "submit-transfer")
    return "尚未查到转账凭证的原收据。请按原操作号查询，勿重复提交。实际到账请向收款企业核实。";
}
interface ResultLink { label: string; route: string; params: Record<string, string>; summary: string }
export function financialResult(value: ClientOperationResult): ResultLink | undefined {
  if (value.status === "recorded" && value.reference.coreId === "multimodal" && financialAction(value.reference.actionId))
    return (value as ClientOperationResult & { [link]?: ResultLink })[link];
}

function source(raw: unknown, kind: Kind) {
  if (kind === "carryover") {
    const { operationId, prepaid: { record } } = carryover.parse(raw);
    return { operationId, enterpriseId: record.enterpriseId, customerId: record.customerId, recordId: record.id, revision: record.revision };
  }
  if (kind === "review") {
    const { operationId, record } = review.parse(raw);
    return { operationId, enterpriseId: record.enterpriseId, customerId: record.counterpartyId, recordId: record.id, revision: record.revision };
  }
  if (kind === "application") {
    const { operationId, application: row } = application.parse(raw);
    return { operationId, enterpriseId: row.enterpriseId, customerId: row.customerId, recordId: row.id, revision: row.revision };
  }
  const row = receipt.parse(raw);
  if (row.kind !== kind) throw new ClientError("unavailable");
  return row;
}

// 原端口先核原操作、客户范围、对象与结果方向。仅在准备和回查各自的调用内观察同一次响应，既不补查又不保存业务正文。
function observe(http: OrdersClientRequest, make: Factory, routeId: string, actionId: keyof typeof targets) {
  let raw: unknown;
  let denied = false;
  const selected = make({ async request(path, input, life) {
    const value = await http.request(path, input, life).catch(error => {
      // 客户会话只传递拒绝类别。不能将其当成 Core 的确定拒绝收据，也不能释放原号。
      if (input.method === "post" && error instanceof ClientError && error.code === "denied") denied = true;
      throw error;
    });
    life.assertCurrent();
    // 旧余款退款收据缺合同时原端口还会复查款项。复权读取不能覆盖原收据。
    if (input.method === "post") raw = value;
    else if (value && typeof value === "object" && "receipt" in value) raw = value.receipt;
    return value;
  } }).find(route => route.id === routeId)?.actions?.find(action => action.id === actionId);
  if (!selected) throw new ClientError("unavailable");
  const checked = (value: ClientOperationResult): ClientOperationResult => {
    if (value.status === "unknown" && denied) {
      const pending = { ...value, [accessDenied]: true };
      return pending;
    }
    if (value.status !== "recorded") return value;
    const kind = targets[actionId], [route, label] = destinations[kind];
    if (value.reference.actionId !== actionId || value.reference.routeId !== routeId) throw new ClientError("unavailable");
    // 领取和兑换收据只给当时的券与规则版本，不是券的当前修订或状态。
    if (kind === "coupon") {
      const { operationId, coupon } = benefitReceipt.parse(raw);
      if (operationId !== value.reference.operationKey) throw new ClientError("unavailable");
      const params = { enterpriseId: coupon.enterpriseId, customerId: coupon.customerId, couponId: coupon.id };
      const summary = coupon.name + " · 原券规则第 " + coupon.ruleVersion + " 版 · 券号 " + coupon.id;
      const verified = { ...value, [link]: { route, label, params, summary } satisfies ResultLink };
      return verified;
    }
    const { operationId, recordId, revision, customerId, enterpriseId } = source(raw, kind);
    if (operationId !== value.reference.operationKey)
      throw new ClientError("unavailable");
    const params = { enterpriseId, customerId, [kind === "refund" ? "refundId" : "id"]: recordId };
    const summary = "原单据 " + recordId + " · 原修订 " + revision;
    const verified = { ...value, [link]: { route, label, params, summary } satisfies ResultLink };
    return verified;
  };
  return { selected, checked };
}

type Factory = (http: OrdersClientRequest) => readonly ClientRoute[];
export function withFinanceResults(http: OrdersClientRequest, make: Factory): ClientRoute[] {
  return make(http).map(route => ({ ...route, actions: route.actions?.map((action): ClientAction => {
    const actionId = action.id;
    if (!financialAction(actionId)) return action;
    return { ...action, async prepare(...args) {
      const { selected, checked } = observe(http, make, route.id, actionId);
      const prepared = await selected.prepare(...args);
      return { reference: prepared.reference, async execute(life) {
        const result = await prepared.execute(life);
        life.assertCurrent();
        return checked(result);
      } };
    }, async readReceipt(reference, scope, life) {
      const { selected, checked } = observe(http, make, route.id, actionId);
      const result = await selected.readReceipt(reference, scope, life);
      life.assertCurrent();
      return checked(result);
    } };
  }) }));
}
