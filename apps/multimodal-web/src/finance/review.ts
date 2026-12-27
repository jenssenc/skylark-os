/** 提交前的核对只展示本次获权单据和用户输入，不计算余额、税额或付款结果。 */
import { z } from "zod";
import type { ClientItem, ClientPageData, ClientPageRequest } from "@rental-os/platform-client-contracts";
import { selectedInvoiceLine } from "./decisions";
import { financialAction } from "./results";
import { offerReview } from "./benefits";

const id = z.string().uuid(), charge = z.object({ chargeId: id });
const statement = z.object({ statement: z.object({ id, enterpriseId: id, counterpartyId: id, direction: z.literal("receivable"),
  lines: z.array(charge).min(1).max(200) }) });
const invoice = z.object({ enterpriseId: id, customerId: id, business: z.object({ id, kind: z.enum(["transport", "service"]) }),
  requireAmounts: z.boolean().optional(), mergeAnchorId: id.optional(),
  lines: z.array(charge.extend({ requireAmounts: z.boolean().optional() })).min(1).max(100) });
const amount = /^(0|[1-9][0-9]{0,23})(\.[0-9]{1,2})?$/u;
const fixed = /^(0|[1-9][0-9]{0,23})\.[0-9]{2}$/u;
const titles = ["未税", "税额", "含税"];
const fields = ["net", "tax", "gross"];
type Values = Readonly<Record<string, string>>;
interface Review { confirm: string; lines?: string[]; problem?: string; expiresAt?: number }
const describe = (item: ClientItem) => [item.title, item.status, item.detail].filter(Boolean).join(" · ");

// 单笔和合票均以已核的原业务、费用顺序为准。找不到原行或定位不唯一时仅允许回到原业务重新选择。
export function amountSource(actionId: string, page: ClientPageData, { params }: ClientPageRequest) {
  const reviewing = actionId === "decide-statement-lines";
  if (!reviewing && actionId !== "submit-invoice") return;
  const merged = !reviewing && Boolean(params.mergeAnchorId);
  let raw: unknown;
  try { raw = JSON.parse(page.actionBasis ?? "null"); } catch { return; }
  const review = reviewing ? statement.safeParse(raw).data?.statement : undefined;
  const selection = reviewing ? undefined : invoice.safeParse(raw).data;
  if (reviewing ? !review || review.id !== params.id || review.enterpriseId !== params.enterpriseId || review.counterpartyId !== params.customerId
    : !selection || selection.enterpriseId !== params.enterpriseId || selection.customerId !== params.customerId
      || selection.business.kind !== params.businessKind || selection.business.id !== params.businessId || selection.mergeAnchorId !== params.mergeAnchorId
      || (merged ? selection.lines.length < 2 || selection.lines[0].chargeId !== params.mergeAnchorId || selection.lines.some(row => row.requireAmounts === undefined)
        : selection.lines.length !== 1 || selection.requireAmounts === undefined)
      || selection.lines.map(line => line.chargeId).join(",") !== (merged ? params.selected : params.chargeId)) return;
  const lines = selection?.lines ?? review!.lines;
  const lookup = new Map(page.items.map(item => [item.id, item]));
  if (lookup.size !== page.items.length || new Set(lines.map(line => line.chargeId)).size !== lines.length) return;
  const items: ClientItem[] = [];
  for (const row of lines) {
    const item = lookup.get((merged ? "selected-" : "") + row.chargeId);
    if (!item) return;
    items.push(item);
  }
  return { items, selection, reviewing, merged, lines };
}

export function enteredRows(text: string, count: number, reviewing: boolean) {
  const rows = new Map<number, string[]>();
  for (const row of text.split("\n")) {
    if (!row) continue;
    const [number, first, ...rest] = row.split("|"), index = Number(number) - 1;
    if (!/^[1-9]\d*$/u.test(number) || index >= count || rows.has(index) || (reviewing ? !rest.length : rest.length !== 2)) return;
    rows.set(index, reviewing ? [first, rest.join("|")] : [first, ...rest]);
  }
  return Array.from({ length: count }, (_, index) => rows.get(index) ?? Array<string>(reviewing ? 2 : 3).fill(""));
}

