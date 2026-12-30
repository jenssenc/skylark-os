/** 合作经营只读、原操作和单一命令入口。各动作的附加权限和原件范围由业务事务再次裁定。 */
import { arrayOf, objectOf, queryParam, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, RENTAL_FULFILLMENT_MODES } from "./contracts";
import { PARTNER_ACTIONS, PARTNER_DEDUCTIONS, PARTNER_EXIT_TYPES, PARTNER_STATUSES, PARTNER_PAYMENT_STATES, PARTNER_VIEW, PARTNER_SETTLE,
  PARTNER_PAY, PARTNER_WRITE_CODES, type PartnerAction, type PartnerAgreement, type PartnerPreview,
  type PartnerReceipt, type PartnerSettlement, type PartnerTerms } from "./partner-assets";

const obj = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const nullable = (schema: SchemaObject) => ({ ...schema, nullable: true });
const values = (...items: string[]): SchemaObject => ({ type: "string", enum: items });
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength, pattern: "\\S" });
const id = { type: "string", pattern: ASSET_PROFILE_ID_PATTERN }, uuid = { type: "string", format: "uuid" };
const operationId = { type: "string", pattern: ASSET_PROFILE_OPERATION_PATTERN }, at = { type: "string", format: "date-time" };
const revision = { type: "integer", minimum: 1, maximum: 2000000000 }, count = { type: "integer", minimum: 0 };
const quantity = { ...count, minimum: 1, maximum: 10000000 }, minutes = { ...count, maximum: 525600 };
const amount = { type: "number", multipleOf: 0.01 }, money = { ...amount, minimum: 0, maximum: 1000000000 };
const currency = values(...RENTAL_CURRENCY_CODES), bool = { type: "boolean" }, yes = { ...bool, enum: [true] };
const month = { type: "string", pattern: "^[1-9][0-9]{3}-(0[1-9]|1[0-2])$" }, previewToken = { type: "string", pattern: "^[a-f0-9]{64}$" };
const evidenceReference = text(1000), reason = text(500), action = values(...PARTNER_ACTIONS), status = values(...PARTNER_STATUSES);
const target = obj({ kind: values("asset", "lot"), id, revision });
const common = { agreementNo: text(100), operatorId: id, ownerName: text(200), locationId: id, itemGroupId: id,
  plannedQuantity: quantity, startAt: at, endAt: at };
const summary = { ...common, id: uuid, revision, status, partnerName: text(200), receivedQuantity: count, returnedQuantity: count,
  recalledAt: nullable(at) };
const fee = { oneOf: [obj({ mode: values("share"), rateBps: { ...count, maximum: 10000 }, deduction: values(...PARTNER_DEDUCTIONS) }),
  obj({ mode: values("fixed"), dailyUnitFee: money, dayBasis: values("started_business_day"), earlyReturnRelief: bool,
    deduction: values("none", "payable") })] };
const terms = { ...common, fee, qualification: evidenceReference, qualifiedUntil: at, source: values("entrusted", "leased"),
  returnLocationIds: { ...arrayOf(id), minItems: 1, maxItems: 100, uniqueItems: true }, expectedAt: at, rentalAuthorized: bool,
  exitTypes: { ...arrayOf(values(...PARTNER_EXIT_TYPES)), maxItems: 4, uniqueItems: true }, purpose: values("rental"),
  modes: { ...arrayOf(values(...RENTAL_FULFILLMENT_MODES)), minItems: 1, uniqueItems: true }, outboundMinutes: minutes,
  recoveryMinutes: minutes, turnaroundMinutes: minutes, liability: evidenceReference, maintenance: evidenceReference,
  insurance: evidenceReference, recallTerms: evidenceReference, currency, splitDisputed: bool } satisfies Record<keyof PartnerTerms, SchemaObject>;
const receive = { target, receivedAt: at, quantity, replacesReceiptId: nullable(uuid) };
const handover = { exitId: uuid, exitRevision: revision, quantity, condition: text(500),
  attachmentReferences: { ...arrayOf(text(200)), maxItems: 30, uniqueItems: true } };
const visibleTerms = obj({ ...terms, fee: nullable(fee) });
const account = { beneficiary: text(200), accountReference: id, accountLastFour: { type: "string", pattern: "^[0-9]{4}$" }, verifiedAt: at };
const allocations = { ...arrayOf(obj({ lineId: uuid, amount: { ...money, minimum: 0.01 } })), minItems: 1, maxItems: 1000 };
const payment = { reference: text(200), amount: { ...money, minimum: 0.01 }, occurredAt: at, currency, allocations };
const payee = { channel: text(100), beneficiary: text(200), accountRevision: revision };
const bill = { settlementId: uuid }, dispute = { ...bill, lineId: uuid };
const variants = {
  draft: { terms: obj(terms), expectedRevision: { ...revision, minimum: 0 } },
  activate: { counterpartyConfirmation: evidenceReference, rateConfirmed: yes },
  extend: { endAt: at, qualifiedUntil: at, qualification: evidenceReference, counterpartyConfirmation: evidenceReference },
  receive: { ...receive, claimIds: { ...arrayOf(uuid), minItems: 1, maxItems: 30, uniqueItems: true }, condition: values("accepted", "damaged") },
  inspect: { receiptId: uuid, inspectedAt: at }, recall: { receiptId: nullable(uuid), effectiveAt: at, notifiedAt: at },
  return: { receiptId: uuid, ...handover }, terminate: { effectiveAt: at }, account, reconcile: { month, previewToken },
  submit: bill, dispute, resolve: dispute, confirm: bill, pay: { ...bill, ...payment, ...payee },
  reverse_payment: { ...bill, ...payment, paymentId: uuid }
} satisfies Record<PartnerAction, Record<string, SchemaObject>>;
const receipt = obj({ ...receive, id: uuid, recordedAt: at, acceptedAt: nullable(at), recalledAt: nullable(at),
  receiptReferences: arrayOf(obj({ acquisitionId: uuid, revision, lineId: uuid, claimId: uuid, receiptId: id, quantity })),
  returns: arrayOf(obj({ ...handover, locationId: id, handedOverAt: at, evidenceReference })) } satisfies Record<keyof PartnerReceipt, SchemaObject>);
