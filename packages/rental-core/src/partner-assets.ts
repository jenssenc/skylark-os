/** 合作供给协议引用空间内的原合作主体、取得、实物和退出。金额只在授权结算投影返回。
 * POST partner-agreements/:id/commands 使用同一个原操作号和修订。超时只查 operations/:operationId。
 */
import { z } from "zod";
import { ASSET_PROFILE_OPERATION_PATTERN, assetProfileId } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, RENTAL_FULFILLMENT_MODES, type RentalCurrency } from "./contracts";
import { acquisitionMoney } from "./asset-acquisitions";
import { ASSET_EXIT_TYPES } from "./asset-exit";

export const PARTNER_VIEW = "rental-core:partner:view";
export const PARTNER_MANAGE = "rental-core:partner:manage";
export const PARTNER_RECEIVE = "rental-core:partner:receive";
export const PARTNER_SETTLE = "rental-core:partner:settle";
export const PARTNER_PAY = "rental-core:partner:pay";
export const PARTNER_ACCOUNT = "rental-core:partner:account";
export const PARTNER_ACTIONS = ["draft", "activate", "extend", "receive", "inspect", "recall", "return", "terminate",
  "account", "reconcile", "submit", "dispute", "resolve", "confirm", "pay", "reverse_payment"] as const;
export type PartnerAction = typeof PARTNER_ACTIONS[number];
export const PARTNER_WRITE_CODES = {
  draft: PARTNER_MANAGE, activate: PARTNER_MANAGE, extend: PARTNER_MANAGE, recall: PARTNER_MANAGE, terminate: PARTNER_MANAGE,
  receive: PARTNER_RECEIVE, inspect: PARTNER_RECEIVE, return: PARTNER_RECEIVE, account: PARTNER_ACCOUNT,
  reconcile: PARTNER_SETTLE, submit: PARTNER_SETTLE, dispute: PARTNER_SETTLE, resolve: PARTNER_SETTLE, confirm: PARTNER_SETTLE,
  pay: PARTNER_PAY, reverse_payment: PARTNER_PAY
} as const satisfies Record<PartnerAction, string>;
export const PARTNER_STATUSES = ["draft", "active", "terminated"] as const;
export const PARTNER_DEDUCTIONS = ["none", "basis", "payable"] as const;
export const PARTNER_PAYMENT_STATES = ["unpaid", "partial", "paid", "overpaid", "recoverable", "not_due"] as const;
export const PARTNER_EXIT_TYPES = ASSET_EXIT_TYPES;
const text = (max: number) => z.string().trim().min(1).max(max);
const evidence = text(1000), uuid = z.string().uuid(), positive = z.number().int().positive().max(10_000_000);
const revision = z.number().int().min(1).max(2_000_000_000);
const at = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const distinct = (items: string[]) => new Set(items).size === items.length;
const currency = z.string().refine((value): value is RentalCurrency => RENTAL_CURRENCY_CODES.includes(value as RentalCurrency));
const minutes = z.number().int().min(0).max(525600);
export const partnerMonth = z.string().regex(/^[1-9][0-9]{3}-(0[1-9]|1[0-2])$/u);
export const partnerOperation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
export const partnerTermsSchema = z.object({
  operatorId: assetProfileId, agreementNo: text(100), ownerName: text(200), qualification: evidence, qualifiedUntil: at,
  itemGroupId: assetProfileId, locationId: assetProfileId, returnLocationIds: z.array(assetProfileId).min(1).max(100).refine(distinct),
  source: z.enum(["entrusted", "leased"]), plannedQuantity: positive, expectedAt: at, startAt: at, endAt: at,
  rentalAuthorized: z.boolean(), exitTypes: z.array(z.enum(PARTNER_EXIT_TYPES)).max(4).refine(distinct),
  purpose: z.literal("rental"), modes: z.array(z.enum(RENTAL_FULFILLMENT_MODES)).min(1).refine(distinct),
  outboundMinutes: minutes, recoveryMinutes: minutes, turnaroundMinutes: minutes,
  liability: evidence, maintenance: evidence, insurance: evidence, recallTerms: evidence, currency,
  fee: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("share"), rateBps: z.number().int().min(0).max(10000), deduction: z.enum(PARTNER_DEDUCTIONS) }).strict(),
    z.object({ mode: z.literal("fixed"), dayBasis: z.literal("started_business_day"), dailyUnitFee: acquisitionMoney, earlyReturnRelief: z.boolean(),
      deduction: z.enum(["none", "payable"]) }).strict()
  ]), splitDisputed: z.boolean()
}).strict().refine(t => Date.parse(t.startAt) < Date.parse(t.endAt) && Date.parse(t.endAt) <= Date.parse(t.qualifiedUntil)
  && Date.parse(t.expectedAt) < Date.parse(t.endAt) && (t.source === "entrusted") === (t.fee.mode === "share"),
  "协议的经营区间、资质、预计到货或费用模式不一致");