function lineReview(action: string, page: ClientPageData, request: ClientPageRequest, values: Values) {
  const source = amountSource(action, page, request);
  const confirm = action === "submit-invoice" ? "已核对销售方、购方及各行申请金额。提交后待企业审核。"
    : "已逐行核对认可金额及异议依据。本次只保存逐行反馈，付款另行办理。";
  const invalid = { confirm, problem: "暂不能核对选中的原费用，请重新读取后选择。" };
  if (!source) return invalid;
  const { reviewing, merged, selection, items } = source;
  const entries = enteredRows(values[reviewing ? "lines" : "lineAmounts"] ?? "", items.length, reviewing);
  if (!entries || (!reviewing && (merged ? fields.some(key => values[key]) : values.lineAmounts))) return invalid;
  const lines: string[] = [];
  for (const [i, item] of items.entries()) {
    if (reviewing) {
      const [accepted, evidence] = entries[i];
      if (!fixed.test(accepted) || !evidence.trim()) return { confirm, problem: "第 " + (i + 1) + " 行请填两位小数的认可金额及说明。完全异议填 0.00。" };
      lines.push(item.title + " · 认可 " + accepted + " 元 · " + evidence.trim());
    } else {
      const inputs = merged ? entries[i] : fields.map(key => values[key] ?? "");
      const required = merged ? selection!.lines[i].requireAmounts || inputs.some(Boolean) : selection!.requireAmounts;
      if (inputs.some(text => (required || text) && !amount.test(text)))
        return { confirm, problem: "第 " + (i + 1) + " 行请核对价税三项，金额最多两位小数。" };
      lines.push(item.title + " · " + inputs.map((text, col) => titles[col] + (text ? " " + text + " 元" : "沿用原余额")).join("，"));
    }
  }
  return { confirm, lines };
}

export function financeReview(action: string, page: ClientPageData, request: ClientPageRequest, values: Values): Review | undefined {
  if (!financialAction(action)) return;
  if (action === "claim-coupon" || action === "exchange-points") return offerReview(action, page, request);
  if (action === "submit-invoice" || action === "decide-statement-lines") return lineReview(action, page, request, values);
  const only = (...keys: string[]) => page.items.filter(item => keys.includes(item.id)).map(describe);
  if (action === "confirm-statement" || action === "dispute-statement") {
    const full = action === "confirm-statement";
    return { confirm: full ? "确认的是本方整张账单。若只认可部分费用，请改用逐行反馈。" : "对整张账单提出异议。部分费用有异议时可改用逐行反馈。",
      lines: ["原账单 " + request.params.id, ...only("state", "source", "owner", "customer"), ...page.items.filter(row => id.safeParse(row.id).success).map(describe)] };
  }
  if (action === "revise-invoice-request") {
    const current = selectedInvoiceLine(page, request), inputs = fields.map(key => values[key]?.trim() ?? "");
    const problem = !current ? "请先选定原申请费用行。" : inputs.some(text => text && !amount.test(text)) ? "修订金额最多保留两位小数。" : undefined;
    return { confirm: "仅修订所选行。保存后仍须提交审核。", problem, lines: current ? [describe(current),
      inputs.map((text, i) => titles[i] + (text ? " " + text + " 元" : "保留原值")).join("，")] : [] };
  }
  if (action === "submit-invoice-request" || action === "withdraw-invoice-request") return {
    confirm: action === "submit-invoice-request" ? "确认将本申请全部费用提交企业审核。" : "确认撤回整份未外发申请。已开票据及退款结果不变。",
    lines: page.items.filter(row => row.id === "state" || row.id === "source" || row.id === "result-evidence" || row.id.includes(":")).map(describe) };
  if (action === "submit-refund-application" || action === "withdraw-refund-application") return {
    confirm: action === "submit-refund-application" ? "确认提交企业审核。是否退款及金额仍待核实。" : "确认撤回本人申请。已经发生的资金操作不受影响。",
    lines: page.items.filter(row => !row.destination).map(describe) };
  if (action === "confirm-payment") return { confirm: "已核对各收款企业和金额。本次只确认付款方案，实际付款和到账另行核实。",
    lines: page.items.filter(row => !row.destination || row.destination.routeId.endsWith("finance-business")).map(describe) };
  const refund = action === "create-refund-draft", transfer = action === "submit-transfer";
  const lines = page.items.filter(row => !row.destination || row.id === "statement").map(describe);
  const input = values.amount ?? "";
  const confirm = refund ? "核对后只保存退款草稿，仍须提交申请。" : transfer ? "已核对转账账户与凭证，到账情况由收款企业核实。" : "已核对费用、付款人及收款账户，保存后还需确认方案。";
  if (!(refund ? amount : fixed).test(input) || /^0(\.0{1,2})?$/u.test(input))
    return { confirm, lines, problem: refund ? "请填写大于零的退款金额，最多保留两位小数。" : "请填写大于零的金额，保留两位小数。" };
  lines.push((refund ? "申请退款" : transfer ? "转账" : "拟付") + " " + input + " 元");
  if (refund) lines.push("退款原因 · " + (values.reason ?? ""));
  else {
    lines.push("实际付款人 · " + (values.actualPayer ?? ""));
    const time = Date.parse(transfer ? values.occurredAt : values.expiresAt);
    if (Number.isFinite(time)) lines.push((transfer ? "转账时间" : "方案有效期至") + "（本机时间）" + new Date(time).toLocaleString("zh-CN"));
    if (transfer && values.voucherEvidence) lines.push("转账凭证 · " + values.voucherEvidence);
  }
  return { confirm, lines };
}