const source = obj({ kind: values("received", "refunded", "voided", "fixed", "work_order"), sourceId: id, key: { type: "string" },
  revision: { type: "string" }, amount, occurredAt: at, recordedAt: at });
const line = { receiptId: uuid, target, quantity, base: nullable(amount), deductions: nullable(amount), payable: nullable(amount),
  previouslyConfirmed: amount, difference: nullable(amount), gaps: arrayOf({ type: "string" }), sources: arrayOf(source) };
const preview = { month, currency, zone: text(100), termsRevision: revision, lines: arrayOf(obj(line)), difference: nullable(amount), previewToken
} satisfies Record<keyof PartnerPreview, SchemaObject>;
const settlement = obj({ ...preview, id: uuid, status: values("reconciling", "submitted", "confirmed", "superseded"),
  confirmedAt: nullable(at), accountRevision: nullable(revision), paid: nullable(amount), outstanding: nullable(amount),
  paymentStatus: nullable(values(...PARTNER_PAYMENT_STATES)),
  lines: arrayOf(obj({ ...line, id: uuid, confirmed: bool, disputed: bool })), payments: arrayOf(obj({ ...payment, ...payee, id: uuid,
    action: values("pay", "reverse_payment"), paymentId: nullable(uuid), recordedAt: at, evidenceReference }))
} satisfies Record<keyof PartnerSettlement, SchemaObject>);
const key = { id: uuid, operationId, action };
export const PARTNER_SCHEMAS: Record<string, SchemaObject> = {
  PartnerCommand: { oneOf: PARTNER_ACTIONS.map(name => {
    const fields = { action: values(name), operationId, expectedRevision: revision, reason, confirmed: yes, evidenceReference, ...variants[name] };
    return objectOf(fields, Object.keys(fields).filter(key => key !== "allocations"), false);
  }) },
  PartnerOperation: { oneOf: [obj({ status: values("unknown") }),
    obj({ ...key, status: values("committed"), revision, eventId: uuid, recordedAt: at }),
    obj({ ...key, status: values("rejected"), expectedRevision: count, message: { type: "string" } })] },
  PartnerList: obj({ rows: arrayOf(obj(summary)), nextAfter: nullable(uuid) }),
  PartnerPreview: obj(preview),
  PartnerAgreement: obj({ ...summary, terms: visibleTerms, termsRevision: revision, receipts: arrayOf(receipt),
    activatedAt: nullable(at), terminatedAt: nullable(at), versions: arrayOf(obj({ revision, recordedAt: at,
      action: values("activate", "extend"), counterpartyConfirmation: evidenceReference, evidenceReference, terms: visibleTerms })),
    handovers: arrayOf(obj({ receiptId: uuid, exitId: uuid, exitRevision: revision, type: values(...PARTNER_EXIT_TYPES),
      quantity, remainingQuantity: count, handedOverAt: at, recordedAt: at, locationId: id, awaitingAcknowledgement: bool })),
    settlements: nullable(arrayOf(settlement)), accounts: nullable(arrayOf(obj({ ...account, revision, evidenceReference }))),
    history: arrayOf(obj({ revision, action, recordedAt: at, recordedBy: id, reason, evidenceReference })),
    conflicts: arrayOf(obj({ receiptId: uuid, code: values("reservation", "work_order", "control", "in_transit", "in_use", "source_changed") }))
  } satisfies Record<keyof PartnerAgreement, SchemaObject>)
};
const base = "/api/rental/v1/partner-agreements";
const path = { in: "path" as const, name: "id", required: true, schema: uuid };
const read = { method: "get" as const, tag: "RentalCore", permissions: [PARTNER_VIEW] };
export const PARTNER_OPERATIONS: ContractOperation[] = [
  { ...read, path: base, operationId: "partnerAgreements", summary: "按主体、地点、型号和到期日查询合作协议", responseSchema: "PartnerList",
    parameters: [queryParam("operatorId", id), queryParam("locationId", id), queryParam("itemGroupId", id), queryParam("status", status),
      queryParam("expiresBy", at), queryParam("after", uuid)] },
  { ...read, path: base + "/{id}", operationId: "partnerAgreement", summary: "按当前范围核对协议、实物、冲突及受权结算",
    parameters: [path], responseSchema: "PartnerAgreement" },
  { ...read, path: base + "/{id}/preview", operationId: "partnerPreview", summary: "按原归属预览合作应付与待核行",
    permissions: [PARTNER_SETTLE, PARTNER_PAY], parameters: [path, { ...queryParam("month", month), required: true }], responseSchema: "PartnerPreview" },
  { method: "post", tag: "RentalCore", path: base + "/{id}/commands", operationId: "commandPartner", summary: "沿原修订办理合作供给、对账及人工付款核验",
    permissions: [...new Set(Object.values(PARTNER_WRITE_CODES))], parameters: [path], requestSchema: "PartnerCommand", responseSchema: "PartnerOperation" },
  { ...read, path: base + "/{id}/operations/{operationId}", operationId: "partnerOperation", summary: "按本人原号核对合作办理结果",
    parameters: [path, { ...path, name: "operationId", schema: operationId }], responseSchema: "PartnerOperation" }
];