export type PartnerTerms = z.infer<typeof partnerTermsSchema>;
const command = z.object({ operationId: partnerOperation, expectedRevision: revision, confirmed: z.literal(true),
  reason: text(500), evidenceReference: evidence }).strict();
const original = z.object({ kind: z.enum(["asset", "lot"]), id: assetProfileId, revision }).strict();
const receipt = command.extend({ receiptId: uuid });
const settlement = command.extend({ settlementId: uuid });
const paidAmount = acquisitionMoney.refine(n => n > 0);
const payment = settlement.extend({ reference: text(200), occurredAt: at, currency, amount: paidAmount,
  allocations: z.array(z.object({ lineId: uuid, amount: paidAmount }).strict()).min(1).max(1000)
    .refine(rows => distinct(rows.map(row => row.lineId))).optional() });
export const partnerCommand = z.discriminatedUnion("action", [
  command.extend({ action: z.literal("draft"), expectedRevision: revision.or(z.literal(0)), terms: partnerTermsSchema }),
  command.extend({ action: z.literal("activate"), counterpartyConfirmation: evidence, rateConfirmed: z.literal(true) }),
  command.extend({ action: z.literal("extend"), endAt: at, qualifiedUntil: at, qualification: evidence, counterpartyConfirmation: evidence }),
  command.extend({ action: z.literal("receive"), target: original, receivedAt: at, quantity: positive,
    claimIds: z.array(uuid).min(1).max(30).refine(distinct), condition: z.enum(["accepted", "damaged"]),
    replacesReceiptId: uuid.nullable() }),
  receipt.extend({ action: z.literal("inspect"), inspectedAt: at }),
  command.extend({ action: z.literal("recall"), receiptId: uuid.nullable(), effectiveAt: at, notifiedAt: at }),
  receipt.extend({ action: z.literal("return"), exitId: uuid, exitRevision: revision, quantity: positive, condition: text(500),
    attachmentReferences: z.array(text(200)).max(30).refine(distinct) }),
  command.extend({ action: z.literal("terminate"), effectiveAt: at }),
  command.extend({ action: z.literal("account"), beneficiary: text(200), accountReference: assetProfileId,
    accountLastFour: z.string().regex(/^[0-9]{4}$/u), verifiedAt: at }),
  command.extend({ action: z.literal("reconcile"), month: partnerMonth, previewToken: z.string().regex(/^[a-f0-9]{64}$/u) }),
  settlement.extend({ action: z.literal("submit") }),
  settlement.extend({ action: z.literal("dispute"), lineId: uuid }),
  settlement.extend({ action: z.literal("resolve"), lineId: uuid }),
  settlement.extend({ action: z.literal("confirm") }),
  payment.extend({ action: z.literal("pay"), accountRevision: revision, channel: text(100), beneficiary: text(200) }),
  payment.extend({ action: z.literal("reverse_payment"), paymentId: uuid })
]);
export type PartnerCommand = z.infer<typeof partnerCommand>;
export type PartnerInput<A extends PartnerAction> = Extract<PartnerCommand, { action: A }>;
export const partnerListQuery = z.object({ operatorId: assetProfileId.optional(), locationId: assetProfileId.optional(),
  itemGroupId: assetProfileId.optional(), status: z.enum(PARTNER_STATUSES).optional(), expiresBy: at.optional(), after: uuid.optional() }).strict();
export type PartnerListQuery = z.input<typeof partnerListQuery>;
export interface PartnerAgreementSummary {
  id: string; revision: number; status: typeof PARTNER_STATUSES[number]; agreementNo: string; operatorId: string;
  partnerName: string; ownerName: string; locationId: string; itemGroupId: string; startAt: string; endAt: string;
  plannedQuantity: number; receivedQuantity: number; returnedQuantity: number; recalledAt: string | null;
}
export interface PartnerReceipt {
  id: string; target: z.infer<typeof original>; quantity: number; receivedAt: string; recordedAt: string; acceptedAt: string | null;
  replacesReceiptId: string | null; receiptReferences: Array<{ acquisitionId: string; revision: number; lineId: string;
    claimId: string; receiptId: string; quantity: number }>; recalledAt: string | null;
  returns: Array<{ exitId: string; exitRevision: number; quantity: number; handedOverAt: string; locationId: string;
    condition: string; evidenceReference: string; attachmentReferences: string[] }>;
}
/** 一次原实物退出。return_to_owner 另核合作方签收，其他授权处置不计作供应方退回。 */
export interface PartnerHandover {
  receiptId: string; exitId: string; exitRevision: number; type: typeof PARTNER_EXIT_TYPES[number];
  quantity: number; remainingQuantity: number; handedOverAt: string; recordedAt: string; locationId: string;
  awaitingAcknowledgement: boolean;
}
export interface PartnerAccount {
  revision: number; beneficiary: string; accountReference: string; accountLastFour: string; verifiedAt: string; evidenceReference: string;
}
export interface PartnerSettlementLine {
  receiptId: string; target: PartnerReceipt["target"]; quantity: number; base: number | null; deductions: number | null;
  payable: number | null; previouslyConfirmed: number; difference: number | null; gaps: string[];
  sources: Array<{ kind: "received" | "refunded" | "voided" | "fixed" | "work_order"; sourceId: string; key: string;
    revision: string; amount: number; occurredAt: string; recordedAt: string }>;
}
export interface PartnerPreview {
  month: string; currency: RentalCurrency; zone: string; termsRevision: number;
  lines: PartnerSettlementLine[]; difference: number | null; previewToken: string;
}
export interface PartnerSettlement extends Omit<PartnerPreview,"lines"> {
  id: string; status: "reconciling" | "submitted" | "confirmed" | "superseded"; confirmedAt: string | null; accountRevision: number | null;
  paymentStatus: typeof PARTNER_PAYMENT_STATES[number] | null;
  lines: Array<PartnerSettlementLine & { id: string; disputed: boolean; confirmed: boolean }>;
  paid: number | null; outstanding: number | null; payments: Array<{ id: string; action: "pay" | "reverse_payment";
    paymentId: string | null; amount: number; currency: RentalCurrency; reference: string; occurredAt: string; recordedAt: string;
    beneficiary: string; channel: string; accountRevision: number; evidenceReference: string;
    allocations: Array<{ lineId: string; amount: number }> }>;
}
export interface PartnerTermsVersion {
  revision: number; recordedAt: string; action: "activate" | "extend";
  counterpartyConfirmation: string; evidenceReference: string;
  terms: Omit<PartnerTerms,"fee"> & { fee: PartnerTerms["fee"] | null };
}
export interface PartnerAgreement extends PartnerAgreementSummary {
  terms: PartnerTermsVersion["terms"]; termsRevision: number; versions: PartnerTermsVersion[];
  handovers: PartnerHandover[]; activatedAt: string | null; terminatedAt: string | null;
  receipts: PartnerReceipt[]; settlements: PartnerSettlement[] | null; accounts: PartnerAccount[] | null;
  history: Array<{ revision: number; action: PartnerAction; recordedAt: string; recordedBy: string; reason: string; evidenceReference: string }>;
  conflicts: Array<{ receiptId: string; code: "reservation" | "work_order" | "control" | "in_transit" | "in_use" | "source_changed" }>;
}
export type PartnerList = { rows: PartnerAgreementSummary[]; nextAfter: string | null };
export type PartnerOperation = { status: "unknown" } | ({ id: string; action: PartnerAction; operationId: string } & (
  { status: "committed"; revision: number; eventId: string; recordedAt: string } |
  { status: "rejected"; expectedRevision: number; message: string }));
